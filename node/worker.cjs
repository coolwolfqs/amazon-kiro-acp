'use strict';

/**
 * Main JSON-RPC stdio Node worker for the Amazon Kiro ACP plugin.
 *
 * Methods:
 *   - detect          Detect kiro-cli path, version, and current login identity.
 *   - listModels      Probe `kiro-cli acp` (initialize + session/new, NO prompt)
 *                     and `kiro-cli chat --list-models -f json` in parallel to
 *                     discover models, effort levels, modes, and context windows.
 *   - usage           Cindy host provider hook (`reportsUsage: true`) returning
 *                     throttled GhostHarnessUsage (5m active TTL / 60m idle).
 *   - usageDetail     Detailed usage snapshot for the plugin settings page.
 *   - setPath         Validate and save a user-specified kiro-cli binary path.
 *   - clearPath       Clear the saved custom path and return to auto-detection.
 *   - accountStatus   Cindy host provider hook for displaying signed-in identity & plan.
 */

const os = require('node:os');
const readline = require('node:readline');
const {
  classifyModelGroup,
  clearCustomPath,
  clearUsageRetryState,
  formatContextShort,
  killTree,
  parseListModelsJson,
  parseUsageOutput,
  parseVersion,
  parseWhoami,
  readLastActiveAt,
  readUsageCache,
  readUsageRetryState,
  resolveKiroChoice,
  runKiroCommand,
  saveCustomPath,
  spawnKiro,
  verifyKiroExecutable,
  writeModelCatalogCache,
  writeUsageCache,
  writeUsageRetryState,
} = require('./resolve-kiro.cjs');

const MODEL_PROBE_TIMEOUT_MS = 18000;
const ASYNC_MODELS_WAIT_MS = 6000;
const LIST_MODELS_CLI_TIMEOUT_MS = 10000;
const USAGE_PROBE_TIMEOUT_MS = 15000;
const USAGE_ACTIVE_WINDOW_MS = 30 * 60 * 1000;
const USAGE_ACTIVE_TTL_MS = 5 * 60 * 1000;
const USAGE_IDLE_TTL_MS = 60 * 60 * 1000;
const USAGE_RETRY_BASE_MS = 60 * 1000;
const USAGE_RETRY_MAX_MS = 15 * 60 * 1000;
const MAX_MODELS = 200;
const VALID_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max']);
const CINDY_MODES = new Set(['default', 'acceptEdits', 'auto', 'plan']);

const activeChildren = new Set();
const inFlightDetects = new Map();
const inFlightWhoami = new Map();
const inFlightUsage = new Map();
let inFlightModels = null;

function trackChild(child) {
  if (child) activeChildren.add(child);
}

function untrackChild(child) {
  if (child) activeChildren.delete(child);
}

function cleanupActiveChildren() {
  for (const child of Array.from(activeChildren)) {
    killTree(child, 'SIGKILL');
    activeChildren.delete(child);
  }
}

function runTrackedCommand(cliPath, args, timeoutMs, options = {}) {
  return runKiroCommand(cliPath, args, timeoutMs, {
    ...options,
    onSpawn: (child) => {
      trackChild(child);
      if (typeof options.onSpawn === 'function') options.onSpawn(child);
    },
    onExit: (child) => {
      untrackChild(child);
      if (typeof options.onExit === 'function') options.onExit(child);
    },
  });
}

function notify(method, params) {
  try {
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method, params }) + '\n');
  } catch {
    // Ignore notification write errors on shutdown.
  }
}

