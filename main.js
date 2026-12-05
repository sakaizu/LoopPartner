/* ============================================================
   LoopPartner — Electron 메인 프로세스
   - 내장 HTTP 서버(server.js)를 시작한 뒤 BrowserWindow 열기
   - 패키징 시 PracticeFiles → ~/Documents/LoopPartner/PracticeFiles
   ============================================================ */

const { app, BrowserWindow, Menu, session, systemPreferences } = require('electron');
const path = require('path');
const http = require('http');

const PORT = Number(process.env.PORT) || 4178;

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

/** 오디오 입력(마이크) 권한 — 우리 로컬 서버 페이지에만 허용하고, macOS 에서는 시스템 권한 창을 띄운다 */
function setupMediaPermissions() {
  const origin = `http://localhost:${PORT}`;
  const isOurs = (url) => typeof url === 'string' && url.startsWith(origin);
  let microphoneRequest;

  session.defaultSession.setPermissionCheckHandler((_wc, permission, requestingOrigin) =>
    permission === 'media' && isOurs(requestingOrigin));

  session.defaultSession.setPermissionRequestHandler(async (wc, permission, callback, details) => {
    if (permission !== 'media' || !isOurs(details.requestingUrl || wc.getURL())) return callback(false);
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
    },
  });

  mainWindow.loadURL(`http://localhost:${PORT}`);
  mainWindow.on('closed', () => { mainWindow = null; });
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
  buildMenu();
  setupMediaPermissions();
  createWindow();
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});

app.on('activate', () => {
  if (!mainWindow) createWindow();
});
