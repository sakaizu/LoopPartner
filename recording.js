/* One editable mono recording track on the loaded audio's timeline. */
const recordingLane = $('recordingLane');
const recordingWave = $('recordingWave');
const recordingCanvas = $('recordingCanvas');
const recordingHead = $('recordingHead');
const recordButton = $('btnRecord');
const recordingStatus = $('recordingStatus');
const recordingVolume = $('recordingVolume');
const recordingModules = new WeakMap();
let recordingClips = [];
let savedRecordingClips = recordingClips;
let recordingUploads = Promise.resolve();
let recordingPlaybackContext = null;
let recordingOutput = null;
let recordingMeter = null;
let recordingLoadFailed = false;
let recordingTake = null;
let recordingMix = null;
let recordingSources = [];
let recordingPlaybackRequest = 0;

function activeRecordingLoop() {
  return state.loopEnabled ? state.loops[state.active] || null : null;
}

function updateRecordingUI() {
  const phase = recordingTake?.phase;
  const ready = !!state.duration && !practiceName.disabled && !recordingLoadFailed;
  recordButton.disabled = !ready || phase === 'finishing';
  recordButton.classList.toggle('active', !!phase);
  recordingLane.classList.toggle('is-recording', phase === 'recording');
  const label = phase === 'finishing' ? '녹음 처리 중' : phase ? '녹음 정지' : '녹음 시작';
  recordButton.textContent = phase ? '■' : '●';
  recordButton.setAttribute('aria-label', label);
  recordButton.title = phase ? label : label + ' (F5)';
  recordingStatus.textContent = ({
    preparing: '녹음 준비 중…', recording: '녹음 중', finishing: '녹음 처리 중…',
  })[phase] || (recordingLoadFailed ? '녹음 트랙 불러오기 실패' :
    ready ? (recordingClips.length ? '녹음 트랙' : '녹음 대기') : '음원을 먼저 열어 주세요');
}

function drawRecordingWave() {
  updateRecordingUI();
  if (recordingWave.hidden) return;
  const w = recordingWave.clientWidth;
  const h = recordingWave.clientHeight;
  if (!w || !h) return;
  const dpr = window.devicePixelRatio || 1;
  const width = Math.round(w * dpr);
  const height = Math.round(h * dpr);
  if (recordingCanvas.width !== width || recordingCanvas.height !== height) {
    recordingCanvas.width = width;
    recordingCanvas.height = height;
  }
  const ctx = recordingCanvas.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, w, h);
  const loop = activeRecordingLoop();
  if (loop) {
    ctx.fillStyle = hexA(COLORS[state.active], 0.15);
    ctx.fillRect(timeToX(loop.start), 0, timeToX(loop.end) - timeToX(loop.start), h);
  }
  ctx.fillStyle = '#414141';
  ctx.fillRect(0, h / 2, w, 1);
  ctx.fillRect(0, h / 4, w, 1);
  ctx.fillRect(0, h * 3 / 4, w, 1);
  for (const clip of recordingClips) drawRecordingClip(ctx, clip, w, h, '#eba3a3');
  for (const clip of recordingTake?.preview || []) {
    const left = timeToX(clip.start);
    ctx.fillStyle = '#542626';
    ctx.fillRect(left, 0, timeToX(clip.end) - left, h);
    drawRecordingClip(ctx, clip, w, h, '#ffd0d0');
  }
  ctx.fillStyle = '#bcbcbc';
  ctx.font = '10px system-ui';
  ctx.textBaseline = 'top';
  ctx.fillText('L', 6, 4);
  ctx.fillText('R', 6, h / 2 + 4);
  moveRecordingHead();
}

