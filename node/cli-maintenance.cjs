'use strict';

/**
 * CLI version check and one-click in-place update manager for `kiro-cli`.
 *
 * Uses `kiro-cli update --check` and `kiro-cli update` natively, with:
 *   - Serialized mutex lock (preventing overlapping updates or path edits)
 *   - Log sanitization (strips ANSI/control chars, replaces home dir, redacts tokens)
 *   - Batched `cli-progress` notifications + 10s keep-alive `progress` heartbeats
 *   - Post-update `--version` confirmation
 */

const os = require('node:os');
const { StringDecoder } = require('node:string_decoder');

const CHECK_TIMEOUT_MS = 20000;
const UPDATE_TIMEOUT_MS = 240000;
const HEARTBEAT_INTERVAL_MS = 10000;
const BATCH_FLUSH_MS = 200;
const BATCH_MAX_EVENTS = 100;
const MAX_LOG_LINE_LEN = 240;

// eslint-disable-next-line no-control-regex
const ANSI_CTRL_RE = /\u001b\[[0-9;?]*[ -/]*[@-~]|[\u0000-\u0008\u000b-\u001f\u007f]/g;

function cleanLogLine(rawLine) {
  let text = String(rawLine || '').replace(ANSI_CTRL_RE, '').trim();
  if (!text) return '';
  const home = os.homedir();
  if (home && home.length > 1) {
    text = text.split(home).join('~');
  }
  // Redact URL credentials, auth headers, and common secret tokens.
  text = text
    .replace(/(https?:\/\/)([^:@/\s]+):([^@/\s]+)@/gi, '$1***:***@')
    .replace(/\b(authorization\s*[:=]\s*)(bearer|basic)\s+\S+/gi, '$1$2 [REDACTED]')
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{12,}/gi, '$1 [REDACTED]')
    .replace(/\b(token|api[_-]?key|secret|password)\s*[:=]\s*\S+/gi, '$1=[REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{12,}|gh[pousr]_[A-Za-z0-9_]{12,}|npm_[A-Za-z0-9_]{12,})/g, '[REDACTED]');
  return text.slice(0, MAX_LOG_LINE_LEN);
}

function parseUpdateCheckOutput(stdout, stderr, currentVersion) {
  const combined = `${stdout || ''}\n${stderr || ''}`.replace(ANSI_CTRL_RE, '');
  const arrowMatch = combined.match(/update\s+available\s*:\s*v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\s*(?:→|->|to)\s*v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/i);
  if (arrowMatch) {
    return {
      state: 'newer',
      currentVersion: currentVersion || arrowMatch[1],
      latestVersion: arrowMatch[2],
      detail: cleanLogLine(arrowMatch[0]),
    };
  }
  const latestMatch = combined.match(/latest\s+version\s*[:=]?\s*v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/i);
  if (/already\s+(?:on\s+the\s+)?latest|up\s+to\s+date|no\s+updates?\s+available/i.test(combined)) {
    return {
      state: 'current',
      currentVersion: currentVersion || (latestMatch ? latestMatch[1] : null),
      latestVersion: latestMatch ? latestMatch[1] : (currentVersion || null),
      detail: cleanLogLine(combined.split(/\r?\n/).find((l) => l.trim()) || 'Up to date'),
    };
  }
  return {
    state: 'unknown',
    currentVersion: currentVersion || null,
    latestVersion: latestMatch ? latestMatch[1] : null,
    detail: cleanLogLine(combined.split(/\r?\n/).find((l) => l.trim()) || ''),
  };
}

function createCliMaintenance(deps) {
  const {
    resolveKiroChoice,
    runTrackedCommand,
    spawnKiro,
    parseVersion,
    killTree,
    notify,
    clearResolveCache,
    trackChild,
    untrackChild,
  } = deps;

  let active = false;

  function isActive() {
    return active;
  }

  function createReporter(op) {
    let queue = [];
    let flushTimer = null;

    const flush = () => {
      if (flushTimer) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (queue.length === 0) return;
      const batch = queue;
      queue = [];
      if (typeof notify === 'function') {
        notify('cli-progress', { op: op || 'update', events: batch });
      }
    };

    const push = (event, immediate = false) => {
      queue.push(event);
      if (immediate || queue.length >= BATCH_MAX_EVENTS) {
        flush();
      } else if (!flushTimer) {
        flushTimer = setTimeout(flush, BATCH_FLUSH_MS);
        if (flushTimer.unref) flushTimer.unref();
      }
    };

    return {
      step(stage, message) {
        push({ kind: 'step', stage, message: cleanLogLine(message), at: Date.now() }, true);
      },
      log(line) {
        const cleaned = cleanLogLine(line);
        if (!cleaned) return;
        const last = queue[queue.length - 1];
        if (last && last.kind === 'log' && /^Downloading:\s*\d+%$/i.test(cleaned) && /^Downloading:\s*\d+%$/i.test(last.line)) {
          last.line = cleaned;
          last.at = Date.now();
          return;
        }
        push({ kind: 'log', line: cleaned, at: Date.now() }, false);
      },
      flush,
    };
  }

  async function check() {
    const choice = resolveKiroChoice({ noCache: true });
    if (!choice.path) {
      return {
        ok: true,
        state: 'missing',
        currentVersion: null,
        latestVersion: null,
        installUrl: 'https://kiro.dev/cli/',
        installCommand: process.platform === 'win32'
          ? 'irm https://cli.kiro.dev/install.ps1 | iex'
          : 'curl -fsSL https://cli.kiro.dev/install | bash',
      };
    }
    const [verRes, checkRes] = await Promise.all([
      runTrackedCommand(choice.path, ['--version'], 8000),
      runTrackedCommand(choice.path, ['update', '--check'], CHECK_TIMEOUT_MS, { cwd: os.tmpdir() }),
    ]);
    const currentVersion = verRes.ok ? parseVersion(verRes.stdout || verRes.stderr) : null;
    if (checkRes.timedOut) {
      return {
        ok: false,
        state: 'unknown',
        error: 'timeout',
        currentVersion,
        latestVersion: null,
        detail: 'Timed out checking for kiro-cli updates.',
      };
    }
    const parsed = parseUpdateCheckOutput(checkRes.stdout, checkRes.stderr, currentVersion);
    return {
      ok: true,
      ...parsed,
      cliPath: choice.path,
    };
  }

  async function runUpdate(op) {
    const choice = resolveKiroChoice({ noCache: true });
    if (!choice.path) {
      return {
        ok: false,
        state: 'missing',
        error: 'not-installed',
        detail: 'kiro-cli is not installed. Install it from https://kiro.dev/cli/ first.',
      };
    }

    const reporter = createReporter(op || 'update');
    reporter.step('prepare', 'Checking current kiro-cli version...');
    const beforeRes = await runTrackedCommand(choice.path, ['--version'], 8000);
    const previousVersion = beforeRes.ok ? parseVersion(beforeRes.stdout || beforeRes.stderr) : null;

    reporter.step('updating', 'Running kiro-cli update...');
    const heartbeat = setInterval(() => {
      if (typeof notify === 'function') {
        notify('progress', { stage: 'cli-update' });
      }
    }, HEARTBEAT_INTERVAL_MS);
    if (heartbeat.unref) heartbeat.unref();

    const updateResult = await new Promise((resolve) => {
      let child;
      try {
        child = spawnKiro(choice.path, ['update'], {
          stdio: ['ignore', 'pipe', 'pipe'],
          cwd: os.tmpdir(),
        });
        if (typeof trackChild === 'function') trackChild(child);
      } catch (error) {
        resolve({ ok: false, code: -1, timedOut: false, error: String(error && error.message ? error.message : error) });
        return;
      }

      let settled = false;
      const stdoutState = { buf: '' };
      const stderrState = { buf: '' };
      const stdoutDecoder = new StringDecoder('utf8');
      const stderrDecoder = new StringDecoder('utf8');
      let lastLine = '';

      const finish = (outcome) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (typeof untrackChild === 'function') untrackChild(child);
        resolve(outcome);
      };

      const timer = setTimeout(() => {
        killTree(child, 'SIGKILL');
        finish({ ok: false, code: -1, timedOut: true, error: 'Timed out while updating kiro-cli.' });
      }, UPDATE_TIMEOUT_MS);
      if (timer.unref) timer.unref();

      const feed = (state, chunk, decoder) => {
        const next = state.buf + decoder.write(chunk);
        let start = 0;
        while (start < next.length) {
          const nl = next.indexOf('\n', start);
          const cr = next.indexOf('\r', start);
          let cut = -1;
          let step = 1;
          if (cr >= 0 && (nl === -1 || cr < nl)) {
            if (cr === next.length - 1) break; // wait for possible \n in the next chunk
            cut = cr;
            step = next[cr + 1] === '\n' ? 2 : 1;
          } else if (nl >= 0) {
            cut = nl;
          } else {
            break;
          }
          const cleaned = cleanLogLine(next.slice(start, cut));
          if (cleaned) {
            lastLine = cleaned;
            reporter.log(cleaned);
          }
          start = cut + step;
        }
        state.buf = start > 0 ? next.slice(start) : next;
        if (state.buf.length > 8192) {
          const cleaned = cleanLogLine(state.buf);
          if (cleaned) {
            lastLine = cleaned;
            reporter.log(cleaned);
          }
          state.buf = '';
        }
      };

      child.stdout.on('data', (chunk) => feed(stdoutState, chunk, stdoutDecoder));
      child.stderr.on('data', (chunk) => feed(stderrState, chunk, stderrDecoder));
      child.on('error', (error) => {
        finish({ ok: false, code: -1, timedOut: false, error: String(error && error.message ? error.message : error) });
      });
      child.on('close', (code) => {
        const stdoutTail = stdoutState.buf + stdoutDecoder.end();
        const stderrTail = stderrState.buf + stderrDecoder.end();
        if (stdoutTail.trim()) reporter.log(stdoutTail);
        if (stderrTail.trim()) reporter.log(stderrTail);
        finish({ ok: code === 0, code: typeof code === 'number' ? code : -1, timedOut: false, lastLine });
      });
    });

    clearInterval(heartbeat);

    if (!updateResult.ok) {
      reporter.step('failed', updateResult.error || updateResult.lastLine || 'kiro-cli update failed.');
      reporter.flush();
      return {
        ok: false,
        state: 'unknown',
        error: updateResult.timedOut ? 'timeout' : 'update-failed',
        previousVersion,
        version: previousVersion,
        detail: cleanLogLine(updateResult.error || updateResult.lastLine || `Exited with code ${updateResult.code}`),
      };
    }

    reporter.step('confirm', 'Verifying updated kiro-cli version...');
    if (typeof clearResolveCache === 'function') clearResolveCache();
    const afterChoice = resolveKiroChoice({ noCache: true });
    const afterPath = afterChoice.path || choice.path;
    const afterRes = await runTrackedCommand(afterPath, ['--version'], 10000);
    const version = afterRes.ok ? parseVersion(afterRes.stdout || afterRes.stderr) : previousVersion;
    const changed = Boolean(version && previousVersion && version !== previousVersion);

    reporter.step('done', changed ? `Updated kiro-cli: ${previousVersion} → ${version}` : `kiro-cli is up to date (${version || 'unknown'})`);
    reporter.flush();

    return {
      ok: true,
      state: changed ? 'installed' : 'current',
      previousVersion,
      version,
      latestVersion: version,
      cliPath: afterPath,
    };
  }

  async function handle(params) {
    const action = params && typeof params.action === 'string' ? params.action.trim().toLowerCase() : 'check';
    if (active) {
      return { ok: false, error: 'busy', detail: 'Another kiro-cli maintenance operation is already running.' };
    }
    if (action !== 'check' && action !== 'update') {
      return { ok: false, error: 'unsupported-action', detail: `Unsupported maintenance action: ${action}` };
    }
    active = true;
    try {
      if (action === 'check') return await check();
      return await runUpdate(params && params.op ? String(params.op) : 'update');
    } finally {
      active = false;
    }
  }

  return { handle, isActive };
}

module.exports = {
  cleanLogLine,
  createCliMaintenance,
  parseUpdateCheckOutput,
};
