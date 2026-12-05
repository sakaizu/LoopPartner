/* MIDI output, controller presets and song cues. Loaded after app.js. */
const midi = (() => {
  const PAD_COUNT = 16;
  const PREFS_KEY = 'looppartner:midi';
  const statusBytes = new Map([
    ['cc', 0xb0], ['program', 0xc0], ['noteOn', 0x90], ['noteOff', 0x80],
  ]);
  const isInt = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
  const pads = Array(PAD_COUNT).fill(null);
  const outputSelect = $('midiOutput');
  const presetSelect = $('midiCuePreset');
  const padSelect = $('midiPadIndex');
  const cueTime = $('midiCueTime');
  let cues = [];
  let access;
  let outputId = '';
  let lastTime = null;
  let includeStart = true;

  function readMessage(message) {
    if (!message || !statusBytes.has(message.type) ||
        !isInt(message.channel, 1, 16) || !isInt(message.number, 0, 127) ||
        (message.type !== 'program' && !isInt(message.value, 0, 127))) return null;
    return {
      name: typeof message.name === 'string' ? message.name.slice(0, 40) : '',
      type: message.type,
      channel: message.channel,
      number: message.number,
      value: message.type === 'program' ? 0 : message.value,
    };
  }

  function send(message) {
    const output = access?.outputs.get(outputId);
    if (output?.state !== 'connected') return;
    const bytes = [statusBytes.get(message.type) + message.channel - 1, message.number];
    if (message.type !== 'program') bytes.push(message.value);
    try { output.send(bytes); }
    catch { $('midiStatus').textContent = 'MIDI 신호를 보내지 못했습니다'; }
  }

  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    for (let i = 0; i < PAD_COUNT; i++) pads[i] = readMessage(saved.pads?.[i]);
    if (typeof saved.outputId === 'string') outputId = saved.outputId;
  } catch { /* Use empty presets when preferences are unavailable. */ }

  function savePreferences() {
    try { localStorage.setItem(PREFS_KEY, JSON.stringify({ pads, outputId })); }
    catch { /* Preferences still work until reload. */ }
  }

  function renderOutputs() {
    const outputs = [...(access?.outputs.values() || [])].filter((port) => port.state === 'connected');
    if (!outputId && outputs.length) {
      outputId = outputs[0].id;
      savePreferences();
    }
    outputSelect.replaceChildren(new Option('출력 장치 선택', ''));
    for (const port of outputs) outputSelect.append(new Option(port.name || port.id, port.id));
    outputSelect.value = outputs.some((port) => port.id === outputId) ? outputId : '';
    outputSelect.disabled = !outputs.length;
    if (access) {
      $('midiStatus').textContent = outputSelect.value ? '출력 준비됨' : 'MIDI 출력 장치를 선택하세요';
      if (!outputs.length) $('midiStatus').textContent = '연결된 MIDI 출력 장치 없음';
    }
    renderPads();
  }

  function renderPads() {
    const selected = presetSelect.value;
    $('midiPads').replaceChildren();
    presetSelect.replaceChildren();
    pads.forEach((preset, i) => {
      const button = document.createElement('button');
      const name = preset?.name || `패드 ${i + 1}`;
      button.type = 'button';
      button.className = 'btn';
      button.textContent = name;
      button.disabled = !preset || !outputSelect.value;
      if (preset) {
        button.onclick = () => send(preset);
        presetSelect.append(new Option(name, String(i)));
      }
      $('midiPads').append(button);
    });
    if ([...presetSelect.options].some((option) => option.value === selected)) presetSelect.value = selected;
    $('midiAddCue').disabled = !state.duration || !presetSelect.options.length;
  }

  function editPad() {
    const preset = pads[Number(padSelect.value)];
    $('midiName').value = preset?.name || '';
    $('midiType').value = preset?.type || 'cc';
    $('midiChannel').value = preset?.channel ?? 1;
    $('midiNumber').value = preset?.number ?? 0;
    $('midiValue').value = preset?.value ?? 127;
    updateValueField();
  }

  function updateValueField() {
    const program = $('midiType').value === 'program';
    $('midiValueLabel').hidden = program;
    $('midiValue').disabled = program;
  }

  function renderCues() {
    const list = $('midiCues');
    list.replaceChildren();
    $('midiCueCount').textContent = `(${cues.length})`;
    for (const cue of cues) {
      const row = document.createElement('li');
      const remove = document.createElement('button');
      const label = `${cue.time.toFixed(3)}초 · ${cue.name || cue.type}`;
      remove.className = 'btn';
      remove.type = 'button';
      remove.textContent = '삭제';
      remove.setAttribute('aria-label', `${label} 큐 삭제`);
      remove.onclick = () => {
        cues = cues.filter((item) => item !== cue);
        renderCues();
        persist();
      };
      row.append(label, remove);
      list.append(row);
    }
    $('midiAddCue').disabled = !state.duration || !presetSelect.options.length;
  }

  function loadCues(items) {
    cues = [];
    for (const item of Array.isArray(items) ? items : []) {
      const message = readMessage(item);
      if (message && Number.isFinite(item.time) && item.time >= 0) cues.push({ ...message, time: item.time });
    }
    cues.sort((a, b) => a.time - b.time);
    resetPosition();
    renderCues();
  }

  function resetPosition() {
    lastTime = audio.currentTime;
    includeStart = true;
  }

  function advance(time, ended = false) {
    if ((!ended && audio.paused) || audio.seeking) return;
    if (lastTime === null) resetPosition();
    if (time < lastTime) return;
    for (const cue of cues) {
      if (cue.time > time) break;
      if (cue.time > lastTime || (includeStart && cue.time === lastTime)) send(cue);
    }
    lastTime = time;
    includeStart = false;
  }

  $('midiConnect').onclick = async () => {
    if (!navigator.requestMIDIAccess) {
      $('midiStatus').textContent = '이 환경은 Web MIDI를 지원하지 않습니다';
      return;
    }
    $('midiConnect').disabled = true;
    try {
      access = await navigator.requestMIDIAccess({ sysex: false });
      access.onstatechange = renderOutputs;
      renderOutputs();
      $('midiConnect').textContent = 'MIDI 출력';
    } catch {
      $('midiStatus').textContent = 'MIDI 출력에 접근할 수 없습니다';
      $('midiConnect').disabled = false;
    }
  };
  outputSelect.onchange = () => {
    outputId = outputSelect.value;
    savePreferences();
    $('midiStatus').textContent = outputId ? '출력 준비됨' : 'MIDI 출력 장치를 선택하세요';
    renderPads();
  };
  padSelect.onchange = editPad;
  $('midiType').onchange = updateValueField;
  $('midiPreset').onsubmit = (event) => {
    event.preventDefault();
    const preset = readMessage({
      name: $('midiName').value.trim(),
      type: $('midiType').value,
      channel: $('midiChannel').valueAsNumber,
      number: $('midiNumber').valueAsNumber,
      value: $('midiValue').valueAsNumber,
    });
    if (!preset) return;
    pads[Number(padSelect.value)] = preset;
    savePreferences();
    renderPads();
  };
  $('midiClearPad').onclick = () => {
    pads[Number(padSelect.value)] = null;
    savePreferences();
    editPad();
    renderPads();
  };
  $('midiCurrentTime').onclick = () => { cueTime.value = audio.currentTime.toFixed(3); };
  $('midiCueForm').onsubmit = (event) => {
    event.preventDefault();
    const time = cueTime.valueAsNumber;
    const preset = presetSelect.value === '' ? null : pads[Number(presetSelect.value)];
    if (!state.duration || !preset || !Number.isFinite(time) || time < 0) return;
    if (time > Number(state.duration.toFixed(3))) {
      toast('음원 길이 안에서 큐 시간을 지정하세요');
      return;
    }
    cues.push({ ...preset, time: Math.min(time, state.duration) });
    cues.sort((a, b) => a.time - b.time);
    renderCues();
    persist();
  };
  audio.addEventListener('seeking', resetPosition);
  audio.addEventListener('ended', () => advance(audio.currentTime, true));
  for (let i = 0; i < PAD_COUNT; i++) padSelect.append(new Option(String(i + 1), String(i)));
  editPad();
  renderOutputs();
  renderCues();

  return { advance, loadCues, get cues() { return cues; } };
})();
