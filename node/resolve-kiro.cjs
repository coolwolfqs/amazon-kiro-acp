'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const CONFIG_DIR_NAME = 'cindy-amazon-kiro-acp';
const CONFIG_FILE_NAME = 'config.json';
const USAGE_CACHE_FILE_NAME = 'usage-cache.json';
const ACTIVITY_FILE_NAME = 'activity.json';
const USAGE_RETRY_FILE_NAME = 'usage-retry.json';
const MODEL_CATALOG_FILE_NAME = 'model-catalog.json';
const MAX_OUTPUT_BYTES = 256 * 1024;
const TOUCH_ACTIVE_MIN_INTERVAL_MS = 30 * 1000;
const RESOLVE_CACHE_TTL_MS = 5000;
const STALE_TEMP_DIR_MAX_AGE_MS = 24 * 60 * 60 * 1000;

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-9;]*[A-Za-z]/g;

let lastTouchedActiveMs = 0;
let resolveCache = null;
let extraBinDirsCache = null;

function getConfigDir() {
  if (process.platform === 'win32') {
    const appData = process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming');
    return path.join(appData, CONFIG_DIR_NAME);
  }
  const xdg = process.env.XDG_CONFIG_HOME;
  if (xdg && path.isAbsolute(xdg)) {
    return path.join(xdg, CONFIG_DIR_NAME);
  }
  return path.join(os.homedir(), '.config', CONFIG_DIR_NAME);
}

function getConfigFilePath() {
  return path.join(getConfigDir(), CONFIG_FILE_NAME);
}

function getUsageCacheFilePath(baseDir) {
  return path.join(baseDir || getConfigDir(), USAGE_CACHE_FILE_NAME);
}

function getActivityFilePath(baseDir) {
  return path.join(baseDir || getConfigDir(), ACTIVITY_FILE_NAME);
}

function getUsageRetryFilePath(baseDir) {
  return path.join(baseDir || getConfigDir(), USAGE_RETRY_FILE_NAME);
}

function getModelCatalogFilePath(baseDir) {
  return path.join(baseDir || getConfigDir(), MODEL_CATALOG_FILE_NAME);
}

function readJsonFile(filePath) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed;
    }
  } catch {
    // Missing or unreadable file falls back to null.
  }
  return null;
}

function renameWithRetrySync(tempPath, targetPath) {
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      fs.renameSync(tempPath, targetPath);
      return;
    } catch (error) {
      lastErr = error;
      if (process.platform !== 'win32' || (error && error.code !== 'EPERM' && error.code !== 'EBUSY')) {
        throw error;
      }
      // Brief busy-wait fallback for Windows file lock contention (<= 15ms total).
      const waitUntil = Date.now() + 3 * (attempt + 1);
      while (Date.now() < waitUntil) { /* spin */ }
    }
  }
  throw lastErr;
}

function writeJsonFileAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const temp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(data) + '\n', { mode: 0o600 });
    renameWithRetrySync(temp, filePath);
  } catch (error) {
    try { fs.rmSync(temp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

async function writeJsonFileAtomicAsync(filePath, data) {
  const dir = path.dirname(filePath);
  await fs.promises.mkdir(dir, { recursive: true });
  const temp = `${filePath}.${process.pid}.${Date.now()}.${crypto.randomBytes(3).toString('hex')}.tmp`;
  try {
    await fs.promises.writeFile(temp, JSON.stringify(data) + '\n', { mode: 0o600 });
    await fs.promises.rename(temp, filePath);
  } catch (error) {
    try { await fs.promises.rm(temp, { force: true }); } catch { /* ignore */ }
    throw error;
  }
}

function clearResolveCache() {
  resolveCache = null;
}

function readConfig() {
  return readJsonFile(getConfigFilePath()) || {};
}

function writeConfig(nextConfig) {
  writeJsonFileAtomic(getConfigFilePath(), nextConfig);
  clearResolveCache();
}

function readSavedPath() {
  const cfg = readConfig();
  return typeof cfg.cliPath === 'string' && cfg.cliPath.trim() ? cfg.cliPath.trim() : null;
}

function saveCustomPath(cliPath) {
  const cfg = readConfig();
  cfg.cliPath = cliPath;
  writeConfig(cfg);
}

function clearCustomPath() {
  const cfg = readConfig();
  delete cfg.cliPath;
  clearResolveCache();
  try {
    if (Object.keys(cfg).length === 0) {
      fs.rmSync(getConfigFilePath(), { force: true });
    } else {
      writeConfig(cfg);
    }
  } catch {
    // Ignore cleanup errors.
  }
}

const VALID_ENGINE_MODES = new Set(['auto', 'v3', 'v2']);

function readEngineMode() {
  const cfg = readConfig();
  const raw = typeof cfg.engineMode === 'string' ? cfg.engineMode.trim().toLowerCase() : '';
  return VALID_ENGINE_MODES.has(raw) ? raw : 'auto';
}

function saveEngineMode(mode) {
  const normalized = typeof mode === 'string' ? mode.trim().toLowerCase() : '';
  if (!VALID_ENGINE_MODES.has(normalized)) {
    return { ok: false, error: 'invalid-engine-mode', detail: 'Engine mode must be auto, v3, or v2.' };
  }
  const cfg = readConfig();
  if (normalized === 'auto') {
    delete cfg.engineMode;
  } else {
    cfg.engineMode = normalized;
  }
  if (Object.keys(cfg).length === 0) {
    try { fs.rmSync(getConfigFilePath(), { force: true }); } catch { /* ignore */ }
    clearResolveCache();
  } else {
    writeConfig(cfg);
  }
  return { ok: true, engineMode: normalized };
}

function readProAuthConfig() {
  const cfg = readConfig();
  const pro = cfg && cfg.proAuth && typeof cfg.proAuth === 'object' ? cfg.proAuth : {};
  const identityProvider = typeof pro.identityProvider === 'string' ? pro.identityProvider.trim() : '';
  const region = typeof pro.region === 'string' ? pro.region.trim() : '';
  return { identityProvider, region };
}

function saveProAuthConfig(input = {}) {
  const rawProvider = typeof input.identityProvider === 'string' ? input.identityProvider.trim() : '';
  const rawRegion = typeof input.region === 'string' ? input.region.trim() : '';
  if (rawProvider.length > 256 || /[\0\r\n\s]/.test(rawProvider) || rawProvider.startsWith('-')) {
    return { ok: false, error: 'invalid-identity-provider', detail: 'Identity provider URL or email contains invalid characters.' };
  }
  if (rawRegion && !/^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/.test(rawRegion)) {
    return { ok: false, error: 'invalid-region', detail: 'AWS region must look like us-east-1 or eu-west-1.' };
  }
  const cfg = readConfig();
  if (!rawProvider && !rawRegion) {
    delete cfg.proAuth;
  } else {
    cfg.proAuth = {
      ...(rawProvider ? { identityProvider: rawProvider } : {}),
      ...(rawRegion ? { region: rawRegion } : {}),
    };
  }
  if (Object.keys(cfg).length === 0) {
    try { fs.rmSync(getConfigFilePath(), { force: true }); } catch { /* ignore */ }
    clearResolveCache();
  } else {
    writeConfig(cfg);
  }
  return { ok: true, proAuth: readProAuthConfig() };
}

function clearUsageCache(baseDir) {
  try {
    fs.rmSync(getUsageCacheFilePath(baseDir), { force: true });
  } catch {
    // Ignore cleanup errors.
  }
}

function isVersionAtLeast(versionStr, minMajor, minMinor = 0, minPatch = 0) {
  const m = String(versionStr || '').trim().match(/^v?(\d+)\.(\d+)\.(\d+)/);
  if (!m) return false;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (major !== minMajor) return major > minMajor;
  if (minor !== minMinor) return minor > minMinor;
  return patch >= minPatch;
}

function readUsageCache(baseDir) {
  return readJsonFile(getUsageCacheFilePath(baseDir));
}

function writeUsageCache(nextCache, baseDir) {
  try {
    writeJsonFileAtomic(getUsageCacheFilePath(baseDir), nextCache);
  } catch {
    // Ignore cache write errors.
  }
}

function readUsageRetryState(baseDir) {
  return readJsonFile(getUsageRetryFilePath(baseDir));
}

function writeUsageRetryState(state, baseDir) {
  try {
    writeJsonFileAtomic(getUsageRetryFilePath(baseDir), state);
  } catch {
    // Ignore retry state write errors.
  }
}

function clearUsageRetryState(baseDir) {
  try {
    fs.rmSync(getUsageRetryFilePath(baseDir), { force: true });
  } catch {
    // Ignore cleanup errors.
  }
}

function readLastActiveAt(baseDir) {
  const activity = readJsonFile(getActivityFilePath(baseDir));
  if (activity && typeof activity.lastActiveAt === 'number' && Number.isFinite(activity.lastActiveAt)) {
    return activity.lastActiveAt;
  }
  const legacy = readUsageCache(baseDir);
  if (legacy && typeof legacy.lastActiveAt === 'number' && Number.isFinite(legacy.lastActiveAt)) {
    return legacy.lastActiveAt;
  }
  return 0;
}

function touchActiveTimestamp(nowMs = Date.now(), baseDir) {
  if (nowMs - lastTouchedActiveMs < TOUCH_ACTIVE_MIN_INTERVAL_MS) return;
  lastTouchedActiveMs = nowMs;
  writeJsonFileAtomicAsync(getActivityFilePath(baseDir), { lastActiveAt: nowMs }).catch(() => {
    // Ignore async activity timestamp errors.
  });
}

function cleanupStaleTempDirs(prefixes, maxAgeMs = STALE_TEMP_DIR_MAX_AGE_MS, tmpRoot = os.tmpdir()) {
  const list = Array.isArray(prefixes) ? prefixes.filter((p) => typeof p === 'string' && p.length > 0) : [];
  if (list.length === 0) return 0;
  const cutoff = Date.now() - maxAgeMs;
  let removed = 0;
  try {
    const entries = fs.readdirSync(tmpRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      if (!list.some((prefix) => entry.name.startsWith(prefix))) continue;
      const fullPath = path.join(tmpRoot, entry.name);
      try {
        const stat = fs.lstatSync(fullPath);
        if (stat.isSymbolicLink() || stat.mtimeMs > cutoff) continue;
        fs.rmSync(fullPath, { recursive: true, force: true });
        removed += 1;
      } catch {
        // Ignore individual entry errors.
      }
    }
  } catch {
    // Ignore tmpdir read errors.
  }
  return removed;
}

function readModelCatalogCache() {
  return readJsonFile(getModelCatalogFilePath());
}

function writeModelCatalogCache(catalog) {
  try {
    writeJsonFileAtomic(getModelCatalogFilePath(), catalog);
  } catch {
    // Ignore catalog cache errors.
  }
}

const WIN_ALLOWED_EXTENSIONS = new Set(['.exe', '.cmd', '.bat']);
const WIN_UNSAFE_CMD_CHARS_RE = /["%!^&|<>\r\n]/;

function isWindowsBatchShim(filePath) {
  if (typeof filePath !== 'string') return false;
  const ext = path.extname(filePath).toLowerCase();
  return ext === '.cmd' || ext === '.bat';
}

function isExecutableFile(candidate, platform = process.platform) {
  if (!candidate || typeof candidate !== 'string') return false;
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (platform === 'win32') {
      const ext = path.extname(candidate).toLowerCase();
      return WIN_ALLOWED_EXTENSIONS.has(ext);
    }
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function collectVersionManagerBins(home) {
  const dirs = [];
  const nvmDir = process.env.NVM_DIR || path.join(home, '.nvm');
  const nvmVersions = path.join(nvmDir, 'versions', 'node');
  try {
    if (fs.existsSync(nvmVersions)) {
      const entries = fs.readdirSync(nvmVersions)
        .filter((name) => /^v\d+\./.test(name))
        .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
        .slice(0, 8);
      for (const name of entries) {
        dirs.push(path.join(nvmVersions, name, 'bin'));
      }
    }
  } catch {
    // Ignore unreadable nvm directory.
  }
  return dirs;
}

function getExtraBinDirs(platform = process.platform, home = os.homedir(), env = process.env) {
  const cacheKey = [
    platform,
    home,
    env.NVM_DIR || '',
    env.LOCALAPPDATA || '',
    env.APPDATA || '',
    env.ProgramFiles || '',
    env.ProgramData || '',
  ].join('\0');
  const now = Date.now();
  if (extraBinDirsCache && extraBinDirsCache.key === cacheKey && now - extraBinDirsCache.at < 30000) {
    return extraBinDirsCache.value;
  }
  let result;
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const programFiles = env.ProgramFiles || 'C:\\Program Files';
    const programData = env.ProgramData || 'C:\\ProgramData';
    result = [
      path.join(localAppData, 'Kiro-Cli'),
      path.join(localAppData, 'Programs', 'Kiro', 'bin'),
      path.join(localAppData, 'Programs', 'kiro-cli', 'bin'),
      path.join(localAppData, 'Microsoft', 'WinGet', 'Links'),
      path.join(home, 'scoop', 'shims'),
      path.join(programData, 'chocolatey', 'bin'),
      path.join(programFiles, 'Kiro', 'bin'),
      path.join(appData, 'npm'),
      path.join(localAppData, 'Volta', 'bin'),
      path.join(localAppData, 'pnpm'),
      path.join(home, '.local', 'bin'),
      path.join(home, '.cargo', 'bin'),
    ];
    extraBinDirsCache = { key: cacheKey, at: now, value: result };
    return result;
  }
  result = [
    path.join(home, '.local', 'bin'),
    path.join(home, 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/home/linuxbrew/.linuxbrew/bin',
    path.join(home, '.cargo', 'bin'),
    path.join(home, '.nix-profile', 'bin'),
    '/nix/var/nix/profiles/default/bin',
    '/snap/bin',
    path.join(home, '.local', 'share', 'mise', 'shims'),
    path.join(home, '.asdf', 'shims'),
    path.join(home, '.volta', 'bin'),
    path.join(home, '.bun', 'bin'),
    path.join(home, 'Library', 'pnpm'),
    path.join(home, '.local', 'share', 'pnpm'),
    ...collectVersionManagerBins(home),
    '/usr/bin',
  ];
  extraBinDirsCache = { key: cacheKey, at: now, value: result };
  return result;
}

function buildChildEnv(cliPath, extraEnv) {
  const env = { ...process.env, ...(extraEnv && typeof extraEnv === 'object' ? extraEnv : {}) };
  const pathKey = Object.keys(env).find((k) => k.toLowerCase() === 'path') || 'PATH';
  const sep = path.delimiter;
  const current = (env[pathKey] || '').split(sep).filter(Boolean);
  const dirs = [];
  const seen = new Set();

  const addDir = (dir) => {
    if (!dir) return;
    const normalized = process.platform === 'win32' ? dir.toLowerCase() : dir;
    if (seen.has(normalized)) return;
    seen.add(normalized);
    dirs.push(dir);
  };

  if (cliPath) addDir(path.dirname(cliPath));
  for (const dir of current) addDir(dir);
  for (const dir of getExtraBinDirs()) addDir(dir);

  env[pathKey] = dirs.join(sep);
  return env;
}

function getExecutableNames(platform = process.platform) {
  if (platform === 'win32') {
    return ['kiro-cli.exe', 'kiro-cli.cmd', 'kiro-cli.bat'];
  }
  return ['kiro-cli'];
}

function findAutoKiroPath() {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const searchDirs = [
    ...pathEnv.split(path.delimiter).filter(Boolean),
    ...getExtraBinDirs(),
  ];
  const names = getExecutableNames();
  const seenDirs = new Set();

  for (const dir of searchDirs) {
    const norm = process.platform === 'win32' ? dir.toLowerCase() : dir;
    if (seenDirs.has(norm)) continue;
    seenDirs.add(norm);

    for (const name of names) {
      const candidate = path.join(dir, name);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

function getConfigMtimeKey() {
  const cfgPath = getConfigFilePath();
  try {
    const stat = fs.statSync(cfgPath);
    return `${cfgPath}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return `${cfgPath}:missing`;
  }
}

function resolveKiroChoice(options = {}) {
  const now = Date.now();
  const pathEnv = process.env.PATH || process.env.Path || '';
  const mtimeKey = getConfigMtimeKey();
  if (
    !options.noCache &&
    resolveCache &&
    now - resolveCache.at < RESOLVE_CACHE_TTL_MS &&
    resolveCache.mtimeKey === mtimeKey &&
    resolveCache.pathEnv === pathEnv
  ) {
    return { ...resolveCache.value };
  }

  let value;
  const chosen = readSavedPath();
  if (chosen) {
    if (isExecutableFile(chosen)) {
      value = { source: 'chosen', path: chosen, chosen };
    } else {
      value = { source: 'chosen', path: null, chosen };
    }
  } else {
    const autoPath = findAutoKiroPath();
    value = { source: 'auto', path: autoPath, chosen: null };
  }

  resolveCache = { at: now, mtimeKey, pathEnv, value };
  return { ...value };
}

function killTree(child, signal) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      killer.on('error', () => {
        try { child.kill(); } catch { /* ignore */ }
      });
    } catch {
      try { child.kill(); } catch { /* ignore */ }
    }
    return;
  }
  const sig = signal || 'SIGTERM';
  // Kill entire POSIX process group when spawned detached, falling back to direct child.
  try {
    process.kill(-child.pid, sig);
    return;
  } catch {
    // Not a process group leader or already exited; fall through to direct kill.
  }
  try {
    child.kill(sig);
  } catch {
    // Process already exited.
  }
}

function buildWindowsCmdSpawnSpec(cliPath, args, env = process.env) {
  if (WIN_UNSAFE_CMD_CHARS_RE.test(cliPath)) {
    throw new Error('Windows batch wrapper path contains unsafe shell characters.');
  }
  const safeArgs = [];
  for (const arg of args || []) {
    const str = String(arg);
    if (WIN_UNSAFE_CMD_CHARS_RE.test(str)) {
      throw new Error(`Argument contains unsafe cmd.exe metacharacters: ${str.slice(0, 64)}`);
    }
    safeArgs.push(JSON.stringify(str));
  }
  const comSpec = env.ComSpec || path.join(env.SystemRoot || 'C:\\Windows', 'System32', 'cmd.exe');
  const commandLine = `${JSON.stringify(cliPath)}${safeArgs.length ? ' ' + safeArgs.join(' ') : ''}`;
  return { command: comSpec, args: ['/d', '/s', '/c', `"${commandLine}"`] };
}

function spawnKiro(cliPath, args, options = {}) {
  const baseEnv = buildChildEnv(cliPath, options.env);
  if (process.platform === 'win32' && isWindowsBatchShim(cliPath)) {
    const spec = buildWindowsCmdSpawnSpec(cliPath, args, baseEnv);
    return spawn(spec.command, spec.args, {
      stdio: options.stdio || ['pipe', 'pipe', 'pipe'],
      cwd: options.cwd,
      env: baseEnv,
      shell: false,
      windowsVerbatimArguments: true,
      windowsHide: true,
    });
  }
  const useProcessGroup = process.platform !== 'win32' && options.processGroup !== false;
  return spawn(cliPath, args, {
    stdio: options.stdio || ['pipe', 'pipe', 'pipe'],
    cwd: options.cwd,
    env: baseEnv,
    shell: false,
    detached: useProcessGroup,
    windowsHide: true,
  });
}

function runKiroCommand(cliPath, args, timeoutMs = 8000, options = {}) {
  return new Promise((resolve) => {
    let settled = false;
    let stdout = '';
    let stderr = '';
    let timedOut = false;

    let child;
    try {
      child = spawnKiro(cliPath, args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd: options.cwd,
        env: options.env,
        processGroup: options.processGroup,
      });
    } catch (error) {
      resolve({
        ok: false,
        code: -1,
        stdout: '',
        stderr: String(error && error.message ? error.message : error),
        timedOut: false,
      });
      return;
    }

    if (typeof options.onSpawn === 'function') {
      try { options.onSpawn(child); } catch { /* ignore */ }
    }

    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (typeof options.onExit === 'function') {
        try { options.onExit(child); } catch { /* ignore */ }
      }
      resolve(result);
    };

    const timer = setTimeout(() => {
      timedOut = true;
      killTree(child, 'SIGKILL');
      done({ ok: false, code: -1, stdout, stderr, timedOut: true });
    }, timeoutMs);
    if (timer.unref) timer.unref();

    child.stdout.on('data', (chunk) => {
      if (stdout.length < MAX_OUTPUT_BYTES) {
        stdout += chunk.toString('utf8');
      }
    });
    child.stderr.on('data', (chunk) => {
      if (stderr.length < MAX_OUTPUT_BYTES) {
        stderr += chunk.toString('utf8');
      }
    });
    child.on('error', (error) => {
      done({
        ok: false,
        code: -1,
        stdout,
        stderr: stderr || String(error && error.message ? error.message : error),
        timedOut,
      });
    });
    child.on('close', (code) => {
      done({
        ok: code === 0 && !timedOut,
        code: typeof code === 'number' ? code : -1,
        stdout,
        stderr,
        timedOut,
      });
    });
  });
}

function parseVersion(output) {
  const text = String(output || '').trim();
  if (!text) return null;
  const match = text.match(/\b(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/);
  if (match) return match[1].slice(0, 64);
  const firstLine = text.split(/\r?\n/)[0].trim();
  return firstLine ? firstLine.slice(0, 64) : null;
}

function makeFingerprint(identityKey) {
  const cleaned = String(identityKey || '').trim().toLowerCase();
  if (!cleaned) return null;
  return crypto.createHash('sha256').update(`kiro:${cleaned}`).digest('hex').slice(0, 16);
}

function parseWhoami(stdout, stderr, code) {
  const rawStdout = String(stdout || '').trim();
  if (code === 0 && rawStdout.startsWith('{')) {
    try {
      const parsed = JSON.parse(rawStdout);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        const email = typeof parsed.email === 'string' && parsed.email.trim()
          ? parsed.email.trim().slice(0, 120)
          : null;
        const provider = typeof parsed.provider === 'string' && parsed.provider.trim()
          ? parsed.provider.trim().slice(0, 80)
          : (typeof parsed.accountType === 'string' && parsed.accountType.trim()
              ? parsed.accountType.trim().slice(0, 80)
              : null);
        const detail = provider || (typeof parsed.profile === 'string' && parsed.profile.trim()
          ? parsed.profile.trim().slice(0, 80)
          : null);
        if (email || detail) {
          return {
            signedIn: true,
            provider,
            email,
            detail,
            fingerprint: makeFingerprint(email || detail),
          };
        }
        // Valid JSON with explicit null account or no identity fields means signed-out.
        return { signedIn: false, provider: null, email: null, detail: null, fingerprint: null };
      }
    } catch {
      // Fall through to plain-text parsing.
    }
  }

  const combined = `${stdout || ''}\n${stderr || ''}`.trim();
  const lower = combined.toLowerCase();
  if (
    code !== 0 ||
    !combined ||
    /not logged in|not authenticated|no active login|please log in|sign in/i.test(lower)
  ) {
    return { signedIn: false, provider: null, email: null, detail: null, fingerprint: null };
  }

  let provider = null;
  let email = null;
  const lines = combined.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  for (const line of lines) {
    const provMatch = line.match(/^logged in with\s+(.+)$/i);
    if (provMatch && !provider) {
      provider = provMatch[1].trim().slice(0, 80);
      continue;
    }
    const emailMatch = line.match(/^email\s*:\s*(.+)$/i);
    if (emailMatch && !email) {
      email = emailMatch[1].trim().slice(0, 120);
      continue;
    }
    if (!email) {
      const inlineEmail = line.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
      if (inlineEmail) email = inlineEmail[0].slice(0, 120);
    }
  }

  const detail = provider || (!email && lines[0] ? lines[0].slice(0, 120) : null);
  return {
    signedIn: true,
    provider,
    email,
    detail,
    fingerprint: makeFingerprint(email || detail || combined),
  };
}

function formatContextShort(tokens) {
  if (typeof tokens !== 'number' || !Number.isFinite(tokens) || tokens <= 0) return null;
  if (tokens >= 1000000) {
    const m = tokens / 1000000;
    return `${Number.isInteger(m) ? m : m.toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (tokens >= 1000) {
    const k = Math.round(tokens / 1000);
    return `${k}K`;
  }
  return String(Math.round(tokens));
}

function formatNumberCompact(value) {
  if (typeof value !== 'number' || !Number.isFinite(value)) return '0';
  if (Math.abs(value - Math.round(value)) < 0.05) {
    return String(Math.round(value));
  }
  return value.toFixed(1).replace(/\.0$/, '');
}

function classifyModelGroup(modelId) {
  const id = String(modelId || '').toLowerCase();
  if (id === 'auto' || id === 'default') return 'Kiro';
  if (id.startsWith('claude-') || id.startsWith('claude_')) return 'Claude';
  if (id.startsWith('gpt-') || id.startsWith('gpt_') || id.startsWith('o1-') || id.startsWith('o3-') || id.startsWith('o4-')) return 'OpenAI';
  if (id.startsWith('amazon-') || id.startsWith('amazon_') || id.startsWith('nova-')) return 'Amazon';
  if (id.startsWith('grok-') || id.startsWith('grok_')) return 'xAI';
  return 'More';
}

function parseListModelsJson(stdout) {
  const raw = String(stdout || '').trim();
  if (!raw) return { models: [], defaultModel: null, contextWindows: {} };
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { models: [], defaultModel: null, contextWindows: {} };
  }
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.models)) {
    return { models: [], defaultModel: null, contextWindows: {} };
  }

  const models = [];
  const contextWindows = {};
  const seen = new Set();
  for (const item of parsed.models) {
    if (!item || typeof item !== 'object') continue;
    const id = typeof item.model_id === 'string' && item.model_id.trim()
      ? item.model_id.trim()
      : (typeof item.model_name === 'string' && item.model_name.trim() ? item.model_name.trim() : null);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const contextWindowTokens = typeof item.context_window_tokens === 'number' && Number.isFinite(item.context_window_tokens) && item.context_window_tokens > 0
      ? Math.floor(item.context_window_tokens)
      : null;
    if (contextWindowTokens) {
      contextWindows[id] = contextWindowTokens;
    }
    const rateMultiplier = typeof item.rate_multiplier === 'number' && Number.isFinite(item.rate_multiplier) && item.rate_multiplier >= 0
      ? item.rate_multiplier
      : null;
    const rateUnit = typeof item.rate_unit === 'string' && item.rate_unit.trim()
      ? item.rate_unit.trim()
      : null;
    const description = typeof item.description === 'string' && item.description.trim()
      ? item.description.trim()
      : null;
    models.push({
      id,
      name: typeof item.model_name === 'string' && item.model_name.trim() ? item.model_name.trim() : id,
      description,
      contextWindowTokens,
      rateMultiplier,
      rateUnit,
    });
  }

  const defaultModel = typeof parsed.default_model === 'string' && parsed.default_model.trim()
    ? parsed.default_model.trim()
    : null;

  return { models, defaultModel, contextWindows };
}

function parseNumberToken(str) {
  if (typeof str !== 'string') return NaN;
  return Number(str.replace(/,/g, '').trim());
}

function clampPercent(val) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return 0;
  const clamped = Math.min(100, Math.max(0, val));
  return Math.round(clamped * 10) / 10;
}

function parseIsoDateUtcMs(dateStr) {
  const m = String(dateStr || '').trim().match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), 0, 0, 0);
  return Number.isSafeInteger(ms) && ms > 0 ? ms : null;
}

/**
 * Parse `kiro-cli chat --no-interactive --agent-engine v2 "/usage"` stdout.
 *
 * Example output:
 *   Estimated Usage | resets on 2027-01-01 | KIRO PRO
 *   Bonus credits
 *   Trial credits: 0.00/500 credits used, expires in 352 days
 *   Credits (192.20 of 928 covered in plan), 20.7%
 */
function parseUsageOutput(stdout, nowMs = Date.now()) {
  const cleaned = String(stdout || '').replace(ANSI_RE, '').trim();
  if (!cleaned) return null;

  const lines = cleaned.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
  let plan = null;
  let resetsOn = null;
  let resetsAt = null;
  let planCredits = null;
  const bonusCredits = [];

  for (const line of lines) {
    // Header line: Estimated Usage | resets on 2027-01-01 | KIRO PRO
    if (!plan && /estimated usage/i.test(line) && line.includes('|')) {
      const parts = line.split('|').map((p) => p.trim()).filter(Boolean);
      for (const part of parts) {
        const resetMatch = part.match(/^resets?\s+on\s+(\d{4}-\d{2}-\d{2})$/i);
        if (resetMatch) {
          resetsOn = resetMatch[1];
          resetsAt = parseIsoDateUtcMs(resetMatch[1]);
          continue;
        }
        if (!/^estimated usage$/i.test(part)) {
          plan = part.slice(0, 64);
        }
      }
      continue;
    }

    // Main plan credits line: Credits (192.20 of 928 covered in plan), 20.7%
    const mainMatch = line.match(/^Credits\s*\(\s*([\d,.]+)\s+of\s+([\d,.]+)\s+covered\s+in\s+plan\s*\)(?:\s*,\s*([\d.]+)%)?/i);
    if (mainMatch) {
      const used = parseNumberToken(mainMatch[1]);
      const total = parseNumberToken(mainMatch[2]);
      const usedPercent = mainMatch[3] !== undefined ? parseNumberToken(mainMatch[3]) : NaN;
      if (Number.isFinite(used) && Number.isFinite(total) && total > 0) {
        const remaining = Math.max(0, total - used);
        const remainingPercent = Number.isFinite(usedPercent)
          ? clampPercent(100 - usedPercent)
          : clampPercent((remaining / total) * 100);
        planCredits = {
          used,
          total,
          remaining,
          usedPercent: clampPercent(100 - remainingPercent),
          remainingPercent,
        };
      }
      continue;
    }

    // Bonus/Trial credits line: Trial credits: 0.00/500 credits used, expires in 352 days
    const bonusMatch = line.match(/^([A-Za-z0-9 _-]+?)\s*:\s*([\d,.]+)\s*\/\s*([\d,.]+)\s*credits?\s+used(?:,\s*expires?\s+in\s+(\d+)\s+days?)?/i);
    if (bonusMatch) {
      const rawTitle = bonusMatch[1].trim();
      const used = parseNumberToken(bonusMatch[2]);
      const total = parseNumberToken(bonusMatch[3]);
      const expiresInDays = bonusMatch[4] !== undefined ? Number(bonusMatch[4]) : null;
      if (Number.isFinite(used) && Number.isFinite(total) && total > 0) {
        const remaining = Math.max(0, total - used);
        const remainingPercent = clampPercent((remaining / total) * 100);
        const expiresAt = Number.isFinite(expiresInDays) && expiresInDays > 0
          ? nowMs + Math.floor(expiresInDays * 86400 * 1000)
          : null;
        bonusCredits.push({
          title: rawTitle.slice(0, 64),
          used,
          total,
          remaining,
          remainingPercent,
          expiresInDays: Number.isFinite(expiresInDays) ? expiresInDays : null,
          expiresAt,
        });
      }
    }
  }

  const windows = [];
  if (planCredits) {
    // Deliberately omit period words like "monthly"/"weekly" and `windowMinutes`
    // so Cindy displays the exact label verbatim instead of collapsing to "Weekly".
    const prefix = plan ? plan : 'Kiro Plan';
    const label = `${prefix} (${formatNumberCompact(planCredits.remaining)}/${formatNumberCompact(planCredits.total)} credits)`.slice(0, 120);
    windows.push({
      label,
      remainingPercent: planCredits.remainingPercent,
      ...(resetsAt ? { resetsAt } : {}),
    });
  }

  for (const bonus of bonusCredits) {
    const label = `${bonus.title} (${formatNumberCompact(bonus.remaining)}/${formatNumberCompact(bonus.total)})`.slice(0, 120);
    windows.push({
      label,
      remainingPercent: bonus.remainingPercent,
      ...(bonus.expiresAt ? { resetsAt: bonus.expiresAt } : {}),
    });
  }

  if (windows.length === 0) return null;

  return {
    usage: {
      updatedAt: nowMs,
      windows,
    },
    detail: {
      plan,
      resetsOn,
      resetsAt,
      planCredits,
      bonusCredits,
      updatedAt: nowMs,
    },
  };
}

async function verifyKiroExecutable(cliPath) {
  if (!isExecutableFile(cliPath)) {
    return { ok: false, error: 'not-executable', detail: 'Path does not point to an executable file.' };
  }
  const result = await runKiroCommand(cliPath, ['--version'], 8000);
  if (!result.ok) {
    return {
      ok: false,
      error: result.timedOut ? 'timeout' : 'exec-failed',
      detail: (result.stderr || result.stdout || `Exited with code ${result.code}`).trim().slice(0, 200),
    };
  }
  const version = parseVersion(result.stdout || result.stderr);
  if (!version) {
    return {
      ok: false,
      error: 'invalid-output',
      detail: 'Could not read a valid kiro-cli version.',
    };
  }
  return { ok: true, version };
}

module.exports = {
  buildChildEnv,
  buildWindowsCmdSpawnSpec,
  classifyModelGroup,
  cleanupStaleTempDirs,
  clearCustomPath,
  clearResolveCache,
  clearUsageCache,
  clearUsageRetryState,
  formatContextShort,
  formatNumberCompact,
  getActivityFilePath,
  getConfigDir,
  getConfigFilePath,
  getExecutableNames,
  getExtraBinDirs,
  getModelCatalogFilePath,
  getUsageCacheFilePath,
  getUsageRetryFilePath,
  isExecutableFile,
  isVersionAtLeast,
  isWindowsBatchShim,
  killTree,
  parseListModelsJson,
  parseUsageOutput,
  parseVersion,
  parseWhoami,
  readConfig,
  readEngineMode,
  readJsonFile,
  readLastActiveAt,
  readModelCatalogCache,
  readProAuthConfig,
  readSavedPath,
  readUsageCache,
  readUsageRetryState,
  resolveKiroChoice,
  runKiroCommand,
  saveCustomPath,
  saveEngineMode,
  saveProAuthConfig,
  spawnKiro,
  touchActiveTimestamp,
  verifyKiroExecutable,
  writeConfig,
  writeJsonFileAtomic,
  writeJsonFileAtomicAsync,
  writeModelCatalogCache,
  writeUsageCache,
  writeUsageRetryState,
};
