/* MIDI output presets. Loaded after app.js. */
(() => {
  const PAD_COUNT = 16;
  const PREFS_KEY = 'looppartner:midi';
  const statusBytes = new Map([
    ['cc', 0xb0], ['program', 0xc0], ['noteOn', 0x90], ['noteOff', 0x80],
  ]);
  const isInt = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
  const pads = Array(PAD_COUNT).fill(null);
  const outputSelect = $('midiOutput');
  const padSelect = $('midiPadIndex');
  let access;
  let outputId = '';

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
    $('midiPads').replaceChildren();
    pads.forEach((preset, i) => {
      const button = document.createElement('button');
      const name = preset?.name || `패드 ${i + 1}`;
      button.type = 'button';
      button.className = 'btn';
      button.textContent = name;
      button.title = name;
      button.disabled = !preset || !outputSelect.value;
      if (preset) {
        button.onclick = () => send(preset);
      }
      $('midiPads').append(button);
    });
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
  for (let i = 0; i < PAD_COUNT; i++) padSelect.append(new Option(String(i + 1), String(i)));
  editPad();
  renderOutputs();

  const toggle = $('btnMidi');
  const panel = $('midiPanel');
  toggle.onclick = () => {
    const open = panel.hidden;
    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.classList.toggle('active', open);
    window.loopPartnerWindow?.setMidiPanelOpen(open);
  };
  window.loopPartnerWindow?.setMidiPanelOpen(false);
})();
