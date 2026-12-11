/* ============================================================
   LoopPartner — Electron 메인 프로세스
   - 내장 HTTP 서버(server.js)를 시작한 뒤 BrowserWindow 열기
   - 패키징 시 PracticeFiles → ~/Documents/LoopPartner/PracticeFiles
   ============================================================ */

const { app, BrowserWindow, ipcMain, Menu, screen, session, systemPreferences } = require('electron');
const path = require('path');
const http = require('http');
const fs = require('fs');
const { checkYouTubeTools, installYouTubeTools } = require('./youtube-tools');

const PORT = Number(process.env.PORT) || 4178;
const APP_ORIGIN = `http://localhost:${PORT}`;
const MIDI_PANEL_WIDTH = 480;

// 패키지 앱일 때만 PracticeFiles 위치를 Documents 아래로 이동
if (app.isPackaged) {
  process.env.LOOPPARTNER_LIB = path.join(
    app.getPath('documents'), 'LoopPartner', 'PracticeFiles'
  );
}

// 서버 시작 (server.js 가 require 되는 순간 listen 시작)
require('./server');

let mainWindow;

/** 서버가 응답할 때까지 최대 10초 대기 */
function waitForServer() {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 10000;
    const check = () => {
      const req = http.get(`http://localhost:${PORT}/`, () => {
        req.destroy();
        resolve();
      });
      req.setTimeout(200, () => req.destroy());
      req.on('error', () => {
        if (Date.now() > deadline) return reject(new Error('서버 시작 타임아웃'));
        setTimeout(check, 150);
      });
    };
    check();
  });
}

/** 오디오 입력과 MIDI 권한은 내장 서버 출처에 한해 허용한다. */
function setupMediaPermissions() {
  const isOurs = (url) => {
    try { return new URL(url).origin === APP_ORIGIN; }
    catch { return false; }
  };
  let microphoneRequest;

  // Electron 33의 Chromium은 sysex: false 요청도 midiSysex 권한으로 전달한다.
  const isMidi = (permission) => permission === 'midi' || permission === 'midiSysex';
  session.defaultSession.setPermissionCheckHandler((_wc, permission, requestingOrigin) =>
    (permission === 'media' || isMidi(permission)) && isOurs(requestingOrigin));

  session.defaultSession.setPermissionRequestHandler(async (wc, permission, callback, details) => {
    if (!isOurs(details.requestingUrl || wc?.getURL())) return callback(false);
    if (isMidi(permission)) return callback(details.isMainFrame);
    if (permission !== 'media') return callback(false);
    if (process.platform !== 'darwin') return callback(true);
    try {
      if (details.mediaTypes && !details.mediaTypes.includes('audio')) return callback(false);
      const status = systemPreferences.getMediaAccessStatus('microphone');
      if (!microphoneRequest && status !== 'not-determined') return callback(status === 'granted');
      microphoneRequest ??= systemPreferences.askForMediaAccess('microphone').finally(() => {
        microphoneRequest = undefined;
      });
      callback(await microphoneRequest);
    } catch {
      callback(false);
    }
  });
}

async function createWindow() {
  await waitForServer();

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    title: 'LoopPartner',
    webPreferences: {
      nodeIntegration: false,
      contextIsolation: true,
      preload: path.join(__dirname, 'preload.js'),
    },
  });

  mainWindow.loadURL(APP_ORIGIN);
  mainWindow.on('closed', () => { mainWindow = null; });
}

function isAppFrame(event) {
  return !!mainWindow && event.sender === mainWindow.webContents &&
    event.senderFrame === mainWindow.webContents.mainFrame &&
    !!event.senderFrame?.url.startsWith(`${APP_ORIGIN}/`);
}

function setupYouTubeTools() {
  let installation;
  ipcMain.handle('youtube-tools-check', (event) => {
    if (!isAppFrame(event)) throw new Error('Invalid YouTube tools request');
    return checkYouTubeTools();
  });
  ipcMain.handle('youtube-tools-install', (event) => {
    if (!isAppFrame(event)) throw new Error('Invalid YouTube tools request');
    installation ??= installYouTubeTools().finally(() => { installation = undefined; });
    return installation;
  });
}

