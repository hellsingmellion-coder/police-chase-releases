const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { Readable } = require('node:stream');
const { pipeline } = require('node:stream/promises');
const { spawn } = require('node:child_process');

const { owner, repo } = require('./release-config');

const API_ROOT = `https://api.github.com/repos/${owner}/${repo}`;
const HEADERS = {
  'User-Agent': 'police-chase-updater',
  Accept: 'application/vnd.github+json',
};

function parseVersion(value) {
  return String(value || '')
    .replace(/^v/i, '')
    .split('.')
    .map((part) => Number.parseInt(part, 10) || 0);
}

function isNewer(latest, current) {
  const a = parseVersion(latest);
  const b = parseVersion(current);
  for (let i = 0; i < Math.max(a.length, b.length); i += 1) {
    const left = a[i] || 0;
    const right = b[i] || 0;
    if (left > right) return true;
    if (left < right) return false;
  }
  return false;
}

async function fetchJson(url) {
  const response = await fetch(url, { headers: HEADERS });
  if (!response.ok) throw new Error(`Request failed (${response.status}): ${url}`);
  return response.json();
}

function findAsset(release, predicate) {
  const assets = Array.isArray(release.assets) ? release.assets : [];
  return assets.find(predicate) || null;
}

function setupAsset(release) {
  return findAsset(release, (item) => /setup/i.test(item.name) && /\.exe$/i.test(item.name))
    || findAsset(release, (item) => /\.exe$/i.test(item.name));
}

async function latestRelease() {
  try {
    return await fetchJson(`${API_ROOT}/releases/latest`);
  } catch (error) {
    if (!String(error.message).includes('404')) throw error;
    return null;
  }
}

// A broken release (missing or placeholder installer asset) must not stop the
// game from updating forever: fall back to the newest listed release that
// actually has an installer.
async function firstUsableRelease() {
  let releases = [];
  try {
    releases = await fetchJson(`${API_ROOT}/releases?per_page=10`);
  } catch (error) {
    return null;
  }
  if (!Array.isArray(releases)) return null;
  for (const release of releases) {
    if (release && (release.draft || release.prerelease)) continue;
    if (setupAsset(release)) return release;
  }
  return null;
}

async function checkForUpdates(currentVersion) {
  let release = await latestRelease();
  if (release && !setupAsset(release)) release = await firstUsableRelease();
  if (!release) return null;
  const version = String(release.tag_name || '').replace(/^v/i, '');
  if (!version || !isNewer(version, currentVersion)) return null;

  const fullAsset = setupAsset(release);
  if (!fullAsset) return null;

  const result = {
    version,
    name: fullAsset.name,
    size: fullAsset.size || 0,
    downloadUrl: fullAsset.browser_download_url,
    pageUrl: release.html_url,
    notes: release.body || '',
    mode: 'full',
    manifest: null,
  };

  const manifestAsset = findAsset(release, (item) => item.name === 'update-manifest.json');
  if (manifestAsset) {
    try {
      const manifest = await fetchJson(manifestAsset.browser_download_url);
      const manifestVersion = String(manifest.version || '').replace(/^v/i, '');
      if (manifestVersion === version
        && manifest.forceFull !== true
        && Array.isArray(manifest.files)
        && manifest.files.length) {
        result.mode = 'partial';
        result.manifest = manifest;
      }
    } catch (error) {
      // A missing or broken manifest simply keeps the full installer path.
    }
  }
  return result;
}

async function downloadFile(url, target, expectedSize, onProgress) {
  const response = await fetch(url, { headers: HEADERS });
  if (!response.ok) throw new Error(`Download failed (${response.status}): ${url}`);
  const total = Number(response.headers.get('content-length')) || expectedSize || 0;
  let received = 0;
  let lastPercent = -1;
  const source = Readable.fromWeb(response.body);
  source.on('data', (chunk) => {
    received += chunk.length;
    if (total) {
      const percent = Math.min(100, Math.floor((received / total) * 100));
      if (percent !== lastPercent && percent % 10 === 0) {
        lastPercent = percent;
        if (onProgress) onProgress(percent);
      }
    }
  });
  await pipeline(source, fs.createWriteStream(target));
  return target;
}

function sha256(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
    stream.on('error', reject);
  });
}

function appRoot() {
  // In a packaged app process.execPath is the installed Police Chase.exe.
  return path.dirname(process.execPath);
}

