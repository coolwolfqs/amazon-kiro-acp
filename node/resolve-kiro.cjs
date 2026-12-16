'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');

const CONFIG_DIR_NAME = 'cindy-amazon-kiro-acp';
const CONFIG_FILE_NAME = 'config.json';
const USAGE_CACHE_FILE_NAME = 'usage-cache.json';
const MODEL_CATALOG_FILE_NAME = 'model-catalog.json';
const MAX_OUTPUT_BYTES = 256 * 1024;
const TOUCH_ACTIVE_MIN_INTERVAL_MS = 30 * 1000;

// eslint-disable-next-line no-control-regex
const ANSI_RE = /\u001b\[[0-9;]*[A-Za-z]/g;

let lastTouchedActiveMs = 0;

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

function getUsageCacheFilePath() {
  return path.join(getConfigDir(), USAGE_CACHE_FILE_NAME);
}

function getModelCatalogFilePath() {
  return path.join(getConfigDir(), MODEL_CATALOG_FILE_NAME);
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

function writeJsonFileAtomic(filePath, data) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const temp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(temp, JSON.stringify(data, null, 2) + '\n', { mode: 0o600 });
  fs.renameSync(temp, filePath);
}

function readConfig() {
  return readJsonFile(getConfigFilePath()) || {};
}

function writeConfig(nextConfig) {
  writeJsonFileAtomic(getConfigFilePath(), nextConfig);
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

function readUsageCache() {
  return readJsonFile(getUsageCacheFilePath());
}

function writeUsageCache(nextCache) {
  try {
    writeJsonFileAtomic(getUsageCacheFilePath(), nextCache);
  } catch {
    // Ignore cache write errors.
  }
}

function touchActiveTimestamp(nowMs = Date.now()) {
  if (nowMs - lastTouchedActiveMs < TOUCH_ACTIVE_MIN_INTERVAL_MS) return;
  lastTouchedActiveMs = nowMs;
  try {
    const existing = readUsageCache() || {};
    writeUsageCache({ ...existing, lastActiveAt: nowMs });
  } catch {
    // Ignore activity timestamp errors.
  }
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

function isExecutableFile(candidate) {
  if (!candidate || typeof candidate !== 'string') return false;
  try {
    const stat = fs.statSync(candidate);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function getExtraBinDirs() {
  const home = os.homedir();
  if (process.platform === 'win32') {
    const localAppData = process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    return [
      path.join(localAppData, 'Programs', 'Kiro', 'bin'),
      path.join(localAppData, 'Programs', 'kiro-cli', 'bin'),
      path.join(home, '.local', 'bin'),
      path.join(home, '.cargo', 'bin'),
    ];
  }
  return [
    path.join(home, '.local', 'bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    path.join(home, '.cargo', 'bin'),
    '/usr/bin',
  ];
}

function buildChildEnv(cliPath) {
  const env = { ...process.env };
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

function getExecutableNames() {
  if (process.platform === 'win32') {
    return ['kiro-cli.exe', 'kiro-cli.cmd', 'kiro-cli'];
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

function resolveKiroChoice() {
  const chosen = readSavedPath();
  if (chosen) {
    if (isExecutableFile(chosen)) {
      return { source: 'chosen', path: chosen, chosen };
    }
    return { source: 'chosen', path: null, chosen };
  }
  const autoPath = findAutoKiroPath();
  return { source: 'auto', path: autoPath, chosen: null };
}

function killTree(child, signal) {
  if (!child || !child.pid) return;
  if (process.platform === 'win32') {
    try {
      spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
    } catch {
      try { child.kill(); } catch { /* ignore */ }
    }
    return;
  }
  try {
    child.kill(signal || 'SIGTERM');
  } catch {
    // Process already exited.
  }
}

function spawnKiro(cliPath, args, options = {}) {
  const env = buildChildEnv(cliPath);
  return spawn(cliPath, args, {
    stdio: options.stdio || ['pipe', 'pipe', 'pipe'],
    cwd: options.cwd,
    env,
    shell: false,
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

    const done = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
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
  classifyModelGroup,
  clearCustomPath,
  formatContextShort,
  formatNumberCompact,
  getConfigFilePath,
  getModelCatalogFilePath,
  getUsageCacheFilePath,
  isExecutableFile,
  killTree,
  parseListModelsJson,
  parseUsageOutput,
  parseVersion,
  parseWhoami,
  readModelCatalogCache,
  readSavedPath,
  readUsageCache,
  resolveKiroChoice,
  runKiroCommand,
  saveCustomPath,
  spawnKiro,
  touchActiveTimestamp,
  verifyKiroExecutable,
  writeModelCatalogCache,
  writeUsageCache,
};
