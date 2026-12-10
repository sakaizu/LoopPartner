/* ============================================================
   LoopPartner — 연주 연습용 루프 플레이어
   - 음원 1개 임포트 → 파형 표시
   - LoopSet마다 루프 슬롯 10개
   - 선택 구간 무한 반복 + 음정 유지 속도 조절
   - 루프 구간은 .json 파일로 저장 / 불러오기 + 자동 저장
   ============================================================ */

const SLOT_COUNT = 10;
const createLoopSet = (index) => ({
  name: `LoopSet ${index + 1}`,
  loops: new Array(SLOT_COUNT).fill(null),
});
const COLORS = [
  '#4da3ff', '#ff5d5d', '#2fd0d0', '#b76bff', '#ff9f1c',
  '#9aa0a6', '#5ce06a', '#ffd93d', '#ff6fb5', '#6b7bff',
];
const PEAK_BUCKETS = 200000; // 파형 해상도 (확대 시 디테일용)
const EDGE_GRAB_PX = 7;      // 루프 가장자리 잡기 허용 오차
const MIN_LOOP_SEC = 0.05;
const MIN_VIEW_SEC = 0.25;   // 최대 확대 배율 한계
const OVERVIEW_H   = 26;     // 하단 전체보기(네비게이터) 높이
const RULER_H      = 20;
const MARKER_H     = 23;
const WAVE_TOP     = RULER_H + MARKER_H;

/* ── 상태 ─────────────────────────────────────────────── */
const state = {
  fileName: '',
  fileKey: '',
  duration: 0,
  peaks: null,                               // Float32Array [min,max, min,max, ...]
  midiCues: null,                            // 기존 프로젝트의 MIDI 큐 데이터 보존
  markers: [],
  loopSets: [createLoopSet(0)],
  activeLoopSet: 0,
  get loops() { return this.loopSets[this.activeLoopSet].loops; },
  active: 0,
  loopEnabled: true,
  drag: null,                                // {mode:'new'|'edge', start, end}
  pan: null,                                 // {x, viewStart}  휠버튼 드래그
  view: { start: 0, end: 0 },                // 화면에 보이는 시간 범위(초)
  objectUrl: null,
  fileBlob: null,                            // 원본 음원 (라이브러리 저장용)
  fileSize: 0,
  projectId: null,                           // library/<id> — 저장돼 있으면 설정됨
  serverOk: false,                           // 로컬 서버 사용 가능 여부
  dirty: false,                              // 저장 안 된 변경 사항
  metaDirty: false,
};

/* ── DOM ──────────────────────────────────────────────── */
const $ = (id) => document.getElementById(id);
const practiceName = $('practiceName');
const audio       = $('audio');
const wavePanel   = $('wavePanel');
const waveCanvas  = $('waveCanvas');
const overlay     = $('overlayCanvas');
const markerTrack = $('markerTrack');
const markerLabels = $('markerLabels');
const addMarkerButton = $('btnAddMarker');
wavePanel.style.setProperty('--ruler-height', RULER_H + 'px');
wavePanel.style.setProperty('--marker-height', MARKER_H + 'px');
wavePanel.style.setProperty('--overview-height', OVERVIEW_H + 'px');
const wctx        = waveCanvas.getContext('2d');
const octx        = overlay.getContext('2d');
const fileInput   = $('fileInput');
const loopInput   = $('loopInput');
const slotsEl     = $('slots');

/* ── 연습 시간 ───────────────────────────────────────── */
const practiceTimeLabel = $('practiceTime');
const practiceCheckpoints = new Set();
let practiceTime = null;
let playbackStartedAt = null;

function formatPracticeTime(ms = 0) {
  const seconds = Math.floor(ms / 1000);
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor(seconds / 60) % 60;
  return `연습 시간 ${hours ? hours + '시간 ' : ''}${minutes}분 ${seconds % 60}초`;
}

function renderPracticeTime() {
  practiceTimeLabel.hidden = !practiceTime;
  if (!practiceTime) return;
  const elapsed = practiceTime.elapsedMs + (playbackStartedAt === null ? 0 : performance.now() - playbackStartedAt);
  const label = formatPracticeTime(practiceTime.baseMs + elapsed);
  if (practiceTimeLabel.textContent !== label) practiceTimeLabel.textContent = label;
  const row = $('libList').querySelector('.current');
  if (row && row.dataset.projectId === practiceTime.id) {
    const time = row.querySelector('.practice-time');
    if (time.textContent !== label) time.textContent = label;
  }
}

function beginPracticeTime(project) {
  practiceTime = {
    id: project?.id, dir: state.libDir, baseMs: project?.practiceMs || 0,
    session: Array.from(crypto.getRandomValues(new Uint8Array(18)), (n) => n.toString(16).padStart(2, '0')).join(''),
    elapsedMs: 0, savedMs: 0, sentMs: 0, request: null,
  };
  renderPracticeTime();
}

function checkpointPlayback() {
  if (playbackStartedAt === null) return;
  const now = performance.now();
  practiceTime.elapsedMs += now - playbackStartedAt;
  playbackStartedAt = now;
}

function startPracticePlayback() {
  if (!practiceTime || audio.paused || audio.seeking || audio.readyState < 3) return;
  playbackStartedAt ??= performance.now();
}

function stopPracticePlayback() {
  checkpointPlayback();
  playbackStartedAt = null;
}

function addRecordingPracticeTime(ms) {
  if (practiceTime) practiceTime.elapsedMs += ms;
}

async function flushPracticeTime() {
  checkpointPlayback();
  renderPracticeTime();
  if (practiceTime?.id && Math.floor(practiceTime.elapsedMs) > practiceTime.savedMs) {
    practiceCheckpoints.add(practiceTime);
  }
  await Promise.all([...practiceCheckpoints].map((entry) => {
    if (entry.dir !== state.libDir) return;
    const elapsedMs = Math.floor(entry.elapsedMs);
    if (entry.request && elapsedMs === entry.sentMs) return entry.request;
    entry.sentMs = elapsedMs;
    const request = apiCall('/' + encodeURIComponent(entry.id) + '/practice-time', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ session: entry.session, elapsedMs }),
      keepalive: true,
    }).then((result) => {
      if (result.elapsedMs >= entry.savedMs) {
        entry.savedMs = result.elapsedMs;
        entry.baseMs = result.practiceMs - result.elapsedMs;
      }
      if (Math.floor(entry.elapsedMs) <= entry.savedMs) practiceCheckpoints.delete(entry);
    }).catch(() => {
      // Retry the same cumulative checkpoint when the library is reachable again.
    }).finally(() => {
      if (entry.request === request) entry.request = null;
    });
    entry.request = request;
    return request;
  }));
  renderPracticeTime();
}

audio.addEventListener('playing', startPracticePlayback);
audio.addEventListener('seeked', startPracticePlayback);
for (const event of ['waiting', 'seeking', 'pause', 'ended', 'emptied', 'error']) {
  audio.addEventListener(event, () => {
    stopPracticePlayback();
    if (event === 'pause' || event === 'ended') void flushPracticeTime();
  });
}
setInterval(renderPracticeTime, 250);
setInterval(flushPracticeTime, 10000);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) void flushPracticeTime();
});
window.addEventListener('pagehide', () => void flushPracticeTime());

/* ── 유틸 ─────────────────────────────────────────────── */
const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
// 볼륨 페이더 오디오 테이퍼: 위치 100 = 0dB, 50 ≈ −18dB, 125 ≈ +5.8dB (게인 = (위치/100)³)
const faderGain = (pos) => (Math.max(0, +pos) / 100) ** 3;

function fmt(t) {
  if (!isFinite(t) || t < 0) t = 0;
  const m = Math.floor(t / 60);
  const s = Math.floor(t % 60);
  const c = Math.floor((t * 100) % 100);
  return `${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(c).padStart(2, '0')}`;
}