async function preparePartial(update, onLog) {
  const { app } = require('electron');
  if (!app.isPackaged) throw new Error('Partial updates require an installed build.');

  const root = appRoot();
  const resources = path.join(root, 'resources');
  if (!fs.existsSync(resources)) throw new Error('Installed resources folder is missing.');
  // If the install directory is not writable (e.g. Program Files), a partial
  // update is not safe; the caller falls back to the installer.
  const probe = path.join(resources, `.pc-write-${process.pid}`);
  try {
    fs.writeFileSync(probe, 'ok');
    fs.unlinkSync(probe);
  } catch (error) {
    throw new Error('Install directory is not writable.');
  }

  const temporaryDir = fs.mkdtempSync(path.join(os.tmpdir(), `pc-partial-${update.version}-`));
  const plan = [];
  for (const [index, file] of update.manifest.files.entries()) {
    if (typeof file.path !== 'string' || path.isAbsolute(file.path)) {
      throw new Error('Invalid file entry in update manifest.');
    }
    const relative = path.normalize(file.path);
    if (relative.startsWith('..') || !relative.startsWith(`resources${path.sep}`)) {
      throw new Error('Update manifest targets a path outside the application.');
    }
    const localPath = path.join(root, relative);
    let localHash = null;
    if (fs.existsSync(localPath)) localHash = await sha256(localPath);
    if (localHash === String(file.sha256 || '').toLowerCase()) continue;

    const assetName = file.asset || `file-${index}`;
    const assetUrl = `https://github.com/${owner}/${repo}/releases/download/v${update.version}/${encodeURIComponent(assetName)}`;
    const temporaryPath = path.join(temporaryDir, `${index}-${path.basename(relative)}`);
    onLog(`Downloading changed file ${relative}...`);
    await downloadFile(assetUrl, temporaryPath, file.size);
    const downloadedHash = await sha256(temporaryPath);
    if (downloadedHash !== String(file.sha256 || '').toLowerCase()) {
      throw new Error(`Integrity check failed for ${relative}.`);
    }
    plan.push({ localPath, temporaryPath });
  }
  return plan;
}

function quote(value) {
  return `"${String(value).replace(/"/g, '""')}"`;
}

function restartCommand() {
  const { app } = require('electron');
  const args = app.isPackaged ? [] : [app.getAppPath()];
  return [process.execPath, ...args].map(quote).join(' ');
}

function runBatch(lines) {
  const batchPath = path.join(os.tmpdir(), `police-chase-update-${Date.now()}.bat`);
  fs.writeFileSync(batchPath, `${lines.join('\r\n')}\r\n`, 'utf8');
  const child = spawn('cmd.exe', ['/c', batchPath], {
    detached: true,
    stdio: 'ignore',
    windowsHide: true,
    env: { ...process.env, PC_SKIP_UPDATE: '1' },
  });
  child.unref();
  const { app } = require('electron');
  app.exit(0);
}

function applyPartial(plan) {
  // Windows locks files that are open in a running process, so the replacement
  // and the restart happen after this process exits. A backup is restored if a
  // move fails, keeping the installed copy usable.
  const lines = ['@echo off', 'ping 127.0.0.1 -n 3 >nul'];
  plan.forEach((entry, index) => {
    const backup = `${entry.localPath}.pcbak`;
    lines.push(`if exist ${quote(entry.localPath)} copy /Y ${quote(entry.localPath)} ${quote(backup)} >nul`);
    lines.push(`move /Y ${quote(entry.temporaryPath)} ${quote(entry.localPath)} >nul`);
    lines.push(`if errorlevel 1 goto restore${index}`);
  });
  lines.push(`start "" ${restartCommand()}`);
  lines.push('exit /b 0');
  plan.forEach((entry, index) => {
    const backup = `${entry.localPath}.pcbak`;
    lines.push(`:restore${index}`);
    lines.push(`if exist ${quote(backup)} move /Y ${quote(backup)} ${quote(entry.localPath)} >nul`);
    lines.push('exit /b 1');
  });
  runBatch(lines);
}

function installFull(update, onLog) {
  const temporaryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pc-full-'));
  const installerPath = path.join(temporaryDir, update.name);
  onLog('Downloading the full installer...');
  return downloadFile(update.downloadUrl, installerPath, update.size, (percent) => {
    onLog(`Downloading update: ${percent}%`);
  }).then(() => {
    // The installer must keep the current install directory. Without /D the
    // NSIS installer falls back to the default per-user folder, which would
    // leave a second copy on C: when the game lives on another drive.
    const installDir = appRoot();
    onLog('Installing the update and restarting the game...');
    runBatch([
      '@echo off',
      'ping 127.0.0.1 -n 3 >nul',
      // NSIS reads /D= unquoted and last on the line, spaces included.
      `${quote(installerPath)} /S /D=${installDir}`,
      `start "" ${restartCommand()}`,
    ]);
  });
}

async function checkInstallAndRestart({ currentVersion, onLog } = {}) {
  if (process.env.PC_SKIP_UPDATE === '1') return;
  const { app } = require('electron');
  const log = onLog || (() => {});
  const update = await checkForUpdates(currentVersion || app.getVersion());
  if (!update) return;

  log(`Version ${update.version} is available (${update.mode} update).`);
  if (update.mode === 'partial') {
    try {
      const plan = await preparePartial(update, log);
      if (!plan.length) {
        log('All changed files are already present.');
        return;
      }
      log('Applying partial update and restarting...');
      applyPartial(plan);
      return;
    } catch (error) {
      log(`Partial update unavailable (${error.message}); using the full installer.`);
    }
  }
  await installFull(update, log);
}

module.exports = {
  checkForUpdates,
  downloadFile,
  sha256,
  checkInstallAndRestart,
  isNewer,
  parseVersion,
};
