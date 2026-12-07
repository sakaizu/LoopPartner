/* MIDI output presets. Loaded after app.js. */
(async () => {
  const COLUMNS = 4;
  const INITIAL_PADS = 8;
  const MAX_PADS = 20;
  const PALETTE = [
    ['로즈', '#ef718c'], ['코랄', '#f48b78'], ['피치', '#f9ad77'], ['골드', '#edbd59'], ['레몬', '#e4d977'],
    ['라임', '#b5d46b'], ['새싹', '#8fce82'], ['세이지', '#a4bd97'], ['민트', '#85d6b5'], ['아쿠아', '#6acabd'],
    ['시안', '#78cddc'], ['스카이', '#80bdeb'], ['블루', '#819dea'], ['페리윙클', '#a0a8f0'], ['라벤더', '#b5a0ed'],
    ['오키드', '#cc94de'], ['모브', '#ba8dad'], ['핑크', '#ee9cc2'], ['샌드', '#d6b89c'], ['슬레이트', '#9aa9b7'],
  ];
  const colors = PALETTE.map(([, color]) => color);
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
  const connectButton = $('midiConnect');
  const presetAdd = $('midiAddPreset');
  const rowAdd = $('midiAddRow');
  const shortcutInput = $('midiShortcut');
  const editor = $('midiPreset');
  const palette = $('midiColor');
  const colorTrigger = $('midiColorTrigger');
  const paste = $('midiPastePad');
  const lastSent = $('midiLastSent');
  const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
  const flashes = new WeakMap();
  const preferenceStore = window.loopPartnerMidi;
  const newPadId = () => Array.from(crypto.getRandomValues(new Uint32Array(4)), (value) => value.toString(16).padStart(8, '0')).join('');
  const emptyPad = (color) => ({ id: newPadId(), name: '', color, shortcut: '', message: null });
  let presets = [{ name: '프리셋 1', pads: newPads(INITIAL_PADS) }];
  let activePreset = 0;
  let selectedPad = 0;
  let access;
  let outputId = '';
  let drag;
  let dropTarget;
  let clipboard;

  function newPads(count, existing = []) {
    const used = new Set(existing.map((pad) => pad?.color));
    const available = colors.filter((color) => !used.has(color));
    return Array.from({ length: count }, () => {
      const index = Math.floor(Math.random() * available.length);
      return emptyPad(available.splice(index, 1)[0]);
    });
  }

  function nearestColor(color) {
    if (!/^#[0-9a-f]{6}$/i.test(color)) return null;
    const distance = (candidate) => [1, 3, 5].reduce((sum, offset) => {
      const channel = parseInt(color.slice(offset, offset + 2), 16);
      const sample = parseInt(candidate.slice(offset, offset + 2), 16);
      return sum + (channel - sample) ** 2;
    }, 0);
    return colors.reduce((closest, candidate) => distance(candidate) < distance(closest) ? candidate : closest);
  }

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
      id: typeof pad.id === 'string' && /^[a-f0-9]{32}$/.test(pad.id) ? pad.id : newPadId(),
      name: typeof pad.name === 'string' ? pad.name.slice(0, 40) : '',
      color: nearestColor(pad.color),
      shortcut: typeof pad.shortcut === 'string' && /^(Shift\+)?[A-Z0-9]$/.test(pad.shortcut)
        && !reservedKeys.test(pad.shortcut) ? pad.shortcut : '',
      message: readMessage(legacy ? pad : pad.message),
    };
  }

  function readPads(items, legacy = false) {
    if (!Array.isArray(items)) return newPads(INITIAL_PADS);
    const source = items.slice(0, MAX_PADS);
    if (legacy) {
      // Previous versions had 16 slots, including empty trailing slots.
      while (source.length && !source.at(-1)) source.pop();
    }
    const count = Math.max(legacy ? INITIAL_PADS : 0, Math.ceil(source.length / COLUMNS) * COLUMNS);
    const pads = Array.from({ length: count }, (_, index) => readPad(source[index], legacy));
    const fresh = newPads(pads.filter((pad) => !pad?.color).length, pads);
    return pads.map((pad) => {
      if (pad?.color) return pad;
      const replacement = fresh.shift();
      return pad ? { ...pad, color: replacement.color } : replacement;
    });
  }

  try {
    const appPreferences = await preferenceStore?.loadPreferences();
    const saved = appPreferences ?? JSON.parse(localStorage.getItem(PREFS_KEY) || '{}');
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
    if ((preferenceStore && !appPreferences) || JSON.stringify(saved.presets) !== JSON.stringify(presets)) savePreferences();
  } catch { /* Use defaults when preferences are unavailable. */ }

  function savePreferences() {
    const preferences = { presets, activePreset, outputId };
    if (preferenceStore) {
      preferenceStore.savePreferences(preferences).catch(() => toast('MIDI 프리셋 설정을 저장하지 못했습니다.'));
      return;
    }
    try { localStorage.setItem(PREFS_KEY, JSON.stringify(preferences)); }
    catch { /* Preferences still work until reload. */ }
  }

  function triggerPad(index, preset = presets[activePreset]) {
    if (preset === presets[activePreset] && !panel.hidden) {
      const button = grid.querySelectorAll('.midi-pad-select')[index];
      flashes.get(button)?.cancel();
      flashes.set(button, button.animate([
        { filter: 'brightness(1.32)', transform: reducedMotion.matches ? 'none' : 'scale(.97)' },
        { filter: 'brightness(1)', transform: 'none' },
      ], { duration: 220, easing: 'ease-out' }));
    }
    const { name, message } = preset.pads[index];
    if (!message) return;
    const output = access?.outputs.get(outputId);
    if (output?.state !== 'connected') {
      $('midiStatus').textContent = 'MIDI 출력 장치를 연결하고 선택하세요';
      return;
    }
    const bytes = [statusBytes.get(message.type) + message.channel - 1, message.number];
    if (message.type !== 'program') bytes.push(message.value);
    try {
      output.send(bytes);
      showOutputStatus();
      const label = name ? `패드 ${padLetter(index)} (${name})` : `패드 ${padLetter(index)}`;
      lastSent.textContent = `${preset.name} · ${label} · 채널 ${message.channel} · ${describeMessage(message)}`;
    } catch {
      $('midiStatus').textContent = 'MIDI 신호를 보내지 못했습니다';
    }
  }

  function describeMessage({ type, number, value }) {
    if (type === 'cc') return `CC ${number} · 값 ${value}`;
    if (type === 'program') return `Program Change ${number}`;
    const noteType = type === 'noteOn' && value > 0 ? 'Note On' : 'Note Off';
    return `${noteType} ${number} · 벨로시티 ${value}`;
  }

  function showOutputStatus() {
    if (!access) return;
    $('midiStatus').textContent = outputSelect.value ? '출력 준비됨' : '연결된 MIDI 출력 장치 없음';
  }

  function renderOutputs() {
    const outputs = [...(access?.outputs.values() || [])].filter((port) => port.state === 'connected');
    if (outputs.length && !outputs.some((port) => port.id === outputId)) {
      outputId = outputs[0].id;
      savePreferences();
    }
    const options = outputs.map((port) => new Option(port.name || port.id, port.id));
    outputSelect.replaceChildren(...(options.length ? options : [new Option('출력 장치 없음', '')]));
    outputSelect.value = outputs.length ? outputId : '';
    outputSelect.disabled = !outputs.length;
    showOutputStatus();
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
        refreshMarkerMidiLabels();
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
    const rows = [];
    for (let start = 0; start < pads.length; start += COLUMNS) {
      const rowIndex = start / COLUMNS;
      const row = document.createElement('div');
      row.className = 'midi-row';
      row.append(...pads.slice(start, start + COLUMNS).map((pad, offset) => createPad(pad, start + offset)));
      const handle = document.createElement('div');
      handle.className = 'midi-row-handle';
      handle.innerHTML = `
        <span class="midi-row-grip" title="드래그하여 행 이동" draggable="true"></span>
        <button type="button" class="midi-row-delete" title="행 삭제">×</button>`;
      const [grip, remove] = handle.children;
      remove.setAttribute('aria-label', `${padLetter(start)}–${padLetter(start + COLUMNS - 1)} 행 삭제`);
      remove.onclick = () => deleteRow(rowIndex);
      attachDrag(grip, row, 'row', rowIndex, moveRow);
      row.append(handle);
      rows.push(row);
    }
    grid.replaceChildren(...rows);
    rowAdd.disabled = pads.length >= MAX_PADS;
    rowAdd.title = rowAdd.disabled ? '최대 20개 패드' : '패드 4개 추가';
  }

  function createPad(pad, index) {
    const card = document.createElement('div');
    card.className = 'midi-pad';
    card.innerHTML = `
      <button type="button" class="midi-pad-select" aria-controls="midiPreset" draggable="true">
        <span class="midi-pad-letter"></span>
        <span class="midi-pad-name"></span>
        <span class="midi-pad-shortcut"></span>
      </button>`;
    const select = card.firstElementChild;
    paintPad(card, pad, index);
    select.setAttribute('aria-pressed', String(index === selectedPad));
    select.onclick = () => {
      selectPad(index);
      triggerPad(index);
    };
    attachDrag(select, card, 'pad', index, swapPads);
    return card;
  }

  function paintPad(card, pad, index) {
    const select = card.firstElementChild;
    const letter = padLetter(index);
    card.style.setProperty('--pad-color', pad.color);
    const label = pad?.name ? `패드 ${letter} · ${pad.name}` : `패드 ${letter}`;
    select.children[0].textContent = letter;
    select.children[1].textContent = pad?.name || '';
    select.children[2].textContent = pad?.shortcut || '';
    select.title = label;
    select.setAttribute('aria-label', label);
  }

  function clearDrag() {
    drag?.source.classList.remove('dragging');
    dropTarget?.classList.remove('midi-drop-target');
    drag = dropTarget = null;
  }

  function attachDrag(handle, target, type, index, move) {
    handle.ondragstart = (event) => {
      event.stopPropagation();
      clearDrag();
      drag = { type, index, source: target };
      target.classList.add('dragging');
      event.dataTransfer.effectAllowed = type === 'pad' ? 'linkMove' : 'move';
      event.dataTransfer.setData('application/x-looppartner-midi-drag', type);
    };
    handle.ondragend = clearDrag;
    target.ondragover = (event) => {
      if (drag?.type !== type || drag.index === index) return;
      event.preventDefault();
      event.stopPropagation();
      event.dataTransfer.dropEffect = 'move';
      if (dropTarget === target) return;
      dropTarget?.classList.remove('midi-drop-target');
      dropTarget = target;
      target.classList.add('midi-drop-target');
    };
    target.ondragleave = (event) => {
      if (dropTarget !== target || target.contains(event.relatedTarget)) return;
      target.classList.remove('midi-drop-target');
      dropTarget = null;
    };
    target.ondrop = (event) => {
      if (drag?.type !== type || drag.index === index) return;
      event.preventDefault();
      event.stopPropagation();
      const from = drag.index;
      clearDrag();
      move(from, index);
    };
  }

  function updatePadLayout() {
    savePreferences();
    renderPads();
    $('midiPadHeading').textContent = `패드 ${padLetter(selectedPad)} 설정`;
    refreshMarkerMidiLabels();
  }

  function swapPads(from, to) {
    const { pads } = presets[activePreset];
    [pads[from], pads[to]] = [pads[to], pads[from]];
    if (selectedPad === from) selectedPad = to;
    else if (selectedPad === to) selectedPad = from;
    updatePadLayout();
  }

  function moveRow(from, to) {
    const preset = presets[activePreset];
    const rows = [];
    for (let start = 0; start < preset.pads.length; start += COLUMNS) {
      rows.push(preset.pads.slice(start, start + COLUMNS));
    }
    const selectedRow = rows[Math.floor(selectedPad / COLUMNS)];
    const [moved] = rows.splice(from, 1);
    rows.splice(to, 0, moved);
    selectedPad = rows.indexOf(selectedRow) * COLUMNS + selectedPad % COLUMNS;
    preset.pads = rows.flat();
    updatePadLayout();
  }

  function deleteRow(index) {
    const { pads } = presets[activePreset];
    const start = index * COLUMNS;
    const end = start + COLUMNS;
    if (pads.slice(start, end).some((pad) => pad.name || pad.shortcut || pad.message) &&
        !confirm(`${padLetter(start)}–${padLetter(end - 1)} 행과 그 안의 패드를 삭제할까요?`)) return;
    pads.splice(start, COLUMNS);
    const removedSelection = selectedPad >= start && selectedPad < end;
    if (selectedPad >= end) {
      selectedPad -= COLUMNS;
    } else if (removedSelection) {
      selectedPad = Math.min(start + selectedPad % COLUMNS, Math.max(0, pads.length - 1));
    }
    updatePadLayout();
    if (removedSelection) editPad();
    const rows = grid.children;
    (rows[Math.min(index, rows.length - 1)]?.querySelector('.midi-row-delete') || rowAdd).focus();
  }

  function selectPad(index) {
    if (selectedPad === index) return;
    const buttons = grid.querySelectorAll('.midi-pad-select');
    buttons[selectedPad].setAttribute('aria-pressed', 'false');
    selectedPad = index;
    buttons[selectedPad].setAttribute('aria-pressed', 'true');
    editPad();
  }

  function updatePad(changes) {
    const pad = presets[activePreset].pads[selectedPad];
    if (!pad) return;
    Object.assign(pad, changes);
    savePreferences();
    paintPad(grid.querySelectorAll('.midi-pad')[selectedPad], pad, selectedPad);
    if ('name' in changes) refreshMarkerMidiLabels();
  }

  function syncPalette(color) {
    const picked = PALETTE.find(([, value]) => value === color);
    colorTrigger.style.setProperty('--swatch', color || 'transparent');
    colorTrigger.setAttribute('aria-label', picked ? `패드 색상: ${picked[0]}` : '패드 색상');
    for (const swatch of palette.children) {
      swatch.setAttribute('aria-pressed', String(swatch.dataset.color === color));
    }
  }

  function setPaletteOpen(open) {
    palette.hidden = !open;
    colorTrigger.setAttribute('aria-expanded', String(open));
  }

  function editPad() {
    const { pads } = presets[activePreset];
    const pad = pads[selectedPad];
    editor.hidden = !pads.length;
    $('midiPadHeading').textContent = `패드 ${padLetter(selectedPad)} 설정`;
    $('midiName').value = pad?.name || '';
    setPaletteOpen(false);
    syncPalette(pad?.color);
    shortcutInput.value = pad?.shortcut || '';
    $('midiType').value = pad?.message?.type || '';
    $('midiChannel').value = pad?.message?.channel ?? 1;
    $('midiNumber').value = pad?.message?.number ?? 0;
    $('midiValue').value = pad?.message?.value ?? 127;
    updateMessageFields();
    paste.disabled = !clipboard;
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
    if (event.key === 'Tab' || event.key === ' ' || event.isComposing) return;
    event.preventDefault();
    if (event.key === 'Backspace' || event.key === 'Delete') {
      shortcutInput.value = '';
      updatePad({ shortcut: '' });
      return;
    }
    const shortcut = shortcutFor(event);
    if (!shortcut) return;
    if (reservedKeys.test(shortcut)) {
      toast('플레이어 단축키입니다. Shift와 함께 누르거나 다른 키를 선택하세요.');
      return;
    }
    if (shortcutInUse(shortcut)) {
      toast('이 프리셋의 다른 패드에서 사용 중인 단축키입니다.');
      return;
    }
    shortcutInput.value = shortcut;
    updatePad({ shortcut });
  };

  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.isComposing ||
        document.querySelector('dialog[open]') || !$('libModal').classList.contains('hidden')) return;
    const shortcut = shortcutFor(event);
    if (!shortcut || reservedKeys.test(shortcut)) return;
    const numberField = event.target.matches?.('input[type="number"]');
    if (isShortcutTextEntry(event.target) && (!numberField || /^[0-9eE+.,-]$/.test(event.key))) return;
    const index = presets[activePreset].pads.findIndex((pad) => pad.shortcut === shortcut);
    if (index < 0) return;
    event.preventDefault();
    if (!event.repeat) triggerPad(index);
  }, true);
  presetAdd.onclick = () => {
    const names = new Set(presets.map((preset) => preset.name));
    let number = presets.length + 1;
    while (names.has(`프리셋 ${number}`)) number++;
    presets.push({ name: `프리셋 ${number}`, pads: newPads(INITIAL_PADS) });
    selectPreset(presets.length - 1);
  };
  rowAdd.onclick = () => {
    const { pads } = presets[activePreset];
    if (pads.length >= MAX_PADS) return;
    selectedPad = pads.length;
    pads.push(...newPads(COLUMNS, pads));
    savePreferences();
    renderPads();
    editPad();
    grid.querySelectorAll('.midi-pad-select')[selectedPad].focus();
  };

  async function connectMidi() {
    if (!navigator.requestMIDIAccess) {
      $('midiStatus').textContent = '이 환경은 Web MIDI를 지원하지 않습니다';
      return;
    }
    if (access || connectButton.disabled) return;
    connectButton.disabled = true;
    $('midiStatus').textContent = 'MIDI 출력 장치 확인 중…';
    try {
      access = await navigator.requestMIDIAccess({ sysex: false });
      access.onstatechange = renderOutputs;
      renderOutputs();
      connectButton.hidden = true;
    } catch {
      $('midiStatus').textContent = 'MIDI 출력에 접근할 수 없습니다';
      connectButton.hidden = false;
      connectButton.disabled = false;
    }
  }
  connectButton.onclick = connectMidi;
  outputSelect.onchange = () => {
    outputId = outputSelect.value;
    savePreferences();
    showOutputStatus();
  };

  function shortcutInUse(shortcut) {
    return shortcut && presets[activePreset].pads.some((pad, index) => index !== selectedPad && pad.shortcut === shortcut);
  }

  function saveMessage() {
    const type = $('midiType').value;
    const message = readMessage({
      type,
      channel: $('midiChannel').valueAsNumber,
      number: $('midiNumber').valueAsNumber,
      value: $('midiValue').valueAsNumber,
    });
    if (type && !message) return;
    updatePad({ message });
  }

  $('midiName').oninput = (event) => updatePad({ name: event.target.value.trim() });
  $('midiType').onchange = () => {
    const message = presets[activePreset].pads[selectedPad].message;
    // A partially edited number should not block changing the message type.
    for (const [id, key, fallback] of [['midiChannel', 'channel', 1], ['midiNumber', 'number', 0], ['midiValue', 'value', 127]]) {
      if (!$(id).value || !$(id).validity.valid) $(id).value = message?.[key] ?? fallback;
    }
    updateMessageFields();
    saveMessage();
  };
  for (const id of ['midiChannel', 'midiNumber', 'midiValue']) {
    $(id).oninput = saveMessage;
    $(id).onblur = () => {
      if ($(id).value && $(id).validity.valid) return;
      const message = presets[activePreset].pads[selectedPad]?.message;
      const [key, fallback] = { midiChannel: ['channel', 1], midiNumber: ['number', 0], midiValue: ['value', 127] }[id];
      $(id).value = message?.[key] ?? fallback;
    };
  }
  for (const [name, color] of PALETTE) {
    const swatch = document.createElement('button');
    swatch.type = 'button';
    swatch.dataset.color = color;
    swatch.style.setProperty('--swatch', color);
    swatch.title = name;
    swatch.setAttribute('aria-label', name);
    swatch.onclick = () => {
      updatePad({ color });
      syncPalette(color);
      setPaletteOpen(false);
      colorTrigger.focus();
    };
    palette.append(swatch);
  }
  colorTrigger.onclick = () => setPaletteOpen(palette.hidden);
  const picker = colorTrigger.parentElement;
  document.addEventListener('pointerdown', (event) => {
    if (!palette.hidden && !picker.contains(event.target)) setPaletteOpen(false);
  });
  picker.addEventListener('keydown', (event) => {
    if (event.key !== 'Escape' || palette.hidden) return;
    event.preventDefault();
    setPaletteOpen(false);
    colorTrigger.focus();
  });
  $('midiCopyPad').onclick = () => {
    const { name, color, shortcut, message } = presets[activePreset].pads[selectedPad];
    clipboard = structuredClone({ name, color, shortcut, message });
    paste.disabled = false;
    toast('패드 설정을 복사했습니다.');
  };
  paste.onclick = () => {
    if (!clipboard) return;
    const copied = structuredClone(clipboard);
    if (shortcutInUse(copied.shortcut)) {
      copied.shortcut = presets[activePreset].pads[selectedPad].shortcut;
      toast('복사한 단축키가 이미 사용 중이어서 기존 단축키를 유지했습니다.');
    }
    updatePad(copied);
    editPad();
  };

  renderTabs();
  renderPads();
  editPad();
  renderOutputs();
  const toggle = $('btnMidi');
  toggle.onclick = () => {
    const open = panel.hidden;
    panel.hidden = !open;
    if (!open) setPaletteOpen(false);
    toggle.setAttribute('aria-expanded', String(open));
    toggle.classList.toggle('active', open);
    window.loopPartnerWindow?.setMidiPanelOpen(open);
  };
  window.loopPartnerWindow?.setMidiPanelOpen(false);

  function findPad(id) {
    for (const preset of presets) {
      const index = preset.pads.findIndex((pad) => pad.id === id);
      if (index >= 0) return { preset, index };
    }
    return null;
  }

  window.loopPartnerMidiPads = {
    draggedPad() {
      if (drag?.type !== 'pad') return null;
      const pad = presets[activePreset].pads[drag.index];
      return { id: pad.id, name: pad.name || `패드 ${padLetter(drag.index)}` };
    },
    name(id) {
      const match = findPad(id);
      if (!match) return null;
      const { preset, index } = match;
      return preset.pads[index].name || `패드 ${padLetter(index)}`;
    },
    trigger(id) {
      const match = findPad(id);
      if (match) triggerPad(match.index, match.preset);
    },
  };
  refreshMarkerMidiLabels();
  void connectMidi();
})();
