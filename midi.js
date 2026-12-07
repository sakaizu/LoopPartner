/* MIDI output presets. Loaded after app.js. */
(() => {
  const COLUMNS = 4;
  const INITIAL_PADS = 8;
  const MAX_PADS = 20;
  const DEFAULT_COLOR = '#444444';
  const PREFS_KEY = 'looppartner:midi';
  const statusBytes = new Map([
    ['cc', 0xb0], ['program', 0xc0], ['noteOn', 0x90], ['noteOff', 0x80],
  ]);
  const reservedKeys = /^[0-9FILOR]$/;
  const isInt = (n, min, max) => Number.isInteger(n) && n >= min && n <= max;
  const padLetter = (index) => String.fromCharCode(65 + index);
  const grid = $('midiPads');
  const panel = $('midiPanel');
  const outputSelect = $('midiOutput');
  const presetAdd = $('midiAddPreset');
  const rowAdd = $('midiAddRow');
  const shortcutInput = $('midiShortcut');
  let presets = [{ name: '프리셋 1', pads: Array(INITIAL_PADS).fill(null) }];
  let activePreset = 0;
  let selectedPad = 0;
  let access;
  let outputId = '';

  function readMessage(message) {
    if (!message || !statusBytes.has(message.type) ||
        !isInt(message.channel, 1, 16) || !isInt(message.number, 0, 127) ||
        (message.type !== 'program' && !isInt(message.value, 0, 127))) return null;
    return {
      type: message.type,
      channel: message.channel,
      number: message.number,
      value: message.type === 'program' ? 0 : message.value,
    };
  }

  function readPad(pad, legacy = false) {
    if (!pad || typeof pad !== 'object') return null;
    return {
      name: typeof pad.name === 'string' ? pad.name.slice(0, 40) : '',
      color: /^#[0-9a-f]{6}$/i.test(pad.color) ? pad.color : DEFAULT_COLOR,
      shortcut: typeof pad.shortcut === 'string' && /^(Shift\+)?[A-Z0-9]$/.test(pad.shortcut)
        && !reservedKeys.test(pad.shortcut) ? pad.shortcut : '',
      message: readMessage(legacy ? pad : pad.message),
    };
  }

  function readPads(items, legacy = false) {
    const source = Array.isArray(items) ? items.slice(0, MAX_PADS) : [];
    if (legacy) {
      // Previous versions had 16 slots, including empty trailing slots.
      while (source.length && !source.at(-1)) source.pop();
    }
    const count = Math.max(INITIAL_PADS, Math.ceil(source.length / COLUMNS) * COLUMNS);
    return Array.from({ length: count }, (_, index) => readPad(source[index], legacy));
  }

  try {
    const saved = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
    if (typeof saved.outputId === 'string') outputId = saved.outputId;
    if (Array.isArray(saved.presets) && saved.presets.length) {
      presets = saved.presets.map((preset, index) => ({
        name: typeof preset?.name === 'string' && preset.name.trim() ? preset.name.trim() : `프리셋 ${index + 1}`,
        pads: readPads(preset?.pads),
      }));
      if (isInt(saved.activePreset, 0, presets.length - 1)) activePreset = saved.activePreset;
    } else if (Array.isArray(saved.pads)) {
      presets[0].pads = readPads(saved.pads, true);
    }
  } catch { /* Use defaults when preferences are unavailable. */ }

  function savePreferences() {
    try { localStorage.setItem(PREFS_KEY, JSON.stringify({ presets, activePreset, outputId })); }
    catch { /* Preferences still work until reload. */ }
  }

  function send(message) {
    const output = access?.outputs.get(outputId);
    if (!message || output?.state !== 'connected') return;
    const bytes = [statusBytes.get(message.type) + message.channel - 1, message.number];
    if (message.type !== 'program') bytes.push(message.value);
    try { output.send(bytes); }
    catch { $('midiStatus').textContent = 'MIDI 신호를 보내지 못했습니다'; }
  }

  function showOutputStatus() {
    if (!access) return;
    $('midiStatus').textContent = outputSelect.disabled ? '연결된 MIDI 출력 장치 없음'
      : outputSelect.value ? '출력 준비됨' : 'MIDI 출력 장치를 선택하세요';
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
    showOutputStatus();
    renderPads();
  }

  function renderTabs() {
    const tabs = presets.map((preset, index) => {
      const item = document.createElement('div');
      item.className = 'loopset-item';
      item.innerHTML = `
        <button type="button" class="loopset-tab" aria-controls="midiPresetBody"></button>
        <button type="button" class="rename" title="이름 변경">✎</button>
        <button type="button" class="clear" title="프리셋 삭제">✕</button>`;
      const [tab, rename, remove] = item.children;
      tab.setAttribute('aria-pressed', String(index === activePreset));
      remove.disabled = presets.length === 1;
      if (remove.disabled) remove.title = '프리셋은 하나 이상 필요합니다';

      const showName = () => {
        tab.textContent = tab.title = preset.name;
        rename.setAttribute('aria-label', `${preset.name} 이름 변경`);
        remove.setAttribute('aria-label', `${preset.name} 삭제`);
      };
      showName();
      tab.onclick = () => {
        if (index !== activePreset) selectPreset(index);
      };
      rename.onclick = () => editName(tab, preset.name, 'MIDI 프리셋 이름', (name) => {
        if (!name) return;
        preset.name = name;
        showName();
        savePreferences();
      });
      remove.onclick = () => {
        if (presets.length === 1 || !confirm(`"${preset.name}" 프리셋과 그 안의 패드를 삭제할까요?`)) return;
        presets.splice(index, 1);
        if (index === activePreset) {
          selectPreset(Math.min(index, presets.length - 1));
        } else {
          if (index < activePreset) activePreset--;
          savePreferences();
          renderTabs().focus();
        }
      };
      return item;
    });
    presetAdd.parentElement.replaceChildren(...tabs, presetAdd);
    return tabs[activePreset].firstElementChild;
  }

  function selectPreset(index) {
    activePreset = index;
    selectedPad = 0;
    savePreferences();
    renderTabs().focus();
    renderPads();
    editPad();
  }

  function renderPads() {
    const { pads } = presets[activePreset];
    grid.replaceChildren(...pads.map((pad, index) => {
      const letter = padLetter(index);
      const card = document.createElement('div');
      card.className = 'midi-pad';
      if (pad) card.style.setProperty('--pad-color', pad.color);
      card.innerHTML = `
        <button type="button" class="midi-pad-select" aria-controls="midiPreset">
          <span class="midi-pad-letter"></span>
          <span class="midi-pad-name"></span>
          <span class="midi-pad-shortcut"></span>
        </button>
        <button type="button" class="midi-pad-send">▶</button>`;
      const [select, trigger] = card.children;
      const label = pad?.name ? `패드 ${letter} · ${pad.name}` : `패드 ${letter}`;
      select.children[0].textContent = letter;
      select.children[1].textContent = pad?.name || '';
      select.children[2].textContent = pad?.shortcut || '';
      select.title = label;
      select.setAttribute('aria-label', label);
      select.setAttribute('aria-pressed', String(index === selectedPad));
      select.onclick = () => selectPad(index);
      trigger.hidden = !pad?.message;
      trigger.disabled = !outputSelect.value;
      trigger.title = `${label} MIDI 송신${pad?.shortcut ? ` (${pad.shortcut})` : ''}`;
      trigger.setAttribute('aria-label', trigger.title);
      if (pad?.shortcut) trigger.setAttribute('aria-keyshortcuts', pad.shortcut);
      trigger.onclick = () => send(pad?.message);
      return card;
    }));
    rowAdd.disabled = pads.length >= MAX_PADS;
    rowAdd.title = rowAdd.disabled ? '최대 20개 패드' : '패드 4개 추가';
  }

  function selectPad(index) {
    if (selectedPad === index) return;
    grid.children[selectedPad].firstElementChild.setAttribute('aria-pressed', 'false');
    selectedPad = index;
    grid.children[selectedPad].firstElementChild.setAttribute('aria-pressed', 'true');
    editPad();
  }

  function editPad() {
    const pad = presets[activePreset].pads[selectedPad];
    $('midiPadHeading').textContent = `패드 ${padLetter(selectedPad)} 설정`;
    $('midiName').value = pad?.name || '';
    $('midiColor').value = pad?.color || DEFAULT_COLOR;
    shortcutInput.value = pad?.shortcut || '';
    $('midiType').value = pad?.message?.type || '';
    $('midiChannel').value = pad?.message?.channel ?? 1;
    $('midiNumber').value = pad?.message?.number ?? 0;
    $('midiValue').value = pad?.message?.value ?? 127;
    updateMessageFields();
  }

  function updateMessageFields() {
    const type = $('midiType').value;
    for (const id of ['midiChannel', 'midiNumber', 'midiValue']) {
      const hidden = !type || (id === 'midiValue' && type === 'program');
      $(id + 'Label').hidden = hidden;
      $(id).disabled = hidden;
    }
  }

  function shortcutFor(event) {
    if (event.altKey || event.ctrlKey || event.metaKey) return '';
    const match = /^(?:Key|Digit)([A-Z0-9])$/.exec(event.code);
    return match ? (event.shiftKey ? 'Shift+' : '') + match[1] : '';
  }

  shortcutInput.onkeydown = (event) => {
    if (event.key === 'Tab' || event.isComposing) return;
    event.preventDefault();
    if (event.key === 'Backspace' || event.key === 'Delete') {
      shortcutInput.value = '';
      return;
    }
    const shortcut = shortcutFor(event);
    if (!shortcut) return;
    if (reservedKeys.test(shortcut)) {
      toast('플레이어 단축키입니다. Shift와 함께 누르거나 다른 키를 선택하세요.');
      return;
    }
    shortcutInput.value = shortcut;
  };

  document.addEventListener('keydown', (event) => {
    if (panel.hidden || event.defaultPrevented || event.isComposing ||
        event.target.closest?.('input, select, textarea, [contenteditable]') ||
        document.querySelector('dialog[open]') || !$('libModal').classList.contains('hidden')) return;
    const shortcut = shortcutFor(event);
    if (!shortcut || reservedKeys.test(shortcut)) return;
    const pad = presets[activePreset].pads.find((item) => item?.shortcut === shortcut);
    if (!pad?.message || !outputSelect.value) return;
    event.preventDefault();
    if (!event.repeat) send(pad.message);
  }, true);

  presetAdd.onclick = () => {
    const names = new Set(presets.map((preset) => preset.name));
    let number = presets.length + 1;
    while (names.has(`프리셋 ${number}`)) number++;
    presets.push({ name: `프리셋 ${number}`, pads: Array(INITIAL_PADS).fill(null) });
    selectPreset(presets.length - 1);
  };
  rowAdd.onclick = () => {
    const { pads } = presets[activePreset];
    if (pads.length >= MAX_PADS) return;
    selectedPad = pads.length;
    pads.push(...Array(COLUMNS).fill(null));
    savePreferences();
    renderPads();
    editPad();
    grid.children[selectedPad].firstElementChild.focus();
  };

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
    showOutputStatus();
    renderPads();
  };
  $('midiType').onchange = updateMessageFields;
  $('midiPreset').onsubmit = (event) => {
    event.preventDefault();
    const { pads } = presets[activePreset];
    const shortcut = shortcutInput.value;
    if (shortcut && pads.some((pad, index) => index !== selectedPad && pad?.shortcut === shortcut)) {
      toast('이 프리셋의 다른 패드에서 사용 중인 단축키입니다.');
      shortcutInput.focus();
      return;
    }
    const type = $('midiType').value;
    const message = readMessage({
      type,
      channel: $('midiChannel').valueAsNumber,
      number: $('midiNumber').valueAsNumber,
      value: $('midiValue').valueAsNumber,
    });
    if (type && !message) return;
    pads[selectedPad] = { name: $('midiName').value.trim(), color: $('midiColor').value, shortcut, message };
    savePreferences();
    renderPads();
  };
  $('midiClearPad').onclick = () => {
    presets[activePreset].pads[selectedPad] = null;
    savePreferences();
    editPad();
    renderPads();
  };

  renderTabs();
  editPad();
  renderOutputs();
  const toggle = $('btnMidi');
  toggle.onclick = () => {
    const open = panel.hidden;
    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    toggle.classList.toggle('active', open);
    window.loopPartnerWindow?.setMidiPanelOpen(open);
  };
  window.loopPartnerWindow?.setMidiPanelOpen(false);
})();
