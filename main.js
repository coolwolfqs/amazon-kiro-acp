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
  var USAGE_TIMEOUT_MS = 55000;
  var CLI_CHECK_TIMEOUT_MS = 25000;
  var CLI_UPDATE_TIMEOUT_MS = 30000;
  var CLI_UPDATE_MAX_TOTAL_MS = 300000;
  var DIAGNOSTICS_TIMEOUT_MS = 25000;
  var MODELS_MIN_INTERVAL_MS = 60000;
  var MAX_MODELS = 200;
  var VALID_EFFORTS = ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'];
  var VALID_MODES = ['default', 'acceptEdits', 'auto', 'plan'];
  var MAX_REMEMBERED_REQUESTS = 32;
  var MAX_CLI_LOGS = 200;
  var KV_CACHE_VERSION = 3;

  var locale = 'en';
  var lastDetection = null;
  var lastModels = [];
  var lastModelsAt = 0;
  var lastModelsError = null;
  var lastModes = ['default', 'plan'];
  var lastDefaultMode = 'default';
  var lastUsage = null;
  var lastUsageError = null;
  var lastCliState = { busy: false, state: 'unknown', currentVersion: null, latestVersion: null, detail: null, logs: [] };
  var lastPublish = null;
  var lastCheckedAt = 0;
  var inflightDetect = null;
  var inflightModels = null;
  var inflightUsage = null;
  var inflightCliMaintenance = null;
  var inflightDiagnostics = null;
  var seenRequests = [];
  var detectEpoch = 0;
  var saveQueue = Promise.resolve();
  var publishQueue = Promise.resolve();

  var channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;

  var MESSAGES = {
    'en': {
      'not-installed': 'Install Kiro CLI from https://kiro.dev/cli/ and run "kiro-cli login".',
      'chosen-path-missing': 'Configured kiro-cli path is missing. Update it in Amazon Kiro plugin settings.',
      'exec-failed': 'Failed to run kiro-cli --version. Check permissions or path in plugin settings.',
      'version-timeout': 'Timed out checking kiro-cli --version. Try again from plugin settings.',
      'acct-google': 'Google (Kiro)',
      'acct-github': 'GitHub (Kiro)',
      'acct-builder-id': 'AWS Builder ID',
      'acct-iam-idc': 'AWS IAM Identity Center (Pro)',
    },
    'zh-CN': {
      'not-installed': '请先从 https://kiro.dev/cli/ 安装 kiro-cli，并在终端运行 kiro-cli login 登录。',
      'chosen-path-missing': '设置页指定的 kiro-cli 路径已失效，请在 Amazon Kiro 插件设置中重新配置或恢复自动检测。',
      'exec-failed': '执行 kiro-cli --version 失败，请检查文件权限或在插件设置中核对路径。',
      'version-timeout': '检测 kiro-cli 版本超时，请在插件设置页重新检测。',
      'acct-google': 'Google 账号（Kiro）',
      'acct-github': 'GitHub 账号（Kiro）',
      'acct-builder-id': 'AWS Builder ID（设备码）',
      'acct-iam-idc': 'AWS IAM Identity Center（企业 Pro）',
    },
    'ja': {
      'not-installed': 'https://kiro.dev/cli/ から kiro-cli をインストールし、ターミナルで kiro-cli login を実行してください。',
      'chosen-path-missing': '設定された kiro-cli パスが見つかりません。Amazon Kiro プラグイン設定で更新するか自動検出に戻してください。',
      'exec-failed': 'kiro-cli --version の実行に失敗しました。権限またはプラグイン設定のパスを確認してください。',
      'version-timeout': 'kiro-cli バージョン確認がタイムアウトしました。プラグイン設定から再試行してください。',
      'acct-google': 'Google アカウント (Kiro)',
      'acct-github': 'GitHub アカウント (Kiro)',
      'acct-builder-id': 'AWS Builder ID (デバイスコード)',
      'acct-iam-idc': 'AWS IAM Identity Center (Pro)',
    },
    'ko': {
      'not-installed': 'https://kiro.dev/cli/ 에서 kiro-cli를 설치하고 터미널에서 kiro-cli login을 실행하세요.',
      'chosen-path-missing': '설정한 kiro-cli 경로를 찾을 수 없습니다. Amazon Kiro 플러그인 설정에서 수정하거나 자동 감지로 되돌리세요.',
      'exec-failed': 'kiro-cli --version 실행에 실패했습니다. 권한이나 플러그인 설정의 경로를 확인하세요.',
      'version-timeout': 'kiro-cli 버전 확인 시간이 초과되었습니다. 플러그인 설정에서 다시 시도하세요.',
      'acct-google': 'Google 계정 (Kiro)',
      'acct-github': 'GitHub 계정 (Kiro)',
      'acct-builder-id': 'AWS Builder ID (디바이스 코드)',
      'acct-iam-idc': 'AWS IAM Identity Center (Pro)',
    },
  };

  function pickLocale(rawContext) {
    var ctx = rawContext && typeof rawContext === 'object' && rawContext.context && typeof rawContext.context === 'object'
      ? rawContext.context
      : rawContext;
    var raw = String((ctx && (ctx.uiLocale || ctx.locale || ctx.language)) || '').trim();
    if (/^zh\b/i.test(raw)) return 'zh-CN';
    if (/^ja\b/i.test(raw)) return 'ja';
    if (/^ko\b/i.test(raw)) return 'ko';
    return 'en';
  }

  function localizedAccountMethods() {
    var table = MESSAGES[locale] || MESSAGES.en;
    return [
      { id: 'kiro-google', label: table['acct-google'] || 'Google (Kiro)', kind: 'browser' },
      { id: 'kiro-github', label: table['acct-github'] || 'GitHub (Kiro)', kind: 'browser' },
      { id: 'kiro-builder-id', label: table['acct-builder-id'] || 'AWS Builder ID', kind: 'browser' },
      { id: 'kiro-iam-idc', label: table['acct-iam-idc'] || 'AWS IAM Identity Center (Pro)', kind: 'browser' },
    ];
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
      modelsCount: lastModels.length,
      modelsUpdatedAt: lastModelsAt,
      modelsError: lastModelsError,
      modes: lastModes,
      defaultMode: lastDefaultMode,
      usage: lastUsage,
      usageError: lastUsageError,
      cliState: lastCliState,
      publish: lastPublish,
      checkedAt: lastCheckedAt,
      locale: locale,
    };
  }

  function broadcastCliState(reqId) {
    if (!channel) return;
    var msg = { type: 'cli-state', cliState: lastCliState };
    if (reqId) msg.reqId = reqId;
    channel.postMessage(msg);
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
    var body = JSON.stringify({
      cacheVersion: KV_CACHE_VERSION,
      models: lastModels,
      modelsUpdatedAt: lastModelsAt,
      modes: lastModes,
      defaultMode: lastDefaultMode,
      usage: lastUsage,
    });
    saveQueue = saveQueue.then(function () {
      return fetch('/kv', { method: 'PUT', body: body });
    }).catch(function () {
      // Ignore KV write failures.
    });
    return saveQueue;
  }

  function buildHarnessEntry() {
    if (!lastDetection) return null;
    var entry;
    if (lastDetection.available) {
      entry = {
        id: HARNESS_ID,
        available: true,
        reportsUsage: true,
        remoteWorkspace: true,
        guestWorkspace: true,
        hostToolsOnly: true,
        accounts: { methods: localizedAccountMethods() },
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
    return entry;
  }

  function publishHarness() {
    var entry = buildHarnessEntry();
    if (!entry) return Promise.resolve(null);
    var payload = JSON.stringify({ harnesses: [entry] });
    publishQueue = publishQueue.then(function () {
      return fetch('/harnesses', { method: 'PUT', body: payload });
    }).then(function (res) {
      if (res.ok) {
        lastPublish = { ok: true, status: res.status };
      } else {
        return res.text().catch(function () { return ''; }).then(function (text) {
          lastPublish = { ok: false, status: res.status, error: text.slice(0, 200) };
        });
      }
    }).catch(function (error) {
      lastPublish = { ok: false, error: String(error && error.message ? error.message : error).slice(0, 200) };
    }).then(function () {
      return lastPublish;
    });
    return publishQueue;
  }

  async function runDetect(force) {
    if (inflightDetect && !force) return inflightDetect;
    var epoch = ++detectEpoch;
    var promise = (async function () {
      var detected;
      try {
        var response = await cindy.node.request({
          method: 'detect',
          params: {},
          timeoutMs: DETECT_TIMEOUT_MS,
        });
        if (!response || !response.ok) {
          detected = {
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
          detected = response.result;
        }
      } catch (error) {
        detected = {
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
      if (epoch !== detectEpoch) return buildSnapshot();
      lastDetection = detected;
      lastCheckedAt = Date.now();
      await publishHarness();
      return buildSnapshot();
    })().finally(function () {
      if (inflightDetect === promise) inflightDetect = null;
    });
    inflightDetect = promise;
    return promise;
  }

  async function refreshModels(mode) {
    if (!lastDetection || !lastDetection.available) return;
    if (mode === 'if-missing' && lastModels.length > 0) return;
    if (mode === 'if-stale' && lastModels.length > 0 && Date.now() - lastModelsAt < MODELS_MIN_INTERVAL_MS) {
      return;
    }
    if (inflightModels) {
      if (mode !== 'force') return inflightModels;
      return inflightModels.catch(function () { return null; }).then(function () {
        return refreshModels('force');
      });
    }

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
    if (inflightUsage) {
      if (!force) return inflightUsage;
      return inflightUsage.catch(function () { return null; }).then(function () {
        return refreshUsage(true);
      });
    }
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
      snapshot = await runDetect(true);
      refreshModels('force');
      refreshUsage(false).then(function () { broadcastUsage(); });
    }
    return { result: result, snapshot: snapshot };
  }

  async function handleEngineModeRequest(engineMode) {
    var result;
    try {
      var response = await cindy.node.request({
        method: 'setEngineMode',
        params: { engineMode: engineMode },
        timeoutMs: DETECT_TIMEOUT_MS,
      });
      result = (response && response.ok && response.result)
        ? response.result
        : { ok: false, error: 'worker-error', detail: (response && response.message) || 'Worker error' };
    } catch (error) {
      result = { ok: false, error: 'worker-error', detail: String(error && error.message ? error.message : error) };
    }
    var snapshot = result && result.ok ? await runDetect(true) : buildSnapshot();
    return { result: result, snapshot: snapshot };
  }

  async function handleProAuthRequest(identityProvider, region) {
    var result;
    try {
      var response = await cindy.node.request({
        method: 'setProAuth',
        params: {
          identityProvider: typeof identityProvider === 'string' ? identityProvider : '',
          region: typeof region === 'string' ? region : '',
        },
        timeoutMs: DETECT_TIMEOUT_MS,
      });
      result = (response && response.ok && response.result)
        ? response.result
        : { ok: false, error: 'worker-error', detail: (response && response.message) || 'Worker error' };
    } catch (error) {
      result = { ok: false, error: 'worker-error', detail: String(error && error.message ? error.message : error) };
    }
    var snapshot = result && result.ok ? await runDetect(true) : buildSnapshot();
    return { result: result, snapshot: snapshot };
  }

  async function handleDiagnosticsRequest() {
    if (inflightDiagnostics) return inflightDiagnostics;
    inflightDiagnostics = (async function () {
      try {
        var response = await cindy.node.request({
          method: 'diagnostics',
          params: {},
          timeoutMs: DIAGNOSTICS_TIMEOUT_MS,
        });
        if (response && response.ok && response.result) {
          return response.result;
        }
        return {
          ok: false,
          error: (response && response.message) || 'Diagnostics failed',
          checks: [],
          summaryText: '',
        };
      } catch (error) {
        return {
          ok: false,
          error: String(error && error.message ? error.message : error).slice(0, 200),
          checks: [],
          summaryText: '',
        };
      }
    })().finally(function () {
      inflightDiagnostics = null;
    });
    return inflightDiagnostics;
  }

  async function handleCliMaintenance(action, reqId) {
    if (inflightCliMaintenance) return inflightCliMaintenance;
    var isUpdate = action === 'update';
    lastCliState = {
      ...lastCliState,
      busy: true,
      op: action,
      error: null,
      logs: isUpdate ? [] : (lastCliState.logs || []),
    };
    broadcastCliState(reqId);

    inflightCliMaintenance = (async function () {
      var result;
      try {
        var response = await cindy.node.request({
          method: 'cliMaintenance',
          params: { action: action, op: action },
          timeoutMs: isUpdate ? CLI_UPDATE_TIMEOUT_MS : CLI_CHECK_TIMEOUT_MS,
          ...(isUpdate ? { maxTotalMs: CLI_UPDATE_MAX_TOTAL_MS } : {}),
        });
        result = (response && response.ok && response.result)
          ? response.result
          : { ok: false, state: 'unknown', error: 'worker-error', detail: (response && response.message) || 'Worker error' };
      } catch (error) {
        result = { ok: false, state: 'unknown', error: 'worker-error', detail: String(error && error.message ? error.message : error).slice(0, 200) };
      }

      lastCliState = {
        ...lastCliState,
        busy: false,
        state: result.state || 'unknown',
        currentVersion: result.version || result.currentVersion || (lastDetection && lastDetection.version) || null,
        latestVersion: result.latestVersion || result.version || null,
        detail: result.detail || null,
        error: result.ok ? null : (result.error || 'failed'),
        installUrl: result.installUrl || null,
        installCommand: result.installCommand || null,
        checkedAt: Date.now(),
      };
      broadcastCliState(reqId);

      if (isUpdate && result && result.ok && (result.state === 'installed' || result.state === 'current')) {
        await runDetect(true);
        await refreshModels('force');
        broadcastSnapshot();
      }
      return lastCliState;
    })().finally(function () {
      inflightCliMaintenance = null;
    });
    return inflightCliMaintenance;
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
        return;
      }

      if (data.type === 'engine-mode-request' && typeof data.engineMode === 'string') {
        channel.postMessage({ type: 'engine-mode-ack', reqId: data.reqId });
        if (!rememberRequest(data.reqId)) return;
        handleEngineModeRequest(data.engineMode).then(function (outcome) {
          channel.postMessage({
            type: 'engine-mode-result',
            reqId: data.reqId,
            result: outcome.result,
            snapshot: outcome.snapshot,
          });
          broadcastSnapshot();
        });
        return;
      }

      if (data.type === 'pro-auth-request') {
        channel.postMessage({ type: 'pro-auth-ack', reqId: data.reqId });
        if (!rememberRequest(data.reqId)) return;
        handleProAuthRequest(data.identityProvider, data.region).then(function (outcome) {
          channel.postMessage({
            type: 'pro-auth-result',
            reqId: data.reqId,
            result: outcome.result,
            snapshot: outcome.snapshot,
          });
          broadcastSnapshot();
        });
        return;
      }

      if (data.type === 'cli-maintenance-request' && (data.action === 'check' || data.action === 'update')) {
        channel.postMessage({ type: 'cli-maintenance-ack', reqId: data.reqId });
        if (!rememberRequest(data.reqId)) return;
        handleCliMaintenance(data.action, data.reqId);
        return;
      }

      if (data.type === 'diagnostics-request') {
        channel.postMessage({ type: 'diagnostics-ack', reqId: data.reqId });
        if (!rememberRequest(data.reqId)) return;
        handleDiagnosticsRequest().then(function (report) {
          channel.postMessage({
            type: 'diagnostics-result',
            reqId: data.reqId,
            report: report,
          });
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

      if (message.type === 'event' && message.name === 'node-notification') {
        if (message.method === 'account-ready') {
          stateLoaded
            .then(function () { return runDetect(true); })
            .then(function () { return refreshModels('force'); })
            .then(function () { broadcastSnapshot(); });
          return;
        }
        if (message.method === 'cli-progress' && message.params && Array.isArray(message.params.events)) {
          var logs = Array.isArray(lastCliState.logs) ? lastCliState.logs.slice() : [];
          var lastStage = lastCliState.stage || null;
          var lastDetail = lastCliState.detail || null;
          for (var i = 0; i < message.params.events.length; i++) {
            var ev = message.params.events[i];
            if (!ev) continue;
            if (ev.kind === 'step' && ev.message) {
              lastStage = ev.stage || lastStage;
              lastDetail = ev.message;
              logs.push(ev.message);
            } else if (ev.kind === 'log' && ev.line) {
              logs.push(ev.line);
            }
          }
          if (logs.length > MAX_CLI_LOGS) {
            logs = logs.slice(logs.length - MAX_CLI_LOGS);
          }
          lastCliState = { ...lastCliState, stage: lastStage, detail: lastDetail, logs: logs };
          broadcastCliState();
          return;
        }
      }

      if (message.type === 'host-context-changed' && message.context) {
        var nextLocale = pickLocale(message.context);
        if (channel) channel.postMessage({ type: 'locale-changed', locale: nextLocale });
        if (nextLocale === locale) return;
        locale = nextLocale;
        if (lastDetection) {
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
