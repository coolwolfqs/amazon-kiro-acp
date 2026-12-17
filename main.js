/*
 * Amazon Kiro (ACP) - logic page (browser sandbox, launch: resident).
 *
 * Detects the locally installed `kiro-cli`, probes available models & modes via
 * `kiro-cli acp` + `kiro-cli chat --list-models -f json` (zero credit usage),
 * publishes harness availability (`reportsUsage: true`, `modes`, `models`) to
 * Cindy via `PUT /harnesses`, and relays throttled usage snapshots to settings.
 */
(function () {
  'use strict';

  var CHANNEL_NAME = 'amazon-kiro-acp';
  var HARNESS_ID = 'kiro';
  var DETECT_TIMEOUT_MS = 15000;
  var MODELS_TIMEOUT_MS = 25000;
  var USAGE_TIMEOUT_MS = 20000;
  var MODELS_MIN_INTERVAL_MS = 60000;
  var MAX_MODELS = 200;
  var VALID_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  var VALID_MODES = ['default', 'acceptEdits', 'auto', 'plan'];
  var MAX_REMEMBERED_REQUESTS = 32;
  var KV_CACHE_VERSION = 2;

  var locale = 'en';
  var lastDetection = null;
  var lastModels = [];
  var lastModelsAt = 0;
  var lastModelsError = null;
  var lastModes = ['default', 'plan'];
  var lastDefaultMode = 'default';
  var lastUsage = null;
  var lastUsageError = null;
  var lastPublish = null;
  var lastCheckedAt = 0;
  var inflightDetect = null;
  var inflightModels = null;
  var inflightUsage = null;
  var seenRequests = [];

  var channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;

  var MESSAGES = {
    'en': {
      'not-installed': 'Install Kiro CLI from https://kiro.dev/cli/ and run "kiro-cli login".',
      'chosen-path-missing': 'Configured kiro-cli path is missing. Update it in Amazon Kiro plugin settings.',
      'exec-failed': 'Failed to run kiro-cli --version. Check permissions or path in plugin settings.',
      'version-timeout': 'Timed out checking kiro-cli --version. Try again from plugin settings.',
    },
    'zh-CN': {
      'not-installed': '请先从 https://kiro.dev/cli/ 安装 kiro-cli，并在终端运行 kiro-cli login 登录。',
      'chosen-path-missing': '设置页指定的 kiro-cli 路径已失效，请在 Amazon Kiro 插件设置中重新配置或恢复自动检测。',
      'exec-failed': '执行 kiro-cli --version 失败，请检查文件权限或在插件设置中核对路径。',
      'version-timeout': '检测 kiro-cli 版本超时，请在插件设置页重新检测。',
    },
  };

  function pickLocale(rawContext) {
    var ctx = rawContext && typeof rawContext === 'object' && rawContext.context && typeof rawContext.context === 'object'
      ? rawContext.context
      : rawContext;
    var raw = String((ctx && (ctx.uiLocale || ctx.locale || ctx.language)) || '').trim();
    if (/^zh\b/i.test(raw)) return 'zh-CN';
    return 'en';
  }

  function localizedUnavailableMessage(reason) {
    var table = MESSAGES[locale] || MESSAGES.en;
    return (table[reason] || table['not-installed']).slice(0, 200);
  }

  function rememberRequest(reqId) {
    if (!reqId) return true;
    if (seenRequests.indexOf(reqId) !== -1) return false;
    seenRequests.push(reqId);
    if (seenRequests.length > MAX_REMEMBERED_REQUESTS) {
      seenRequests.shift();
    }
    return true;
  }

  function sanitizeModes(rawModes, rawDefault) {
    var clean = [];
    if (Array.isArray(rawModes)) {
      for (var i = 0; i < rawModes.length; i++) {
        var m = rawModes[i];
        if (typeof m === 'string' && VALID_MODES.indexOf(m) !== -1 && clean.indexOf(m) === -1) {
          clean.push(m);
        }
      }
    }
    if (clean.length === 0) {
      clean = ['default', 'plan'];
    }
    var def = typeof rawDefault === 'string' && clean.indexOf(rawDefault) !== -1 ? rawDefault : clean[0];
    return { modes: clean, defaultMode: def };
  }

  function sanitizeModels(list) {
    if (!Array.isArray(list)) return [];
    var seen = Object.create(null);
    var out = [];
    for (var i = 0; i < list.length && out.length < MAX_MODELS; i++) {
      var item = list[i];
      if (!item || typeof item !== 'object') continue;
      var id = typeof item.id === 'string' ? item.id.trim() : '';
      if (!id || id.length > 256 || seen[id]) continue;
      seen[id] = true;
      var name = (typeof item.name === 'string' && item.name.trim() ? item.name.trim() : id).slice(0, 200);
      var entry = { id: id, name: name };
      if (typeof item.description === 'string' && item.description.trim()) {
        entry.description = item.description.trim().slice(0, 200);
      }
      if (typeof item.group === 'string' && item.group.trim()) {
        entry.group = item.group.trim().slice(0, 200);
      }
      if (Array.isArray(item.efforts) && item.efforts.length > 0) {
        var cleanEfforts = [];
        for (var j = 0; j < item.efforts.length; j++) {
          var ef = item.efforts[j];
          if (typeof ef === 'string' && VALID_EFFORTS.indexOf(ef) !== -1 && cleanEfforts.indexOf(ef) === -1) {
            cleanEfforts.push(ef);
          }
        }
        if (cleanEfforts.length > 0) {
          entry.efforts = cleanEfforts;
          if (typeof item.defaultEffort === 'string' && cleanEfforts.indexOf(item.defaultEffort) !== -1) {
            entry.defaultEffort = item.defaultEffort;
          }
        }
      }
      out.push(entry);
    }
    return out;
  }

  function buildSnapshot() {
    return {
      detection: lastDetection,
      models: lastModels,
      modelsCount: lastModels.length,
      modelsUpdatedAt: lastModelsAt,
      modelsError: lastModelsError,
      modes: lastModes,
      defaultMode: lastDefaultMode,
      usage: lastUsage,
      usageError: lastUsageError,
      publish: lastPublish,
      checkedAt: lastCheckedAt,
      locale: locale,
    };
  }

  function broadcastSnapshot(reqId) {
    if (!channel) return;
    var msg = { type: 'detect-result', snapshot: buildSnapshot() };
    if (reqId) msg.reqId = reqId;
    channel.postMessage(msg);
  }

  function broadcastUsage(reqId) {
    if (!channel) return;
    var msg = {
      type: 'usage-result',
      usage: lastUsage,
      usageError: lastUsageError,
    };
    if (reqId) msg.reqId = reqId;
    channel.postMessage(msg);
  }

  async function refreshLocale() {
    try {
      var res = await fetch('/app-context');
      if (res.ok) {
        var ctx = await res.json();
        locale = pickLocale(ctx);
      }
    } catch {
      // Keep default locale.
    }
  }

  async function loadCachedState() {
    try {
      var res = await fetch('/kv');
      if (!res.ok) return;
      var data = await res.json();
      if (data && data.cacheVersion === KV_CACHE_VERSION && Array.isArray(data.models)) {
        lastModels = sanitizeModels(data.models);
        lastModelsAt = typeof data.modelsUpdatedAt === 'number' ? data.modelsUpdatedAt : 0;
      }
      if (data && data.cacheVersion === KV_CACHE_VERSION && Array.isArray(data.modes)) {
        var normModes = sanitizeModes(data.modes, data.defaultMode);
        lastModes = normModes.modes;
        lastDefaultMode = normModes.defaultMode;
      }
      if (data && data.cacheVersion === KV_CACHE_VERSION && data.usage && typeof data.usage === 'object') {
        lastUsage = {
          usage: data.usage.usage || null,
          detail: data.usage.detail || null,
          cached: true,
          stale: Boolean(data.usage.stale),
        };
      }
    } catch {
      // Start fresh if KV is empty or unavailable.
    }
  }

  async function saveCachedState() {
    try {
      await fetch('/kv', {
        method: 'PUT',
        body: JSON.stringify({
          cacheVersion: KV_CACHE_VERSION,
          models: lastModels,
          modelsUpdatedAt: lastModelsAt,
          modes: lastModes,
          defaultMode: lastDefaultMode,
          usage: lastUsage,
        }),
      });
    } catch {
      // Ignore KV write failures.
    }
  }

  async function publishHarness() {
    if (!lastDetection) return null;
    var entry;
    if (lastDetection.available) {
      entry = {
        id: HARNESS_ID,
        available: true,
        reportsUsage: true,
        remoteWorkspace: true,
        accounts: { methods: [] },
        modes: lastModes,
        defaultMode: lastDefaultMode,
      };
      if (typeof lastDetection.version === 'string' && lastDetection.version.trim()) {
        entry.version = lastDetection.version.trim().slice(0, 64);
      }
      if (lastModels.length > 0) {
        entry.models = lastModels;
      }
    } else {
      entry = {
        id: HARNESS_ID,
        available: false,
        reason: lastDetection.reason || 'not-installed',
        message: localizedUnavailableMessage(lastDetection.reason || 'not-installed'),
      };
    }

    try {
      var res = await fetch('/harnesses', {
        method: 'PUT',
        body: JSON.stringify({ harnesses: [entry] }),
      });
      if (res.ok) {
        lastPublish = { ok: true, status: res.status };
      } else {
        var text = await res.text().catch(function () { return ''; });
        lastPublish = { ok: false, status: res.status, error: text.slice(0, 200) };
      }
    } catch (error) {
      lastPublish = { ok: false, error: String(error && error.message ? error.message : error).slice(0, 200) };
    }
    return lastPublish;
  }

  async function runDetect() {
    if (inflightDetect) return inflightDetect;
    inflightDetect = (async function () {
      try {
        var response = await cindy.node.request({
          method: 'detect',
          params: {},
          timeoutMs: DETECT_TIMEOUT_MS,
        });
        if (!response || !response.ok) {
          lastDetection = {
            available: false,
            reason: 'exec-failed',
            cliPath: null,
            source: 'auto',
            chosen: null,
            version: null,
            detail: response && response.message ? String(response.message).slice(0, 200) : 'Worker error',
            account: { signedIn: false },
          };
        } else {
          lastDetection = response.result;
        }
      } catch (error) {
        lastDetection = {
          available: false,
          reason: 'exec-failed',
          cliPath: null,
          source: 'auto',
          chosen: null,
          version: null,
          detail: String(error && error.message ? error.message : error).slice(0, 200),
          account: { signedIn: false },
        };
      }
      lastCheckedAt = Date.now();
      await publishHarness();
      return buildSnapshot();
    })().finally(function () {
      inflightDetect = null;
    });
    return inflightDetect;
  }

  async function refreshModels(mode) {
    if (!lastDetection || !lastDetection.available) return;
    if (mode === 'if-missing' && lastModels.length > 0) return;
    if (mode === 'if-stale' && lastModels.length > 0 && Date.now() - lastModelsAt < MODELS_MIN_INTERVAL_MS) {
      return;
    }
    if (inflightModels) return inflightModels;

    inflightModels = (async function () {
      try {
        var response = await cindy.node.request({
          method: 'listModels',
          params: {},
          timeoutMs: MODELS_TIMEOUT_MS,
        });
        if (response && response.ok && response.result && response.result.ok) {
          var next = sanitizeModels(response.result.models);
          if (Array.isArray(response.result.modes)) {
            var normModes = sanitizeModes(response.result.modes, response.result.defaultMode);
            lastModes = normModes.modes;
            lastDefaultMode = normModes.defaultMode;
          }
          if (next.length > 0) {
            lastModels = next;
            lastModelsAt = Date.now();
            lastModelsError = null;
            await saveCachedState();
            await publishHarness();
            broadcastSnapshot();
          } else {
            lastModelsError = 'No models returned by kiro-cli.';
          }
        } else {
          var detail = (response && response.result && response.result.detail) ||
            (response && response.message) ||
            'Could not read models from kiro-cli.';
          lastModelsError = String(detail).slice(0, 200);
        }
      } catch (error) {
        lastModelsError = String(error && error.message ? error.message : error).slice(0, 200);
      }
    })().finally(function () {
      inflightModels = null;
    });
    return inflightModels;
  }

  async function refreshUsage(force) {
    if (!lastDetection || !lastDetection.available || !lastDetection.account || !lastDetection.account.signedIn) {
      lastUsage = null;
      lastUsageError = null;
      return null;
    }
    if (inflightUsage && !force) return inflightUsage;
    inflightUsage = (async function () {
      try {
        var reqParams = { force: Boolean(force) };
        if (!force && lastDetection && lastDetection.account && lastDetection.account.signedIn && Date.now() - lastCheckedAt < 5000) {
          reqParams.knownAccount = lastDetection.account;
        }
        var response = await cindy.node.request({
          method: 'usageDetail',
          params: reqParams,
          timeoutMs: USAGE_TIMEOUT_MS,
        });
        if (response && response.ok && response.result) {
          var res = response.result;
          if (res.detail || res.usage) {
            lastUsage = {
              usage: res.usage || null,
              detail: res.detail || null,
              cached: Boolean(res.cached),
              stale: Boolean(res.stale),
            };
            if (res.detail && res.detail.plan && lastDetection && lastDetection.account) {
              lastDetection.account.plan = res.detail.plan;
            }
            lastUsageError = res.ok ? null : (res.message || res.error || null);
            saveCachedState();
          } else {
            if (lastUsage) lastUsage = { ...lastUsage, stale: true };
            lastUsageError = res.message || res.error || 'Could not read usage from kiro-cli.';
          }
        } else {
          if (lastUsage) lastUsage = { ...lastUsage, stale: true };
          lastUsageError = (response && response.message) || 'Could not read usage from kiro-cli.';
        }
      } catch (error) {
        if (lastUsage) lastUsage = { ...lastUsage, stale: true };
        lastUsageError = String(error && error.message ? error.message : error).slice(0, 200);
      }
      return lastUsage;
    })().finally(function () {
      inflightUsage = null;
    });
    return inflightUsage;
  }

  async function handlePathRequest(op, candidatePath) {
    var method = op === 'clear' ? 'clearPath' : 'setPath';
    var params = op === 'set' ? { path: candidatePath } : {};
    var result;
    try {
      var response = await cindy.node.request({
        method: method,
        params: params,
        timeoutMs: DETECT_TIMEOUT_MS,
      });
      if (!response || !response.ok) {
        result = { ok: false, error: 'worker-error', detail: (response && response.message) || 'Worker error' };
      } else {
        result = response.result || { ok: false, error: 'unknown' };
      }
    } catch (error) {
      result = { ok: false, error: 'worker-error', detail: String(error && error.message ? error.message : error) };
    }

    var snapshot = null;
    if (result && result.ok) {
      snapshot = await runDetect();
      refreshModels('force');
      refreshUsage(false).then(function () { broadcastUsage(); });
    }
    return { result: result, snapshot: snapshot };
  }

  var stateLoaded = loadCachedState();

  if (channel) {
    channel.onmessage = function (event) {
      var data = event && event.data;
      if (!data || typeof data !== 'object') return;

      if (data.type === 'detect-request') {
        channel.postMessage({ type: 'detect-ack', reqId: data.reqId });
        if (!rememberRequest(data.reqId)) return;
        var mode = data.forceModels ? 'force' : 'if-stale';
        stateLoaded
          .then(runDetect)
          .then(function () {
            broadcastSnapshot(data.reqId);
            return Promise.all([
              refreshModels(mode),
              refreshUsage(Boolean(data.forceUsage)),
            ]);
          })
          .then(function () {
            broadcastSnapshot();
            broadcastUsage();
          });
        return;
      }

      if (data.type === 'usage-request') {
        channel.postMessage({ type: 'usage-ack', reqId: data.reqId });
        if (!rememberRequest(data.reqId)) return;
        stateLoaded
          .then(function () { return lastDetection ? null : runDetect(); })
          .then(function () { return refreshUsage(Boolean(data.force)); })
          .then(function () {
            broadcastUsage(data.reqId);
            broadcastSnapshot();
          });
        return;
      }

      if (data.type === 'path-request' && (data.op === 'set' || data.op === 'clear')) {
        channel.postMessage({ type: 'path-ack', reqId: data.reqId });
        if (!rememberRequest(data.reqId)) return;
        var chosen = data.op === 'set' && typeof data.path === 'string' ? data.path.slice(0, 2048) : undefined;
        handlePathRequest(data.op, chosen).then(function (outcome) {
          channel.postMessage({
            type: 'path-result',
            reqId: data.reqId,
            result: outcome.result,
            snapshot: outcome.snapshot,
          });
          if (outcome.snapshot) {
            broadcastSnapshot();
          }
        });
      }
    };
  }

  if (typeof cindy !== 'undefined' && typeof cindy.onHostMessage === 'function') {
    cindy.onHostMessage(function (message) {
      if (!message || typeof message !== 'object') return;

      if (message.type === 'harnesses-refresh-requested') {
        stateLoaded
          .then(runDetect)
          .then(function () {
            return refreshModels('if-stale');
          });
        return;
      }

      if (message.type === 'host-context-changed' && message.context) {
        var nextLocale = pickLocale(message.context);
        if (channel) channel.postMessage({ type: 'locale-changed', locale: nextLocale });
        if (nextLocale === locale) return;
        locale = nextLocale;
        if (lastDetection && !lastDetection.available) {
          publishHarness();
        }
      }
    });
  }

  Promise.all([stateLoaded, refreshLocale()])
    .then(runDetect)
    .then(function () {
      return refreshModels('if-missing');
    });
})();