function reply(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function asNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function extractKiroEfforts(meta) {
  const kiro = meta && typeof meta === 'object' && meta.kiro && typeof meta.kiro === 'object'
    ? meta.kiro
    : null;
  if (!kiro || !Array.isArray(kiro.effortLevels)) return {};
  const efforts = [];
  for (const level of kiro.effortLevels) {
    if (typeof level === 'string' && VALID_EFFORTS.has(level) && !efforts.includes(level)) {
      efforts.push(level);
    }
  }
  if (efforts.length === 0) return {};
  const defaultEffort = typeof kiro.defaultEffortLevel === 'string' && efforts.includes(kiro.defaultEffortLevel)
    ? kiro.defaultEffortLevel
    : undefined;
  return {
    efforts,
    ...(defaultEffort ? { defaultEffort } : {}),
  };
}

function extractCindyModesFromConfigOptions(configOptions) {
  if (!Array.isArray(configOptions)) {
    return { modes: ['default', 'plan'], defaultMode: 'default' };
  }
  const modeOpt = configOptions.find(
    (opt) => opt && opt.type === 'select' && (opt.category === 'mode' || opt.id === 'mode') && Array.isArray(opt.options),
  );
  if (!modeOpt) {
    return { modes: ['default', 'plan'], defaultMode: 'default' };
  }
  const modes = [];
  for (const item of modeOpt.options) {
    if (!item || typeof item.value !== 'string') continue;
    const mapped = item.value === 'vibe' ? 'default' : (item.value === 'accept-edits' ? 'acceptEdits' : item.value);
    if (CINDY_MODES.has(mapped) && !modes.includes(mapped)) {
      modes.push(mapped);
    }
  }
  if (modes.length === 0) {
    return { modes: ['default', 'plan'], defaultMode: 'default' };
  }
  const rawDefault = modeOpt.currentValue === 'vibe' ? 'default' : modeOpt.currentValue;
  const defaultMode = modes.includes(rawDefault) ? rawDefault : modes[0];
  return { modes, defaultMode };
}

function formatEnrichedDescription(baseDesc, catalogEntry) {
  const parts = [];
  if (catalogEntry) {
    const ctx = formatContextShort(catalogEntry.contextWindowTokens);
    if (ctx) parts.push(`${ctx} ctx`);
    if (typeof catalogEntry.rateMultiplier === 'number' && Number.isFinite(catalogEntry.rateMultiplier)) {
      const rateStr = `${Number.isInteger(catalogEntry.rateMultiplier) ? catalogEntry.rateMultiplier : catalogEntry.rateMultiplier}x`;
      const unit = catalogEntry.rateUnit ? ` ${catalogEntry.rateUnit}` : '';
      parts.push(`${rateStr}${unit}`);
    }
  }
  const cleanedBase = asNonEmptyString(baseDesc);
  if (cleanedBase) {
    parts.push(cleanedBase);
  }
  const joined = parts.join(' · ').trim();
  return joined ? joined.slice(0, 200) : null;
}

function normalizeModelsFromSessionResult(result, catalogMap) {
  if (!result || typeof result !== 'object') return [];
  const rawList = [];

  if (Array.isArray(result.configOptions)) {
    const modelOpt = result.configOptions.find(
      (opt) => opt && (opt.category === 'model' || opt.id === 'model') && Array.isArray(opt.options),
    );
    if (modelOpt) {
      for (const item of modelOpt.options) {
        if (item && Array.isArray(item.options)) {
          for (const nested of item.options) {
            rawList.push({
              id: nested.value,
              name: nested.name,
              description: nested.description,
              group: item.name,
              ...extractKiroEfforts(nested._meta),
            });
          }
        } else if (item) {
          rawList.push({
            id: item.value,
            name: item.name,
            description: item.description,
            ...extractKiroEfforts(item._meta),
          });
        }
      }
    }
  }

  if (rawList.length === 0 && result.models && Array.isArray(result.models.availableModels)) {
    for (const item of result.models.availableModels) {
      if (!item || typeof item !== 'object') continue;
      rawList.push({
        id: item.modelId || item.id || item.value,
        name: item.name || item.modelId || item.id,
        description: item.description,
        ...extractKiroEfforts(item._meta),
      });
    }
  }

  const seen = new Set();
  const out = [];
  for (const item of rawList) {
    const id = asNonEmptyString(item.id);
    if (!id || id.length > 256 || seen.has(id)) continue;
    seen.add(id);
    const catalogEntry = catalogMap && catalogMap.get(id);
    const name = (asNonEmptyString(item.name) || id).slice(0, 200);
    const baseDescription = asNonEmptyString(item.description) || (catalogEntry && catalogEntry.description) || null;
    const description = formatEnrichedDescription(baseDescription, catalogEntry);
    const group = (asNonEmptyString(item.group) || classifyModelGroup(id)).slice(0, 200);
    out.push({
      id,
      name,
      ...(description ? { description } : {}),
      ...(group ? { group } : {}),
      ...(Array.isArray(item.efforts) && item.efforts.length > 0 ? { efforts: item.efforts } : {}),
      ...(item.defaultEffort ? { defaultEffort: item.defaultEffort } : {}),
    });
    if (out.length >= MAX_MODELS) break;
  }
  return out;
}

async function queryWhoami(cliPath, options = {}) {
  const scopeKey = `${cliPath}|${options.scopeKey || 'default'}`;
  if (inFlightWhoami.has(scopeKey)) {
    return inFlightWhoami.get(scopeKey);
  }
  const p = (async () => {
    let whoamiRes = await runTrackedCommand(cliPath, ['whoami', '-f', 'json'], 8000, { env: options.env });
    if (!whoamiRes.ok && /unexpected argument|unknown|unrecognized/i.test(whoamiRes.stderr || '')) {
      whoamiRes = await runTrackedCommand(cliPath, ['whoami'], 8000, { env: options.env });
    }
    return parseWhoami(whoamiRes.stdout, whoamiRes.stderr, whoamiRes.code);
  })().finally(() => {
    inFlightWhoami.delete(scopeKey);
  });
  inFlightWhoami.set(scopeKey, p);
  return p;
}

async function detectKiro(options = {}) {
  const scopeKey = options.scopeKey || 'default';
  if (inFlightDetects.has(scopeKey)) {
    return inFlightDetects.get(scopeKey);
  }
  const promise = (async () => {
    const choice = resolveKiroChoice({ noCache: Boolean(options.noCache) });
    if (!choice.path) {
      return {
        available: false,
        reason: choice.source === 'chosen' ? 'chosen-path-missing' : 'not-installed',
        cliPath: null,
        source: choice.source,
        chosen: choice.chosen,
        version: null,
        account: { signedIn: false, provider: null, email: null, detail: null, plan: null, fingerprint: null },
      };
    }

    // Run --version and whoami in parallel to halve cold detection latency.
    const [versionRes, account] = await Promise.all([
      runTrackedCommand(choice.path, ['--version'], 8000, { env: options.env }),
      queryWhoami(choice.path, options).catch(() => ({
        signedIn: false, provider: null, email: null, detail: null, fingerprint: null,
      })),
    ]);

    if (!versionRes.ok) {
      return {
        available: false,
        reason: versionRes.timedOut ? 'version-timeout' : 'exec-failed',
        cliPath: choice.path,
        source: choice.source,
        chosen: choice.chosen,
        version: null,
        detail: (versionRes.stderr || versionRes.stdout || '').trim().slice(0, 200),
        account: { signedIn: false, provider: null, email: null, detail: null, plan: null, fingerprint: null },
      };
    }

    const version = parseVersion(versionRes.stdout || versionRes.stderr);
    const cachedUsage = readUsageCache(options.cacheDir);
    const sameCachedAccount = Boolean(
      account.signedIn &&
      account.fingerprint &&
      cachedUsage &&
      cachedUsage.accountFingerprint &&
      cachedUsage.accountFingerprint === account.fingerprint,
    );
    const cachedPlan = sameCachedAccount && cachedUsage.detail && cachedUsage.detail.plan
      ? cachedUsage.detail.plan
      : null;

    return {
      available: true,
      reason: account.signedIn ? 'ok' : 'not-logged-in',
      cliPath: choice.path,
      source: choice.source,
      chosen: choice.chosen,
      version,
      account: {
        ...account,
        plan: cachedPlan,
      },
    };
  })().finally(() => {
    inFlightDetects.delete(scopeKey);
  });
  inFlightDetects.set(scopeKey, promise);
  return promise;
}

async function fetchCliModelCatalog(cliPath, options = {}) {
  const res = await runTrackedCommand(
    cliPath,
    ['chat', '--list-models', '-f', 'json'],
    LIST_MODELS_CLI_TIMEOUT_MS,
    { cwd: os.tmpdir(), env: options.env },
  );
  if (!res.ok) return { models: [], defaultModel: null, contextWindows: {} };
  const parsed = parseListModelsJson(res.stdout);
  if (Object.keys(parsed.contextWindows).length > 0) {
    writeModelCatalogCache({
      updatedAt: Date.now(),
      defaultModel: parsed.defaultModel,
      contextWindows: parsed.contextWindows,
    });
  }
  return parsed;
}

function probeAcpSessionOnce(cliPath, options = {}) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawnKiro(cliPath, ['acp'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        cwd: os.tmpdir(),
        env: options.env,
      });
      trackChild(child);
    } catch (error) {
      resolve({
        ok: false,
        error: 'spawn-failed',
        detail: String(error && error.message ? error.message : error).slice(0, 200),
        sessionResult: null,
        asyncConfigOptions: null,
      });
      return;
    }

    let settled = false;
    let stderrText = '';
    const pending = new Map();
    let nextId = 1;
    let latestAsyncConfigOptions = null;
    let asyncModelsWaiter = null;
    let rl = null;

    const cleanupAndResolve = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (asyncModelsWaiter) {
        clearTimeout(asyncModelsWaiter.timer);
        asyncModelsWaiter = null;
      }
      if (rl) {
        try { rl.close(); } catch { /* ignore */ }
      }
      try { child.stdin.end(); } catch { /* ignore */ }
      killTree(child, 'SIGKILL');
      untrackChild(child);
      resolve(result);
    };

    const timer = setTimeout(() => {
      cleanupAndResolve({
        ok: false,
        error: 'timeout',
        detail: 'Timed out while reading Kiro model list.',
        sessionResult: null,
        asyncConfigOptions: null,
      });
    }, MODEL_PROBE_TIMEOUT_MS);
    if (timer.unref) timer.unref();

    child.stderr.on('data', (chunk) => {
      if (stderrText.length < 4096) stderrText += chunk.toString('utf8');
    });

    rl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
    rl.on('line', (line) => {
      if (!line.trim()) return;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (typeof msg.method === 'string' && msg.id !== undefined && msg.id !== null) {
        try {
          child.stdin.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32601, message: 'Method not supported during model probe' },
          }) + '\n');
        } catch {
          // ignore
        }
        return;
      }
      if (msg.method === 'session/update' && msg.params && msg.params.update) {
        const update = msg.params.update;
        if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
          const probeModels = normalizeModelsFromSessionResult({ configOptions: update.configOptions });
          if (probeModels.length > 0) {
            latestAsyncConfigOptions = update.configOptions;
            if (asyncModelsWaiter) {
              const waiter = asyncModelsWaiter;
              asyncModelsWaiter = null;
              clearTimeout(waiter.timer);
              waiter.resolve(update.configOptions);
            }
          }
        }
        return;
      }
      if (typeof msg.method !== 'string' && msg.id !== undefined && pending.has(msg.id)) {
        const handler = pending.get(msg.id);
        pending.delete(msg.id);
        handler(msg);
      }
    });

    child.on('error', (error) => {
      cleanupAndResolve({
        ok: false,
        error: 'spawn-error',
        detail: String(error && error.message ? error.message : error).slice(0, 200),
        sessionResult: null,
        asyncConfigOptions: null,
      });
    });

    child.on('exit', (code) => {
      if (!settled) {
        cleanupAndResolve({
          ok: false,
          error: 'exited-early',
          detail: (stderrText || `kiro-cli exited with code ${code}`).trim().slice(0, 200),
          sessionResult: null,
          asyncConfigOptions: null,
        });
      }
    });

    const sendReq = (method, params) => {
      const id = nextId++;
      return new Promise((res) => {
        pending.set(id, res);
        try {
          child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
        } catch (error) {
          pending.delete(id);
          res({ error: { message: String(error && error.message ? error.message : error) } });
        }
      });
    };

    (async () => {
      const initRes = await sendReq('initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
        clientInfo: { name: 'cindy-amazon-kiro-acp-probe', version: '1.1.0' },
      });
      if (settled) return;
      if (initRes.error) {
        cleanupAndResolve({
          ok: false,
          error: 'initialize-failed',
          detail: String(initRes.error.message || 'initialize failed').slice(0, 200),
          sessionResult: null,
          asyncConfigOptions: null,
        });
        return;
      }

      const sessRes = await sendReq('session/new', {
        cwd: os.tmpdir(),
        mcpServers: [],
      });
      if (settled) return;
      if (sessRes.error) {
        cleanupAndResolve({
          ok: false,
          error: 'session-failed',
          detail: String(sessRes.error.message || 'session/new failed').slice(0, 200),
          sessionResult: null,
          asyncConfigOptions: null,
        });
        return;
      }

      const immediateModels = normalizeModelsFromSessionResult(sessRes.result);
      let asyncConfigOptions = latestAsyncConfigOptions;
      if (immediateModels.length === 0 && !asyncConfigOptions && !settled) {
        asyncConfigOptions = await new Promise((res) => {
          const waitTimer = setTimeout(() => {
            asyncModelsWaiter = null;
            res(latestAsyncConfigOptions);
          }, ASYNC_MODELS_WAIT_MS);
          if (waitTimer.unref) waitTimer.unref();
          asyncModelsWaiter = { resolve: res, timer: waitTimer };
        });
      }
      if (settled) return;

      cleanupAndResolve({
        ok: true,
        sessionResult: sessRes.result,
        asyncConfigOptions,
      });
    })();
  });
}

