/* ============================================================
   LoopPartner 로컬 서버 — 의존성 없음 (Node 내장 모듈만 사용)

     node server.js        →  http://localhost:4178

   정적 파일을 서빙하고, 연습 프로젝트(음원 + 루프)를
   기본 Git 체크아웃의 PracticeFiles/ 에 저장한다.

     PracticeFiles/
       <프로젝트-id>/
         project.json      루프 · 속도 · 메타데이터
         audio.m4a         음원 원본 그대로
   ============================================================ */

const http = require('http');
const fs   = require('fs');
const fsp  = fs.promises;
const path = require('path');
const { execFile, execFileSync, spawn } = require('child_process');
const { randomUUID } = require('crypto');
const { promisify } = require('util');
const { version: appVersion, feedbackEndpoint } = require('./package.json');
const run = promisify(execFile);

const ROOT = __dirname;                            // index.html 이 있는 폴더

function primaryCheckout() {
  try {
    // Git lists the primary checkout first, even when called from a linked worktree.
    const entry = execFileSync('git', ['worktree', 'list', '--porcelain', '-z'], {
      cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).split('\0', 1)[0];
    if (entry.startsWith('worktree ')) return entry.slice('worktree '.length);
  } catch { /* A source archive or a system without Git uses the local folder. */ }
  return ROOT;
}

const LIB_ROOT = process.env.LOOPPARTNER_LIB ? ROOT : primaryCheckout();
const DEFAULT_LIB = path.resolve(process.env.LOOPPARTNER_LIB || path.join(LIB_ROOT, 'PracticeFiles'));
const LIB_SETTINGS = path.join(DEFAULT_LIB, '.looppartner-library.json');
let LIB = DEFAULT_LIB;
try {
  const saved = JSON.parse(fs.readFileSync(LIB_SETTINGS, 'utf8'));
  if (typeof saved.dir === 'string' && path.isAbsolute(saved.dir) && fs.statSync(saved.dir).isDirectory()) {
    LIB = saved.dir;
  }
} catch { /* use the default when the selected directory is unavailable */ }
const PORT = Number(process.env.PORT) || 4178;
const MAX_UPLOAD = 1024 * 1024 * 1024; // 1GB
const RECORDING_FILE = 'recording.bin';

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.css' : 'text/css; charset=utf-8',
  '.js'  : 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.md'  : 'text/markdown; charset=utf-8',
  '.mp3' : 'audio/mpeg',
  '.m4a' : 'audio/mp4',
  '.aac' : 'audio/aac',
  '.wav' : 'audio/wav',
  '.flac': 'audio/flac',
  '.ogg' : 'audio/ogg',
  '.opus': 'audio/ogg',
};

/* ── 유틸 ─────────────────────────────────────────────── */
const json = (res, code, obj) => {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
};

/** 파일명을 폴더명으로 쓸 수 있게 정리 (한글 유지, 경로 탈출 차단) */
function slugify(s) {
  return String(s || '')
    .normalize('NFC')
    .replace(/\.(mp3|m4a|wav|flac|ogg|oga|aac|opus|aiff?|wma)$/i, '')  // 음원 확장자만 제거

    .replace(/[^\p{L}\p{N}_-]+/gu, '-')   // 점(.)도 제거 → '..' 불가
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60) || 'project';
}

/** library/ 안으로만 해석되는 경로인지 확인 */
function projectDir(id) {
  if (!id || id.startsWith('.pending-') || /[/\\]/.test(id) || id.includes('..')) return null;
  const dir = path.resolve(LIB, id);
  if (dir !== path.join(LIB, id) || !dir.startsWith(LIB + path.sep)) return null;
  return dir;
}

function uniqueId(base) {
  if (process.platform === 'win32' && /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])$/i.test(base)) {
    base += '-2';
  }
  let id = base, i = 2;
  while (fs.existsSync(path.join(LIB, id))) id = `${base}-${i++}`;
  return id;
}

