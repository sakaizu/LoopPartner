/* ============================================================
   LoopPartner — 오디오 입력 · 모니터링 · 튜너
   - 입력 장치 / 채널 선택 → 선택한 신호를 스피커·헤드폰으로 모니터링
   - YIN 알고리즘 피치 검출로 기타 튜너 (음이름 · 센트 · 바늘)
   app.js 보다 뒤에 로드된다 ($ · clamp · toast 를 공유).
   ============================================================ */

const NOTE_NAMES = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];

const inp = {
  ctx: null, stream: null, src: null, split: null, chan: null, monGain: null, analyser: null,
  buf: null, raf: 0,
  monitor: false, tuner: false, tunerMute: false,
  deviceId: '', channel: '0', channels: 1, volume: 100, ref: 440,
  savedVolume: 100,  // 전역 모니터 볼륨 (곡별 볼륨이 적용된 volume 과 분리해 저장)
  hist: [],          // 최근 검출 주파수 (중앙값으로 흔들림 억제)
  lastHit: 0,        // 마지막으로 음을 잡은 시각(ms)
  lastTune: 0,       // 마지막 튜너 계산 시각(ms)
  level: 0,          // 레벨미터 표시값 (감쇠)
  opening: null,
};

/* ── 설정 저장 (실패해도 동작에는 영향 없음) ── */
const INP_KEY = 'looppartner:input';
function inpLoadPrefs() {
  try {
    const p = JSON.parse(localStorage.getItem(INP_KEY) || '{}');
    if (typeof p.deviceId === 'string') inp.deviceId = p.deviceId;
    if (typeof p.channel === 'string') inp.channel = p.channel;
    if (Number.isFinite(p.volume)) inp.volume = inp.savedVolume = clamp(p.volume, 0, 125);
    if (Number.isFinite(p.ref)) inp.ref = clamp(p.ref, 415, 466);
  } catch { /* 무시 */ }
}
/** 곡별 볼륨이 없을 때 돌아갈 전역 모니터 볼륨 */
function inpSavedVolume() {
  return inp.savedVolume;
}
function inpSavePrefs() {
  try {
    localStorage.setItem(INP_KEY, JSON.stringify({
      deviceId: inp.deviceId, channel: inp.channel, volume: inp.savedVolume, ref: inp.ref,
    }));
  } catch { /* 무시 */ }
}

/* ── 피치 검출 (YIN) ─────────────────────────────────────
   buf: Float32 파형, sr: 샘플레이트 → { freq, clarity } 또는 null            */
function yinPitch(buf, sr, minHz = 50, maxHz = 1400, threshold = 0.15) {
  const W = buf.length >> 1;
  const tauMin = Math.max(2, Math.floor(sr / maxHz));
  const tauMax = Math.min(W - 2, Math.floor(sr / minHz));
  if (tauMax <= tauMin) return null;

  const d = new Float32Array(tauMax + 2);
  for (let tau = 1; tau <= tauMax + 1; tau++) {
    let sum = 0;
    for (let i = 0; i < W; i++) { const x = buf[i] - buf[i + tau]; sum += x * x; }
    d[tau] = sum;
  }
  // 누적 평균 정규화
  let run = 0;
  d[0] = 1;
  for (let tau = 1; tau <= tauMax + 1; tau++) {
    run += d[tau];
    d[tau] = run > 0 ? (d[tau] * tau) / run : 1;
  }
  // 임계값 아래로 처음 내려가는 골짜기의 바닥
  let tau = tauMin;
  for (; tau <= tauMax; tau++) {
    if (d[tau] < threshold) {
      while (tau + 1 <= tauMax && d[tau + 1] < d[tau]) tau++;
      break;
    }
  }
  if (tau > tauMax) return null;

  // 포물선 보간으로 정수 샘플 이하 정밀도 확보
  const a = d[tau - 1], b = d[tau], c = d[tau + 1];
  const den = a - 2 * b + c;
  const better = den !== 0 ? tau + (a - c) / (2 * den) : tau;
  return { freq: sr / better, clarity: 1 - b };
}

/** 주파수 → { midi(가장 가까운 음), cents(−50~+50), name, octave } */
function freqToNote(freq, ref) {
  const exact = 69 + 12 * Math.log2(freq / ref);
  const midi = Math.round(exact);
  return {
    midi,
    cents: (exact - midi) * 100,
    name: NOTE_NAMES[((midi % 12) + 12) % 12],
    octave: Math.floor(midi / 12) - 1,
  };
}