let toastTimer = null;
function toast(msg, ms = 1600) {
  let el = $('toast');
  if (!el) { el = document.createElement('div'); el.id = 'toast'; document.body.appendChild(el); }
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

const W = () => wavePanel.clientWidth;
const H = () => wavePanel.clientHeight;

/* 파형 영역 = 눈금자 아래 ~ 네비게이터 위 */
const waveH  = () => Math.max(24, H() - WAVE_TOP - OVERVIEW_H);
const ovTop  = () => H() - OVERVIEW_H;
const panelX = (e) => e.clientX - wavePanel.getBoundingClientRect().left - wavePanel.clientLeft;

/* 보이는 범위 ↔ 화면 좌표 */
const viewSpan = () => (state.view.end - state.view.start) || state.duration || 1;
const timeToX  = (t) => ((t - state.view.start) / viewSpan()) * W();
const xToTime  = (x) => clamp(state.view.start + (x / W()) * viewSpan(), 0, state.duration);

/* 전체 길이 ↔ 네비게이터 좌표 */
const ovToX   = (t) => state.duration ? (t / state.duration) * W() : 0;
const ovToTime = (x) => state.duration ? clamp(x / W(), 0, 1) * state.duration : 0;

/* ============================================================
   확대 / 축소 / 패닝
   ============================================================ */
function clampView() {
  const d = state.duration;
  if (!d) return;
  const span = clamp(state.view.end - state.view.start, Math.min(MIN_VIEW_SEC, d), d);
  const s = clamp(state.view.start, 0, d - span);
  state.view.start = s;
  state.view.end   = s + span;
}

function refreshView() {
  clampView();
  drawWave();
  drawOverlay();
}

function fitView() {
  state.view.start = 0;
  state.view.end   = state.duration;
  refreshView();
}

/** 화면 x 좌표를 고정점으로 확대/축소. factor > 1 이면 축소 */
function zoomAt(x, factor) {
  if (!state.duration) return;
  const t   = xToTime(x);
  const rel = clamp((t - state.view.start) / viewSpan(), 0, 1);
  const span = clamp(viewSpan() * factor, Math.min(MIN_VIEW_SEC, state.duration), state.duration);
  state.view.start = t - rel * span;
  state.view.end   = state.view.start + span;
  refreshView();
}

/** 가운데(또는 재생헤드) 기준 확대/축소 — 버튼·단축키용 */
function zoomStep(factor) {
  const t = (audio.currentTime > state.view.start && audio.currentTime < state.view.end)
    ? audio.currentTime
    : (state.view.start + state.view.end) / 2;
  zoomAt(timeToX(t), factor);
}

function panByPixels(dx) {
  if (!state.duration) return;
  const dt = (dx / W()) * viewSpan();
  state.view.start += dt;
  state.view.end   += dt;
  refreshView();
}

/** 특정 시각을 화면 중앙에 두기 */
function centerOn(t) {
  const half = viewSpan() / 2;
  state.view.start = t - half;
  state.view.end   = t + half;
  refreshView();
}

/* 휠 = 확대/축소, Shift+휠(또는 가로 스크롤) = 패닝 */
wavePanel.addEventListener('wheel', (e) => {
  if (!state.duration) return;
  e.preventDefault();

  const horizontal = e.shiftKey || Math.abs(e.deltaX) > Math.abs(e.deltaY);
  if (horizontal) {
    panByPixels(e.shiftKey ? e.deltaY : e.deltaX);
    return;
  }
  // 트랙패드 핀치는 ctrlKey가 붙어서 들어온다 → 조금 더 민감하게
  const factor = clamp(Math.pow(1.0025, e.deltaY * (e.ctrlKey ? 2.5 : 1)), 0.2, 5);
  zoomAt(panelX(e), factor);
}, { passive: false });

/* 휠버튼(가운데 클릭) 자동 스크롤 방지 */
wavePanel.addEventListener('mousedown', (e) => { if (e.button === 1) e.preventDefault(); });
wavePanel.addEventListener('auxclick',  (e) => { if (e.button === 1) e.preventDefault(); });

/* ============================================================
   파일 로드 & 파형 분석
   ============================================================ */
async function loadFile(file, opts = {}) {
  if (!file) return null;
  if ((recordingHasChanges() || recordingTake) && !confirm('저장하지 않은 기타 녹음이 있습니다. 다른 음원을 열까요?')) return null;
  stopPracticePlayback();
  void flushPracticeTime();
  beginPracticeTime(opts.data);
  resetRecordingTrack();
  practiceName.disabled = true;
  markerDialog.close();
  markerDrag = null;
  markerMidiTime = null;
  markerTrack.hidden = addMarkerButton.disabled = true;
  state.markers = [];
  renderMarkers();
  setTranspose(0);
  toast('디코딩 중…');

  if (state.objectUrl) URL.revokeObjectURL(state.objectUrl);
  state.objectUrl = URL.createObjectURL(file);
  const source = state.objectUrl;
  audio.src = state.objectUrl;
  state.midiCues = null;

  state.fileName  = file.name;
  state.fileSize  = file.size;
  state.fileBlob  = file;
  state.projectId = opts.projectId || null;
  state.fileKey   = `looppartner:${file.name}:${file.size}`;
  practiceName.value = file.name.replace(/\.[^.]+$/, '').slice(0, 200);

  try {
    const buf = await file.arrayBuffer();
    const ac  = new (window.AudioContext || window.webkitAudioContext)();
    const ab  = await ac.decodeAudioData(buf);
    ac.close();

    if (state.objectUrl !== source) return null;
    state.duration = ab.duration;
    state.peaks    = computePeaks(ab, Math.min(PEAK_BUCKETS, ab.length));
  } catch (e) {
    if (state.objectUrl !== source) return null;
    console.error(e);
    toast('파형 분석 실패 — 재생만 가능합니다');
    state.peaks = null;
    if (audio.readyState < 1) await new Promise((res) => audio.addEventListener('loadedmetadata', res, { once: true }));
    if (state.objectUrl !== source) return null;
    state.duration = audio.duration || 0;
  }

  $('dropHint').classList.add('hidden');
  $('tTot').textContent = fmt(state.duration);

  // 루프 복원: ① 넘겨받은 데이터 ② 라이브러리의 같은 파일 ③ 브라우저 자동 저장
  state.loopSets = [createLoopSet(0)];
  state.activeLoopSet = 0;
  state.active = 0;
  applyVolumeData(null);   // 저장된 볼륨이 없는 곡은 기본값에서 시작

  const project = opts.data
    ? (opts.dir === state.libDir ? opts.data : null)
    : await findInLibrary(file.name, file.size);
  if (state.objectUrl !== source) return null;
  if (project) {
    state.projectId = project.id;
    practiceTime.id = project.id;
    practiceTime.dir = state.libDir;
    practiceTime.baseMs = project.practiceMs || 0;
    applyLoopData(project);
    if (project.name) practiceName.value = project.name;
    if (!opts.data) toast(`라이브러리에서 "${project.name}" 연습을 불러왔습니다`);
  } else {
    const saved = localStorage.getItem(state.fileKey);
    if (saved) {
      try {
        const data = JSON.parse(saved);
        applyLoopData(data);
        if (data.name) practiceName.value = data.name;
        toast('저장된 루프를 복원했습니다');
      }
      catch { /* 무시 */ }
    }
  }

  const recordingRestored = await loadRecordingTrack(project, source);
  if (state.objectUrl !== source) return null;
  applyRate();
  renderLoopSets();
  renderSlots();
  fitView();
  practiceName.disabled = false;
  markerTrack.hidden = addMarkerButton.disabled = !state.duration;
  updateTransposeControls();
  updateRecordingUI();
  savedPracticeName = practiceName.value;
  markDirty(false);
  return recordingRestored;
}

function computePeaks(buffer, buckets) {
  const ch   = buffer.numberOfChannels;
  const data = [];
  for (let c = 0; c < ch; c++) data.push(buffer.getChannelData(c));

  const len  = buffer.length;
  const step = len / buckets;
  const out  = new Float32Array(buckets * 2);

  for (let i = 0; i < buckets; i++) {
    const s = Math.floor(i * step);
    const e = Math.min(len, Math.floor((i + 1) * step));
    let min = 1, max = -1;
    for (let c = 0; c < ch; c++) {
      const d = data[c];
      // 긴 파일에서도 빠르도록 버킷당 최대 512 샘플만 훑는다
      const stride = Math.max(1, Math.floor((e - s) / 512));
      for (let j = s; j < e; j += stride) {
        const v = d[j];
        if (v < min) min = v;
        if (v > max) max = v;
      }
    }
    out[i * 2]     = min === 1 ? 0 : min;
    out[i * 2 + 1] = max === -1 ? 0 : max;
  }
  return out;
}

/* ============================================================
   파형 그리기
   ============================================================ */
function sizeCanvas(cv) {
  const dpr = window.devicePixelRatio || 1;
  const w = W(), h = H();
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
    cv.width  = Math.round(w * dpr);
    cv.height = Math.round(h * dpr);
  }
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  return ctx;
}

function drawWave() {
  window.drawRecordingWave?.();
  positionMarkers();
  const ctx = sizeCanvas(waveCanvas);
  const w = W();
  if (!state.duration) return;

  const top = WAVE_TOP;
  const bh  = waveH();
  const mid = top + bh / 2;

  drawRuler(ctx, w);

  // 파형 — 보이는 범위만 그린다
  if (state.peaks) {
    const n    = state.peaks.length / 2;
    const span = viewSpan();
    ctx.fillStyle = '#8d8d8d';
    for (let x = 0; x < w; x++) {
      const t0 = state.view.start + (x / w) * span;
      const t1 = state.view.start + ((x + 1) / w) * span;
      let b0 = Math.floor((t0 / state.duration) * n);
      let b1 = Math.max(b0 + 1, Math.ceil((t1 / state.duration) * n));
      if (b1 <= 0 || b0 >= n) continue;
      b0 = Math.max(0, b0); b1 = Math.min(n, b1);

      let min = 1, max = -1;
      for (let b = b0; b < b1; b++) {
        const lo = state.peaks[b * 2], hi = state.peaks[b * 2 + 1];
        if (lo < min) min = lo;
        if (hi > max) max = hi;
      }
      if (max < min) { min = 0; max = 0; }
      const y1 = mid - max * (bh / 2) * 0.95;
      const y2 = mid - min * (bh / 2) * 0.95;
      ctx.fillRect(x, y1, 1, Math.max(1, y2 - y1));
    }
  } else {
    ctx.fillStyle = '#3a3a3a';
    ctx.fillRect(0, mid - 1, w, 2);
  }

  // 루프 구간들
  state.loops.forEach((lp, i) => {
    if (!lp) return;
    drawLoopRegion(ctx, i, lp, i === state.active, top, bh);
  });

  drawOverview(ctx, w);
}

