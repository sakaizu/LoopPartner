/* ============================================================
   LoopPartner 로컬 서버 — 의존성 없음 (Node 내장 모듈만 사용)

     node server.js        →  http://localhost:4178

   정적 파일을 서빙하고, 연습 프로젝트(음원 + 루프)를
   index.html 과 같은 폴더 안의 PracticeFiles/ 에 저장한다.

     PracticeFiles/
       <프로젝트-id>/
         project.json      루프 · 속도 · 메타데이터
         audio.m4a         음원 원본 그대로
   ============================================================ */

const http = require('http');
const fs   = require('fs');
const fsp  = fs.promises;
const path = require('path');

const ROOT = __dirname;                            // index.html 이 있는 폴더
const LIB  = process.env.LOOPPARTNER_LIB || path.join(ROOT, 'PracticeFiles');
const PORT = Number(process.env.PORT) || 4178;
const MAX_UPLOAD = 1024 * 1024 * 1024; // 1GB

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
  if (!id || /[/\\]/.test(id) || id.includes('..')) return null;
  const dir = path.resolve(LIB, id);
  if (dir !== path.join(LIB, id) || !dir.startsWith(LIB + path.sep)) return null;
  return dir;
}

async function uniqueId(base) {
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

const writeProject = (id, data) =>
  fsp.writeFile(path.join(projectDir(id), 'project.json'), JSON.stringify(data, null, 2));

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
async function serveAudio(req, res, id) {
  const proj = await readProject(id);
  if (!proj || !proj.audio) return json(res, 404, { error: 'no audio' });

  const file = path.join(projectDir(id), path.basename(proj.audio));
  let st;
  try { st = await fsp.stat(file); } catch { return json(res, 404, { error: 'no audio' }); }

  const type  = MIME[path.extname(file).toLowerCase()] || 'application/octet-stream';
  const range = req.headers.range;

  if (range) {
    const m = /bytes=(\d*)-(\d*)/.exec(range);
    let start = m && m[1] ? parseInt(m[1], 10) : 0;
    let end   = m && m[2] ? parseInt(m[2], 10) : st.size - 1;
    if (isNaN(start) || start >= st.size) {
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
    return fs.createReadStream(file, { start, end }).pipe(res);
  }

  res.writeHead(200, { 'Content-Type': type, 'Content-Length': st.size, 'Accept-Ranges': 'bytes' });
  fs.createReadStream(file).pipe(res);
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
      list.push({
        id: d.name,
        name: p.name || d.name,
        file: p.file || '',
        size: p.size || 0,
        duration: p.duration || 0,
        rate: p.rate || 100,
        savedAt: p.savedAt || '',
        hasAudio: !!p.audio,
        loopCount: (p.loops || []).filter(Boolean).length,
        slots: (p.loops || []).map((l, i) => (l ? (l.slot ? l.slot - 1 : i) : -1)).filter((i) => i >= 0),
      });
    }
    list.sort((a, b) => String(b.savedAt).localeCompare(String(a.savedAt)));
    return json(res, 200, { dir: LIB, projects: list });
  }

  // POST /api/projects — 새 프로젝트 생성 (메타만, 음원은 이어서 PUT)
  if (!id && req.method === 'POST') {
    const meta = JSON.parse((await readBody(req, 4 * 1024 * 1024)).toString('utf8') || '{}');
    await fsp.mkdir(LIB, { recursive: true });
    const newId = await uniqueId(slugify(meta.name || meta.file));
    await fsp.mkdir(path.join(LIB, newId), { recursive: true });
    await writeProject(newId, { ...meta, id: newId, savedAt: new Date().toISOString() });
    return json(res, 201, { id: newId });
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
      // 기존 음원 정리 (확장자가 바뀐 경우)
      if (proj.audio && proj.audio !== 'audio' + ext) {
        await fsp.rm(path.join(projectDir(id), path.basename(proj.audio)), { force: true });
      }
      await fsp.writeFile(path.join(projectDir(id), 'audio' + ext), buf);
      proj.audio = 'audio' + ext;
      proj.size  = buf.length;
      await writeProject(id, proj);
      return json(res, 200, { ok: true, audio: proj.audio, bytes: buf.length });
    }
    return json(res, 405, { error: 'method not allowed' });
  }

  // /api/projects/:id
  if (req.method === 'GET') {
    const p = await readProject(id);
    return p ? json(res, 200, p) : json(res, 404, { error: 'not found' });
  }

  if (req.method === 'PUT') {
    const prev = await readProject(id);
    if (!prev) return json(res, 404, { error: 'not found' });
    const meta = JSON.parse((await readBody(req, 4 * 1024 * 1024)).toString('utf8') || '{}');
    await writeProject(id, {
      ...prev, ...meta,
      id,
      audio: prev.audio,                       // 음원 경로는 서버가 관리
      savedAt: new Date().toISOString(),
    });
    return json(res, 200, { ok: true });
  }

  if (req.method === 'DELETE') {
    await fsp.rm(projectDir(id), { recursive: true, force: true });
    return json(res, 200, { ok: true });
  }

  return json(res, 405, { error: 'method not allowed' });
}

/* ── 서버 ─────────────────────────────────────────────── */
const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  try {
    if (u.pathname.startsWith('/api/projects')) {
      await api(req, res, u.pathname, u.searchParams);
    } else {
      await serveStatic(req, res, u.pathname);
    }
  } catch (err) {
    console.error(err);
    if (!res.headersSent) json(res, 500, { error: String(err.message || err) });
  }
}).listen(PORT, async () => {
  // 예전 이름(library/)으로 저장해 둔 게 있으면 옮겨 온다
  const old = path.join(ROOT, 'library');
  if (fs.existsSync(old) && !fs.existsSync(LIB)) {
    await fsp.rename(old, LIB);
    console.log(`  library/ → PracticeFiles/ 로 이름을 바꿨습니다`);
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