/* ── 장치 목록 ── */
async function inpListDevices() {
  if (!navigator.mediaDevices?.enumerateDevices) return;
  const devs = (await navigator.mediaDevices.enumerateDevices())
    .filter((d) => d.kind === 'audioinput' && d.deviceId !== 'default' && d.deviceId !== 'communications');
  const sel = $('inDevice');
  sel.innerHTML = '';
  sel.appendChild(new Option('기본 입력 장치', ''));
  devs.forEach((d, i) => sel.appendChild(new Option(d.label || `입력 장치 ${i + 1}`, d.deviceId)));
  if (!devs.some((d) => d.deviceId === inp.deviceId)) inp.deviceId = '';
  sel.value = inp.deviceId;
}

/** 채널 선택 목록 — 실제로 열린 스트림의 채널 수만큼 */
function inpRenderChannels(n) {
  const sel = $('inChannel');
  sel.innerHTML = '';
  for (let i = 0; i < n; i++) sel.appendChild(new Option(`채널 ${i + 1}`, String(i)));
  if (n >= 2) sel.appendChild(new Option('1+2 합치기', 'mix'));
  if (![...sel.options].some((o) => o.value === inp.channel)) inp.channel = '0';
  sel.value = inp.channel;
}

/* ── 오디오 그래프 ──
   MediaStream → splitter ─(선택한 채널)→ chan → monGain → 출력
                                           └──→ analyser (튜너 · 레벨)        */
function inpRoute() {
  if (!inp.split) return;
  inp.split.disconnect();
  if (inp.channel === 'mix' && inp.channels >= 2) {
    inp.split.connect(inp.chan, 0);
    inp.split.connect(inp.chan, 1);
    inp.chan.gain.value = 0.5;
  } else {
    const i = Math.min(parseInt(inp.channel) || 0, inp.channels - 1);
    inp.split.connect(inp.chan, i);
    inp.chan.gain.value = 1;
  }
}

function inpApplyMonitorGain() {
  if (!inp.monGain) return;
  const g = inp.monitor && !inp.tunerMute && (window.mixerAudible?.('monitor') ?? true) ? faderGain(inp.volume) : 0;
  inp.monGain.gain.setTargetAtTime(g, inp.ctx.currentTime, 0.015);
}

function inpTeardown() {
  window.stopRecording?.();
  cancelAnimationFrame(inp.raf);
  inp.raf = 0;
  if (inp.stream) inp.stream.getTracks().forEach((t) => t.stop());
  [inp.src, inp.split, inp.chan, inp.monGain, inp.analyser].forEach((n) => { try { n && n.disconnect(); } catch { /* 무시 */ } });
  inp.stream = inp.src = inp.split = inp.chan = inp.monGain = inp.analyser = null;
  inp.level = 0;
  inpDrawLevel(0, false);
  inpTunerIdle();
}

function inpErrorMessage(err) {
  switch (err && err.name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return '마이크 접근이 거부됐습니다 — 시스템 설정 → 개인정보 보호 및 보안 → 마이크 에서 LoopPartner 를 허용해 주세요';
    case 'NotFoundError':
      return '입력 장치를 찾을 수 없습니다';
    case 'NotReadableError':
      return '입력 장치를 열 수 없습니다 (다른 앱이 사용 중일 수 있습니다)';
    default:
      return `입력 장치 오류: ${err && err.message ? err.message : err}`;
  }
}