async function listModels() {
  if (inFlightModels) return inFlightModels;
  const choice = resolveKiroChoice();
  if (!choice.path) {
    return { ok: false, error: 'not-installed', models: [], modes: ['default', 'plan'], defaultMode: 'default' };
  }

  inFlightModels = (async () => {
    const [acpProbe, cliCatalog] = await Promise.all([
      probeAcpSessionOnce(choice.path),
      fetchCliModelCatalog(choice.path).catch(() => ({ models: [], defaultModel: null, contextWindows: {} })),
    ]);

    const catalogMap = new Map();
    for (const item of cliCatalog.models || []) {
      catalogMap.set(item.id, item);
    }

    if (acpProbe.ok && acpProbe.sessionResult) {
      const effectiveResult = acpProbe.asyncConfigOptions
        ? { ...acpProbe.sessionResult, configOptions: acpProbe.asyncConfigOptions }
        : acpProbe.sessionResult;
      const models = normalizeModelsFromSessionResult(effectiveResult, catalogMap);
      const { modes, defaultMode } = extractCindyModesFromConfigOptions(effectiveResult.configOptions);
      if (models.length > 0) {
        return {
          ok: true,
          models,
          modes,
          defaultMode,
          contextWindows: cliCatalog.contextWindows || {},
          currentModelId: asNonEmptyString(effectiveResult.models && effectiveResult.models.currentModelId) || cliCatalog.defaultModel,
        };
      }
    }

    // Fallback to CLI `--list-models -f json` if ACP probe failed or returned empty.
    if (cliCatalog.models && cliCatalog.models.length > 0) {
      const models = cliCatalog.models.slice(0, MAX_MODELS).map((item) => {
        const description = formatEnrichedDescription(item.description, item);
        return {
          id: item.id,
          name: item.name || item.id,
          ...(description ? { description } : {}),
          group: classifyModelGroup(item.id),
        };
      });
      return {
        ok: true,
        models,
        modes: ['default', 'plan'],
        defaultMode: 'default',
        contextWindows: cliCatalog.contextWindows || {},
        currentModelId: cliCatalog.defaultModel,
      };
    }

    return {
      ok: false,
      error: acpProbe.error || 'no-models',
      detail: acpProbe.detail || 'Could not read models from kiro-cli.',
      models: [],
      modes: ['default', 'plan'],
      defaultMode: 'default',
    };
  })().finally(() => {
    inFlightModels = null;
  });

  return inFlightModels;
}

