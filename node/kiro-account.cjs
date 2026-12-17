'use strict';

/**
 * Multi-account directory isolation and cross-account guest-home sandboxing
 * for Amazon Kiro CLI (`kiro-cli`).
 *
 * Verified behavior on kiro-cli 3.11.x:
 *   - Credentials (`data.sqlite3`) live under `~/Library/Application Support/kiro-cli`
 *     (macOS), `$XDG_DATA_HOME/kiro-cli` (Linux), or `%LOCALAPPDATA%/kiro-cli` (Windows).
 *   - Sessions, custom agents, settings, and logs live under `$HOME/.kiro/`.
 *   - User skills live under `$HOME/.agents/skills/`.
 *   - Setting isolated `HOME` + `XDG_*` (or Windows `USERPROFILE`/`APPDATA`/`LOCALAPPDATA`)
 *     cleanly isolates credentials without bleeding OS Keychain across accounts.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const ACCOUNT_DIR_EXIT_CODE = 77;
const UNVERIFIED_MARKER_NAME = 'cindy-isolation-unverified';

const LOGIN_METHODS = Object.freeze([
  { id: 'kiro-google', cliArgs: ['login', '--social', 'google'] },
  { id: 'kiro-github', cliArgs: ['login', '--social', 'github'] },
  { id: 'kiro-builder-id', cliArgs: ['login', '--license', 'free', '--use-device-flow'] },
  { id: 'kiro-iam-idc', cliArgs: ['login', '--license', 'pro', '--use-device-flow'] },
]);

function getLoginMethodArgs(methodId, proConfig = null) {
  const normalized = typeof methodId === 'string' ? methodId.trim().toLowerCase() : '';
  if (!normalized || normalized === 'oauth-personal' || normalized === 'kiro-google') {
    return ['login', '--social', 'google'];
  }
  const found = LOGIN_METHODS.find((m) => m.id === normalized);
  if (!found) return null;
  const args = found.cliArgs.slice();
  if (found.id === 'kiro-iam-idc' && proConfig && typeof proConfig === 'object') {
    const provider = typeof proConfig.identityProvider === 'string' ? proConfig.identityProvider.trim() : '';
    const region = typeof proConfig.region === 'string' ? proConfig.region.trim() : '';
    if (provider && !provider.startsWith('-') && !/[\0\r\n\s]/.test(provider)) {
      args.push('--identity-provider', provider);
    }
    if (region && /^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/.test(region)) {
      args.push('--region', region);
    }
  }
  return args;
}

function validateAccountDir(rawDir, { mustExist = false } = {}) {
  if (typeof rawDir !== 'string' || !rawDir.trim()) {
    return { ok: false, error: 'Account directory path is empty.' };
  }
  const trimmed = rawDir.trim();
  if (/[\0\r\n]/.test(trimmed)) {
    return { ok: false, error: 'Account directory path contains control characters.' };
  }
  if (!path.isAbsolute(trimmed)) {
    return { ok: false, error: 'Account directory path must be absolute.' };
  }
  try {
    if (fs.existsSync(trimmed)) {
      const stat = fs.lstatSync(trimmed);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        return { ok: false, error: 'Account directory must be a real directory, not a file or symlink.' };
      }
      return { ok: true, dir: fs.realpathSync(trimmed) };
    }
    if (mustExist) {
      return { ok: false, error: 'Account directory does not exist.' };
    }
    fs.mkdirSync(trimmed, { recursive: true, mode: 0o700 });
    return { ok: true, dir: fs.realpathSync(trimmed) };
  } catch (error) {
    return { ok: false, error: String(error && error.message ? error.message : error) };
  }
}

function getAccountLayout(accountDir) {
  const home = path.join(accountDir, 'home');
  const config = path.join(accountDir, 'config');
  const data = path.join(accountDir, 'data');
  const cache = path.join(accountDir, 'cache');
  const cindyCache = path.join(accountDir, 'cindy-cache');
  return { home, config, data, cache, cindyCache };
}

function ensureAccountLayout(accountDir) {
  const layout = getAccountLayout(accountDir);
  for (const dir of [layout.home, layout.config, layout.data, layout.cache, layout.cindyCache]) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  }
  return layout;
}

function buildAccountEnv(accountDir) {
  const layout = ensureAccountLayout(accountDir);
  if (process.platform === 'win32') {
    return {
      HOME: layout.home,
      USERPROFILE: layout.home,
      APPDATA: layout.config,
      LOCALAPPDATA: layout.data,
      XDG_CONFIG_HOME: layout.config,
      XDG_DATA_HOME: layout.data,
      XDG_CACHE_HOME: layout.cache,
    };
  }
  return {
    HOME: layout.home,
    XDG_CONFIG_HOME: layout.config,
    XDG_DATA_HOME: layout.data,
    XDG_CACHE_HOME: layout.cache,
  };
}

function getAccountCacheDir(accountDir) {
  return path.join(accountDir, 'cindy-cache');
}

function getUnverifiedMarkerPath(accountDir) {
  return path.join(accountDir, UNVERIFIED_MARKER_NAME);
}

function isIsolationUnverified(accountDir) {
  try {
    return fs.existsSync(getUnverifiedMarkerPath(accountDir));
  } catch {
    return true;
  }
}

function markIsolationUnverified(accountDir) {
  fs.mkdirSync(accountDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(getUnverifiedMarkerPath(accountDir), `${Date.now()}\n`, { mode: 0o600 });
}

function clearIsolationUnverified(accountDir) {
  try {
    fs.rmSync(getUnverifiedMarkerPath(accountDir), { force: true });
  } catch {
    // Ignore cleanup errors.
  }
}

function getKiroAuthDataDirForHome(homeDir, dataDir) {
  if (process.platform === 'darwin') {
    return path.join(homeDir, 'Library', 'Application Support', 'kiro-cli');
  }
  if (process.platform === 'win32') {
    return path.join(dataDir || path.join(homeDir, 'AppData', 'Local'), 'kiro-cli');
  }
  return path.join(dataDir || path.join(homeDir, '.local', 'share'), 'kiro-cli');
}

function hasIsolatedAuthStore(accountDir) {
  const layout = getAccountLayout(accountDir);
  const authDir = getKiroAuthDataDirForHome(layout.home, layout.data);
  try {
    if (!fs.existsSync(authDir)) return false;
    const entries = fs.readdirSync(authDir);
    return entries.some((name) => name.endsWith('.sqlite3') || name.endsWith('.db') || name === 'data.sqlite3');
  } catch {
    return false;
  }
}

function hasVerifiedIsolatedSignIn(accountDir) {
  if (!accountDir || typeof accountDir !== 'string') return false;
  const check = validateAccountDir(accountDir, { mustExist: true });
  if (!check.ok) return false;
  if (isIsolationUnverified(check.dir)) return false;
  return hasIsolatedAuthStore(check.dir);
}

/**
 * Verify that `kiro-cli whoami` in a brand-new empty isolated directory reports
 * signed-out (proving kiro-cli honors HOME/XDG isolation and does not leak OS keyring).
 */