async function inpGetStream() {
  const audio = {
    echoCancellation: false, noiseSuppression: false, autoGainControl: false,  // 기타 신호를 가공하지 않는다
    channelCount: { ideal: 32 },                                              // 장치가 지원하는 최대 채널
  };
  if (inp.deviceId) audio.deviceId = { exact: inp.deviceId };
  try {
    return await navigator.mediaDevices.getUserMedia({ audio });
  } catch (err) {
    // 저장해 둔 장치가 사라졌다면 기본 장치로 한 번 더
    if (inp.deviceId && (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')) {
      inp.deviceId = '';
      delete audio.deviceId;
      toast('선택한 입력 장치가 없어 기본 장치로 전환합니다', 2500);
      return navigator.mediaDevices.getUserMedia({ audio });
    }
    throw err;
  }
}

async function inpOpen() {
  if (inp.stream) return true;
  if (inp.opening) return inp.opening;
  inp.opening = (async () => {
    try {
      if (!navigator.mediaDevices?.getUserMedia) throw new Error('이 환경은 오디오 입력을 지원하지 않습니다');
      const stream = await inpGetStream();
      if (!inp.ctx) inp.ctx = new (window.AudioContext || window.webkitAudioContext)({ latencyHint: 'interactive' });
      if (inp.ctx.state === 'suspended') await inp.ctx.resume();

      const track = stream.getAudioTracks()[0];
      inp.stream = stream;
      inp.channels = Math.max(1, (track.getSettings().channelCount) || 1);
      track.addEventListener('ended', () => { toast('입력 장치 연결이 끊어졌습니다'); inp.monitor = inp.tuner = false; inpTeardown(); inpRunUI(); });

      inp.src = inp.ctx.createMediaStreamSource(stream);
      inp.split = inp.ctx.createChannelSplitter(inp.channels);
      inp.chan = inp.ctx.createGain();
      inp.chan.channelCount = 1;
      inp.chan.channelCountMode = 'explicit';
      inp.monGain = inp.ctx.createGain();
      inp.monGain.gain.value = 0;
      inp.analyser = inp.ctx.createAnalyser();
      inp.analyser.fftSize = 4096;
      inp.buf = new Float32Array(inp.analyser.fftSize);

      inp.src.connect(inp.split);
      inp.chan.connect(inp.monGain);
      inp.monGain.connect(inp.ctx.destination);
      inp.chan.connect(inp.analyser);

      await inpListDevices();            // 권한이 생겼으니 장치 이름이 채워진다
      inpRenderChannels(inp.channels);
      inpRoute();
      inpApplyMonitorGain();
      inp.raf = requestAnimationFrame(inpLoop);
      return true;
    } catch (err) {
      inpTeardown();
      toast(inpErrorMessage(err), 6000);
      return false;
    } finally {
      inp.opening = null;
    }
  })();
  return inp.opening;
}

/* ── 모니터링 ── */
function inpRunUI() {
  $('btnMonitor').classList.toggle('active', inp.monitor);
  $('btnMonitor').textContent = 'Monitor';
  $('btnTuner').classList.toggle('active', inp.tuner);
  $('btnTuner').textContent = 'Tuner';
  $('btnTunerMute').classList.toggle('active', inp.tunerMute);
  $('btnTunerMute').setAttribute('aria-pressed', String(inp.tunerMute));
  $('btnTunerMute').textContent = inp.tunerMute ? '입력 음소거됨' : '튜너 음소거';
  $('btnTunerMute').title = inp.tunerMute ? '튜너 입력 모니터 음소거 해제 (분석은 계속됩니다)' : '튜닝 중 입력 모니터 음소거 (분석은 계속됩니다)';
  $('tunerPanel').hidden = !inp.tuner;
}

async function inpSetMonitor(on) {
  inp.monitor = on;
  inpRunUI();
  if (on && !(await inpOpen())) { inp.monitor = false; inpRunUI(); return; }
  inpApplyMonitorGain();
}

async function inpSetTuner(on) {
  inp.tuner = on;
  inpRunUI();
  if (on && !(await inpOpen())) { inp.tuner = false; inpRunUI(); return; }
  if (!on) inpTunerIdle();
}

/* ── 레벨미터 ── */
function inpDrawLevel(v, clip) {
  const bar = $('inLevel');
  bar.style.width = `${Math.round(clamp(v, 0, 1) * 100)}%`;
  bar.classList.toggle('clip', !!clip);
}

/* ── 튜너 표시 ── */
function inpTunerIdle() {
  inp.hist = [];
  const note = $('tunerNote');
  if (!note) return;
  note.textContent = '—';
  $('tunerOct').textContent = '';
  $('tunerCents').textContent = '';
  $('tunerHz').textContent = '';
  const leds = $('tunerNeedle');
  if (!leds.children.length) {
    for (let k = -50; k <= 50; k++) {
      const led = document.createElement('i');
      if (k === 0) led.classList.add('center');
      else if (k % 10 === 0) led.classList.add('t10');
      else if (k % 5 === 0) led.classList.add('t5');
      led.dataset.step = String(k);
      leds.appendChild(led);
    }
  }
  for (const led of leds.children) led.classList.remove('on', 'red', 'ok');
  $('tunerPanel').classList.remove('intune', 'hit');
}

function inpTunerShow(freq) {
  const n = freqToNote(freq, inp.ref);
  const inTune = Math.abs(n.cents) <= 5;
  $('tunerNote').textContent = n.name;
  $('tunerOct').textContent = n.octave;
  $('tunerCents').textContent = `${n.cents >= 0 ? '+' : ''}${Math.round(n.cents)}¢`;
  $('tunerHz').textContent = `${freq.toFixed(1)} Hz`;
  const leds = $('tunerNeedle');
  if (!leds.children.length) inpTunerIdle();
  const lit = Math.round(Math.abs(n.cents));
  for (const led of leds.children) {
    const step = Number(led.dataset.step);
    led.classList.toggle('ok', inTune && Math.abs(step) <= 2);
    led.classList.toggle('on', !inTune && step !== 0 && Math.sign(step) === Math.sign(n.cents) && Math.abs(step) <= lit && Math.abs(step) <= 25);
    led.classList.toggle('red', !inTune && step !== 0 && Math.sign(step) === Math.sign(n.cents) && Math.abs(step) <= lit && Math.abs(step) > 25);
  }
  $('tunerPanel').classList.add('hit');
  $('tunerPanel').classList.toggle('intune', inTune);
}

function inpTunerTick(now) {
  if (now - inp.lastTune < 40) return;          // ~25회/초면 충분
  inp.lastTune = now;

  let sumSq = 0;
  for (let i = 0; i < inp.buf.length; i++) sumSq += inp.buf[i] * inp.buf[i];
  const rms = Math.sqrt(sumSq / inp.buf.length);

  let hit = null;
  if (rms > 0.008) {                            // 약 −42 dBFS 미만은 잡음으로 본다
    const r = yinPitch(inp.buf, inp.ctx.sampleRate);
    if (r && r.clarity > 0.8) hit = r.freq;
  }
  if (hit) {
    inp.hist.push(hit);
    if (inp.hist.length > 5) inp.hist.shift();
    const sorted = [...inp.hist].sort((a, b) => a - b);
    inp.lastHit = now;
    inpTunerShow(sorted[sorted.length >> 1]);
  } else if (now - inp.lastHit > 600) {
    inpTunerIdle();                             // 음이 끊기면 잠시 후 초기화
  }
}

function inpLoop(now) {
  if (!inp.analyser) return;
  inp.analyser.getFloatTimeDomainData(inp.buf);

  let peak = 0;
  for (let i = 0; i < inp.buf.length; i++) { const a = Math.abs(inp.buf[i]); if (a > peak) peak = a; }
  const db = peak > 0 ? 20 * Math.log10(peak) : -90;
  const v = clamp((db + 60) / 60, 0, 1);        // −60 dBFS ~ 0 dBFS
  inp.level = v > inp.level ? v : inp.level * 0.9;
  inpDrawLevel(inp.level, peak > 0.98);

  if (inp.tuner) inpTunerTick(now);
  inp.raf = requestAnimationFrame(inpLoop);
}

/* ── UI 연결 ── */
$('btnMonitor').onclick = () => inpSetMonitor(!inp.monitor);
$('btnTuner').onclick   = () => inpSetTuner(!inp.tuner);
$('btnTunerMute').onclick = () => {
  inp.tunerMute = !inp.tunerMute;
  inpRunUI();
  inpApplyMonitorGain();
};

$('inDevice').onchange = async (e) => {
  inp.deviceId = e.target.value;
  inpSavePrefs();
  if (inp.stream) { inpTeardown(); await inpOpen(); }   // 열려 있으면 새 장치로 다시 연결
};

$('inChannel').onchange = (e) => {
  stopRecording();
  inp.channel = e.target.value;
  inpSavePrefs();
  inpRoute();
};

$('inVol').oninput = (e) => {
  inp.volume = parseInt(e.target.value);
  $('inVolVal').textContent = `${inp.volume}%`;
  inpApplyMonitorGain();
};
// 전역 설정은 사용자가 페이더를 놓을 때만 저장한다.
// (곡을 불러오며 곡별 볼륨을 적용할 때는 input 만 발생하므로 전역 설정을 덮어쓰지 않는다)
$('inVol').addEventListener('change', () => {
  inp.savedVolume = inp.volume;
  inpSavePrefs();
});

$('tunerRef').oninput = (e) => {
  const v = parseFloat(e.target.value);
  if (Number.isFinite(v)) { inp.ref = clamp(v, 415, 466); inpSavePrefs(); }
};

/* 🔄 — 마이크 권한을 요청하고 장치 이름까지 포함해 목록을 새로 읽는다 */
$('btnInRefresh').onclick = async () => {
  try {
    if (!inp.stream) {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      s.getTracks().forEach((t) => t.stop());
    }
    await inpListDevices();
    toast('입력 장치 목록을 갱신했습니다');
  } catch (err) {
    toast(inpErrorMessage(err), 6000);
  }
};

navigator.mediaDevices?.addEventListener?.('devicechange', () => { inpListDevices().catch(() => {}); });

inpLoadPrefs();
$('inVol').value = inp.volume;
$('inVolVal').textContent = `${inp.volume}%`;
$('tunerRef').value = inp.ref;
inpRenderChannels(2);
inpListDevices().catch(() => {});
inpRunUI();

/* 입력은 앱을 켜는 즉시 열어 둔다 — 모니터를 켜지 않아도 레벨미터가 움직이고,
   모니터/튜너 버튼은 소리 출력과 분석만 켜고 끈다. 실패하면 버튼을 누를 때 다시 시도한다. */
inpOpen();
