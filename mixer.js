/* ── 볼륨 믹서: 세로 페이더 눈금 · 더블클릭 리셋 · 레벨미터 ── */

const mixerFaders = [
  { fader: $('volRange'),        meter: $('meterMedia'),     reset: 80,  level: () => stereoLevel(mediaMeter) },
  { fader: $('inVol'),           meter: $('meterMonitor'),   reset: 100, level: monitorLevel },
  { fader: $('recordingVolume'), meter: $('meterRecording'), reset: 100, level: () => stereoLevel(recordingMeter) },
];
const mixerBuf = new Float32Array(1024);
const mixerZero = [0, 0];

function analyserLevel(node) {
  node.getFloatTimeDomainData(mixerBuf);
  let peak = 0;
  for (let i = 0; i < mixerBuf.length; i++) { const a = Math.abs(mixerBuf[i]); if (a > peak) peak = a; }
  const db = peak > 0 ? 20 * Math.log10(peak) : -90;
  return clamp((db + 60) / 60, 0, 1);        // −60 dBFS ~ 0 dBFS
}

/* 모니터 미터는 실제로 들리는 소리(포스트 페이더)만 표시한다 */
function monitorLevel() {
  if (!inp.analyser || !inp.monitor || inp.tunerMute || !mixerAudible('monitor')) return null;
  const gain = faderGain(inp.volume);
  if (!(gain > 0) || !inp.level) return null;
  const v = clamp((inp.level || 0) + 20 * Math.log10(gain) / 60, 0, 1);   // 미터 눈금은 −60~0 dBFS
  return [v, v];
}

function stereoLevel(meter) {
  return meter ? [analyserLevel(meter.l), analyserLevel(meter.r)] : null;
}

/* 페이더 옆 dB 눈금 (오디오 테이퍼: 위치 = 100 × 게인^(1/3)) */
const faderDbMarks = [5, 0, -5, -10, -20, -30, -40];
for (const { fader } of mixerFaders) {
  const scale = fader.parentElement.querySelector('.fader-scale');
  const max = +fader.max;
  const marks = faderDbMarks
    .map((db) => ({ db, pct: 100 * 10 ** (db / 60) }))
    .filter(({ pct }) => pct <= max + 0.5)
    .concat({ db: -Infinity, pct: 0 });
  scale.innerHTML = marks.map(({ db, pct }) =>
    `<span style="bottom:${(pct / max) * 100}%"${db === 0 ? ' class="unity"' : ''}>${Number.isFinite(db) ? (db > 0 ? '+' + db : Math.abs(db)) : '∞'}</span>`).join('');
}

/* 미터 안쪽 dB 눈금 (−60 ~ 0 dBFS) */
for (const { meter } of mixerFaders) {
  const scale = document.createElement('div');
  scale.className = 'meter-scale';
  scale.innerHTML = [0, -3, -6, -9, -12, -15, -18, -21, -24, -27, -30, -36, -42, -48, -54].map((db) =>
    `<span style="bottom:${((db + 60) / 60) * 100}%">${db}</span>`).join('');
  meter.insertBefore(scale, meter.children[1]);
}

for (const { fader, reset } of mixerFaders) {
  fader.title = `더블클릭하면 ${reset}%로 리셋`;
  fader.addEventListener('dblclick', () => {
    fader.value = reset;
    fader.dispatchEvent(new Event('input', { bubbles: true }));
    fader.dispatchEvent(new Event('change', { bubbles: true }));   // 저장
  });
}

/* 미터 갱신 (L/R) */
const mixerBars = mixerFaders.map((f) => [...f.meter.querySelectorAll('i')]);
const mixerLevels = mixerFaders.map(() => [0, 0]);
/* 소리가 날 수 있는 상태일 때만 분석기를 읽고, 미터가 0 이면 DOM 도 건드리지 않는다 */
function mixerActive() {
  return !audio.paused || Boolean(inp.analyser) || Boolean(recordingTake);
}
function mixerLoop() {
  const active = mixerActive();
  mixerFaders.forEach((f, i) => {
    const lr = (active && f.level()) || mixerZero;
    lr.forEach((v, ch) => {
      const prev = mixerLevels[i][ch];
      const next = v > prev ? v : prev * 0.9;
      const level = next < 0.005 ? 0 : next;
      if (level === prev && level === 0) return;
      mixerLevels[i][ch] = level;
      mixerBars[i][ch].style.clipPath = `inset(${(1 - level) * 100}% 0 0 0)`;
    });
  });
  requestAnimationFrame(mixerLoop);
}
requestAnimationFrame(mixerLoop);

/* 솔로/뮤트 버튼 */
const mixerSmButtons = [...document.querySelectorAll('.sm-btn')];
const recordingMixButton = { solo: $('btnRecordingSolo'), mute: $('btnRecordingMute') };

function renderMixerButtons() {
  for (const b of mixerSmButtons) {
    const on = mixerChannelState(b.dataset.ch)[b.dataset.act];
    b.classList.toggle('on', on);
    b.setAttribute('aria-pressed', String(on));
  }
}

for (const b of mixerSmButtons) {
  b.onclick = () => {
    const { ch, act } = b.dataset;
    if (ch === 'recording') { recordingMixButton[act].click(); return; }   // REC 줄 버튼과 같은 상태
    (act === 'solo' ? mixerSolo : mixerMute)[ch] = !(act === 'solo' ? mixerSolo : mixerMute)[ch];
    applyRecordingMix();
  };
}
renderMixerButtons();