function drawRecordingClip(ctx, clip, width, height, color) {
  const left = timeToX(clip.start);
  const right = timeToX(clip.end);
  const origin = timeToX(clip.origin);
  const pixels = timeToX(clip.origin + clip.duration) - origin;
  const buckets = clip.peaks.length / 2;
  const channelHeight = height / 2;
  ctx.fillStyle = color;
  for (let x = Math.max(0, Math.floor(left)); x < Math.min(width, right); x++) {
    const first = clamp(Math.floor((Math.max(left, x) - origin) / pixels * buckets), 0, buckets - 1);
    const last = clamp(Math.ceil((Math.min(right, x + 1) - origin) / pixels * buckets), first + 1, buckets);
    let low = 1;
    let high = -1;
    for (let i = first; i < last; i++) {
      low = Math.min(low, clip.peaks[2 * i]);
      high = Math.max(high, clip.peaks[2 * i + 1]);
    }
    const top = (1 - high * 0.9) * channelHeight / 2;
    const amplitude = Math.max(1, (high - low) * channelHeight * 0.45);
    // The selected mono input plays centered, so both output channels share these peaks.
    ctx.fillRect(x, top, 1, amplitude);
    ctx.fillRect(x, top + channelHeight, 1, amplitude);
  }
}

function moveRecordingHead() {
  if (recordingWave.hidden) return;
  recordingHead.hidden = !state.duration;
  recordingHead.style.transform = `translateX(${timeToX(audio.currentTime)}px)`;
}

function resetRecordingTrack() {
  stopRecordingPlayback();
  if (recordingTake) {
    const take = recordingTake;
    recordingTake = null;
    disconnectRecording(take);
  }
  recordingClips = [];
  savedRecordingClips = recordingClips;
  recordingLoadFailed = false;
  drawRecordingWave();
}

function recordingHasChanges() {
  return recordingClips !== savedRecordingClips;
}

// Keep each audible region as mono float PCM at its capture rate, with no
// silence padding between regions and no backing audio in the recording file.
function encodeRecordingTrack(clips) {
  const parts = [];
  const regions = clips.map(({ start, end, origin, rate, buffer }) => {
    const samples = buffer.getChannelData(0);
    const sampleRate = buffer.sampleRate;
    const samplesPerSecond = sampleRate / rate;
    const first = clamp(Math.floor((start - origin) * samplesPerSecond), 0, samples.length - 1);
    const last = clamp(Math.ceil((end - origin) * samplesPerSecond), first + 1, samples.length);
    parts.push(samples.subarray(first, last));
    return { start, end, origin: origin + first / samplesPerSecond, rate, sampleRate, frames: last - first };
  });
  const header = new TextEncoder().encode(JSON.stringify({ version: 1, regions }));
  const size = new DataView(new ArrayBuffer(4));
  size.setUint32(0, header.length, true);
  return new Blob([size.buffer, header, ...parts], { type: 'application/octet-stream' });
}

function decodeRecordingTrack(bytes) {
  const view = new DataView(bytes);
  const headerSize = view.getUint32(0, true);
  let offset = 4 + headerSize;
  if (offset > bytes.byteLength) throw new Error('녹음 파일 형식이 올바르지 않습니다');
  const { version, regions } = JSON.parse(new TextDecoder().decode(new Uint8Array(bytes, 4, headerSize)));
  if (version !== 1 || !Array.isArray(regions)) throw new Error('지원하지 않는 녹음 파일입니다');
  let previousEnd = 0;
  const clips = regions.map(({ start, end, origin, rate, sampleRate, frames }) => {
    const duration = frames / sampleRate * rate;
    const next = offset + frames * 4;
    if (![start, end, origin, rate, sampleRate].every(Number.isFinite)
      || start < previousEnd || start >= end || origin > start + 1e-9
      || rate <= 0 || rate > 2 || !Number.isSafeInteger(frames) || frames <= 0
      || end > origin + duration + 1e-9 || next > bytes.byteLength) {
      throw new Error('녹음 구간이 올바르지 않습니다');
    }
    const buffer = new AudioBuffer({ length: frames, numberOfChannels: 1, sampleRate });
    buffer.copyToChannel(new Float32Array(bytes.slice(offset, next)), 0);
    offset = next;
    previousEnd = end;
    return { start, end, origin, duration, rate, buffer, peaks: computePeaks(buffer, Math.min(PEAK_BUCKETS, frames)) };
  });
  if (offset !== bytes.byteLength) throw new Error('녹음 파일 크기가 올바르지 않습니다');
  return clips;
}