function setupMidiPreferences() {
  const directory = app.getPath('userData');
  const file = path.join(directory, 'midi-preferences.json');
  ipcMain.handle('midi-preferences-load', (event) => {
    if (!isAppFrame(event)) throw new Error('Invalid MIDI preferences request');
    try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  });
  ipcMain.handle('midi-preferences-save', (event, preferences) => {
    if (!isAppFrame(event) || !Array.isArray(preferences?.presets)) {
      throw new Error('Invalid MIDI preferences request');
    }
    fs.mkdirSync(directory, { recursive: true });
    const temporary = `${file}.${process.pid}.tmp`;
    try {
      fs.writeFileSync(temporary, JSON.stringify(preferences), { mode: 0o600 });
      fs.renameSync(temporary, file);
    } finally {
      fs.rmSync(temporary, { force: true });
    }
  });
}

function setupMidiPanelResize() {
  const layouts = new WeakMap();
  ipcMain.on('midi-panel-open', (event, open) => {
    const win = mainWindow;
    if (!isAppFrame(event) || typeof open !== 'boolean') return;
    let layout = layouts.get(win);
    if (!layout) {
      layout = { open: false, expansion: null };
      layouts.set(win, layout);
      win.on('leave-full-screen', () => syncMidiPanelWidth(win, layout));
      win.on('unmaximize', () => syncMidiPanelWidth(win, layout));
    }
    layout.open = open;
    syncMidiPanelWidth(win, layout);
  });
}

function syncMidiPanelWidth(win, layout) {
  if (win.isFullScreen() || win.isMaximized() || layout.open === Boolean(layout.expansion)) return;
  const bounds = win.getBounds();
  const area = screen.getDisplayMatching(bounds).workArea;
  const right = area.x + area.width;
  if (layout.open) {
    const addedWidth = Math.min(MIDI_PANEL_WIDTH, area.width - bounds.width);
    if (addedWidth <= 0) return;
    const width = bounds.width + addedWidth;
    const x = Math.max(area.x, Math.min(bounds.x, right - width));
    layout.expansion = { addedWidth, leftShift: bounds.x - x };
    win.setBounds({ ...bounds, x, width });
  } else {
    const { addedWidth, leftShift } = layout.expansion;
    const width = Math.max(win.getMinimumSize()[0], bounds.width - addedWidth);
    const x = Math.max(area.x, Math.min(bounds.x + leftShift, right - width));
    layout.expansion = null;
    win.setBounds({ ...bounds, x, width });
  }
}

function buildMenu() {
  const template = [
    {
      label: 'LoopPartner',
      submenu: [
        { role: 'about', label: 'LoopPartner 정보' },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide', label: '숨기기' },
        { role: 'hideOthers', label: '다른 앱 숨기기' },
        { type: 'separator' },
        { role: 'quit', label: '종료' },
      ],
    },
    {
      label: '편집',
      submenu: [
        { role: 'cut', label: '잘라내기' },
        { role: 'copy', label: '복사' },
        { role: 'paste', label: '붙여넣기' },
        { role: 'selectAll', label: '전체 선택' },
      ],
    },
    {
      label: '보기',
      submenu: [
        { role: 'reload', label: '새로고침' },
        { type: 'separator' },
        { role: 'resetZoom', label: '실제 크기' },
        { role: 'zoomIn', label: '확대' },
        { role: 'zoomOut', label: '축소' },
        { type: 'separator' },
        { role: 'togglefullscreen', label: '전체 화면' },
      ],
    },
    {
      label: '창',
      submenu: [
        { role: 'minimize', label: '최소화' },
        { role: 'zoom' },
        { type: 'separator' },
        { role: 'front' },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

app.whenReady().then(() => {
  // 패키징된 앱은 번들 아이콘을 쓰고, 개발 실행(npm start)에서만 Dock 아이콘을 직접 지정한다
  if (process.platform === 'darwin' && !app.isPackaged) {
    app.dock.setIcon(path.join(__dirname, 'build', 'icon.png'));
  }
  buildMenu();
  setupMediaPermissions();
  setupMidiPanelResize();
  setupMidiPreferences();
  setupYouTubeTools();
  createWindow();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (!mainWindow) createWindow();
});