function readBody(req, limit = MAX_UPLOAD) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) { reject(new Error('too large')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readProject(id) {
  const dir = projectDir(id);
  if (!dir) return null;
  try {
    const data = JSON.parse(await fsp.readFile(path.join(dir, 'project.json'), 'utf8'));
    data.id = id;
    return data;
  } catch { return null; }
}

const writeProject = (dir, data) =>
  fsp.writeFile(path.join(dir, 'project.json'), JSON.stringify(data, null, 2));

function writeJsonAtomic(file, data) {
  const temp = path.join(path.dirname(file), '.pending-' + randomUUID());
  try {
    fs.writeFileSync(temp, JSON.stringify(data, null, 2), { flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

async function saveAudio(dir, project, ext, size, writeAudio) {
  const audio = 'audio' + ext;
  await writeAudio(path.join(dir, audio));
  if (project.audio && project.audio !== audio) {
    await fsp.rm(path.join(dir, path.basename(project.audio)), { force: true });
  }
  project.audio = audio;
  project.size = size;
}

async function createProject(prepare, signal) {
  await fsp.mkdir(LIB, { recursive: true });
  const staging = await fsp.mkdtemp(path.join(LIB, '.pending-'));
  try {
    const meta = await prepare(staging);
    const base = slugify(meta.name || meta.file);
    const { practiceMs, practiceSessions, ...details } = meta;
    const project = { ...details, savedAt: new Date().toISOString() };
    // Publish both files together. Another request may claim the ID during the write.
    do {
      project.id = uniqueId(base);
      await writeProject(staging, project);
      signal?.throwIfAborted();
    } while (fs.existsSync(projectDir(project.id)));
    fs.renameSync(staging, projectDir(project.id));
    return project;
  } finally {
    await fsp.rm(staging, { recursive: true, force: true });
  }
}

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/;

function youtubeSource(value) {
  if (typeof value !== 'string') return null;
  let url;
  try { url = new URL(value); } catch { return null; }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) return null;
  let id;
  if (url.hostname === 'youtu.be') {
    id = /^\/([^/]+)\/?$/.exec(url.pathname)?.[1];
  } else if (['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com'].includes(url.hostname)) {
    if (url.pathname === '/playlist' || url.pathname === '/playlist/') {
      const list = url.searchParams.get('list');
      return list && /^[A-Za-z0-9_-]{2,100}$/.test(list)
        ? { playlist: `https://www.youtube.com/playlist?list=${list}` }
        : null;
    }
    id = url.pathname === '/watch' ? url.searchParams.get('v')
      : /^\/(?:shorts|live|embed)\/([^/]+)\/?$/.exec(url.pathname)?.[1];
  }
  return VIDEO_ID.test(id || '') ? { videoId: id } : null;
}

const importEnv = process.platform === 'darwin' ? {
  ...process.env,
  PATH: [process.env.PATH, '/opt/homebrew/bin', '/usr/local/bin'].filter(Boolean).join(path.delimiter),
} : process.env;
function isLocalRequest(req) {
  const host = req.headers.host;
  const localPeer = ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
  return localPeer && /^(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?$/.test(host || '') &&
    (!req.headers.origin || req.headers.origin === `http://${host}`);
}

function isJsonRequest(req) {
  return req.headers['content-type']?.split(';')[0].trim() === 'application/json';
}

async function submitFeedback(req, res) {
  if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
  if (!isLocalRequest(req)) return json(res, 403, { error: '앱에서 직접 제출해 주세요.' });
  if (!isJsonRequest(req)) return json(res, 415, { error: 'JSON 요청이 필요합니다.' });

  let input;
  try {
    input = JSON.parse(await readBody(req, 32 * 1024));
  } catch {
    return json(res, 400, { error: '입력 내용을 확인해 주세요.' });
  }
  const type = input?.type;
  const message = typeof input?.message === 'string' ? input.message.trim() : '';
  const email = typeof input?.email === 'string' ? input.email.trim() : '';
  if (!['bug', 'suggestion', 'other'].includes(type) || !message || message.length > 3000 ||
      email.length > 254 || (email && !/^[^\s@]+@[^\s@]+$/.test(email))) {
    return json(res, 400, { error: '유형, 내용, 이메일을 확인해 주세요.' });
  }

  let endpoint;
  try {
    endpoint = new URL(process.env.LOOPPARTNER_FEEDBACK_URL || feedbackEndpoint);
  } catch { /* The release has no valid endpoint configured. */ }
  if (endpoint?.protocol !== 'https:' || endpoint.username || endpoint.password) {
    return json(res, 503, { error: '피드백 접수처가 아직 설정되지 않았습니다.' });
  }

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({ type, message, ...(email ? { email } : {}), appVersion }),
      signal: AbortSignal.timeout(8000),
    });
    await response.body?.cancel();
    if (response.ok) return json(res, 200, { ok: true });
  } catch { /* Leave the draft in the dialog for retry. */ }
  return json(res, 502, { error: '피드백을 접수하지 못했습니다. 잠시 후 다시 시도해 주세요.' });
}

let libraryRequests = 0;

async function selectLibrary(req, res) {
  if (req.method !== 'PUT') return json(res, 405, { error: 'method not allowed' });
  if (!isLocalRequest(req)) return json(res, 403, { error: '이 컴퓨터에서만 저장 폴더를 바꿀 수 있습니다.' });
  if (!isJsonRequest(req)) return json(res, 415, { error: 'JSON 요청이 필요합니다.' });
  let dir;
  try { dir = JSON.parse(await readBody(req, 8192))?.dir; } catch { /* invalid JSON */ }
  if (typeof dir !== 'string' || !path.isAbsolute(dir.trim()) || dir.includes('\0')) {
    return json(res, 400, { error: '저장 폴더의 절대 경로를 입력해 주세요.' });
  }
  if (libraryRequests) return json(res, 409, { error: '진행 중인 라이브러리 작업이 끝나면 다시 시도해 주세요.' });
  try {
    const target = path.resolve(dir.trim());
    if (target === path.parse(target).root) {
      return json(res, 400, { error: '디스크의 최상위 경로 안에서 저장 폴더를 선택해 주세요.' });
    }
    fs.mkdirSync(target, { recursive: true });
    fs.accessSync(target, fs.constants.R_OK | fs.constants.W_OK | fs.constants.X_OK);
    fs.mkdirSync(DEFAULT_LIB, { recursive: true });
    writeJsonAtomic(LIB_SETTINGS, { dir: target });
    LIB = target;
    return json(res, 200, { dir: LIB });
  } catch {
    return json(res, 400, { error: '저장 폴더를 열거나 설정을 저장할 수 없습니다.' });
  }
}

async function openLibraryFolder(req, res) {
  if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
  if (!isLocalRequest(req)) return json(res, 403, { error: '이 컴퓨터에서만 저장 폴더를 열 수 있습니다.' });
  const platform = process.platform;
  if (platform !== 'darwin' && platform !== 'win32') {
    return json(res, 501, { error: '저장 폴더 열기는 macOS와 Windows에서 사용할 수 있습니다.' });
  }
  if (req.headers['x-looppartner-library'] !== encodeURIComponent(LIB)) {
    return json(res, 409, { error: '저장 폴더가 바뀌었습니다. 라이브러리를 다시 열어 주세요.' });
  }
  try {
    if (platform === 'win32') {
      await fsp.access(LIB);
      await new Promise((resolve, reject) => {
        const explorer = spawn('explorer.exe', [LIB], { stdio: 'ignore', detached: true });
        explorer.once('error', reject);
        explorer.once('spawn', resolve);
        explorer.unref();
      });
    } else {
      await run('/usr/bin/open', ['-a', 'Finder', LIB], { timeout: 5000 });
    }
    return json(res, 200, { ok: true });
  } catch {
    return json(res, 502, { error: '저장 폴더를 열지 못했습니다.' });
  }
}

let importingYouTube = false;

async function saveYouTubeTrack(videoId, namePrefix, playlist, signal) {
  return createProject(async (dir) => {
    const options = { cwd: dir, env: importEnv, signal, timeout: 5 * 60 * 1000 };
    const { stdout } = await run('yt-dlp', [
      '--ignore-config', '--no-playlist', '--no-progress', '--no-simulate', '--abort-on-unavailable-fragments',
      '--match-filter', '!is_live & !is_upcoming',
      '--max-filesize', String(MAX_UPLOAD),
      '-f', 'bestaudio[ext=m4a][acodec^=mp4a]',
      '-o', 'download.%(ext)s', '--print', 'after_move:%(title)j',
      '--', `https://www.youtube.com/watch?v=${videoId}`,
    ], options);
    const audio = path.join(dir, 'download.m4a');
    const stat = await fsp.stat(audio);
    if (!stat.isFile() || !stat.size || stat.size > MAX_UPLOAD) throw new Error('Invalid download size');
    const title = JSON.parse(stdout.trim())?.trim() || videoId;
    let name = namePrefix || title;
    if (playlist && namePrefix) {
      const suffix = ' - ' + title.slice(0, 100);
      name = namePrefix.slice(0, 200 - suffix.length) + ' - ' + title;
    }

    const probe = await run('ffprobe', [
      '-v', 'error', '-select_streams', 'a:0', '-show_entries', 'stream=codec_name,duration',
      '-of', 'json', audio,
    ], { ...options, timeout: 30_000 });
    const stream = JSON.parse(probe.stdout).streams?.[0];
    const duration = Number(stream?.duration);
    if (stream?.codec_name !== 'aac' || !Number.isFinite(duration) || duration <= 0) {
      throw new Error('Invalid AAC stream');
    }

    const meta = {
      app: 'LoopPartner', version: 2, name: name.slice(0, 200), file: title + '.m4a', duration, rate: 100, loops: [],
    };
    await saveAudio(dir, meta, '.m4a', stat.size, (dest) => fsp.rename(audio, dest));
    return meta;
  }, signal);
}

function missingImportTool(err) {
  return err.code === 'ENOENT' && ['yt-dlp', 'ffprobe'].includes(err.path);
}

async function importYouTube(req, res) {
  if (!isLocalRequest(req)) {
    return json(res, 403, { error: '이 컴퓨터에서만 YouTube 음원을 가져올 수 있습니다.' });
  }
  if (!isJsonRequest(req)) {
    return json(res, 415, { error: 'JSON 요청이 필요합니다.' });
  }
  let input;
  try { input = JSON.parse(await readBody(req, 8192)); } catch {
    if (!res.destroyed) json(res, 400, { error: '요청을 읽을 수 없습니다.' });
    return;
  }
  const source = youtubeSource(input?.url);
  if (!source) {
    return json(res, 400, { error: 'YouTube 영상 또는 재생목록 링크를 입력해 주세요.' });
  }
  if (input.name !== undefined && (typeof input.name !== 'string' || input.name.trim().length > 200)) {
    return json(res, 400, { error: '저장 이름은 200자까지 입력할 수 있습니다.' });
  }
  if (importingYouTube) return json(res, 409, { error: '이미 YouTube 음원을 가져오는 중입니다.' });
  if (res.destroyed) return;

  importingYouTube = true;
  const controller = new AbortController();
  const { signal } = controller;
  const abort = () => controller.abort();
  res.once('close', abort);
  try {
    const name = input.name?.trim();
    if (source.videoId) {
      const project = await saveYouTubeTrack(source.videoId, name, false, signal);
      return json(res, 201, { id: project.id });
    }

    const { stdout } = await run('yt-dlp', [
      '--ignore-config', '--flat-playlist', '--simulate', '--yes-playlist', '--print', '%(id)s',
      '--', source.playlist,
    ], { env: importEnv, signal, timeout: 60_000 });
    const tracks = stdout.split(/\r?\n/).map((id) => id.trim()).filter(Boolean);
    if (!tracks.length) return json(res, 422, { error: '재생목록에서 가져올 곡을 찾지 못했습니다.' });

    const ids = [];
    let failed = 0;
    for (const videoId of tracks) {
      signal.throwIfAborted();
      if (!VIDEO_ID.test(videoId)) {
        failed++;
        continue;
      }
      try {
        const project = await saveYouTubeTrack(videoId, name, true, signal);
        ids.push(project.id);
      } catch (err) {
        if (signal.aborted || missingImportTool(err)) throw err;
        failed++;
      }
    }
    if (!ids.length) return json(res, 502, { error: '재생목록에서 AAC 음원을 가져오지 못했습니다.' });
    return json(res, 201, { ids, failed });
  } catch (err) {
    if (signal.aborted) return;
    if (missingImportTool(err)) {
      return json(res, 503, { error: `${err.path} 실행 파일이 필요합니다. README의 설치 방법을 확인해 주세요.` });
    }
    if (err.killed) return json(res, 504, { error: '가져오기 시간이 초과되었습니다.' });
    if (source.playlist) return json(res, 502, { error: '재생목록을 읽지 못했습니다. 공개 재생목록 링크인지 확인해 주세요.' });
    return json(res, 502, { error: 'YouTube 음원을 가져오지 못했습니다. 영상에서 AAC 음원을 받을 수 있는지 확인해 주세요.' });
  } finally {
    res.removeListener('close', abort);
    importingYouTube = false;
  }
}

/* ── 정적 파일 ────────────────────────────────────────── */
async function serveStatic(req, res, pathname) {
  const rel  = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
  const file = path.resolve(ROOT, rel);
  if (!file.startsWith(ROOT)) return json(res, 403, { error: 'forbidden' });

  try {
    const st = await fsp.stat(file);
    if (st.isDirectory()) return json(res, 404, { error: 'not found' });
    res.writeHead(200, {
      'Content-Type': MIME[path.extname(file).toLowerCase()] || 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'no-cache',
    });
    fs.createReadStream(file).pipe(res);
  } catch {
    json(res, 404, { error: 'not found' });
  }
}

/* ── 음원 스트리밍 (Range 지원 → 탐색 가능) ───────────── */
async function serveAudio(req, res, id, recording = false) {
  const proj = await readProject(id);
  const asset = recording ? RECORDING_FILE : proj?.audio;
  if (!proj || !asset) return json(res, 404, { error: 'no audio' });

  const file = path.join(projectDir(id), path.basename(asset));
  let handle;
  let st;
  try {
    handle = await fsp.open(file, 'r');
    st = await handle.stat();
    if (!st.isFile()) throw new Error('not a file');
  } catch {
    await handle?.close();
    return json(res, 404, { error: 'no audio' });
  }

  const type  = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  if (recording) res.setHeader('Cache-Control', 'no-store');
  const range = req.headers.range;

  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    let start = m && m[1] ? parseInt(m[1], 10) : 0;
    let end   = m && m[2] ? parseInt(m[2], 10) : st.size - 1;
    if (isNaN(start) || start >= st.size || end < start) {
      await handle.close();
      res.writeHead(416, { 'Content-Range': `bytes */${st.size}` });
      return res.end();
    }
    end = Math.min(end, st.size - 1);
    res.writeHead(206, {
      'Content-Type': type,
      'Content-Range': `bytes ${start}-${end}/${st.size}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': end - start + 1,
    });
    return streamAudio(handle, res, { start, end });
  }

  res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Accept-Ranges': 'bytes' });
  streamAudio(handle, res);
}

function streamAudio(handle, res, options) {
  const stream = handle.createReadStream(options);
  res.once('close', () => stream.destroy());
  stream.on('error', (err) => res.destroy(err));
  stream.pipe(res);
}

/* ── API ──────────────────────────────────────────────── */
async function api(req, res, pathname, query) {
  const parts = pathname.split('/').filter(Boolean);   // ['api','projects', id?, 'audio'?]
  const id    = parts[2] ? decodeURIComponent(parts[2]) : null;
  const sub   = parts[3];

  // GET /api/projects — 저장된 연습 목록
  if (!id && req.method === 'GET') {
    await fsp.mkdir(LIB, { recursive: true });
    const dirs = await fsp.readdir(LIB, { withFileTypes: true });
    const list = [];
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const p = await readProject(d.name);
      if (!p) continue;
      const sets = Array.isArray(p.loopSets) && p.loopSets.length ? p.loopSets : [{ loops: p.loops }];
      const slots = sets.flatMap((set) =>
        (Array.isArray(set?.loops) ? set.loops : []).flatMap((loop, i) => {
          if (!loop) return [];
          const slot = loop.slot ? loop.slot - 1 : i;
          return Number.isInteger(slot) && slot >= 0 && slot < 10 ? [slot] : [];
        })
      );
      list.push({
        id: d.name,
        name: p.name || d.name,
        file: p.file || '',
        size: p.size || 0,
        duration: p.duration || 0,
        practiceMs: p.practiceMs || 0,
        rate: p.rate || 100,
        savedAt: p.savedAt || '',
        hasAudio: !!p.audio,
        loopSetCount: sets.length,
        loopCount: slots.length,
        slots: [...new Set(slots)],
      });
    }
    list.sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)));
    return json(res, 200, { dir: LIB, projects: list });
  }

  // POST /api/projects — 새 프로젝트 생성 (메타만, 음원은 이어서 PUT)
  if (!id && req.method === 'POST') {
    const meta = JSON.parse((await readBody(req, 4 * 1024 * 1024)).toString('utf8') || '{}');
    const project = await createProject(() => meta);
    return json(res, 201, { id: project.id });
  }

  if (!id) return json(res, 405, { error: 'method not allowed' });
  if (!projectDir(id)) return json(res, 400, { error: 'bad id' });

  // /api/projects/:id/audio
  if (sub === 'audio') {
    if (req.method === 'GET') return serveAudio(req, res, id);

    if (req.method === 'PUT') {
      const proj = await readProject(id);
      if (!proj) return json(res, 404, { error: 'not found' });

      // '?ext=.wav' 처럼 확장자만 올 수도, 파일명이 올 수도 있다
      // (path.extname('.wav') 는 ''를 돌려주므로 직접 처리해야 한다)
      const raw = (query.get('ext') || proj.file || '').toLowerCase();
      let ext = /^\.[a-z0-9]{1,5}$/.test(raw) ? raw : path.extname(raw);
      if (!/^\.[a-z0-9]{1,5}$/.test(ext)) ext = '.bin';

      const buf = await readBody(req);
      const dir = projectDir(id);
      await saveAudio(dir, proj, ext, buf.length, (dest) => fsp.writeFile(dest, buf));
      const metadata = path.join(dir, 'project.json');
      const latest = JSON.parse(fs.readFileSync(metadata, 'utf8'));
      writeJsonAtomic(metadata, { ...latest, audio: proj.audio, size: proj.size });
      return json(res, 200, { ok: true, audio: proj.audio, bytes: buf.length });
    }
    return json(res, 405, { error: 'method not allowed' });
  }

  if (sub === 'recording') {
    if (req.method === 'GET') return serveAudio(req, res, id, true);
    if (req.method !== 'PUT') return json(res, 405, { error: 'method not allowed' });
    if (!(await readProject(id))?.audio) return json(res, 404, { error: 'no audio' });
    const data = await readBody(req);
    if (data.length < 8 || data.readUInt32LE(0) > data.length - 4) {
      return json(res, 400, { error: '잘못된 녹음 데이터입니다.' });
    }
    const dir = projectDir(id);
    const temp = path.join(dir, '.pending-' + randomUUID());
    try {
      await fsp.writeFile(temp, data, { flag: 'wx' });
      await fsp.rename(temp, path.join(dir, RECORDING_FILE));
    } finally {
      await fsp.rm(temp, { force: true });
    }
    return json(res, 200, { ok: true });
  }

  if (sub === 'practice-time') {
    if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
    let update;
    try { update = JSON.parse((await readBody(req, 1024)).toString('utf8')); } catch {
      return json(res, 400, { error: '잘못된 연습 시간 데이터입니다.' });
    }
    const { session, elapsedMs } = update || {};
    if (typeof session !== 'string' || !/^[a-f0-9]{36}$/.test(session) ||
        !Number.isSafeInteger(elapsedMs) || elapsedMs <= 0) {
      return json(res, 400, { error: '잘못된 연습 시간 데이터입니다.' });
    }
    const file = path.join(projectDir(id), 'project.json');
    let project;
    try { project = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {
      return json(res, 404, { error: 'not found' });
    }
    if (!project.audio) return json(res, 404, { error: 'no audio' });

    // Cumulative checkpoints make retries and out-of-order requests idempotent.
    const sessions = project.practiceSessions || {};
    const previous = sessions[session] || 0;
    let practiceMs = project.practiceMs || 0;
    if (elapsedMs > previous) {
      practiceMs += elapsedMs - previous;
      if (!Number.isSafeInteger(practiceMs)) return json(res, 400, { error: '연습 시간 범위를 초과했습니다.' });
      sessions[session] = elapsedMs;
      writeJsonAtomic(file, { ...project, practiceMs, practiceSessions: sessions });
    }
    return json(res, 200, { practiceMs, elapsedMs: sessions[session] });
  }

  // /api/projects/:id
  if (req.method === 'GET') {
    const p = await readProject(id);
    if (p) {
      p.hasRecording = fs.existsSync(path.join(projectDir(id), RECORDING_FILE));
      p.practiceMs ??= 0;
      delete p.practiceSessions;
    }
    return p ? json(res, 200, p) : json(res, 404, { error: 'not found' });
  }

  if (req.method === 'PUT') {
    const meta = JSON.parse((await readBody(req, 4 * 1024 * 1024)).toString('utf8') || '{}');
    delete meta.practiceMs;
    delete meta.practiceSessions;
    if (Object.hasOwn(meta, 'name')) {
      if (typeof meta.name !== 'string' || !meta.name.trim() || meta.name.trim().length > 200) {
        return json(res, 400, { error: '연습 이름은 1~200자로 입력해 주세요.' });
      }
      meta.name = meta.name.trim();
    }
    const file = path.join(projectDir(id), 'project.json');
    let prev;
    try { prev = JSON.parse(fs.readFileSync(file, 'utf8')); } catch {
      return json(res, 404, { error: 'not found' });
    }
    writeJsonAtomic(file, {
      ...prev, ...meta,
      id,
      audio: prev.audio,                       // 음원 경로는 서버가 관리
      savedAt: new Date().toISOString(),
    });
    return json(res, 200, { ok: true });
  }

  if (req.method === 'DELETE') {
    if (!await readProject(id)) return json(res, 404, { error: 'not found' });
    await fsp.rm(projectDir(id), { recursive: true, force: true });
    return json(res, 200, { ok: true });
  }

  return json(res, 405, { error: 'method not allowed' });
}

/* ── 서버 ─────────────────────────────────────────────── */
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  try {
    if (u.pathname === '/api/feedback') {
      await submitFeedback(req, res);
    } else if (u.pathname === '/api/library/open') {
      await openLibraryFolder(req, res);
    } else if (u.pathname === '/api/library') {
      await selectLibrary(req, res);
    } else if (u.pathname === '/api/import/youtube' || u.pathname.startsWith('/api/projects')) {
      const selected = req.headers['x-looppartner-library'];
      if (selected && selected !== encodeURIComponent(LIB)) {
        return json(res, 409, { error: '저장 폴더가 바뀌었습니다. 라이브러리를 다시 열어 주세요.' });
      }
      libraryRequests++;
      try {
        if (u.pathname === '/api/import/youtube') {
          if (req.method !== 'POST') return json(res, 405, { error: 'method not allowed' });
          await importYouTube(req, res);
        } else {
          await api(req, res, u.pathname, u.searchParams);
        }
      } finally {
        libraryRequests--;
      }
    } else {
      await serveStatic(req, res, u.pathname);
    }
  } catch (err) {
    console.error(err);
    if (!res.headersSent) json(res, 500, { error: String(err.message || err) });
  }
}).listen(PORT, async () => {
  // 예전 이름(library/)으로 저장해 둔 게 있으면 옮겨 온다
  const old = path.join(LIB_ROOT, 'library');
  if (!process.env.LOOPPARTNER_LIB && fs.existsSync(old) && !fs.existsSync(LIB)) {
    try {
      await fsp.rename(old, LIB);
      console.log(`  library/ → PracticeFiles/ 로 이름을 바꿨습니다`);
    } catch (err) {
      if (err.code !== 'ENOENT' || !fs.existsSync(LIB)) throw err;
    }
  }
  await fsp.mkdir(LIB, { recursive: true });       // 폴더를 미리 만들어 눈에 보이게

  console.log(`\n  LoopPartner →  http://localhost:${PORT}`);
  console.log(`  저장 위치   →  ${LIB}\n`);
  console.log(`  종료하려면 Ctrl+C\n`);
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`\n  ⚠️  포트 ${PORT} 를 이미 다른 프로그램이 쓰고 있습니다.\n`);
    console.error(`     • 이미 LoopPartner 가 떠 있는 건지 확인:  http://localhost:${PORT}`);
    console.error(`     • 쓰고 있는 프로그램 확인:              lsof -i :${PORT}`);
    console.error(`     • 기존 LoopPartner 서버 종료:           pkill -f "node server.js"`);
    console.error(`     • 다른 포트로 실행:                     PORT=4179 node server.js\n`);
    process.exit(1);
  }
  throw err;
});
