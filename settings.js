(function () {
  'use strict';

  var CHANNEL_NAME = 'amazon-kiro-acp';
  var HARNESS_ID = 'kiro';
  var channel = typeof BroadcastChannel === 'function' ? new BroadcastChannel(CHANNEL_NAME) : null;

  var hostLocale = 'en';
  var localeOverride = null; // In-memory view preview only (never persisted; defaults to host language).
  var locale = 'en';
  var latestSnapshot = null;
  var latestUsage = null;
  var latestUsageError = null;
  var busyDetect = false;
  var busyPath = false;
  var busyUsage = false;
  var activeDetectReqId = null;
  var activePathReqId = null;
  var activeUsageReqId = null;
  var detectRetryTimer = null;
  var detectTimeoutTimer = null;
  var pathRetryTimer = null;
  var pathTimeoutTimer = null;
  var usageRetryTimer = null;
  var usageTimeoutTimer = null;

  var STRINGS = {
    'en': {
      langHint: 'Follows Cindy language (temporary view switch)',
      langAuto: 'Auto',
      statusTitle: 'Kiro CLI Status',
      checking: 'Checking…',
      ready: 'Ready',
      notLoggedIn: 'Not signed in',
      unavailable: 'Not found',
      versionLabel: 'Version',
      pathLabel: 'Executable',
      accountLabel: 'Account',
      modelsLabel: 'Models',
      recheck: 'Check again',
      checkingBtn: 'Checking…',
      openProviders: 'Open Model Providers',
      providerHint: 'Manage Amazon Kiro models, quota, and default selection under Settings → Model Providers → Amazon Kiro.',
      usageTitle: 'Credits & Quota',
      usageRefresh: 'Refresh quota',
      usageRefreshing: 'Refreshing…',
      usageSignInHint: 'Sign in with kiro-cli to view credit balance.',
      usageLoading: 'Reading credit quota…',
      usageUnavailable: 'Quota data is currently unavailable.',
      usagePlanCredits: 'Plan credits',
      usageRemaining: '{pct}% left',
      usageCreditsSummary: '{remaining} / {total} credits left (used {used})',
      usageResetsOn: 'Resets on {date}',
      usageExpiresIn: 'Expires in {days}d',
      usageUpdatedAt: 'Updated {time}',
      customPathTitle: 'Custom kiro-cli Path (Optional)',
      customPathDesc: 'Leave blank for automatic detection (PATH and ~/.local/bin). Specify an absolute path if kiro-cli is installed elsewhere.',
      savePath: 'Save path',
      savingPath: 'Validating…',
      autoDetect: 'Auto-detect',
      guideTitle: 'Configuration & Features',
      guide1: 'Sign-in: install kiro-cli and run "kiro-cli login" in your terminal, then click "Check again" above. Credentials stay solely inside kiro-cli.',
      guide2: 'Quota sync: queries Kiro credit balance locally without consuming credits, with 5-min active / 60-min idle caching (also visible in Model Providers & status bar).',
      guide3: 'Context ring & /compact: maps Kiro v3 live context usage and per-model context windows (164K–1M) to Cindy, supporting one-click /compact.',
      guide4: 'Remote calls: you can enable "Allow remote calls" above for your other computers on the same Cindy account — remote tasks automatically run in an empty temp folder with Kiro built-in local tools disabled.',
      setupLink: 'Kiro CLI documentation ↗',
      accountSignedOut: 'Not signed in (run "kiro-cli login" in terminal)',
      modelsCount: '{count} available',
      modelsEmpty: 'Not loaded yet (click "Check again" after signing in)',
      pathSaved: 'Path verified and saved.',
      pathCleared: 'Switched back to automatic detection.',
      pathInvalid: 'Validation failed: {detail}',
      pathEmpty: 'Please enter the full path to kiro-cli.',
      timeoutErr: 'Timed out waiting for plugin worker. Please try again.',
      notInstalledDetail: 'kiro-cli was not found on this computer.',
      chosenMissingDetail: 'Saved path no longer exists: {path}',
      sourceChosen: ' (custom)',
    },
    'zh-CN': {
      langHint: '默认跟随 Cindy 语言（可临时切换预览）',
      langAuto: '自动',
      statusTitle: 'Kiro 命令行状态',
      checking: '检测中…',
      ready: '已就绪',
      notLoggedIn: '未登录',
      unavailable: '未检测到',
      versionLabel: '版本',
      pathLabel: '程序路径',
      accountLabel: '登录账号',
      modelsLabel: '可用模型',
      recheck: '重新检测',
      checkingBtn: '检测中…',
      openProviders: '前往模型供应商',
      providerHint: '可在「设置 → 模型供应商 → Amazon Kiro」中管理模型开关、账号余量与默认选择。',
      usageTitle: '账号余量',
      usageRefresh: '刷新余量',
      usageRefreshing: '查询中…',
      usageSignInHint: '请先在终端完成 kiro-cli 登录以查看信用点余量。',
      usageLoading: '正在读取信用点余量…',
      usageUnavailable: '暂未读取到余量数据，可点击「刷新余量」重试。',
      usagePlanCredits: '套餐信用点',
      usageRemaining: '剩余 {pct}%',
      usageCreditsSummary: '剩余 {remaining} / {total} 信用点（已用 {used}）',
      usageResetsOn: '重置日期：{date}',
      usageExpiresIn: '{days} 天后过期',
      usageUpdatedAt: '更新于 {time}',
      customPathTitle: '自定义 kiro-cli 路径（可选）',
      customPathDesc: '留空将自动从系统环境变量和 ~/.local/bin 等常见目录查找；如安装在其他位置，可填写绝对路径。',
      savePath: '校验并保存',
      savingPath: '校验中…',
      autoDetect: '恢复自动检测',
      guideTitle: '配置与功能说明',
      guide1: '登录方式：安装 kiro-cli 后在终端执行 "kiro-cli login"，再点击上方「重新检测」即可；登录凭证仅由 kiro-cli 自行保管。',
      guide2: '余量查询：通过本地指令零消耗读取套餐与赠金信用点，内置活跃 5 分钟 / 空闲 60 分钟缓存，同步显示在模型选择器与状态栏。',
      guide3: '上下文与压缩：自动同步各模型真实上下文窗口（164K–1M）与每轮实时占用环，并支持对话页一键 /compact 压缩上下文。',
      guide4: '允许被远程调用：打开上方宿主提供的「允许被远程调用」开关后，同账号其他电脑可免装调用本机 Kiro；远程任务会在空临时目录启动并彻底禁用 Kiro 自带读写/终端工具。',
      setupLink: '查看 Kiro CLI 官方文档 ↗',
      accountSignedOut: '未登录（请在终端运行 kiro-cli login）',
      modelsCount: '已发现 {count} 个模型',
      modelsEmpty: '尚未拉取到模型列表（请确认已登录后点「重新检测」）',
      pathSaved: '路径已通过校验并保存。',
      pathCleared: '已恢复自动检测。',
      pathInvalid: '路径校验失败：{detail}',
      pathEmpty: '请输入 kiro-cli 的完整可执行文件路径。',
      timeoutErr: '等待插件后台响应超时，请稍后重试。',
      notInstalledDetail: '本机未找到 kiro-cli 可执行文件。',
      chosenMissingDetail: '已保存的路径不可用：{path}',
      sourceChosen: '（自定义）',
    },
  };

  function t(key, vars) {
    var table = STRINGS[locale] || STRINGS.en;
    var text = table[key] || STRINGS.en[key] || key;
    if (vars) {
      Object.keys(vars).forEach(function (k) {
        text = text.replace('{' + k + '}', String(vars[k] == null ? '' : vars[k]));
      });
    }
    return text;
  }

  function $(id) {
    return document.getElementById(id);
  }

  function pickLocale(rawContext) {
    var ctx = rawContext && typeof rawContext === 'object' && rawContext.context && typeof rawContext.context === 'object'
      ? rawContext.context
      : rawContext;
    var raw = String((ctx && (ctx.uiLocale || ctx.locale || ctx.language)) || '').trim();
    return /^zh\b/i.test(raw) ? 'zh-CN' : 'en';
  }

  function syncEffectiveLocale() {
    locale = localeOverride || hostLocale;
    $('btn-lang-auto').className = 'lang-btn' + (localeOverride === null ? ' active' : '');
    $('btn-lang-zh').className = 'lang-btn' + (localeOverride === 'zh-CN' ? ' active' : '');
    $('btn-lang-en').className = 'lang-btn' + (localeOverride === 'en' ? ' active' : '');
    applyStaticCopy();
  }

  function makeReqId() {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID();
    }
    return String(Date.now()) + '-' + Math.random().toString(16).slice(2);
  }

  function formatNum(value) {
    if (typeof value !== 'number' || !isFinite(value)) return '0';
    if (Math.abs(value - Math.round(value)) < 0.05) return String(Math.round(value));
    return value.toFixed(1).replace(/\.0$/, '');
  }

  function formatTime(ms) {
    if (typeof ms !== 'number' || !isFinite(ms) || ms <= 0) return '';
    try {
      return new Date(ms).toLocaleTimeString(locale === 'zh-CN' ? 'zh-CN' : 'en-US', {
        hour: '2-digit',
        minute: '2-digit',
      });
    } catch {
      return '';
    }
  }

  function applyStaticCopy() {
    document.documentElement.lang = locale;
    $('t-lang-hint').textContent = t('langHint');
    $('btn-lang-auto').textContent = t('langAuto');
    $('t-status-title').textContent = t('statusTitle');
    $('t-version-label').textContent = t('versionLabel');
    $('t-path-label').textContent = t('pathLabel');
    $('t-account-label').textContent = t('accountLabel');
    $('t-models-label').textContent = t('modelsLabel');
    $('btn-open-providers').textContent = t('openProviders');
    $('t-provider-hint').textContent = t('providerHint');
    $('t-usage-title').textContent = t('usageTitle');
    $('t-custom-path-title').textContent = t('customPathTitle');
    $('t-custom-path-desc').textContent = t('customPathDesc');
    $('btn-clear-path').textContent = t('autoDetect');
    $('t-guide-title').textContent = t('guideTitle');
    $('t-guide-1').textContent = t('guide1');
    $('t-guide-2').textContent = t('guide2');
    $('t-guide-3').textContent = t('guide3');
    $('t-guide-4').textContent = t('guide4');
    $('t-setup-link').textContent = t('setupLink');
    renderButtons();
    renderSnapshot();
    renderUsage();
  }

  function renderButtons() {
    $('btn-recheck').disabled = busyDetect || !channel;
    $('btn-recheck').textContent = busyDetect ? t('checkingBtn') : t('recheck');
    $('btn-save-path').disabled = busyPath || !channel;
    $('btn-save-path').textContent = busyPath ? t('savingPath') : t('savePath');
    $('btn-clear-path').disabled = busyPath || !channel;
    var signedIn = Boolean(
      latestSnapshot &&
      latestSnapshot.detection &&
      latestSnapshot.detection.available &&
      latestSnapshot.detection.account &&
      latestSnapshot.detection.account.signedIn
    );
    $('btn-refresh-usage').disabled = busyUsage || !channel || !signedIn;
    $('btn-refresh-usage').textContent = busyUsage ? t('usageRefreshing') : t('usageRefresh');
  }

  function setPathFeedback(text, kind) {
    var el = $('path-feedback');
    if (!text) {
      el.hidden = true;
      el.textContent = '';
      el.className = 'feedback';
      return;
    }
    el.hidden = false;
    el.textContent = text;
    el.className = 'feedback ' + (kind || '');
  }

  function buildQuotaRow(title, pct, leftText, rightText) {
    var item = document.createElement('div');
    item.className = 'quota-item';

    var head = document.createElement('div');
    head.className = 'quota-head';
    var nameEl = document.createElement('span');
    nameEl.className = 'quota-name';
    nameEl.textContent = title;
    var pctEl = document.createElement('span');
    pctEl.className = 'quota-pct';
    pctEl.textContent = t('usageRemaining', { pct: formatNum(pct) });
    head.appendChild(nameEl);
    head.appendChild(pctEl);

    var track = document.createElement('div');
    track.className = 'bar-track';
    var fill = document.createElement('div');
    var severity = pct <= 10 ? ' critical' : (pct <= 25 ? ' low' : '');
    fill.className = 'bar-fill' + severity;
    fill.style.width = Math.max(0, Math.min(100, pct)) + '%';
    track.appendChild(fill);

    var sub = document.createElement('div');
    sub.className = 'quota-sub';
    var leftEl = document.createElement('span');
    leftEl.textContent = leftText || '';
    var rightEl = document.createElement('span');
    rightEl.textContent = rightText || '';
    sub.appendChild(leftEl);
    sub.appendChild(rightEl);

    item.appendChild(head);
    item.appendChild(track);
    item.appendChild(sub);
    return item;
  }

  function renderUsage() {
    var listEl = $('usage-list');
    var emptyEl = $('usage-empty');
    var errEl = $('usage-error');
    var planBadge = $('usage-plan-badge');
    var updatedEl = $('usage-updated');

    while (listEl.firstChild) listEl.removeChild(listEl.firstChild);

    var det = latestSnapshot && latestSnapshot.detection;
    var signedIn = Boolean(det && det.available && det.account && det.account.signedIn);

    if (!signedIn) {
      planBadge.hidden = true;
      emptyEl.hidden = false;
      emptyEl.textContent = t('usageSignInHint');
      errEl.hidden = true;
      updatedEl.textContent = '';
      renderButtons();
      return;
    }

    var detail = latestUsage && latestUsage.detail;
    var usage = latestUsage && latestUsage.usage;

    if (detail && detail.plan) {
      planBadge.hidden = false;
      planBadge.textContent = detail.plan;
    } else {
      planBadge.hidden = true;
    }

    var rowsAdded = 0;
    if (detail && detail.planCredits) {
      var pc = detail.planCredits;
      listEl.appendChild(buildQuotaRow(
        t('usagePlanCredits'),
        pc.remainingPercent,
        t('usageCreditsSummary', {
          remaining: formatNum(pc.remaining),
          total: formatNum(pc.total),
          used: formatNum(pc.used),
        }),
        detail.resetsOn ? t('usageResetsOn', { date: detail.resetsOn }) : ''
      ));
      rowsAdded++;
    }
    if (detail && Array.isArray(detail.bonusCredits)) {
      for (var i = 0; i < detail.bonusCredits.length; i++) {
        var b = detail.bonusCredits[i];
        listEl.appendChild(buildQuotaRow(
          b.title || 'Bonus credits',
          b.remainingPercent,
          t('usageCreditsSummary', {
            remaining: formatNum(b.remaining),
            total: formatNum(b.total),
            used: formatNum(b.used),
          }),
          b.expiresInDays ? t('usageExpiresIn', { days: b.expiresInDays }) : ''
        ));
        rowsAdded++;
      }
    }
    if (rowsAdded === 0 && usage && Array.isArray(usage.windows)) {
      for (var j = 0; j < usage.windows.length; j++) {
        var w = usage.windows[j];
        listEl.appendChild(buildQuotaRow(w.label, w.remainingPercent, '', ''));
        rowsAdded++;
      }
    }

    if (rowsAdded > 0) {
      emptyEl.hidden = true;
    } else {
      emptyEl.hidden = false;
      emptyEl.textContent = busyUsage ? t('usageLoading') : t('usageUnavailable');
    }

    if (latestUsageError) {
      errEl.hidden = false;
      errEl.textContent = latestUsageError;
    } else {
      errEl.hidden = true;
      errEl.textContent = '';
    }

    var ts = (detail && detail.updatedAt) || (usage && usage.updatedAt) || 0;
    var formattedTime = formatTime(ts);
    updatedEl.textContent = formattedTime ? t('usageUpdatedAt', { time: formattedTime }) : '';
    renderButtons();
  }

  function renderSnapshot() {
    var badge = $('status-badge');
    var detailEl = $('status-detail');

    if (!latestSnapshot || !latestSnapshot.detection) {
      badge.className = 'badge';
      badge.textContent = t('checking');
      $('v-version').textContent = '—';
      $('v-path').textContent = '—';
      $('v-account').textContent = '—';
      $('v-models').textContent = '—';
      detailEl.hidden = true;
      return;
    }

    var det = latestSnapshot.detection;
    var acct = det.account || {};
    var modelsCount = typeof latestSnapshot.modelsCount === 'number' ? latestSnapshot.modelsCount : 0;

    if (latestSnapshot.usage) {
      latestUsage = latestSnapshot.usage;
      latestUsageError = latestSnapshot.usageError || null;
    }

    if (det.available && acct.signedIn) {
      badge.className = 'badge ok';
      badge.textContent = t('ready');
    } else if (det.available) {
      badge.className = 'badge warn';
      badge.textContent = t('notLoggedIn');
    } else {
      badge.className = 'badge err';
      badge.textContent = t('unavailable');
    }

    $('v-version').textContent = det.version || '—';
    $('v-path').textContent = det.cliPath
      ? det.cliPath + (det.source === 'chosen' ? t('sourceChosen') : '')
      : '—';

    if (det.available) {
      if (acct.signedIn) {
        var parts = [];
        if (acct.email) parts.push(acct.email);
        if (acct.provider) parts.push(acct.provider);
        else if (!acct.email && acct.detail) parts.push(acct.detail);
        if (acct.plan) parts.push(acct.plan);
        $('v-account').textContent = parts.join(' · ') || t('ready');
      } else {
        $('v-account').textContent = t('accountSignedOut');
      }
      $('v-models').textContent = modelsCount > 0
        ? t('modelsCount', { count: modelsCount })
        : t('modelsEmpty');
    } else {
      $('v-account').textContent = '—';
      $('v-models').textContent = '—';
    }

    var detailMsg = '';
    if (!det.available) {
      if (det.reason === 'chosen-path-missing' && det.chosen) {
        detailMsg = t('chosenMissingDetail', { path: det.chosen });
      } else if (det.detail) {
        detailMsg = det.detail;
      } else {
        detailMsg = t('notInstalledDetail');
      }
    } else if (latestSnapshot.modelsError && modelsCount === 0) {
      detailMsg = latestSnapshot.modelsError;
    }

    if (detailMsg) {
      detailEl.hidden = false;
      detailEl.textContent = detailMsg;
    } else {
      detailEl.hidden = true;
      detailEl.textContent = '';
    }

    if (det.chosen && !$('input-path').value) {
      $('input-path').value = det.chosen;
    }

    renderUsage();
  }

  function clearDetectTimers() {
    clearInterval(detectRetryTimer);
    clearTimeout(detectTimeoutTimer);
    detectRetryTimer = null;
    detectTimeoutTimer = null;
  }

  function clearPathTimers() {
    clearInterval(pathRetryTimer);
    clearTimeout(pathTimeoutTimer);
    pathRetryTimer = null;
    pathTimeoutTimer = null;
  }

  function clearUsageTimers() {
    clearInterval(usageRetryTimer);
    clearTimeout(usageTimeoutTimer);
    usageRetryTimer = null;
    usageTimeoutTimer = null;
  }

  function requestDetect(forceModels) {
    if (!channel) return;
    clearDetectTimers();
    busyDetect = true;
    activeDetectReqId = makeReqId();
    renderButtons();

    var payload = {
      type: 'detect-request',
      reqId: activeDetectReqId,
      forceModels: Boolean(forceModels),
      forceUsage: Boolean(forceModels),
    };
    var send = function () {
      fetch('/wake').catch(function () {});
      channel.postMessage(payload);
    };
    send();
    detectRetryTimer = setInterval(send, 600);
    detectTimeoutTimer = setTimeout(function () {
      clearDetectTimers();
      busyDetect = false;
      activeDetectReqId = null;
      renderButtons();
      $('status-detail').hidden = false;
      $('status-detail').textContent = t('timeoutErr');
    }, 20000);
  }

  function requestUsage(force) {
    if (!channel) return;
    clearUsageTimers();
    busyUsage = true;
    activeUsageReqId = makeReqId();
    renderUsage();

    var payload = { type: 'usage-request', reqId: activeUsageReqId, force: Boolean(force) };
    var send = function () {
      fetch('/wake').catch(function () {});
      channel.postMessage(payload);
    };
    send();
    usageRetryTimer = setInterval(send, 600);
    usageTimeoutTimer = setTimeout(function () {
      clearUsageTimers();
      busyUsage = false;
      activeUsageReqId = null;
      latestUsageError = t('timeoutErr');
      renderUsage();
    }, 20000);
  }

  function requestPathChange(op, value) {
    if (!channel) return;
    clearPathTimers();
    busyPath = true;
    activePathReqId = makeReqId();
    setPathFeedback('', '');
    renderButtons();

    var payload = { type: 'path-request', reqId: activePathReqId, op: op };
    if (op === 'set') payload.path = value;

    var send = function () {
      fetch('/wake').catch(function () {});
      channel.postMessage(payload);
    };
    send();
    pathRetryTimer = setInterval(send, 600);
    pathTimeoutTimer = setTimeout(function () {
      clearPathTimers();
      busyPath = false;
      activePathReqId = null;
      renderButtons();
      setPathFeedback(t('timeoutErr'), 'err');
    }, 20000);
  }

  if (channel) {
    channel.addEventListener('message', function (event) {
      var data = event && event.data;
      if (!data || typeof data !== 'object') return;

      if (data.type === 'locale-changed' && data.locale) {
        hostLocale = pickLocale({ uiLocale: data.locale });
        syncEffectiveLocale();
        return;
      }

      if (data.type === 'detect-ack' && data.reqId === activeDetectReqId) {
        clearInterval(detectRetryTimer);
        detectRetryTimer = null;
        return;
      }

      if (data.type === 'detect-result' && data.snapshot) {
        if (data.reqId && data.reqId === activeDetectReqId) {
          clearDetectTimers();
          busyDetect = false;
          activeDetectReqId = null;
          renderButtons();
        }
        latestSnapshot = data.snapshot;
        if (data.snapshot.locale) {
          var nextHost = pickLocale({ uiLocale: data.snapshot.locale });
          if (nextHost !== hostLocale) {
            hostLocale = nextHost;
            syncEffectiveLocale();
            return;
          }
        }
        renderSnapshot();
        return;
      }

      if (data.type === 'usage-ack' && data.reqId === activeUsageReqId) {
        clearInterval(usageRetryTimer);
        usageRetryTimer = null;
        return;
      }

      if (data.type === 'usage-result') {
        if (data.reqId && data.reqId === activeUsageReqId) {
          clearUsageTimers();
          busyUsage = false;
          activeUsageReqId = null;
        }
        if (data.usage !== undefined) latestUsage = data.usage;
        latestUsageError = data.usageError || null;
        renderUsage();
        return;
      }

      if (data.type === 'path-ack' && data.reqId === activePathReqId) {
        clearInterval(pathRetryTimer);
        pathRetryTimer = null;
        return;
      }

      if (data.type === 'path-result' && data.reqId === activePathReqId) {
        clearPathTimers();
        busyPath = false;
        activePathReqId = null;
        renderButtons();
        if (data.snapshot) {
          latestSnapshot = data.snapshot;
          renderSnapshot();
        }
        if (data.result && data.result.ok) {
          if (data.result.cliPath) {
            $('input-path').value = data.result.cliPath;
            setPathFeedback(t('pathSaved'), 'ok');
          } else {
            $('input-path').value = '';
            setPathFeedback(t('pathCleared'), 'ok');
          }
        } else {
          var detail = (data.result && (data.result.detail || data.result.error)) || 'Unknown error';
          setPathFeedback(t('pathInvalid', { detail: detail }), 'err');
        }
      }
    });
  }

  $('btn-lang-auto').addEventListener('click', function () {
    localeOverride = null;
    syncEffectiveLocale();
  });
  $('btn-lang-zh').addEventListener('click', function () {
    localeOverride = 'zh-CN';
    syncEffectiveLocale();
  });
  $('btn-lang-en').addEventListener('click', function () {
    localeOverride = 'en';
    syncEffectiveLocale();
  });

  $('btn-recheck').addEventListener('click', function () {
    requestDetect(true);
  });

  $('btn-refresh-usage').addEventListener('click', function () {
    requestUsage(true);
  });

  $('btn-save-path').addEventListener('click', function () {
    var val = String($('input-path').value || '').trim();
    if (!val) {
      setPathFeedback(t('pathEmpty'), 'err');
      return;
    }
    requestPathChange('set', val);
  });

  $('btn-clear-path').addEventListener('click', function () {
    requestPathChange('clear');
  });

  $('btn-open-providers').addEventListener('click', async function () {
    try {
      var res = await fetch('/harnesses/open-settings', {
        method: 'POST',
        body: JSON.stringify({ id: HARNESS_ID }),
      });
      if (!res.ok) {
        $('t-provider-hint').hidden = false;
      }
    } catch {
      $('t-provider-hint').hidden = false;
    }
  });

  fetch('/harnesses/open-settings', { method: 'GET' })
    .then(function (res) {
      if (res.status === 405) {
        $('btn-open-providers').hidden = false;
      }
    })
    .catch(function () {});

  fetch('/app-context')
    .then(function (res) { return res.ok ? res.json() : null; })
    .then(function (ctx) {
      if (ctx) hostLocale = pickLocale(ctx);
      syncEffectiveLocale();
      requestDetect(false);
    })
    .catch(function () {
      syncEffectiveLocale();
      requestDetect(false);
    });

  document.addEventListener('visibilitychange', function () {
    if (document.visibilityState === 'visible') {
      requestDetect(false);
    }
  });
})();