async function loadRecordingTrack(project, source) {
  if (!project?.hasRecording) return true;
  try {
    const response = await apiCall('/' + encodeURIComponent(project.id) + '/recording');
    const clips = decodeRecordingTrack(await response.arrayBuffer());
    if (state.objectUrl !== source) return false;
    recordingClips = savedRecordingClips = clips;
    setRecordingWaveVisible(true);
    return true;
  } catch (err) {
    if (state.objectUrl === source) {
      recordingLoadFailed = true;
      setRecordingWaveVisible(true);
      toast('녹음 트랙 불러오기 실패 · ' + err.message, 5000);
    }
    return false;
  }
}

function saveRecordingTrack(id) {
  const source = state.objectUrl;
  const dir = state.libDir;
  const upload = recordingUploads.then(async () => {
    if (state.objectUrl !== source || state.projectId !== id || state.libDir !== dir || !recordingHasChanges()) return;
    const clips = recordingClips;
    await apiCall('/' + encodeURIComponent(id) + '/recording', { method: 'PUT', body: encodeRecordingTrack(clips) });
    if (state.objectUrl === source && state.projectId === id && state.libDir === dir) savedRecordingClips = clips;
  });
  recordingUploads = upload.catch(() => {});
  return upload;
}

function disconnectRecording(take) {
  take.controller.abort();
  if (!take.node) return;
  take.node.port.close();
  take.node.disconnect();
  try { take.input.disconnect(take.node); } catch { /* Input may already be disconnected. */ }
}

async function startRecording() {
  if (recordingTake || recordButton.disabled) return;
  const take = {
    phase: 'preparing', chunks: [], preview: [], frames: 0, controller: new AbortController(),
  };
  recordingTake = take;
  stopRecordingPlayback();
  updateRecordingUI();
  try {
    if (!await inpOpen()) throw new Error('오디오 입력을 열 수 없습니다');
    if (recordingTake !== take) return;
    const ctx = inp.ctx;
    if (!ctx.audioWorklet) throw new Error('이 환경에서는 오디오 녹음을 지원하지 않습니다');
    if (!recordingModules.has(ctx)) {
      recordingModules.set(ctx, ctx.audioWorklet.addModule('./recording-processor.js').catch((err) => {
        recordingModules.delete(ctx);
        throw err;
      }));
    }
    await Promise.all([recordingModules.get(ctx), ctx.resume()]);
    if (recordingTake !== take) return;
    take.input = inp.chan;
    if (!take.input) throw new Error('오디오 입력이 연결되어 있지 않습니다');
    take.loop = activeRecordingLoop();
    take.start = take.loop?.start ?? audio.currentTime;
    take.end = Math.min(state.duration, take.loop?.end ?? state.duration);
    if (take.start >= take.end) throw new Error('녹음할 구간의 시작 위치를 선택해 주세요');
    if (take.loop) audio.currentTime = take.start;
    const seek = audio.seeking ? new Promise((resolve) => {
      const { signal } = take.controller;
      audio.addEventListener('seeked', resolve, { once: true, signal });
      signal.addEventListener('abort', resolve, { once: true });
    }) : null;
    await Promise.all([audio.play(), seek]);
    if (recordingTake !== take) return;
    if (audio.paused || take.input !== inp.chan) throw new Error('재생 또는 입력이 중단되었습니다');
    if (!take.loop) take.start = audio.currentTime;
    take.rate = audio.playbackRate;
    take.sampleRate = ctx.sampleRate;
    const frameLimit = Math.floor((take.end - take.start) * take.sampleRate / take.rate);
    if (!frameLimit) throw new Error('녹음 구간이 너무 짧습니다');
    take.node = new AudioWorkletNode(ctx, 'loop-partner-recording', {
      channelCount: 1,
      channelCountMode: 'explicit',
      outputChannelCount: [1],
      processorOptions: { startFrame: Math.round(ctx.currentTime * ctx.sampleRate), frameLimit },
    });
    take.node.onprocessorerror = () => failRecording(take, new Error('입력 신호를 처리할 수 없습니다'));
    take.node.port.onmessage = ({ data }) => {
      if (recordingTake !== take) return;
      if (data.samples) appendRecording(take, data.samples);
      if (data.done) finishRecording(take);
    };
    take.input.connect(take.node);
    take.node.connect(ctx.destination);
    take.phase = 'recording';
    updateRecordingUI();
  } catch (err) {
    failRecording(take, err);
  }
}