function getEffectiveUsageTtlMs(cache, nowMs, cacheDir) {
  const lastActiveAt = Math.max(
    readLastActiveAt(cacheDir),
    cache && typeof cache.lastActiveAt === 'number' ? cache.lastActiveAt : 0,
  );
  const isActive = lastActiveAt > 0 && nowMs - lastActiveAt <= USAGE_ACTIVE_WINDOW_MS;
  return isActive ? USAGE_ACTIVE_TTL_MS : USAGE_IDLE_TTL_MS;
}

function recordUsageBackoff(cacheDir, fingerprint, nowMs) {
  const prev = readUsageRetryState(cacheDir);
  const sameFp = prev && prev.accountFingerprint === fingerprint;
  const failures = sameFp && typeof prev.failures === 'number' ? prev.failures + 1 : 1;
  const delayMs = Math.min(USAGE_RETRY_MAX_MS, USAGE_RETRY_BASE_MS * Math.pow(2, Math.min(failures - 1, 5)));
  writeUsageRetryState({
    accountFingerprint: fingerprint,
    failures,
    lastFailureAt: nowMs,
    nextAllowedAt: nowMs + delayMs,
  }, cacheDir);
}

async function fetchUsageInternal({ force = false, knownAccount = null, requestId = null, preview = false, env = null, cacheDir = null, scopeKey = 'default' } = {}) {
  const choice = resolveKiroChoice();
  if (!choice.path) {
    return { ok: false, error: 'not-installed', usage: null, detail: null };
  }

  let account;
  if (
    knownAccount &&
    knownAccount.signedIn &&
    typeof knownAccount.fingerprint === 'string' &&
    knownAccount.fingerprint.trim()
  ) {
    account = knownAccount;
  } else {
    account = await queryWhoami(choice.path, { env, scopeKey });
  }
  if (!account.signedIn) {
    return { ok: false, error: 'not-signed-in', usage: null, detail: null };
  }
  const currentFingerprint = account.fingerprint || null;

  const nowMs = Date.now();
  const cached = readUsageCache(cacheDir);
  const sameAccount = Boolean(
    cached &&
    currentFingerprint &&
    cached.accountFingerprint &&
    cached.accountFingerprint === currentFingerprint,
  );
  if (!force && sameAccount && cached.usage && typeof cached.updatedAt === 'number') {
    const ttlMs = getEffectiveUsageTtlMs(cached, nowMs, cacheDir);
    if (nowMs - cached.updatedAt < ttlMs) {
      return {
        ok: true,
        cached: true,
        usage: cached.usage,
        detail: cached.detail || null,
      };
    }
  }

  // Respect persistent failure backoff across on-demand worker recycles unless forced.
  if (!force) {
    const retryState = readUsageRetryState(cacheDir);
    if (
      retryState &&
      retryState.accountFingerprint === currentFingerprint &&
      typeof retryState.nextAllowedAt === 'number' &&
      nowMs < retryState.nextAllowedAt
    ) {
      if (sameAccount && cached.usage) {
        return {
          ok: true,
          cached: true,
          stale: true,
          usage: cached.usage,
          detail: cached.detail || null,
        };
      }
      return {
        ok: false,
        error: 'backoff',
        message: 'Usage probe cooling down after recent failure.',
        usage: null,
        detail: null,
      };
    }
  }

  // Progressive preview: emit last known snapshot immediately while refreshing upstream.
  if (preview && requestId !== null && sameAccount && cached.usage) {
    notify('cindy/harness-usage-preview', { requestId, usage: cached.usage });
  }

  const flightKey = `${scopeKey}|${currentFingerprint || 'anon'}`;
  if (inFlightUsage.has(flightKey)) {
    return inFlightUsage.get(flightKey);
  }

  const promise = (async () => {
    const res = await runTrackedCommand(
      choice.path,
      ['chat', '--no-interactive', '--agent-engine', 'v2', '/usage'],
      USAGE_PROBE_TIMEOUT_MS,
      { cwd: os.tmpdir(), env },
    );
    if (res.timedOut) {
      recordUsageBackoff(cacheDir, currentFingerprint, Date.now());
      const err = new Error('Timed out while reading Kiro credit usage.');
      err.code = -32001;
      err.data = { reason: 'usage-timeout' };
      throw err;
    }
    const parsed = parseUsageOutput(res.stdout, Date.now());
    if (!parsed) {
      recordUsageBackoff(cacheDir, currentFingerprint, Date.now());
      return {
        ok: false,
        error: res.ok ? 'unparseable' : 'exec-failed',
        message: (res.stderr || res.stdout || '').trim().slice(0, 200) || null,
        usage: sameAccount && cached.usage ? cached.usage : null,
        detail: sameAccount && cached.detail ? cached.detail : null,
        stale: Boolean(sameAccount && cached.usage),
      };
    }

    clearUsageRetryState(cacheDir);
    const nextCache = {
      accountFingerprint: currentFingerprint,
      updatedAt: parsed.usage.updatedAt,
      usage: parsed.usage,
      detail: parsed.detail,
    };
    writeUsageCache(nextCache, cacheDir);

    return {
      ok: true,
      cached: false,
      usage: parsed.usage,
      detail: parsed.detail,
    };
  })().finally(() => {
    inFlightUsage.delete(flightKey);
  });

  inFlightUsage.set(flightKey, promise);
  return promise;
}

