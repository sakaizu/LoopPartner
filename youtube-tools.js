const { execFile } = require('node:child_process');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { promisify } = require('node:util');

const run = promisify(execFile);
const tools = ['yt-dlp', 'deno', 'ffmpeg', 'ffprobe'];
const windowsPackages = {
  'yt-dlp': 'yt-dlp.yt-dlp', deno: 'DenoLand.Deno',
  ffmpeg: 'Gyan.FFmpeg', ffprobe: 'Gyan.FFmpeg',
};
const homebrewBins = process.arch === 'arm64'
  ? ['/opt/homebrew/bin', '/usr/local/bin']
  : ['/usr/local/bin', '/opt/homebrew/bin'];

function youtubeToolEnv() {
  const env = { ...process.env };
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === 'PATH') || 'PATH';
  const directories = [env[pathKey]];
  if (process.platform === 'darwin') directories.push(...homebrewBins);
  if (process.platform === 'win32' && env.LOCALAPPDATA) {
    // Setup can launch the app before the updated user PATH is inherited.
    directories.push(path.join(env.LOCALAPPDATA, 'Microsoft', 'WinGet', 'Links'));
  }
  env[pathKey] = directories.filter(Boolean).join(path.delimiter);
  return env;
}

async function canRun(tool, argument) {
  try {
    await run(tool, [argument], { env: youtubeToolEnv(), timeout: 10_000, windowsHide: true });
    return true;
  } catch {
    return false;
  }
}

async function checkYouTubeTools() {
  const supported = ['darwin', 'win32'].includes(process.platform);
  if (!supported) return { supported, missing: [], needsHomebrew: false };
  const available = await Promise.all(tools.map((tool) =>
    canRun(tool, tool.startsWith('ff') ? '-version' : '--version')));
  const missing = tools.filter((_, index) => !available[index]);
  const needsHomebrew = process.platform === 'darwin' && missing.length > 0 &&
    !await canRun('brew', '--version');
  return { supported, missing, needsHomebrew };
}

async function openHomebrewInstaller() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'looppartner-homebrew-'));
  const script = path.join(directory, 'Install Homebrew.command');
  const result = path.join(directory, 'result');
  try {
    const source = await fs.readFile(path.join(__dirname, 'scripts', 'install-homebrew.command'), 'utf8');
    await fs.writeFile(script, source.replace(/\r\n/g, '\n'), { mode: 0o700 });
    await run('/usr/bin/open', ['-a', 'Terminal', script], { timeout: 10_000 });
  } catch {
    await fs.rm(script, { force: true });
    await fs.rmdir(directory);
    throw new Error('Homebrew 설치를 시작하지 못했습니다. 터미널을 열 수 있는지 확인해 주세요.');
  }

  const deadline = Date.now() + 45 * 60 * 1000;
  while (Date.now() < deadline) {
    const status = await fs.readFile(result, 'utf8').catch((error) => {
      if (error.code !== 'ENOENT') throw error;
      return null;
    });
    if (status !== null) {
      await Promise.all([script, result].map((file) => fs.rm(file, { force: true })));
      await fs.rmdir(directory);
      if (status.trim() !== '0') throw new Error('Homebrew 설치가 완료되지 않았습니다. 터미널 메시지를 확인해 주세요.');
      return;
    }
    await delay(1000);
  }
  throw new Error('Homebrew 설치 응답을 받지 못했습니다. 터미널에서 설치 상태를 확인해 주세요.');
}

async function installYouTubeTools() {
  const before = await checkYouTubeTools();
  if (!before.supported || !before.missing.length) return before;
  const installOptions = { env: youtubeToolEnv(), timeout: 20 * 60 * 1000, windowsHide: true };

  if (process.platform === 'darwin') {
    if (before.needsHomebrew) await openHomebrewInstaller();
    const packages = [...new Set(before.missing.map((tool) => tool === 'ffprobe' ? 'ffmpeg' : tool))];
    let brewError = '';
    await run('brew', ['install', ...packages], installOptions).catch((error) => {
      brewError = String(error.stderr || error.message || '');
    });
    // 설치는 됐지만 bin 에 같은 이름의 파일(예전 수동 설치 링크 등)이 있으면 링크가 실패한다.
    const linked = await checkYouTubeTools();
    if (linked.missing.length) {
      const unlinked = [...new Set(linked.missing.map((tool) => tool === 'ffprobe' ? 'ffmpeg' : tool))];
      await run('brew', ['link', '--overwrite', ...unlinked], installOptions).catch((error) => {
        brewError ||= String(error.stderr || error.message || '');
      });
    }
    const after = await checkYouTubeTools();
    if (after.missing.length) {
      const detail = brewError.trim().split('\n').slice(-2).join(' ').slice(0, 200);
      return { ...after, error: 'Homebrew 설치 후에도 다음 도구를 실행할 수 없습니다. 인터넷 연결과 설치 상태를 확인해 주세요.' +
        (detail ? ` (${detail})` : '') };
    }
    return after;
  } else {
    const packages = new Set(before.missing.map((tool) => windowsPackages[tool]));
    const winget = process.env.LOCALAPPDATA
      ? path.join(process.env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'winget.exe')
      : 'winget.exe';
    for (const id of packages) {
      await run(winget, [
        'install', '--id', id, '--exact', '--source', 'winget', '--scope', 'user', '--no-upgrade',
        '--silent', '--accept-source-agreements', '--accept-package-agreements', '--disable-interactivity',
      ], installOptions).catch(() => {});
    }
  }

  const after = await checkYouTubeTools();
  if (after.missing.length) {
    const manager = process.platform === 'darwin' ? 'Homebrew' : 'Windows 앱 설치 관리자(WinGet)';
    return { ...after, error: `${manager} 설치 후에도 다음 도구를 실행할 수 없습니다. 인터넷 연결과 설치 상태를 확인해 주세요.` };
  }
  return after;
}

module.exports = { youtubeToolEnv, checkYouTubeTools, installYouTubeTools };