function appendRecording(take, samples) {
  const start = take.start + take.frames * take.rate / take.sampleRate;
  const duration = samples.length * take.rate / take.sampleRate;
  const mono = { numberOfChannels: 1, length: samples.length, getChannelData: () => samples };
  take.preview.push({
    start, end: start + duration, origin: start, duration,
    peaks: computePeaks(mono, Math.min(64, samples.length)),
  });
  take.chunks.push(samples);
  take.frames += samples.length;
  addRecordingPracticeTime(samples.length * 1000 / take.sampleRate);
  drawRecordingWave();
}

function stopRecording() {
  const take = recordingTake;
  if (!take || take.phase === 'finishing') return;
  if (!take.node) {
    finishRecording(take);
    return;
  }
  take.phase = 'finishing';
  take.node.port.postMessage({ stop: true });
  updateRecordingUI();
}

function finishRecording(take) {
  disconnectRecording(take);
  recordingTake = null;
  void flushPracticeTime();
  if (take.frames) {
    try {
      const buffer = inp.ctx.createBuffer(1, take.frames, take.sampleRate);
      let offset = 0;
      for (const chunk of take.chunks) {
        buffer.copyToChannel(chunk, 0, offset);
        offset += chunk.length;
      }
      const duration = buffer.duration * take.rate;
      const clip = {
        start: take.start, end: Math.min(take.end, take.start + duration),
        origin: take.start, duration, rate: take.rate, buffer,
        peaks: computePeaks(buffer, Math.min(PEAK_BUCKETS, take.frames)),
      };
      recordingClips = replaceRecordingRange(recordingClips, clip);
      markDirty(state.metaDirty);
      if (state.projectId && state.serverOk) {
        const source = state.objectUrl;
        saveRecordingTrack(state.projectId).then(() => {
          if (state.objectUrl === source) markDirty(state.metaDirty);
        }).catch((err) => {
          if (state.objectUrl === source) toast('녹음 저장 실패 · ' + err.message, 5000);
        });
      }
    } catch (err) {
      toast('녹음 처리 실패 · ' + err.message);
    }
  }
  drawRecordingWave();
  syncRecordingPlayback();
}

function replaceRecordingRange(clips, replacement) {
  const result = [];
  for (const clip of clips) {
    if (clip.end <= replacement.start || clip.start >= replacement.end) {
      result.push(clip);
      continue;
    }
    if (clip.start < replacement.start) result.push({ ...clip, end: replacement.start });
    if (clip.end > replacement.end) result.push({ ...clip, start: replacement.end });
  }
  result.push(replacement);
  return result.sort((a, b) => a.start - b.start);
}

function failRecording(take, err) {
  if (recordingTake !== take) return;
  finishRecording(take);
  toast('녹음 중단 · ' + err.message, 4000);
}

// 재생 속도가 녹음 당시와 다르면 음정이 유지되도록 Signalsmith 스트레치 노드로 재생.
// 노드에는 클립 구간만 넣어 두고, 구간 밖(앞/뒤)은 노드가 무음으로 채운다.
const recordingStretchNodes = new WeakMap();   // clip → { ctx, promise }
let recordingStretchActive = new Set();