function drawRuler(ctx, w) {
  const steps = [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
  const span  = viewSpan();
  const step  = steps.find((s) => span / s <= 12) || 600;

  ctx.fillStyle = '#1a1a1a';
  ctx.fillRect(0, 0, w, RULER_H);
  ctx.strokeStyle = '#2e2e2e';
  ctx.beginPath(); ctx.moveTo(0, RULER_H + .5); ctx.lineTo(w, RULER_H + .5); ctx.stroke();

  ctx.font = '10px ui-monospace, Menlo, monospace';
  ctx.fillStyle = '#6f6f6f';
  ctx.textBaseline = 'middle';

  const first = Math.ceil(state.view.start / step) * step;
  for (let t = first; t <= state.view.end + 1e-6; t += step) {
    const x = timeToX(t);
    ctx.fillRect(x, RULER_H - 6, 1, 6);
    const m = Math.floor(t / 60), s = Math.floor(t % 60);
    const label = step < 1
      ? `${m}:${String(s).padStart(2, '0')}.${String(Math.round((t % 1) * 100) % 100).padStart(2, '0')}`
      : `${m}:${String(s).padStart(2, '0')}`;
    ctx.fillText(label, x + 4, RULER_H / 2);
  }
}

/* 하단 네비게이터: 곡 전체 + 현재 보고 있는 창 */
function drawOverview(ctx, w) {
  const y = ovTop();

  ctx.fillStyle = '#151515';
  ctx.fillRect(0, y, w, OVERVIEW_H);
  ctx.strokeStyle = '#2e2e2e';
  ctx.beginPath(); ctx.moveTo(0, y + .5); ctx.lineTo(w, y + .5); ctx.stroke();

  // 축소된 전체 파형
  if (state.peaks) {
    const n = state.peaks.length / 2;
    const mid = y + OVERVIEW_H / 2;
    ctx.fillStyle = '#3f3f3f';
    for (let x = 0; x < w; x++) {
      const b0 = Math.floor((x / w) * n);
      const b1 = Math.max(b0 + 1, Math.floor(((x + 1) / w) * n));
      let max = 0;
      for (let b = b0; b < b1 && b < n; b++) {
        max = Math.max(max, Math.abs(state.peaks[b * 2]), Math.abs(state.peaks[b * 2 + 1]));
      }
      const hh = max * (OVERVIEW_H / 2 - 3);
      ctx.fillRect(x, mid - hh, 1, Math.max(1, hh * 2));
    }
  }

  // 루프 위치 표시
  state.loops.forEach((lp, i) => {
    if (!lp) return;
    ctx.fillStyle = hexA(COLORS[i], i === state.active ? 0.85 : 0.45);
    ctx.fillRect(ovToX(lp.start), y + 2, Math.max(2, ovToX(lp.end) - ovToX(lp.start)), OVERVIEW_H - 4);
  });

  // 현재 보이는 창
  const x1 = ovToX(state.view.start), x2 = ovToX(state.view.end);
  ctx.fillStyle = 'rgba(255,255,255,.10)';
  ctx.fillRect(x1, y + 1, Math.max(2, x2 - x1), OVERVIEW_H - 2);
  ctx.strokeStyle = 'rgba(255,255,255,.55)';
  ctx.lineWidth = 1;
  ctx.strokeRect(x1 + .5, y + 1.5, Math.max(2, x2 - x1) - 1, OVERVIEW_H - 3);
}

function drawLoopRegion(ctx, idx, lp, isActive, top, bh) {
  const c  = COLORS[idx];
  const x1 = timeToX(lp.start);
  const x2 = timeToX(lp.end);

  ctx.fillStyle = hexA(c, isActive ? 0.20 : 0.07);
  ctx.fillRect(x1, top, Math.max(1, x2 - x1), bh);

  ctx.fillStyle = c;
  ctx.globalAlpha = isActive ? 1 : 0.55;
  ctx.fillRect(x1, top, 2, bh);
  ctx.fillRect(x2 - 2, top, 2, bh);

  // 번호 깃발 — 구간 시작이 화면 밖이면 왼쪽 끝에 붙여 둔다
  const label = String(idx + 1 === 10 ? 0 : idx + 1);
  const fx = clamp(x1, 0, Math.max(0, W() - 15));
  if (x2 > 0 && x1 < W()) ctx.fillRect(fx, top, 15, 14);
  ctx.fillStyle = '#111';
  const flagX = fx;
  ctx.font = 'bold 10px -apple-system, sans-serif';
  ctx.textBaseline = 'middle';
  if (x2 > 0 && x1 < W()) ctx.fillText(label, flagX + 4, top + 7);
  ctx.globalAlpha = 1;
}

function hexA(hex, a) {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255},${(n >> 8) & 255},${n & 255},${a})`;
}

/* 오버레이: 재생 헤드 + 드래그 중인 구간 */
function drawOverlay() {
  const ctx = sizeCanvas(overlay);
  if (!state.duration) return;
  const bottom = ovTop();

  if (state.drag) {
    const a = Math.min(state.drag.start, state.drag.end);
    const b = Math.max(state.drag.start, state.drag.end);
    const c = COLORS[state.active];
    ctx.fillStyle = hexA(c, 0.28);
    ctx.fillRect(timeToX(a), WAVE_TOP, timeToX(b) - timeToX(a), bottom - WAVE_TOP);
    ctx.fillStyle = c;
    ctx.fillRect(timeToX(a), WAVE_TOP, 2, bottom - WAVE_TOP);
    ctx.fillRect(timeToX(b) - 2, WAVE_TOP, 2, bottom - WAVE_TOP);
  }

  const x = timeToX(audio.currentTime);
  if (x >= -2 && x <= W() + 2) {
    ctx.fillStyle = '#fff';
    ctx.fillRect(x - 1, 0, 2, bottom);
    ctx.beginPath();
    ctx.arc(x, WAVE_TOP + 6, 5, 0, Math.PI * 2);
    ctx.fill();
  }

  // 네비게이터 쪽 재생 위치
  ctx.fillStyle = 'rgba(255,255,255,.8)';
  ctx.fillRect(ovToX(audio.currentTime), bottom + 1, 1, OVERVIEW_H - 2);
}

/* ============================================================
   루프 슬롯 UI
   ============================================================ */
function renderLoopSets() {
  const add = $('btnAddLoopSet');
  const switcher = add.parentElement;
  const canEdit = !!state.duration;
  const canReorder = canEdit && state.loopSets.length > 1;
  const tabs = state.loopSets.map((set, index) => {
    const item = document.createElement('div');
    item.className = 'loopset-item';
    item.innerHTML = `
      <button type="button" class="loopset-tab" aria-controls="slots"></button>
      <button type="button" class="rename" title="이름 변경">✎</button>
      <button type="button" class="clear" title="루프셋 삭제">✕</button>`;
    const [tab, rename, clear] = item.children;
    tab.setAttribute('aria-pressed', index === state.activeLoopSet);
    tab.disabled = !canEdit;
    if (canReorder) tab.classList.add('reorderable');
    rename.disabled = !canEdit;
    clear.disabled = !canEdit || state.loopSets.length === 1;
    if (state.loopSets.length === 1) clear.title = '루프셋은 하나 이상 필요합니다';
    const renderName = () => {
      tab.textContent = tab.title = set.name;
      rename.setAttribute('aria-label', `${set.name} 이름 변경`);
      clear.setAttribute('aria-label', `${set.name} 삭제`);
    };
    renderName();
    let drag;
    let wasDragged = false;
    tab.onclick = (event) => {
      if (wasDragged && event.detail > 0) return;
      if (index !== state.activeLoopSet) selectLoopSet(index).focus();
    };
    if (canReorder) {
      tab.onpointerdown = (event) => {
        if (event.button !== 0 || !event.isPrimary) return;
        wasDragged = false;
        drag = { pointerId: event.pointerId, startX: event.clientX, target: null };
        tab.setPointerCapture(event.pointerId);
      };
      const updateDropTarget = (event) => {
        if (drag.target) delete drag.target.dataset.dropEdge;
        drag.target = null;
        const bounds = switcher.getBoundingClientRect();
        if (event.clientX < bounds.left || event.clientX >= bounds.right ||
            event.clientY < bounds.top || event.clientY >= bounds.bottom) return;

        const before = tabs.findIndex((candidate) => {
          const rect = candidate.getBoundingClientRect();
          return event.clientX < rect.left + rect.width / 2;
        });
        const insertion = before === -1 ? tabs.length : before;
        drag.destination = insertion > index ? insertion - 1 : insertion;
        if (drag.destination === index) return;

        drag.target = before === -1 ? tabs.at(-1) : tabs[before];
        drag.target.dataset.dropEdge = before === -1 ? 'after' : 'before';
      };
      tab.onpointermove = (event) => {
        if (drag?.pointerId !== event.pointerId) return;
        if (!wasDragged && Math.abs(event.clientX - drag.startX) < 6) return;
        wasDragged = true;
        item.classList.add('dragging');
        updateDropTarget(event);
      };
      const finishDrag = (event) => {
        if (drag?.pointerId !== event.pointerId) return;
        if (event.type === 'pointerup' && wasDragged) updateDropTarget(event);
        const destination = event.type === 'pointerup' && drag.target ? drag.destination : index;
        if (drag.target) delete drag.target.dataset.dropEdge;
        drag = null;
        item.classList.remove('dragging');
        if (destination === index) return;
        moveLoopSet(index, destination);
        switcher.children[destination].firstElementChild.focus({ preventScroll: true });
      };
      tab.onpointerup = finishDrag;
      tab.onpointercancel = finishDrag;
      tab.onlostpointercapture = finishDrag;
    }
    rename.onclick = () => editName(tab, set.name, 'LoopSet 이름', (name) => {
      if (!name) return;
      set.name = name;
      renderName();
      persist();
    });
    clear.onclick = () => deleteLoopSet(index);
    return item;
  });
  switcher.replaceChildren(...tabs, add);
  add.disabled = !canEdit;
  return tabs[state.activeLoopSet].firstElementChild;
}

function moveLoopSet(from, to) {
  const activeSet = state.loopSets[state.activeLoopSet];
  const [moved] = state.loopSets.splice(from, 1);
  state.loopSets.splice(to, 0, moved);
  state.activeLoopSet = state.loopSets.indexOf(activeSet);
  renderLoopSets();
  persist();
}

function selectLoopSet(index) {
  state.activeLoopSet = index;
  state.drag = null;
  const first = state.loops.findIndex(Boolean);
  if (first === -1) audio.pause();
  state.active = Math.max(0, first);
  const tab = renderLoopSets();
  renderSlots();
  selectSlot(state.active, true);
  persist();
  return tab;
}

$('btnAddLoopSet').onclick = () => {
  const index = state.loopSets.length;
  const names = new Set(state.loopSets.map((set) => set.name));
  let nameIndex = index;
  while (names.has(`LoopSet ${nameIndex + 1}`)) nameIndex++;
  state.loopSets.push(createLoopSet(nameIndex));
  selectLoopSet(index).focus();
  $('btnAddLoopSet').scrollIntoView({ block: 'nearest', inline: 'nearest' });
};

function deleteLoopSet(index) {
  if (state.loopSets.length === 1) return;
  const set = state.loopSets[index];
  const message = `"${set.name}" 루프셋을 삭제할까요?`;
  const detail = set.loops.some(Boolean) ? '\n이 루프셋에 들어 있는 루프도 함께 삭제됩니다.' : '';
  if (!confirm(message + detail)) return;

  state.loopSets.splice(index, 1);
  if (index === state.activeLoopSet) {
    selectLoopSet(Math.min(index, state.loopSets.length - 1)).focus();
    return;
  }
  if (index < state.activeLoopSet) state.activeLoopSet--;
  renderLoopSets().focus();
  persist();
}
let draggedSlot = null;

function renderSlots() {
  draggedSlot = null;
  slotsEl.innerHTML = '';
  state.loops.forEach((lp, i) => {
    const el = document.createElement('div');
    el.className = 'slot' + (lp ? ' filled' : '') + (i === state.active ? ' active' : '');
    el.style.setProperty('--c', COLORS[i]);
    el.title = lp
      ? `${lp.name}  ${fmt(lp.start)} → ${fmt(lp.end)}  (드래그: 순서 변경 · 더블클릭: 이름 변경)`
      : `Loop ${i + 1} — 비어 있음. 선택 후 파형을 드래그하세요`;

    el.innerHTML =
      `<kbd class="slot-key">${(i + 1) % 10}</kbd>` +
      `<span class="dot"></span><span class="label">${escapeHtml(lp ? lp.name : `Loop ${i + 1}`)}</span>` +
      (lp ? `<button type="button" class="rename" aria-label="루프 ${i + 1} 이름 변경" title="이름 변경">✎</button>
             <button type="button" class="clear" aria-label="루프 ${i + 1} 삭제" title="이 루프 지우기">✕</button>` : '');

    el.addEventListener('click', (e) => {
      if (e.target.classList.contains('clear')) { clearLoop(i); return; }
      if (e.target.classList.contains('rename')) { renameSlot(i, el); return; }
      if (e.target.matches('input')) return;
      selectSlot(i, true);
    });
    el.addEventListener('dblclick', (e) => {
      if (!e.target.closest('button, input')) renameSlot(i, el);
    });
    el.draggable = Boolean(lp);
    el.addEventListener('dragstart', (e) => {
      if (!lp || e.target !== el || el.querySelector('.edit')) {
        e.preventDefault();
        return;
      }
      draggedSlot = i;
      e.dataTransfer.effectAllowed = 'move';
      e.dataTransfer.setData('text/plain', lp.name);
      el.classList.add('dragging');
    });
    el.addEventListener('dragover', (e) => {
      if (draggedSlot === null || draggedSlot === i) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = 'move';
      el.classList.add('drop-target');
    });
    el.addEventListener('dragleave', (e) => {
      if (!el.contains(e.relatedTarget)) el.classList.remove('drop-target');
    });
    el.addEventListener('drop', (e) => {
      if (draggedSlot === null || draggedSlot === i) return;
      e.preventDefault();
      moveLoop(draggedSlot, i);
    });
    el.addEventListener('dragend', () => {
      draggedSlot = null;
      el.classList.remove('dragging');
      slotsEl.querySelector('.drop-target')?.classList.remove('drop-target');
    });
    slotsEl.appendChild(el);
  });

  const n = state.loops.filter(Boolean).length;
  $('loopCount').textContent = `${n} / ${SLOT_COUNT}`;
}

function moveLoop(from, to) {
  const active = state.active;
  const [loop] = state.loops.splice(from, 1);
  state.loops.splice(to, 0, loop);
  if (active === from) state.active = to;
  else if (from < active && active <= to) state.active--;
  else if (to <= active && active < from) state.active++;
  persist();
  renderSlots();
  drawWave();
}

function escapeHtml(s) {
  return String(s).replace(/[&<>"']/g, (m) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[m]
  ));
}

function renameSlot(i, el) {
  const lp = state.loops[i];
  const label = el.querySelector('.label');
  if (!lp || !label) return;
  editName(label, lp.name, `루프 ${i + 1} 이름`, (name) => {
    lp.name = name || `Loop ${i + 1}`;
    persist();
    label.textContent = lp.name;
    el.title = `${lp.name}  ${fmt(lp.start)} → ${fmt(lp.end)}  (드래그: 순서 변경 · 더블클릭: 이름 변경)`;
  });
}

function editName(target, name, label, commit) {
  if (target.hidden) return;
  const input = document.createElement('input');
  input.className = 'edit';
  input.setAttribute('aria-label', label);
  input.value = name;
  target.hidden = true;
  target.after(input);
  const finish = (save) => {
    if (!input.isConnected) return;
    const value = save ? input.value.trim() : name;
    input.remove();
    target.hidden = false;
    if (value !== name) commit(value);
  };
  input.addEventListener('blur', () => finish(true), { once: true });
  input.focus();
  input.select();
  input.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Enter') finish(true);
    if (e.key === 'Escape') finish(false);
    e.stopPropagation();
  });
}

function selectSlot(i, seek) {
  state.active = i;
  const lp = state.loops[i];
  if (lp && seek) {
    audio.currentTime = lp.start;
    setLoopEnabled(true);
    revealLoop(lp);
  }
  [...slotsEl.children].forEach((el, index) => el.classList.toggle('active', index === i));
  drawWave();
}

/** 선택한 루프가 화면 밖이면 보이게 맞춘다 */
function revealLoop(lp) {
  if (!lp || !state.duration) return;
  const len = lp.end - lp.start;
  if (len > viewSpan()) {
    state.view.start = lp.start - len * 0.05;
    state.view.end   = lp.end   + len * 0.05;
    refreshView();
  } else if (lp.start < state.view.start || lp.end > state.view.end) {
    centerOn((lp.start + lp.end) / 2);
  }
}

function clearLoop(i) {
  state.loops[i] = null;
  persist();
  renderSlots();
  drawWave();
  toast(`Loop ${i + 1} 삭제`);
}

function setLoop(i, start, end) {
  if (Math.abs(end - start) < MIN_LOOP_SEC) return;
  const prev = state.loops[i];
  state.loops[i] = {
    start: Math.min(start, end),
    end: Math.max(start, end),
    name: prev ? prev.name : `Loop ${i + 1}`,
  };
  persist();
  renderSlots();
  drawWave();
  return state.loops[i];
}

function setLoopEnabled(on) {
  state.loopEnabled = on;
  $('btnLoop').classList.toggle('active', on);
  window.drawRecordingWave?.();
}

function jumpLoop(dir) {
  const filled = state.loops.map((l, i) => (l ? i : -1)).filter((i) => i >= 0);
  if (!filled.length) return;
  const pos = filled.indexOf(state.active);
  const next = pos === -1
    ? filled[0]
    : filled[(pos + dir + filled.length) % filled.length];
  selectSlot(next, true);
}

/* ── 음원 마커 ── */
const markerDialog = $('markerDialog');
const markerName = $('markerName');
let markerDraft = null;
let markerDrag = null;
let markerMidiTime = null;
let markerMidiIncludeStart = true;

function resetMarkerMidiPosition(time) {
  markerMidiTime = time;
  markerMidiIncludeStart = true;
}

function advanceMarkerMidi(time) {
  if (audio.seeking || !Number.isFinite(time)) return;
  if (markerMidiTime === null) resetMarkerMidiPosition(time);
  if (time < markerMidiTime) return;
  if (markerMidiIncludeStart || time > markerMidiTime) {
    const passed = state.markers.filter((marker) => marker.midiPad && marker.time <= time &&
      (marker.time > markerMidiTime || (markerMidiIncludeStart && marker.time === markerMidiTime)));
    passed.sort((a, b) => a.time - b.time);
    for (const marker of passed) window.loopPartnerMidiPads?.trigger(marker.midiPad.id);
  }
  markerMidiTime = time;
  markerMidiIncludeStart = false;
}

function openMarkerEditor(time, marker = null) {
  if (addMarkerButton.disabled) return;
  markerDraft = { time, marker, unlinkMidi: false };
  $('markerTitle').textContent = marker ? '마커 이름 변경' : '마커 추가';
  $('markerDelete').hidden = !marker;
  $('markerMidiClear').hidden = !marker?.midiPad;
  markerName.setCustomValidity('');
  markerName.value = marker?.name ?? '마커 ' + (state.markers.length + 1);
  markerDialog.showModal();
  markerName.select();
}

addMarkerButton.onclick = () => {
  addMarkerButton.blur();
  const time = audio.currentTime;
  if (time < state.view.start || time > state.view.end) centerOn(time);
  openMarkerEditor(time);
};
$('markerLane').ondblclick = (e) => openMarkerEditor(xToTime(panelX(e)));
$('markerCancel').onclick = () => markerDialog.close();
markerName.oninput = () => markerName.setCustomValidity('');
$('markerForm').onsubmit = (e) => {
  e.preventDefault();
  const name = markerName.value.trim();
  if (!name) {
    markerName.setCustomValidity('마커 이름을 입력해 주세요.');
    markerName.reportValidity();
    return;
  }
  const { time, marker, unlinkMidi } = markerDraft;
  if (marker) {
    marker.name = name;
    if (unlinkMidi) delete marker.midiPad;
  } else state.markers.push({ time, name });
  markerDialog.close();
  renderMarkers();
  persist();
};
$('markerDelete').onclick = () => {
  state.markers = state.markers.filter((marker) => marker !== markerDraft.marker);
  markerDialog.close();
  renderMarkers();
  persist();
};
$('markerMidiClear').onclick = () => {
  markerDraft.unlinkMidi = true;
  $('markerMidiClear').hidden = true;
  markerName.focus();
};
document.addEventListener('dragend', () => {
  markerLabels.querySelector('.midi-drop-hover')?.classList.remove('midi-drop-hover');
  midiDropPreview.hidden = true;
});

/* MIDI 패드를 트랙에 놓으면 그 위치에 마커를 만들고 패드를 연결한다.
   (기존 마커 깃발 위에 놓으면 깃발의 drop 처리기가 먼저 받아 그 마커에 연결한다) */
const midiDropPreview = $('midiDropPreview');
function midiDropTime(e) {
  return xToTime(clamp(panelX(e), 0, W()));
}
wavePanel.addEventListener('dragover', (e) => {
  if (addMarkerButton.disabled || !window.loopPartnerMidiPads?.draggedPad()) return;
  e.preventDefault();
  e.dataTransfer.dropEffect = 'link';
  midiDropPreview.hidden = false;
  midiDropPreview.style.left = timeToX(midiDropTime(e)) + 'px';
});
wavePanel.addEventListener('dragleave', (e) => {
  if (!wavePanel.contains(e.relatedTarget)) midiDropPreview.hidden = true;
});
wavePanel.addEventListener('drop', (e) => {
  midiDropPreview.hidden = true;
  if (addMarkerButton.disabled) return;
  const midiPad = window.loopPartnerMidiPads?.draggedPad();
  if (!midiPad) return;
  e.preventDefault();
  const name = `M - ${midiPad.name}`;
  state.markers.push({ time: midiDropTime(e), name, midiPad });
  renderMarkers();
  persist();
  toast(`${name} 마커를 추가했습니다`);
});

function positionMarkers() {
  const width = W();
  state.markers.forEach((marker, index) => {
    const el = markerLabels.children[index];
    const time = markerDrag?.marker === marker ? markerDrag.time : marker.time;
    const x = timeToX(time);
    el.hidden = x < 0 || x > width;
    el.style.left = Math.min(x, width - 1) + 'px';
    el.classList.toggle('flip', x > width - (marker.midiPad ? 230 : 145) && x > width / 2);
    el.classList.toggle('dragging', markerDrag?.marker === marker && markerDrag.moved);
  });
}

function describeMarker(flag, marker) {
  let name = marker.name;
  if (marker.midiPad) {
    const padName = window.loopPartnerMidiPads?.name(marker.midiPad.id);
    if (!padName) name += ` · ${marker.midiPad.name} (연결 없음)`;
    // 마커 이름에 패드 이름이 이미 들어 있으면 (예: "M - Scene01") 다시 붙이지 않는다
    else if (name !== padName && name !== `M - ${padName}`) name += ` · ${padName}`;
  }
  if (flag.firstElementChild.textContent !== name) flag.firstElementChild.textContent = name;
  flag.title = `${name} · ${fmt(marker.time)} (더블클릭하여 이름 변경)`;
  flag.classList.toggle('midi-bound', Boolean(marker.midiPad));
}

function refreshMarkerMidiLabels() {
  state.markers.forEach((marker, index) => describeMarker(markerLabels.children[index].firstElementChild, marker));
  positionMarkers();
}

function renderMarkers() {
  markerLabels.replaceChildren(...state.markers.map((marker) => {
    const el = document.createElement('div');
    el.className = 'track-marker';
    const flag = document.createElement('span');
    flag.className = 'marker-flag';
    flag.append(document.createElement('span'));
    describeMarker(flag, marker);
    el.append(flag);
    flag.ondblclick = () => openMarkerEditor(marker.time, marker);
    flag.ondragover = (e) => {
      if (!window.loopPartnerMidiPads?.draggedPad()) return;
      e.preventDefault();
      e.stopPropagation();
      e.dataTransfer.dropEffect = 'link';
      flag.classList.add('midi-drop-hover');
    };
    flag.ondragleave = (e) => {
      if (!flag.contains(e.relatedTarget)) flag.classList.remove('midi-drop-hover');
    };
    flag.ondrop = (e) => {
      flag.classList.remove('midi-drop-hover');
      const midiPad = window.loopPartnerMidiPads?.draggedPad();
      if (!midiPad) return;
      e.preventDefault();
      e.stopPropagation();
      marker.midiPad = midiPad;
      describeMarker(flag, marker);
      positionMarkers();
      persist();
    };

    flag.onpointerdown = (e) => {
      if (e.button !== 0 || e.altKey || markerDrag) return;
      flag.setPointerCapture(e.pointerId);
      markerDrag = { marker, pointerId: e.pointerId, x: panelX(e), time: marker.time, moved: false };
    };
    flag.onpointermove = (e) => {
      if (markerDrag?.pointerId !== e.pointerId) return;
      const dx = panelX(e) - markerDrag.x;
      if (!markerDrag.moved && Math.abs(dx) < 4) return;
      markerDrag.moved = true;
      markerDrag.time = xToTime(clamp(timeToX(marker.time) + dx, 0, W()));
      positionMarkers();
    };
    const finishDrag = (e) => {
      if (markerDrag?.pointerId !== e.pointerId) return;
      const time = markerDrag.time;
      markerDrag = null;
      if (e.type === 'pointerup' && time !== marker.time) {
        marker.time = time;
        describeMarker(flag, marker);
        persist();
      }
      positionMarkers();
    };
    flag.onpointerup = flag.onlostpointercapture = finishDrag;
    return el;
  }));
  positionMarkers();
}

/* ============================================================
   파형 드래그 인터랙션
   ============================================================ */
let pointerDownX = null;

wavePanel.addEventListener('pointerdown', (e) => {
  if (!state.duration) return;
  if (e.button !== 0 && e.button !== 1) return;
  if (markerTrack.contains(e.target) && e.button !== 1 && !e.altKey) return;
  try { wavePanel.setPointerCapture(e.pointerId); } catch { /* 캡처 실패해도 진행 */ }
  const x = panelX(e);
  pointerDownX = x;

  // 휠버튼(또는 Alt+드래그) → 패닝
  if (e.button === 1 || e.altKey) {
    e.preventDefault();
    state.pan = { x: e.clientX, viewStart: state.view.start };
    wavePanel.style.cursor = 'grabbing';
    return;
  }

  // 하단 네비게이터 → 보는 위치 이동
  if (e.offsetY >= ovTop()) {
    state.pan = { ov: true };
    centerOn(ovToTime(x));
    return;
  }

  const lp = state.loops[state.active];
  if (lp) {
    if (Math.abs(x - timeToX(lp.start)) <= EDGE_GRAB_PX) {
      state.drag = { mode: 'edge', start: lp.end, end: lp.start };
      return;
    }
    if (Math.abs(x - timeToX(lp.end)) <= EDGE_GRAB_PX) {
      state.drag = { mode: 'edge', start: lp.start, end: lp.end };
      return;
    }
  }
  state.drag = { mode: 'new', start: xToTime(x), end: xToTime(x) };
});

wavePanel.addEventListener('pointermove', (e) => {
  if (!state.duration) return;

  if (state.pan) {
    if (state.pan.ov) {
      centerOn(ovToTime(e.offsetX));
    } else {
      const span = viewSpan();
      const dt = ((e.clientX - state.pan.x) / W()) * span;
      state.view.start = state.pan.viewStart - dt;
      state.view.end   = state.view.start + span;
      refreshView();
    }
    return;
  }

  // 가장자리 위에서는 커서 변경
  const lp = state.loops[state.active];
  if (!state.drag) {
    const overNav = e.offsetY >= ovTop();
    const near = !overNav && lp &&
      (Math.abs(e.offsetX - timeToX(lp.start)) <= EDGE_GRAB_PX ||
       Math.abs(e.offsetX - timeToX(lp.end))   <= EDGE_GRAB_PX);
    wavePanel.style.cursor = overNav ? 'grab' : (near ? 'ew-resize' : 'crosshair');
    return;
  }
  state.drag.end = xToTime(e.offsetX);
  drawOverlay();
});

wavePanel.addEventListener('pointerup', (e) => {
  if (state.pan) { state.pan = null; wavePanel.style.cursor = 'crosshair'; return; }
  if (!state.drag) return;
  const moved = Math.abs(e.offsetX - pointerDownX);
  const d = state.drag;
  state.drag = null;

  if (moved < 4 && d.mode === 'new') {
    audio.currentTime = xToTime(e.offsetX);   // 단순 클릭 = 탐색
  } else if (moved >= 4) {
    const editingDuringPlayback = !audio.paused && Boolean(state.loops[state.active]);
    const loop = setLoop(state.active, d.start, d.end);
    if (loop) {
      if (!editingDuringPlayback || audio.currentTime < loop.start || audio.currentTime >= loop.end) {
        audio.currentTime = loop.start;
      }
      setLoopEnabled(true);
    }
  }
  drawOverlay();
});

wavePanel.addEventListener('pointercancel', () => {
  state.drag = null; state.pan = null;
  wavePanel.style.cursor = 'crosshair';
  drawOverlay();
});

/* ── 드래그 앤 드롭으로 파일 열기 ── */
['dragenter', 'dragover'].forEach((ev) =>
  wavePanel.addEventListener(ev, (e) => {
    if (!e.dataTransfer.types.includes('Files')) return;
    e.preventDefault();
    wavePanel.classList.add('dragover');
  }));
['dragleave', 'drop'].forEach((ev) =>
  wavePanel.addEventListener(ev, () => wavePanel.classList.remove('dragover')));
wavePanel.addEventListener('drop', (e) => {
  e.preventDefault();
  const f = e.dataTransfer.files[0];
  if (!f) return;
  if (f.name.endsWith('.json')) importLoopFile(f);
  else loadFile(f);
});

/* ============================================================
   트랜스포트
   ============================================================ */
function togglePlay(restartLoop = false) {
  if (!audio.src) return;
  if (audio.paused) {
    resumeTransposeContext();
    const lp = state.loops[state.active];
    if (state.loopEnabled && lp &&
        (restartLoop || audio.currentTime < lp.start || audio.currentTime >= lp.end - 0.01)) {
      audio.currentTime = lp.start;
    }
    audio.play();
  } else {
    stopRecording();
    audio.pause();
  }
}

let rate = 100;   // 재생 속도(%)

function applyRate() {
  const r = clamp(rate, 25, 200);
  audio.playbackRate = r / 100;
  const keep = true; // 피치 락 항상 켜짐
  audio.preservesPitch = keep;
  audio.mozPreservesPitch = keep;
  audio.webkitPreservesPitch = keep;
  metroUpdateEff();
}

const transposeDown = $('btnTransposeDown');
const transposeUp = $('btnTransposeUp');
const transposeLimit = 12;
let transposeSemitones = 0;
let transposeContext;
let transposeGraph;
let transposeUnavailable = false;

function updateTransposeControls() {
  const disabled = practiceName.disabled || transposeUnavailable;
  transposeDown.disabled = disabled || transposeSemitones <= -transposeLimit;
  transposeUp.disabled = disabled || transposeSemitones >= transposeLimit;
  const value = transposeSemitones > 0 ? `+${transposeSemitones}` : transposeSemitones;
  $('transposeValue').value = String(value);
}

/* 음원은 항상 Web Audio 경로(source → [조옮김] → mediaOut → 출력)를 거친다.
   mediaOut 에서 믹서 L/R 레벨미터를 뽑는다. */
let mediaOut = null;
let mediaMeter = null;

function createStereoMeter(ctx) {
  const input = ctx.createGain();          // 모노 입력도 L/R 양쪽으로 펼친다
  input.channelCount = 2;
  input.channelCountMode = 'explicit';
  input.channelInterpretation = 'speakers';
  const split = ctx.createChannelSplitter(2);
  const l = ctx.createAnalyser();
  const r = ctx.createAnalyser();
  l.fftSize = r.fftSize = 1024;
  input.connect(split);
  split.connect(l, 0);
  split.connect(r, 1);
  return { input, l, r };
}

// createMediaElementSource 는 요소당 한 번만 가능하므로 따로 보관한다.
let mediaSource = null;
let mediaGraphFailed = false;

function ensureMediaGraph() {
  if (transposeGraph?.source) return true;
  if (mediaGraphFailed) return false;
  try {
    transposeContext ||= new AudioContext();
    mediaSource ||= transposeContext.createMediaElementSource(audio);
    mediaOut = transposeContext.createGain();
    mediaOut.connect(transposeContext.destination);
    mediaMeter = createStereoMeter(transposeContext);
    mediaOut.connect(mediaMeter.input);
    mediaSource.connect(mediaOut);
    transposeGraph = { source: mediaSource, processor: null, shifted: false };
    return true;
  } catch (error) {
    console.warn('Media graph initialization failed', error);
    // 요소가 이미 AudioContext 에 잡혔다면 최소한 소리는 나도록 출력에 직접 연결한다.
    mediaGraphFailed = true;
    mediaOut = mediaMeter = null;
    if (mediaSource) {
      try {
        mediaSource.disconnect();
        mediaSource.connect(transposeContext.destination);
      } catch (fallbackError) {
        console.warn('Media fallback connection failed', fallbackError);
      }
    }
    return false;
  }
}

function resumeTransposeContext() {
  ensureMediaGraph();
  if (transposeContext && transposeContext.state !== 'running') {
    transposeContext.resume().catch(console.warn);
  }
}

function updateTransposeRoute() {
  if (!transposeGraph?.processor) return;
  const { source, processor } = transposeGraph;
  const semitones = transposeSemitones;
  if (semitones) processor.schedule({ semitones });
  if (transposeGraph.shifted === Boolean(semitones)) return;

  // The media element remains the clock for loops, seeks, speed and recording.
  source.disconnect();
  if (semitones) {
    processor.connect(mediaOut);
    source.connect(processor);
  } else {
    processor.disconnect();
    source.connect(mediaOut);
  }
  transposeGraph.shifted = Boolean(semitones);
}

let transposeLoading = false;

async function initTranspose() {
  if (transposeLoading || transposeGraph?.processor) return;
  transposeLoading = true;
  try {
    if (!ensureMediaGraph()) throw new Error('media graph unavailable');
    resumeTransposeContext();
    const processor = await SignalsmithStretch(transposeContext);
    await processor.configure({ blockMs: 40 });
    await processor.start({ semitones: transposeSemitones });
    transposeGraph.processor = processor;
    updateTransposeRoute();
  } catch (error) {
    console.warn('Transpose initialization failed', error);
    transposeUnavailable = true;
    setTranspose(0);
    toast('이 환경에서는 조옮김을 사용할 수 없습니다');
  } finally {
    transposeLoading = false;
  }
}

function setTranspose(value) {
  transposeSemitones = !transposeUnavailable && Number.isInteger(value)
    ? clamp(value, -transposeLimit, transposeLimit)
    : 0;
  updateTransposeControls();
  if (transposeSemitones && !transposeGraph?.processor) initTranspose();
  updateTransposeRoute();
}

function nudgeTranspose(step) {
  setTranspose(transposeSemitones + step);
  persist();
}

transposeDown.onclick = () => nudgeTranspose(-1);
transposeUp.onclick = () => nudgeTranspose(1);

fileInput.onchange     = (e) => e.target.files[0] && loadFile(e.target.files[0]);
$('btnPlay').onclick   = () => togglePlay();
$('btnStop').onclick   = () => { stopRecording(); audio.pause(); audio.currentTime = state.loops[state.active]?.start ?? 0; };
$('btnPrev').onclick   = () => jumpLoop(-1);
$('btnNext').onclick   = () => jumpLoop(1);
$('btnLoop').onclick   = () => setLoopEnabled(!state.loopEnabled);

$('btnIn').onclick = () => {
  const lp = state.loops[state.active];
  const end = lp ? lp.end : Math.min(state.duration, audio.currentTime + 4);
  setLoop(state.active, audio.currentTime, end);
};
$('btnOut').onclick = () => {
  const lp = state.loops[state.active];
  const start = lp ? lp.start : Math.max(0, audio.currentTime - 4);
  setLoop(state.active, start, audio.currentTime);
};



document.querySelectorAll('.btn.step[data-rate]').forEach((b) => {
  b.onclick = () => nudgeRate(+b.dataset.rate);
});
$('rateVal').onclick = () => setRate(100);

$('volRange').oninput = (e) => {
  $('volVal').value = `${e.target.value}%`;
  applyRecordingMix();
};
audio.volume = faderGain(80);

/* 라이브러리별 볼륨: 페이더를 놓을 때 저장 */
const volumeFaders = { media: 'volRange', monitor: 'inVol', recording: 'recordingVolume' };
function volumeData() {
  return Object.fromEntries(Object.entries(volumeFaders).map(([k, id]) => [k, +$(id).value]));
}
function defaultVolume(key) {
  if (key === 'monitor') return typeof inpSavedVolume === 'function' ? inpSavedVolume() : 100;
  return key === 'media' ? 80 : 100;
}
/** 곡별 볼륨 적용. 저장된 값이 없으면 직전 곡 값이 남지 않도록 기본값으로 되돌린다. */
function applyVolumeData(volumes) {
  const saved = volumes && typeof volumes === 'object' ? volumes : {};
  for (const [k, id] of Object.entries(volumeFaders)) {
    const v = Number.isFinite(saved[k]) ? saved[k] : defaultVolume(k);
    const el = $(id);
    el.value = clamp(v, 0, +el.max);
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }
}
for (const id of Object.values(volumeFaders)) $(id).addEventListener('change', () => persist());

audio.addEventListener('play', () => {
  if (markerMidiTime === null) resetMarkerMidiPosition(audio.currentTime);
  resumeTransposeContext();
  $('btnPlay').textContent = '❚❚';
});
audio.addEventListener('pause', () => { $('btnPlay').textContent = '▶'; });
audio.addEventListener('seeking', () => resetMarkerMidiPosition(audio.currentTime));
audio.addEventListener('ended', () => advanceMarkerMidi(audio.currentTime));

/* ── 재생 루프 감시 ── */
function tick() {
  if (state.duration) {
    const lp = state.loops[state.active];
    const recording = window.updateRecordingTransport?.();
    const time = audio.currentTime;
    const wrapping = state.loopEnabled && lp && !audio.paused && time >= lp.end - (recording ? 0 : 0.015);
    if (!audio.paused) advanceMarkerMidi(wrapping ? lp.end : time);
    if (wrapping) {
      audio.currentTime = lp.start;
      resetMarkerMidiPosition(lp.start);
    }
    // 확대 상태에서 재생헤드가 화면을 벗어나면 따라간다
    if (!audio.paused && !state.pan && !state.drag && !markerDrag && !markerDialog.open &&
        (audio.currentTime < state.view.start || audio.currentTime > state.view.end)) {
      centerOn(audio.currentTime);
    }
    $('tCur').textContent = fmt(audio.currentTime);
    drawOverlay();
  }
  requestAnimationFrame(tick);
}
requestAnimationFrame(tick);

/* ============================================================
   루프 파일 저장 / 불러오기
   ============================================================ */
function loopData() {
  return {
    app: 'LoopPartner',
    version: 3,
    name: practiceName.value.trim() || state.fileName.replace(/\.[^.]+$/, '').slice(0, 200) || state.fileName.slice(0, 200),
    file: state.fileName,
    size: state.fileSize,
    duration: +state.duration.toFixed(3),
    rate,
    transpose: transposeSemitones,
    volumes: volumeData(),
    savedAt: new Date().toISOString(),
    ...(state.midiCues && { midiCues: state.midiCues }),
    activeLoopSet: state.activeLoopSet,
    markers: state.markers.map(({ time, name, midiPad }) => ({ time, name, ...(midiPad && { midiPad }) })),
    loopSets: state.loopSets.map((set) => ({
      name: set.name,
      loops: set.loops.map((lp, i) => (lp ? {
        slot: i + 1,
        name: lp.name,
        start: +lp.start.toFixed(3),
        end: +lp.end.toFixed(3),
      } : null)),
    })),
  };
}

function applyLoopData(data) {
  const sets = data?.loopSets ?? (Array.isArray(data?.loops) ? [{ loops: data.loops }] : null);
  if (!Array.isArray(sets) || !sets.length) throw new Error('형식 오류');

  state.loopSets = sets.map((saved, index) => {
    if (!Array.isArray(saved?.loops)) throw new Error('형식 오류');
    const set = createLoopSet(index);
    if (typeof saved.name === 'string' && saved.name.trim()) set.name = saved.name.trim();
    saved.loops.forEach((lp, i) => {
      if (!lp) return;
      const idx = lp.slot ? lp.slot - 1 : i;
      if (!Number.isInteger(idx) || idx < 0 || idx >= SLOT_COUNT) return;
      set.loops[idx] = {
        start: +lp.start || 0,
        end: +lp.end || 0,
        name: lp.name || `Loop ${idx + 1}`,
      };
    });
    return set;
  });
  state.midiCues = Array.isArray(data.midiCues) ? data.midiCues : null;
  const active = data.activeLoopSet;
  state.activeLoopSet = Number.isInteger(active) && active >= 0 && active < sets.length ? active : 0;
  state.active = Math.max(0, state.loops.findIndex(Boolean));
  markerDrag = null;
  state.markers = (Array.isArray(data.markers) ? data.markers : []).flatMap((marker) => {
    if (!Number.isFinite(marker?.time) || typeof marker.name !== 'string' || !marker.name.trim()) return [];
    const restored = { time: clamp(marker.time, 0, state.duration), name: marker.name.trim().slice(0, 200) };
    const { midiPad } = marker;
    if (typeof midiPad?.id === 'string' && /^[a-f0-9]{32}$/.test(midiPad.id) && typeof midiPad.name === 'string') {
      restored.midiPad = { id: midiPad.id, name: midiPad.name.slice(0, 40) };
    }
    return [restored];
  });
  renderMarkers();
  if (data.rate) {
    rate = clamp(+data.rate || 100, 25, 200);
    renderRate();
    applyRate();
  }
  setTranspose(data.transpose);
  applyVolumeData(data.volumes);
  renderLoopSets();
  renderSlots();
  drawWave();
}

const autoSaveTimers = new Map();
let savedPracticeName = '';

function persist() {
  if (!state.fileKey) return;
  const meta = loopData();
  try { localStorage.setItem(state.fileKey, JSON.stringify(meta)); } catch { /* 용량 초과 무시 */ }

  // 이미 라이브러리에 있는 프로젝트면 루프 변경을 자동으로 반영
  if (state.serverOk && state.projectId) {
    const id = state.projectId;
    delete meta.name;
    const body = JSON.stringify(meta);
    clearTimeout(autoSaveTimers.get(id));
    const timer = setTimeout(() => {
      apiCall('/' + encodeURIComponent(id), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body,
      }).then(() => finish(false), () => finish(true));
    }, 700);
    autoSaveTimers.set(id, timer);
    function finish(dirty) {
      if (autoSaveTimers.get(id) !== timer) return;
      autoSaveTimers.delete(id);
      if (state.projectId === id) markDirty(dirty || practiceName.value !== savedPracticeName);
    }
  } else {
    markDirty(true);
  }
}

/* ============================================================
   라이브러리 — library/<id>/ 에 음원 + 루프를 함께 저장
   (로컬 서버가 떠 있을 때만 동작. `node server.js`)
   ============================================================ */
const API = '/api/projects';

async function apiCall(path, opts = {}) {
  return libraryFetch(API + path, opts, !!path || !!opts.method);
}

async function libraryFetch(url, opts = {}, bindLibrary = true) {
  const headers = new Headers(opts.headers);
  if (bindLibrary && state.libDir) headers.set('X-LoopPartner-Library', encodeURIComponent(state.libDir));
  const res = await fetch(url, { ...opts, headers });
  if (!res.ok) {
    const body = await res.json().catch(() => null);
    throw new Error(body?.error || `HTTP ${res.status}`);
  }
  return res.headers.get('content-type')?.includes('json') ? res.json() : res;
}

function setLibraryDir(dir) {
  if (state.libDir && state.libDir !== dir) {
    for (const timer of autoSaveTimers.values()) clearTimeout(timer);
    autoSaveTimers.clear();
    detachLibraryProject();
  }
  state.libDir = dir;
  updateServerUI();
}

/** 서버 상태 확인 — 실패해도 버튼을 영구히 막지 않고, 누를 때마다 다시 확인한다 */
async function checkServer() {
  try {
    const info = await apiCall('');
    state.serverOk = true;
    setLibraryDir(info.dir || 'PracticeFiles');
  } catch {
    state.serverOk = false;
  }
  updateServerUI();
  return state.serverOk;
}

function updateServerUI() {
  const el = $('srvStatus');
  el.classList.toggle('off', !state.serverOk);
  el.hidden = state.serverOk;
  if (state.serverOk) {
    el.textContent = '● 저장 가능';
    el.title = '라이브러리에 저장할 수 있습니다';
  } else {
    el.textContent = '● 저장 불가 — 눌러서 다시 확인';
    el.title = '터미널에서 `node server.js` 를 실행한 뒤 http://localhost:4178 로 접속하세요';
  }
  const libPath = $('libPath');
  libPath.title = libPath.textContent = state.serverOk ? state.libDir : 'PracticeFiles/';
}

function offlineHint() {
  return location.protocol === 'file:'
    ? '파일을 직접 연 상태라 저장할 수 없습니다. 터미널에서 `node server.js` 실행 후 http://localhost:4178 로 접속하세요'
    : '서버가 꺼져 있습니다. 터미널에서 `node server.js` 를 실행하세요';
}

/** 저장·라이브러리를 쓰기 직전에 서버를 다시 확인 (나중에 서버를 켜도 바로 동작) */
async function ensureServer() {
  if (state.serverOk) return true;
  if (await checkServer()) { toast('서버에 연결됐습니다'); return true; }
  toast(offlineHint(), 5000);
  return false;
}

$('srvStatus').onclick = () => ensureServer();
window.addEventListener('focus', () => { if (!state.serverOk) checkServer(); });

async function listProjects() {
  if (!state.serverOk) return [];
  try {
    const { dir, projects } = await apiCall('');
    setLibraryDir(dir);
    return projects;
  } catch { return []; }
}

/** 같은 음원(파일명 + 크기)이 이미 라이브러리에 있는지 */
async function findInLibrary(name, size) {
  const hit = (await listProjects()).find((p) => p.file === name && p.size === size);
  if (!hit) return null;
  const dir = state.libDir;
  const project = await apiCall('/' + encodeURIComponent(hit.id)).catch(() => null);
  return dir === state.libDir ? project : null;
}

function markDirty(on = true) {
  state.metaDirty = on;
  state.dirty = !!state.fileName && (on || recordingHasChanges());
  $('btnSave').classList.toggle('dirty', state.dirty);
  $('btnSave').textContent = state.dirty ? '💾 저장 *' : '💾 저장';
}

function detachLibraryProject({ deleted = false } = {}) {
  if (practiceTime?.id) {
    stopPracticePlayback();
    if (!deleted) void flushPracticeTime();
    beginPracticeTime();
    startPracticePlayback();
  }
  state.projectId = null;
  if (recordingClips.length) savedRecordingClips = null;
  markDirty(true);
}
practiceName.addEventListener('input', () => markDirty(true));
practiceName.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' || ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 's')) {
    e.preventDefault();
    saveProject();
  }
});

/** 음원, 루프와 기타 녹음 트랙을 라이브러리에 저장 */
let savingProject = false;
async function saveProject() {
  if (!state.fileName) return toast('먼저 음원을 열어주세요');
  if (savingProject || practiceName.disabled) return;
  if (recordingTake) return toast('녹음이 끝나면 저장해 주세요');
  const source = state.objectUrl;
  savingProject = true;
  try {
    if (!await ensureServer() || state.objectUrl !== source) return;
    const dir = state.libDir;
    const meta = loopData();
    const draft = practiceName.value;
    if (state.projectId) {
      await apiCall('/' + encodeURIComponent(state.projectId), {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(meta),
      });
    } else {
      toast('음원 복사 중…');
      const { id } = await apiCall('', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(meta),
      });
      if (state.objectUrl !== source || state.libDir !== dir) return;
      const ext = (state.fileName.match(/\.[a-z0-9]{1,5}$/i) || ['.bin'])[0];
      await apiCall(`/${encodeURIComponent(id)}/audio?ext=${encodeURIComponent(ext)}`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/octet-stream' },
        body: state.fileBlob,
      });
      if (state.objectUrl !== source || state.libDir !== dir) return;
      state.projectId = id;
      practiceTime.id = id;
      practiceTime.dir = dir;
    }
    if (state.objectUrl !== source || state.libDir !== dir) return;
    await Promise.all([saveRecordingTrack(state.projectId), flushPracticeTime()]);
    if (state.objectUrl !== source || state.libDir !== dir) return;
    savedPracticeName = meta.name;
    if (practiceName.value === draft) practiceName.value = meta.name;
    const current = loopData();
    const markersChanged = JSON.stringify(current.markers) !== JSON.stringify(meta.markers);
    markDirty(markersChanged || practiceName.value !== savedPracticeName);
    if (markersChanged) {
      persist();
    } else {
      try { localStorage.setItem(state.fileKey, JSON.stringify(current)); } catch { /* 용량 초과 무시 */ }
    }
    toast('저장했습니다');
  } catch (err) {
    console.error(err);
    toast('저장 실패: ' + err.message);
  } finally {
    savingProject = false;
  }
}

/** 저장해 둔 프로젝트를 음원까지 통째로 불러오기 */
async function openProject(id) {
  try {
    toast('불러오는 중…');
    const dir = state.libDir;
    await flushPracticeTime();
    if (dir !== state.libDir) return;
    const proj = await apiCall('/' + encodeURIComponent(id));
    if (dir !== state.libDir) return;
    const res = await libraryFetch(`${API}/${encodeURIComponent(id)}/audio`);
    const blob = await res.blob();
    if (dir !== state.libDir) return;
    const file = new File([blob], proj.file || 'audio', { type: blob.type });
    const restored = await loadFile(file, { projectId: id, data: proj, dir });
    if (restored === null) return;
    closeLibrary();
    if (restored) toast(`"${proj.name || id}" 불러옴`);
  } catch (err) {
    console.error(err);
    toast('불러오기 실패: ' + err.message);
  }
}

async function deleteProject(id, name) {
  if (!confirm(`"${name}" 을(를) 음원까지 삭제할까요?\n(library/${id} 폴더가 지워집니다)`)) return;
  try {
    await apiCall('/' + encodeURIComponent(id), { method: 'DELETE' });
    for (const entry of practiceCheckpoints) {
      if (entry.id === id && entry.dir === state.libDir) practiceCheckpoints.delete(entry);
    }
    if (state.projectId === id) detachLibraryProject({ deleted: true });
    renderLibrary();
    toast('삭제했습니다');
  } catch (err) { toast('삭제 실패: ' + err.message); }
}

const libraryEdit = $('libraryEdit');
const libraryEditValue = $('libraryEditValue');
const libraryEditSave = $('libraryEditSave');
let applyLibraryEdit;

function editLibrary(title, label, value, maxLength, apply) {
  $('libraryEditTitle').textContent = title;
  $('libraryEditLabel').textContent = label;
  $('libraryEditStatus').textContent = '';
  libraryEditValue.value = value;
  libraryEditValue.maxLength = maxLength;
  applyLibraryEdit = apply;
  libraryEdit.showModal();
  libraryEditValue.select();
}

$('libraryEditClose').onclick = () => libraryEdit.close();
libraryEdit.addEventListener('cancel', (e) => {
  if (libraryEditSave.disabled) e.preventDefault();
});
$('libraryEditForm').onsubmit = async (e) => {
  e.preventDefault();
  if (libraryEditSave.disabled) return;
  const value = libraryEditValue.value.trim();
  if (!value) return void ($('libraryEditStatus').textContent = '값을 입력해 주세요.');
  libraryEditSave.disabled = $('libraryEditClose').disabled = true;
  try {
    await applyLibraryEdit(value);
    libraryEdit.close();
  } catch (err) {
    $('libraryEditStatus').textContent = err.message;
  } finally {
    libraryEditSave.disabled = $('libraryEditClose').disabled = false;
  }
};

function renameProject(project) {
  editLibrary('연습 이름 변경', '연습 이름', project.name, 200, async (name) => {
    if (name === project.name) return;
    await apiCall('/' + encodeURIComponent(project.id), {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name }),
    });
    if (state.projectId === project.id) {
      practiceName.value = savedPracticeName = name;
    }
    await renderLibrary();
    toast('연습 이름을 변경했습니다');
  });
}

$('libFolder').onclick = async () => {
  if (!await ensureServer()) return;
  editLibrary('연습 라이브러리 폴더 변경', '폴더의 절대 경로', state.libDir, 4096, async (dir) => {
    if (dir === state.libDir) return;
    if (savingProject || recordingTake) throw new Error('저장 또는 녹음이 끝나면 다시 시도해 주세요.');
    await flushPracticeTime();
    const result = await libraryFetch('/api/library', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ dir }),
    }, false);
    setLibraryDir(result.dir);
    await renderLibrary();
    toast('연습 라이브러리 폴더를 변경했습니다');
  });
};

$('libOpenFolder').onclick = async () => {
  if (!await ensureServer()) return;
  try {
    await libraryFetch('/api/library/open', { method: 'POST' });
  } catch (err) { toast(err.message, 5000); }
};

async function renderLibrary() {
  const list = $('libList');
  list.innerHTML = `<div class="libempty">불러오는 중…</div>`;
  const projects = await listProjects();

  if (!state.serverOk) {
    list.innerHTML = `<div class="libempty">
      저장 기능이 꺼져 있습니다.<br>
      터미널에서 <strong>node server.js</strong> 를 실행한 뒤
      <strong>http://localhost:4178</strong> 로 접속하세요.
    </div>`;
    return;
  }

  if (!projects.length) {
    list.innerHTML = `<div class="libempty">
      저장된 연습이 없습니다.<br>
      음원을 열고 루프를 만든 뒤 <strong>💾 저장</strong>을 누르면 여기에 쌓입니다.
    </div>`;
    return;
  }

  list.innerHTML = '';
  projects.forEach((p) => {
    const el = document.createElement('div');
    el.className = 'libitem' + (p.id === state.projectId ? ' current' : '');
    el.dataset.projectId = p.id;

    const date = p.savedAt ? new Date(p.savedAt).toLocaleString('ko-KR', {
      year: '2-digit', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit',
    }) : '';
    const mb = p.size ? (p.size / 1048576).toFixed(1) + 'MB' : '';

    el.innerHTML =
      `<div class="main">
         <div class="nm">${escapeHtml(p.name || p.id)}</div>
         <div class="practice-time">${formatPracticeTime(p.practiceMs)}</div>
         <div class="meta">LoopSet ${p.loopSetCount ?? 1}개 · 루프 ${p.loopCount}개 · ${fmt(p.duration)} · ${p.rate}% · ${mb} · ${date}</div>
       </div>
       <div class="chips">${
         (p.slots || []).map((s) => `<span class="chip" style="background:${COLORS[s] || '#666'}"></span>`).join('')
       }</div>
       <button class="btn rename">이름 변경</button>
       <button class="del">삭제</button>`;

    el.addEventListener('click', (e) => {
      if (e.target.classList.contains('del')) { e.stopPropagation(); deleteProject(p.id, p.name); return; }
      if (e.target.classList.contains('rename')) { renameProject(p); return; }
      openProject(p.id);
    });
    list.appendChild(el);
  });
  renderPracticeTime();
}

async function openLibrary() {
  $('libModal').classList.remove('hidden');
  await ensureServer();
  renderLibrary();
}
function closeLibrary() { $('libModal').classList.add('hidden'); }

$('btnSave').onclick    = saveProject;
$('btnLibrary').onclick = openLibrary;
$('libClose').onclick   = closeLibrary;
$('libModal').addEventListener('click', (e) => { if (e.target.id === 'libModal') closeLibrary(); });

const youtubeDialog = $('youtubeDialog');
const youtubeForm = $('youtubeForm');
const youtubeSubmit = $('youtubeSubmit');
const youtubeClose = $('youtubeClose');
const youtubeStatus = $('youtubeStatus');
const youtubeToolsStatus = $('youtubeToolsStatus');
const youtubeInstallTools = $('youtubeInstallTools');
const youtubeToolsApi = window.loopPartnerYouTubeTools;
const importDialog = $('importDialog');
let youtubeTools;
let youtubeToolsBusy = false;
let youtubeImportBusy = false;

function updateYouTubeControls() {
  const missing = youtubeTools?.missing || [];
  youtubeSubmit.disabled = youtubeImportBusy || youtubeToolsBusy || missing.length > 0;
  youtubeClose.disabled = youtubeImportBusy;
  youtubeInstallTools.disabled = youtubeToolsBusy || youtubeImportBusy;
  youtubeInstallTools.hidden = !missing.length;
  youtubeToolsStatus.hidden = !youtubeToolsBusy && !missing.length;
  if (youtubeToolsBusy) {
    youtubeToolsStatus.textContent = youtubeTools?.needsHomebrew
      ? '터미널에서 Homebrew 설치를 완료해 주세요. 이어서 가져오기 도구를 설치합니다.'
      : 'YouTube 가져오기 도구를 설치하는 중…';
  } else if (missing.length) {
    const setup = youtubeTools.needsHomebrew ? 'Homebrew를 먼저 설치합니다. ' : '';
    youtubeToolsStatus.textContent = `${setup}${youtubeTools.error || '설치가 필요한 도구'} · ${missing.join(', ')}`;
    youtubeInstallTools.textContent = youtubeTools.error ? '다시 설치' : '도구 설치';
  }
}

async function checkYouTubeSetup(showNotice = false) {
  if (!youtubeToolsApi || youtubeToolsBusy) return;
  try {
    const status = await youtubeToolsApi.check();
    if (youtubeToolsBusy) return;
    if (youtubeTools?.error && status.missing.length) status.error = youtubeTools.error;
    youtubeTools = status;
    updateYouTubeControls();
    if (showNotice && status.missing.length) {
      toast('YouTube 가져오기에 필요한 도구가 없습니다. 가져오기 → YouTube 링크에서 설치할 수 있습니다.', 7000);
    }
  } catch (err) {
    console.warn('YouTube 도구 확인 실패', err);
  }
}

youtubeInstallTools.onclick = async () => {
  if (youtubeToolsBusy || !youtubeTools?.missing.length) return;
  youtubeToolsBusy = true;
  youtubeStatus.textContent = '';
  updateYouTubeControls();
  try {
    youtubeTools = await youtubeToolsApi.install();
    if (!youtubeTools.missing.length) {
      youtubeStatus.textContent = '도구 설치가 완료되었습니다.';
      if (!youtubeDialog.open) toast(youtubeStatus.textContent);
    }
  } catch (err) {
    youtubeTools.error = err.message.replace(/^Error invoking remote method '[^']+': Error: /, '');
  } finally {
    youtubeToolsBusy = false;
    updateYouTubeControls();
  }
};

$('btnOpen').onclick = () => importDialog.showModal();
$('importClose').onclick = () => importDialog.close();
$('importFile').onclick = () => {
  importDialog.close();
  fileInput.click();
};
$('importYouTube').onclick = () => {
  importDialog.close();
  youtubeStatus.textContent = '';
  youtubeDialog.showModal();
  checkYouTubeSetup();
};
youtubeClose.onclick = () => youtubeDialog.close();
youtubeDialog.addEventListener('cancel', (e) => {
  if (youtubeImportBusy) e.preventDefault();
});
youtubeForm.addEventListener('submit', async (e) => {
  e.preventDefault();
  if (youtubeSubmit.disabled) return;
  youtubeImportBusy = true;
  updateYouTubeControls();
  youtubeStatus.textContent = '음원을 가져오는 중…';
  try {
    if (location.protocol === 'file:') throw new Error(offlineHint());
    const result = await libraryFetch('/api/import/youtube', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        url: $('youtubeUrl').value,
      }),
    });
    youtubeForm.reset();
    youtubeDialog.close();
    const summary = result.ids
      ? `재생목록에서 ${result.ids.length}곡을 추가했습니다${result.failed ? ` · ${result.failed}곡 실패` : ''}`
      : '연습 라이브러리에 YouTube 음원을 추가했습니다';
    toast(summary, result.failed ? 6000 : undefined);
    await openLibrary();
  } catch (err) {
    youtubeStatus.textContent = `가져오기 실패 · ${err.message}`;
    checkYouTubeSetup();
  } finally {
    youtubeImportBusy = false;
    updateYouTubeControls();
  }
});

checkServer();
checkYouTubeSetup(true);

/* ── json 내보내기 / 가져오기 (백업용) ── */
$('btnExport').onclick = () => {
  if (!state.fileName) return toast('먼저 음원을 열어주세요');
  const blob = new Blob([JSON.stringify(loopData(), null, 2)], { type: 'application/json' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = state.fileName.replace(/\.[^.]+$/, '') + '.loops.json';
  a.click();
  URL.revokeObjectURL(a.href);
  toast('루프 파일을 저장했습니다');
};

$('btnImport').onclick = () => loopInput.click();
loopInput.onchange = (e) => e.target.files[0] && importLoopFile(e.target.files[0]);

async function importLoopFile(file) {
  try {
    applyLoopData(JSON.parse(await file.text()));
    persist();
    toast('루프를 불러왔습니다');
  } catch (err) {
    toast('루프 파일을 읽을 수 없습니다');
  }
}

const feedbackDialog = $('feedbackDialog');
const feedbackForm = $('feedbackForm');
const feedbackStatus = $('feedbackStatus');
const feedbackSubmit = feedbackForm.querySelector('button[type="submit"]');
const feedbackClose = $('feedbackClose');

$('btnFeedback').onclick = () => {
  feedbackStatus.textContent = '';
  feedbackDialog.showModal();
};
feedbackClose.onclick = () => feedbackDialog.close();
feedbackDialog.addEventListener('cancel', (event) => {
  if (feedbackClose.disabled) event.preventDefault();
});
feedbackForm.addEventListener('submit', async (event) => {
  event.preventDefault();
  if (feedbackSubmit.disabled) return;
  const data = Object.fromEntries(new FormData(feedbackForm));
  data.message = data.message.trim();
  if (!data.message) {
    feedbackStatus.textContent = '내용을 입력해 주세요.';
    $('feedbackMessage').focus();
    return;
  }

  feedbackSubmit.disabled = feedbackClose.disabled = true;
  feedbackStatus.textContent = '제출 중…';
  try {
    const response = await fetch('/api/feedback', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
    const result = await response.json();
    if (!response.ok || !result.ok) {
      feedbackStatus.textContent = result.error || '제출하지 못했습니다. 다시 시도해 주세요.';
      return;
    }
    feedbackForm.reset();
    feedbackDialog.close();
    toast('피드백을 제출했습니다.');
  } catch {
    feedbackStatus.textContent = '연결에 실패했습니다. 다시 시도해 주세요.';
  } finally {
    feedbackSubmit.disabled = feedbackClose.disabled = false;
  }
});

/* ============================================================
   키보드 단축키
   ============================================================ */
function isShortcutTextEntry(target) {
  return target.isContentEditable || target.matches?.(
    'textarea, input:not([type="range"], [type="checkbox"], [type="radio"], [type="button"], [type="submit"], [type="file"])'
  );
}

document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || e.isComposing || importDialog.open || youtubeDialog.open || libraryEdit.open ||
      markerDialog.open || feedbackDialog.open) return;
  const k = e.key;
  const recordShortcut = k === 'F5' && !e.shiftKey && !e.altKey;
  const libOpen = !$('libModal').classList.contains('hidden');
  const playbackControl = k === ' ' && e.target.matches?.('input[type="number"], #midiShortcut');
  if (!recordShortcut && !playbackControl && isShortcutTextEntry(e.target)) return;

  // ⌘S 저장 · ⌘O 라이브러리
  if ((e.metaKey || e.ctrlKey) && (k === 's' || k === 'o')) {
    e.preventDefault();
    k === 's' ? saveProject() : openLibrary();
    return;
  }
  if (e.metaKey || e.ctrlKey || (k === ' ' && e.altKey)) return;

  if (libOpen) { if (k === 'Escape') closeLibrary(); return; }

  if (k === ' ' || recordShortcut) {
    e.preventDefault();
    if (e.repeat) return;
    if (recordShortcut) {
      setRecordingWaveVisible(true);
      startRecording();
    } else if (recordingTake) {
      stopRecording();
      audio.pause();
    } else {
      togglePlay(true);
    }
  }
  else if (k === 'Escape')  { $('btnStop').click(); }
  else if (/^[0-9]$/.test(k)) { selectSlot(k === '0' ? 9 : +k - 1, true); }
  else if (k === 'i' || k === 'I') $('btnIn').click();
  else if (k === 'o' || k === 'O') $('btnOut').click();
  else if (k === 'l' || k === 'L') setLoopEnabled(!state.loopEnabled);
  else if (k === 'ArrowLeft')  { audio.currentTime = Math.max(0, audio.currentTime - (e.shiftKey ? 1 : 5)); }
  else if (k === 'ArrowRight') { audio.currentTime = Math.min(state.duration, audio.currentTime + (e.shiftKey ? 1 : 5)); }
  else if (k === 'ArrowUp')    { jumpLoop(-1); }
  else if (k === 'ArrowDown')  { jumpLoop(1); }
  else if (k === '[') nudgeRate(-5);
  else if (k === ']') nudgeRate(5);
  else if (k === '-' || k === '_') zoomStep(1.6);
  else if (k === '=' || k === '+') zoomStep(1 / 1.6);
  else if (k === 'f' || k === 'F') fitView();
  else return;
  e.preventDefault();
});

function renderRate() {
  const el = $('rateVal');
  el.textContent = `${rate}%`;
  el.classList.toggle('changed', rate !== 100);
}

function setRate(v) {
  rate = clamp(Math.round(v), 25, 200);
  renderRate();
  applyRate();
  persist();
}

function nudgeRate(d) {
  setRate(rate + d);
}

/* ── 리사이즈 ── */
new ResizeObserver(() => { clampView(); drawWave(); drawOverlay(); }).observe(wavePanel);

/* ── 저장하지 않은 변경 경고 ── */
window.addEventListener('beforeunload', (e) => {
  if (state.dirty || recordingTake) { e.preventDefault(); e.returnValue = ''; }
});

/* ============================================================
   메트로놈
   ============================================================ */
const metro = {
  running: false,
  bpm: 120,       // 100% 속도 기준 템포
  beats: 4,       // 현재 박자표 분자
  beat: 0,        // 다음에 울릴 박자 번호 (0 = 강박)
  nextTime: 0,    // AudioContext 기준 다음 클릭 예정 시각
  ctx: null,
  output: null,
  tapTimes: [],   // Tap Tempo 기록 (AudioContext 초)
  timerId: null,
  pending: [],    // 예약해 둔 클릭 — 탭으로 위상을 바꿀 때 취소해야 한다
};

/** 재생 속도가 반영된 실제 BPM — 음원을 75% 로 늦추면 메트로놈도 75% */
const metroEffBpm = () => metro.bpm * (audio.playbackRate || 1);

function metroCtx() {
  if (!metro.ctx) {
    metro.ctx = new (window.AudioContext || window.webkitAudioContext)();
    metro.output = metro.ctx.createGain();
    metro.output.gain.value = mixerAnySolo() ? 0 : 1;
    metro.output.connect(metro.ctx.destination);
  }
  if (metro.ctx.state === 'suspended') metro.ctx.resume();
  return metro.ctx;
}

function metroClick(time, accent) {
  const ctx  = metroCtx();
  const osc  = ctx.createOscillator();
  const gain = ctx.createGain();
  osc.connect(gain);
  gain.connect(metro.output);
  osc.frequency.value = accent ? 1200 : 800;
  gain.gain.setValueAtTime(accent ? 0.5 : 0.3, time);
  gain.gain.exponentialRampToValueAtTime(0.001, time + 0.08);
  osc.start(time);
  osc.stop(time + 0.1);
  return osc;
}

/** 아직 울리지 않은 예약 클릭을 취소 (탭 직후 잔향 방지) */
function metroFlush() {
  const now = metro.ctx ? metro.ctx.currentTime : 0;
  metro.pending.forEach((p) => {
    if (p.at > now) { p.osc.stop(); clearTimeout(p.vis); }
  });
  metro.pending = [];
}

function metroSchedule() {
  if (!metro.running) return;
  const ctx        = metroCtx();
  const secPerBeat = 60 / metroEffBpm();

  while (metro.nextTime < ctx.currentTime + 0.12) {
    const beat = metro.beat;
    const osc  = metroClick(metro.nextTime, beat === 0);
    // 시각 효과: 오디오 시각과 싱크가 맞도록 setTimeout 으로 예약
    const vis  = setTimeout(() => metroPulse(beat),
                            Math.max(0, (metro.nextTime - ctx.currentTime) * 1000));
    metro.pending.push({ osc, at: metro.nextTime, vis });
    metro.beat     = (metro.beat + 1) % metro.beats;
    metro.nextTime += secPerBeat;
  }
  metro.pending = metro.pending.filter((p) => p.at > ctx.currentTime);
  metro.timerId = setTimeout(metroSchedule, 25);
}

function metroPulse(beat) {
  const dots = document.querySelectorAll('.beat-dot');
  dots.forEach((d, i) => d.classList.toggle('lit', i === beat));
  setTimeout(() => dots.forEach((d) => d.classList.remove('lit')), 110);
}

function metroRunUI(on) {
  $('btnMetro').classList.toggle('active', on);
  $('btnMetro').textContent = on ? '■ Stop' : '▶ Start';
}

function metroStart() {
  const ctx = metroCtx();
  metro.running  = true;
  metro.beat     = 0;
  metro.nextTime = ctx.currentTime + 0.05;
  metroRunUI(true);
  metroSchedule();
}

function metroStop() {
  metro.running = false;
  clearTimeout(metro.timerId);
  metroFlush();
  metroRunUI(false);
  document.querySelectorAll('.beat-dot').forEach((d) => d.classList.remove('lit'));
}

/** 주어진 시각을 1박(강박)으로 삼아 박자 위상을 다시 맞춘다 */
function metroAnchorAt(t) {
  metroFlush();
  clearTimeout(metro.timerId);
  metro.running  = true;
  metro.beat     = 1 % metro.beats;
  metro.nextTime = t + 60 / metroEffBpm();
  metroRunUI(true);
  metroPulse(0);
  metroSchedule();
}

function metroSetBpm(v) {
  metro.bpm = Math.round(clamp(v, 20, 300));
  $('bpmNum').value = metro.bpm;
  metroUpdateEff();
}

/** 속도 보정된 실제 BPM 표시 (100% 일 때는 숨김) */
function metroUpdateEff() {
  const eff = metroEffBpm();
  $('metroEff').textContent = Math.abs(eff - metro.bpm) < 0.05 ? '' : `→ ${+eff.toFixed(1)}`;
}

function metroRenderDots() {
  const el = $('beatDots');
  el.innerHTML = '';
  for (let i = 0; i < metro.beats; i++) {
    const d = document.createElement('div');
    d.className = 'beat-dot' + (i === 0 ? ' accent' : '');
    el.appendChild(d);
  }
}

$('btnMetro').onclick    = () => (metro.running ? metroStop() : metroStart());
$('btnBpmMinus').onclick = () => metroSetBpm(metro.bpm - 1);
$('btnBpmPlus').onclick  = () => metroSetBpm(metro.bpm + 1);
$('bpmNum').oninput      = (e) => metroSetBpm(parseInt(e.target.value) || 120);
$('beatSel').onchange    = (e) => {
  metro.beats = parseInt(e.target.value);
  metro.beat  = 0;
  metroRenderDots();
};

/* 탭 — 두드린 순간을 1박으로 삼아 즉시 시작하거나 위상을 다시 맞춘다 */
$('btnTap').onclick = () => {
  const now = metroCtx().currentTime;
  if (metro.tapTimes.length && now - metro.tapTimes.at(-1) > 2) metro.tapTimes = [];
  metro.tapTimes.push(now);
  if (metro.tapTimes.length > 8) metro.tapTimes.shift();

  // 두드린 템포는 '현재 속도 기준'이므로 100% 환산값을 저장한다
  if (metro.tapTimes.length >= 2) {
    const span = metro.tapTimes.at(-1) - metro.tapTimes[0];
    metroSetBpm(60 * (metro.tapTimes.length - 1) / span / (audio.playbackRate || 1));
  }
  metroAnchorAt(now);
};

metroRenderDots();
metroUpdateEff();

/* ── 초기화 ── */
renderLoopSets();
renderSlots();
setLoopEnabled(true);
markDirty(false);