async function probeEmptyDirIsolation(cliPath, runCommandFn, parseWhoamiFn) {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-kiro-iso-probe-'));
  try {
    const env = buildAccountEnv(tempRoot);
    let res = await runCommandFn(cliPath, ['whoami', '-f', 'json'], 8000, { env, cwd: tempRoot });
    if (!res.ok && /unexpected argument|unknown|unrecognized/i.test(res.stderr || '')) {
      res = await runCommandFn(cliPath, ['whoami'], 8000, { env, cwd: tempRoot });
    }
    const parsed = parseWhoamiFn(res.stdout, res.stderr, res.code);
    return !parsed.signedIn;
  } catch {
    return false;
  } finally {
    try { fs.rmSync(tempRoot, { recursive: true, force: true }); } catch { /* ignore */ }
  }
}

/**
 * Extract device-flow verification URL and code from `kiro-cli login` output.
 */
function parseLoginPromptOutput(text) {
  const cleaned = String(text || '').replace(/\u001b\[[0-9;]*[A-Za-z]/g, '');
  let url = null;
  let code = null;
  const urlMatch = cleaned.match(/https:\/\/[^\s"'<>]+/i);
  if (urlMatch) {
    url = urlMatch[0].replace(/[.,;)]+$/, '');
  }
  const codeMatch = cleaned.match(/\bCode\s*:\s*([A-Z0-9]{3,6}-[A-Z0-9]{3,6})\b/i);
  if (codeMatch) {
    code = codeMatch[1].toUpperCase();
  }
  return { url, code };
}

/**
 * Build a guest-workspace isolated HOME inside `sandboxRoot`.
 *
 * Links ONLY the active account's kiro-cli credential store so authentication
 * continues working while `~/.agents/skills`, `~/.kiro/agents`, `~/.kiro/settings`,
 * `~/.kiro/sessions`, and `~/.kiro/identities` remain completely empty and isolated.
 *
 * IMPORTANT: `cleanup()` unlinks every symlink/junction BEFORE calling `fs.rmSync`
 * so Windows/Electron Node recursive removal can never traverse into real user data.
 */
function buildGuestHomeSandbox(sandboxRoot, accountDir) {
  const guestHome = path.join(sandboxRoot, 'guest-home');
  const guestConfig = path.join(sandboxRoot, 'guest-config');
  const guestData = path.join(sandboxRoot, 'guest-data');
  const guestCache = path.join(sandboxRoot, 'guest-cache');
  for (const d of [guestHome, guestConfig, guestData, guestCache]) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
  }

  let sourceAuthDir;
  if (accountDir) {
    const layout = getAccountLayout(accountDir);
    sourceAuthDir = getKiroAuthDataDirForHome(layout.home, layout.data);
  } else {
    sourceAuthDir = getKiroAuthDataDirForHome(
      os.homedir(),
      process.platform === 'win32' ? process.env.LOCALAPPDATA : process.env.XDG_DATA_HOME,
    );
  }

  const linkedPaths = [];
  if (sourceAuthDir && fs.existsSync(sourceAuthDir)) {
    const targetAuthDir = getKiroAuthDataDirForHome(guestHome, guestData);
    fs.mkdirSync(path.dirname(targetAuthDir), { recursive: true, mode: 0o700 });
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';
    fs.symlinkSync(sourceAuthDir, targetAuthDir, linkType);
    linkedPaths.push(targetAuthDir);
  }

  const env = process.platform === 'win32'
    ? {
        HOME: guestHome,
        USERPROFILE: guestHome,
        APPDATA: guestConfig,
        LOCALAPPDATA: guestData,
        XDG_CONFIG_HOME: guestConfig,
        XDG_DATA_HOME: guestData,
        XDG_CACHE_HOME: guestCache,
      }
    : {
        HOME: guestHome,
        XDG_CONFIG_HOME: guestConfig,
        XDG_DATA_HOME: guestData,
        XDG_CACHE_HOME: guestCache,
      };

  const detachLinks = () => {
    for (const linkPath of linkedPaths) {
      try {
        const stat = fs.lstatSync(linkPath);
        if (stat.isSymbolicLink()) {
          fs.unlinkSync(linkPath);
        }
      } catch {
        // Already detached or missing.
      }
    }
  };

  return { guestHome, env, detachLinks, linkedPaths };
}

const SAFE_SESSION_ID_RE = /^[A-Za-z0-9._-]{1,128}$/;

/**
 * Bind a host-tools-only `storageDirectory` (§4.6.4.1) into an isolated guest-home sandbox.
 *
 * All Kiro session history (`sessions/` and `session-index/`) and the deterministic
 * restricted agent workspace (`workspace/.kiro/agents/cindy-remote.json`) live strictly
 * inside `storageDirectory`. Symlinks placed in `guestHome/.kiro/` are appended to
 * `linkedPaths` so `safeRemoveSandboxDir` unlinks them BEFORE removing the temp sandbox
 * without ever deleting the host's `storageDirectory`.
 */
function bindHostToolsStorageToSandbox(guestHome, rawStorageDir, linkedPaths = []) {
  const check = validateAccountDir(rawStorageDir, { mustExist: false });
  if (!check.ok) {
    return { ok: false, error: check.error };
  }
  const resolvedStorageDir = check.dir;
  try {
    const sessionsDir = path.join(resolvedStorageDir, 'sessions');
    const sessionIndexDir = path.join(resolvedStorageDir, 'session-index');
    const workspaceDir = path.join(resolvedStorageDir, 'workspace');
    const agentsDir = path.join(workspaceDir, '.kiro', 'agents');
    for (const d of [sessionsDir, sessionIndexDir, workspaceDir, agentsDir]) {
      fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    }

    const kiroDir = path.join(guestHome, '.kiro');
    fs.mkdirSync(kiroDir, { recursive: true, mode: 0o700 });
    const linkType = process.platform === 'win32' ? 'junction' : 'dir';

    const bindOne = (linkName, targetDir) => {
      const linkPath = path.join(kiroDir, linkName);
      try {
        const st = fs.lstatSync(linkPath);
        if (st.isSymbolicLink()) {
          const existingTarget = fs.readlinkSync(linkPath);
          if (path.resolve(path.dirname(linkPath), existingTarget) === targetDir) {
            if (!linkedPaths.includes(linkPath)) linkedPaths.push(linkPath);
            return;
          }
          fs.unlinkSync(linkPath);
        } else if (st.isDirectory()) {
          fs.rmSync(linkPath, { recursive: true, force: true });
        } else {
          fs.unlinkSync(linkPath);
        }
      } catch {
        // Does not exist yet.
      }
      fs.symlinkSync(targetDir, linkPath, linkType);
      if (!linkedPaths.includes(linkPath)) linkedPaths.push(linkPath);
    };

    bindOne('sessions', sessionsDir);
    bindOne('session-index', sessionIndexDir);

    return {
      ok: true,
      resolvedStorageDir,
      sessionsDir,
      workspaceDir,
      agentsDir,
    };
  } catch (error) {
    return { ok: false, error: String(error && error.message ? error.message : error) };
  }
}

/**
 * Verify that `sessionId` exists inside `storageDirectory/sessions` (preventing
 * `kiro-cli` from silently creating or loading a session outside the app storage dir).
 */
function hasStoredSessionInDir(storageDir, sessionId) {
  if (typeof storageDir !== 'string' || !storageDir.trim()) return false;
  if (typeof sessionId !== 'string' || !SAFE_SESSION_ID_RE.test(sessionId) || sessionId === '.' || sessionId === '..') {
    return false;
  }
  const sessionsRoot = path.join(storageDir, 'sessions');
  try {
    if (!fs.existsSync(sessionsRoot)) return false;
    const direct = path.join(sessionsRoot, sessionId, 'session.json');
    if (fs.existsSync(direct) && fs.statSync(direct).isFile()) return true;
    const entries = fs.readdirSync(sessionsRoot, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
      const nested = path.join(sessionsRoot, entry.name, sessionId, 'session.json');
      try {
        if (fs.existsSync(nested) && fs.statSync(nested).isFile()) return true;
      } catch {
        // Continue scanning.
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Safely detach known symlinks/junctions inside a sandbox root before removing it.
 */
function safeRemoveSandboxDir(sandboxRoot, detachFn) {
  if (typeof detachFn === 'function') {
    try { detachFn(); } catch { /* ignore */ }
  }
  // Defense-in-depth: detach known guest-home auth & host-tools storage links before rmSync.
  const guestHome = path.join(sandboxRoot, 'guest-home');
  const guestData = path.join(sandboxRoot, 'guest-data');
  const candidateLinks = [
    getKiroAuthDataDirForHome(guestHome, guestData),
    path.join(guestHome, '.kiro', 'sessions'),
    path.join(guestHome, '.kiro', 'session-index'),
  ];
  for (const candidateLink of candidateLinks) {
    try {
      const stat = fs.lstatSync(candidateLink);
      if (stat.isSymbolicLink()) {
        fs.unlinkSync(candidateLink);
      }
    } catch {
      // Not present.
    }
  }
  try {
    fs.rmSync(sandboxRoot, { recursive: true, force: true });
  } catch {
    // Ignore cleanup errors on exit.
  }
}

module.exports = {
  ACCOUNT_DIR_EXIT_CODE,
  LOGIN_METHODS,
  UNVERIFIED_MARKER_NAME,
  bindHostToolsStorageToSandbox,
  buildAccountEnv,
  buildGuestHomeSandbox,
  clearIsolationUnverified,
  ensureAccountLayout,
  getAccountCacheDir,
  getAccountLayout,
  getKiroAuthDataDirForHome,
  getLoginMethodArgs,
  getUnverifiedMarkerPath,
  hasIsolatedAuthStore,
  hasStoredSessionInDir,
  hasVerifiedIsolatedSignIn,
  isIsolationUnverified,
  markIsolationUnverified,
  parseLoginPromptOutput,
  probeEmptyDirIsolation,
  safeRemoveSandboxDir,
  validateAccountDir,
};