async function handleUsage(params, request) {
  const retryTimedOut = Boolean(
    (request && request.cindy && request.cindy.retryTimedOutUsage) ||
    (params && params.force),
  );
  const preview = Boolean(request && request.cindy && request.cindy.usagePreview);
  const result = await fetchUsageInternal({
    force: retryTimedOut,
    preview,
    requestId: request && request.id !== undefined ? request.id : null,
  });
  return result && result.usage ? result.usage : null;
}

async function handleUsageDetail(params) {
  try {
    return await fetchUsageInternal({
      force: Boolean(params && params.force),
      knownAccount: params && params.knownAccount ? params.knownAccount : null,
    });
  } catch (error) {
    return {
      ok: false,
      error: (error && error.data && error.data.reason) || 'usage-error',
      message: String(error && error.message ? error.message : error).slice(0, 200),
      usage: null,
      detail: null,
    };
  }
}

async function handleSetPath(params) {
  const candidate = asNonEmptyString(params && params.path);
  if (!candidate) {
    return { ok: false, error: 'empty-path', detail: 'Path is required.' };
  }
  const verified = await verifyKiroExecutable(candidate);
  if (!verified.ok) {
    return verified;
  }
  saveCustomPath(candidate);
  return { ok: true, cliPath: candidate, version: verified.version };
}