function recordingStretchNode(clip, ctx) {
  let entry = recordingStretchNodes.get(clip);
  if (entry?.ctx !== ctx) {
    entry = { ctx, promise: (async () => {
      const node = await SignalsmithStretch(ctx, { numberOfInputs: 1, numberOfOutputs: 1, outputChannelCount: [1] });
      await node.configure({ blockMs: 40 });
      const { buffer } = clip;
      const from = Math.max(0, Math.floor((clip.start - clip.origin) / clip.rate * buffer.sampleRate));
      const to = Math.min(buffer.length, Math.ceil((clip.end - clip.origin) / clip.rate * buffer.sampleRate));
      let data = buffer.getChannelData(0).slice(from, to);
      if (buffer.sampleRate !== ctx.sampleRate) {   // 노드는 컨텍스트 샘플레이트 기준으로 읽으므로 리샘플
        const part = new AudioBuffer({ length: data.length, numberOfChannels: 1, sampleRate: buffer.sampleRate });
        part.copyToChannel(data, 0);
        const off = new OfflineAudioContext(1, Math.ceil(part.duration * ctx.sampleRate), ctx.sampleRate);
        const src = off.createBufferSource();
        src.buffer = part;
        src.connect(off.destination);
        src.start();
        data = (await off.startRendering()).getChannelData(0);
      }
      await node.addBuffers([data]);
      return node;
    })() };
    entry.promise.catch(() => recordingStretchNodes.delete(clip));
    recordingStretchNodes.set(clip, entry);
  }
  return entry.promise;
}

function stopRecordingPlayback() {
  recordingPlaybackRequest++;
  for (const source of recordingSources) {
    source.stop();
    source.disconnect();
  }
  recordingSources = [];
  for (const node of recordingStretchActive) {
    node.stop();
    node.disconnect();
  }
  recordingStretchActive = new Set();
}

async function syncRecordingPlayback() {
  stopRecordingPlayback();
  if (!recordingClips.length || !mixerAudible('recording') || recordingTake || audio.paused || audio.seeking || audio.readyState < 3) return;
  const request = recordingPlaybackRequest;
  let ctx;
  try {
    ctx = inp.ctx || (recordingPlaybackContext ||= new AudioContext());
    await ctx.resume();
  } catch { return; }
  if (request !== recordingPlaybackRequest) return;
  if (recordingOutput?.context !== ctx) {
    recordingOutput?.disconnect();
    recordingOutput = ctx.createGain();
    recordingOutput.gain.value = faderGain(recordingVolume.valueAsNumber);
    recordingOutput.connect(ctx.destination);
    recordingMeter = createStereoMeter(ctx);
    recordingOutput.connect(recordingMeter.input);
  }
  const position = audio.currentTime;
  const rate = audio.playbackRate;
  const clips = recordingClips.filter((clip) => clip.end > Math.max(clip.start, position));
  const stretched = clips.filter((clip) => Math.abs(rate / clip.rate - 1) > 1e-6);
  let nodes;
  try {
    nodes = await Promise.all(stretched.map((clip) => recordingStretchNode(clip, ctx)));
  } catch (err) {
    console.warn('Recording stretch unavailable', err);
    nodes = [];
    stretched.length = 0;
  }
  if (request !== recordingPlaybackRequest) return;
  // 노드 준비(비동기) 동안 상태가 바뀌었으면 예약하지 않는다. 속도가 바뀌었으면 처음부터 다시.
  if (audio.paused || audio.seeking || !mixerAudible('recording') || recordingTake) return;
  if (audio.playbackRate !== rate) { void syncRecordingPlayback(); return; }
  const anchor = ctx.currentTime;
  const position2 = audio.currentTime;   // 노드 준비 중 진행된 재생 위치 반영
  stretched.forEach((clip, i) => {
    if (clip.end <= position2) return;   // 준비하는 사이 이미 끝난 클립
    const node = nodes[i];
    node.disconnect();
    node.connect(recordingOutput);
    // 지금부터 진행: 입력 위치가 음수면(클립 시작 전) 무음, 클립 끝 이후도 무음
    node.schedule({ active: true, input: (position2 - clip.start) / clip.rate, output: anchor, rate: rate / clip.rate });
    recordingStretchActive.add(node);
  });
  for (const clip of clips) {
    if (stretched.includes(clip)) continue;
    const start = Math.max(clip.start, position2);
    const end = clip.end;
    if (end <= start) continue;
    const source = ctx.createBufferSource();
    source.buffer = clip.buffer;
    source.playbackRate.value = rate / clip.rate;
    source.connect(recordingOutput);
    source.onended = () => {
      source.disconnect();
      recordingSources = recordingSources.filter((node) => node !== source);
    };
    source.start(anchor + (start - position2) / rate, (start - clip.origin) / clip.rate, (end - start) / clip.rate);
    recordingSources.push(source);
  }
}

function updateRecordingTransport() {
  moveRecordingHead();
  const take = recordingTake;
  if (take?.phase !== 'recording') return false;
  if (audio.currentTime >= take.end || take.loop !== activeRecordingLoop()) stopRecording();
  return !!take.loop;
}

function setRecordingWaveVisible(visible) {
  recordingWave.hidden = !visible;
  $('btnRecPanel').setAttribute('aria-expanded', String(visible));
  $('btnRecPanel').classList.toggle('active', visible);
  drawRecordingWave();
}

/* 믹서 솔로/뮤트: 음원·모니터는 여기서, 녹음 트랙은 recordingMix(REC 줄 버튼과 공유) */
const mixerSolo = { media: false, monitor: false };
const mixerMute = { media: false, monitor: false };
let recordingAudible = true;

function mixerAnySolo() {
  return mixerSolo.media || mixerSolo.monitor || recordingMix === 'solo';
}

function mixerChannelState(ch) {
  return ch === 'recording'
    ? { solo: recordingMix === 'solo', mute: recordingMix === 'mute' }
    : { solo: mixerSolo[ch], mute: mixerMute[ch] };
}

function mixerAudible(ch) {
  const { solo, mute } = mixerChannelState(ch);
  return !mute && (!mixerAnySolo() || solo);
}

function applyRecordingMix() {
  audio.muted = !mixerAudible('media');
  audio.volume = faderGain($('volRange').value) * (recordingMix === 'focus' ? 0.25 : 1);
  if (metro.output) metro.output.gain.value = mixerAnySolo() ? 0 : 1;
  inpApplyMonitorGain();
  const audible = mixerAudible('recording');
  if (audible !== recordingAudible) { recordingAudible = audible; syncRecordingPlayback(); }
  window.renderMixerButtons?.();
}

$('btnRecPanel').onclick = () => setRecordingWaveVisible(recordingWave.hidden);
recordButton.onclick = () => recordingTake ? stopRecording() : startRecording();
recordingVolume.oninput = () => {
  const volume = recordingVolume.valueAsNumber;
  $('recordingVolumeValue').value = `${volume}%`;
  if (recordingOutput) {
    recordingOutput.gain.setTargetAtTime(faderGain(volume), recordingOutput.context.currentTime, 0.015);
  }
};
const recordingMixButtons = {
  mute: $('btnRecordingMute'), solo: $('btnRecordingSolo'), focus: $('btnRecordingFocus'),
};
for (const [mode, button] of Object.entries(recordingMixButtons)) {
  button.onclick = () => {
    recordingMix = recordingMix === mode ? null : mode;
    for (const [key, control] of Object.entries(recordingMixButtons)) {
      control.classList.toggle('active', key === recordingMix);
      control.setAttribute('aria-pressed', String(key === recordingMix));
    }
    applyRecordingMix();
  };
}
recordingWave.onclick = (event) => {
  if (!state.duration) return;
  stopRecording();
  audio.currentTime = xToTime(event.offsetX);
};
for (const event of ['playing', 'seeked']) audio.addEventListener(event, syncRecordingPlayback);
for (const event of ['seeking', 'waiting', 'pause', 'ended', 'ratechange']) {
  audio.addEventListener(event, () => {
    if (recordingTake?.phase === 'recording' && (event !== 'pause' || audio.paused)) stopRecording();
    if (event === 'ratechange') syncRecordingPlayback();
    else stopRecordingPlayback();
  });
}
new ResizeObserver(drawRecordingWave).observe(recordingWave);