async function handleClearPath() {
  clearCustomPath();
  return { ok: true };
}

async function handleAccountStatus() {
  const status = await detectKiro();
  if (!status.available) return null;
  if (!status.account || !status.account.signedIn) {
    return { state: 'signed-out' };
  }
  const identity = {};
  if (status.account.email) identity.email = status.account.email;
  if (status.account.provider) identity.detail = status.account.provider;
  else if (status.account.detail) identity.detail = status.account.detail;

  return {
    state: 'signed-in',
    ...(Object.keys(identity).length > 0 ? { identity } : {}),
    ...(status.account.plan ? { plan: status.account.plan } : {}),
    ...(status.account.fingerprint ? { fingerprint: status.account.fingerprint } : {}),
  };
}

async function dispatch(method, params, request) {
  switch (method) {
    case 'detect':
      return detectKiro();
    case 'listModels':
      return listModels();
    case 'usage':
      return handleUsage(params, request);
    case 'usageDetail':
      return handleUsageDetail(params);
    case 'setPath':
      return handleSetPath(params);
    case 'clearPath':
      return handleClearPath();
    case 'accountStatus':
      return handleAccountStatus(params);
    default: {
      const err = new Error(`Method not found: ${method}`);
      err.code = -32601;
      throw err;
    }
  }
}

const stdinRl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
stdinRl.on('line', async (line) => {
  if (!line.trim()) return;
  let request;
  try {
    request = JSON.parse(line);
  } catch (error) {
    reply({
      jsonrpc: '2.0',
      id: null,
      error: { code: -32700, message: `Parse error: ${String(error.message || error)}` },
    });
    return;
  }

  const id = request && request.id !== undefined ? request.id : null;
  try {
    const result = await dispatch(request.method, request.params, request);
    reply({ jsonrpc: '2.0', id, result });
  } catch (error) {
    reply({
      jsonrpc: '2.0',
      id,
      error: {
        code: typeof error.code === 'number' ? error.code : -32603,
        message: String(error && error.message ? error.message : error),
        ...(error && error.data !== undefined ? { data: error.data } : {}),
      },
    });
  }
});

stdinRl.on('close', () => {
  cleanupActiveChildren();
});
for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) {
  process.on(sig, () => {
    cleanupActiveChildren();
    process.exit(0);
  });
}
process.on('exit', () => {
  cleanupActiveChildren();
});
