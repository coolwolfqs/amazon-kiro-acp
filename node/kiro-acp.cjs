'use strict';

/**
 * ACP harness entry for Cindy (`harnesses[].entry`).
 *
 * Cindy loads this file via `createRequire(entryPath)(entryPath)` inside its
 * Electron UtilityProcess (`nodeRuntimeWorkerProcess.ts`), so `require.main`
 * is NOT this module. Therefore this entry starts unconditionally at top level.
 * Pure protocol helpers live in `./bridge.cjs` for unit testing.
 */

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const readline = require('node:readline');
const {
  cleanupStaleTempDirs,
  clearUsageCache,
  killTree,
  parseListModelsJson,
  readEngineMode,
  readModelCatalogCache,
  resolveKiroChoice,
  runKiroCommand,
  spawnKiro,
  touchActiveTimestamp,
  writeModelCatalogCache,
} = require('./resolve-kiro.cjs');
const {
  ACCOUNT_DIR_EXIT_CODE,
  bindHostToolsStorageToSandbox,
  buildAccountEnv,
  buildGuestHomeSandbox,
  getAccountCacheDir,
  hasStoredSessionInDir,
  isIsolationUnverified,
  safeRemoveSandboxDir,
  validateAccountDir,
} = require('./kiro-account.cjs');
const { REMOTE_AGENT_NAME, createBridgeState } = require('./bridge.cjs');
const { createMcpProxy } = require('./mcp-proxy.cjs');

const STDIN_END_GRACE_MS = 5000;
const SIGNAL_GRACE_MS = 1500;
const FLUSH_TIMEOUT_MS = 2000;
const NOT_FOUND_EXIT_CODE = 127;
const UNSUPPORTED_MODE_EXIT_CODE = 78;
const LOCAL_V3_ARGS = Object.freeze(['acp', '--agent-engine', 'v3']);
const LOCAL_V2_ARGS = Object.freeze(['acp', '--agent-engine', 'v2']);
const REMOTE_ARGS = Object.freeze(['acp', '--agent-engine', 'v3', '--workspace-trust=trusted']);

const argv = Array.isArray(process.argv) ? process.argv : [];
const isGuestWorkspace = argv.includes('--cindy-guest-workspace');
const isHostToolsOnly = argv.includes('--cindy-host-tools-only');
const isRemoteWorkspace = argv.includes('--cindy-remote-workspace') || isGuestWorkspace;

function parseAccountDirArg(args) {
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--cindy-account-dir') {
      return { specified: true, value: args[i + 1] || '' };
    }
    if (typeof args[i] === 'string' && args[i].startsWith('--cindy-account-dir=')) {
      return { specified: true, value: args[i].slice('--cindy-account-dir='.length) };
    }
  }
  return { specified: false, value: null };
}

const accountDirArg = parseAccountDirArg(argv);

function exitAfterStderr(line, code) {
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    process.exit(code);
  };
  try {
    process.stderr.write(`${line}\n`, finish);
  } catch {
    finish();
  }
  const timer = setTimeout(finish, 1000);
  if (timer.unref) timer.unref();
}

function exitCodeFor(code, signal) {
  if (typeof code === 'number') return code;
  if (signal && os.constants.signals && os.constants.signals[signal]) {
    return 128 + os.constants.signals[signal];
  }
  return 1;
}

function createRemoteWorkspaceSandbox({ guestWorkspace = false, hostToolsOnly = false, accountDir = null } = {}) {
  const prefix = hostToolsOnly
    ? 'cindy-kiro-hosttools-'
    : (guestWorkspace ? 'cindy-kiro-guest-' : 'cindy-kiro-remote-');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  let activeAgentsDir = path.join(dir, '.kiro', 'agents');
  fs.mkdirSync(activeAgentsDir, { recursive: true, mode: 0o700 });

  let guestHomeSandbox = null;
  if (guestWorkspace || hostToolsOnly) {
    guestHomeSandbox = buildGuestHomeSandbox(dir, accountDir);
  }
  let boundStorageDir = null;

  const basePrompt = hostToolsOnly
    ? 'You are operating in a Cindy host-tools-only app session. All actions MUST be performed solely through the single attached Cindy HTTP MCP server. Built-in file, shell, web, and personal tools are disabled.'
    : (guestWorkspace
        ? 'You are operating in an isolated Cindy guest workspace. All project files and commands belong to the guest session and MUST be accessed solely through the Cindy MCP tools attached to this session. Do not attempt to access local files, web tools, or personal configurations.'
        : 'You are operating on a Cindy remote workspace. All project files and shell commands exist on the remote computer and MUST be accessed solely through the Cindy MCP tools attached to this session.');

  const writeAgentConfig = (mcpServerNames, systemPromptText) => {
    const tools = Array.isArray(mcpServerNames)
      ? mcpServerNames
          .filter((name) => typeof name === 'string' && name.trim().length > 0)
          .map((name) => `@${name.trim()}`)
      : [];
    const prompt = systemPromptText
      ? `${basePrompt}\n\n${systemPromptText}`
      : basePrompt;
    const agentConfig = {
      name: REMOTE_AGENT_NAME,
      description: hostToolsOnly
        ? 'Isolated Cindy host-tools-only app agent (single HTTP MCP server only, built-in & user tools disabled)'
        : (guestWorkspace
            ? 'Isolated Cindy guest workspace agent (session MCP tools only, local built-in tools & personal data disabled)'
            : 'Isolated Cindy remote workspace agent (remote MCP tools only, local built-in tools disabled)'),
      prompt,
      tools,
      mcpServers: {},
      includeMcpJson: false,
    };
    fs.mkdirSync(activeAgentsDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(
      path.join(activeAgentsDir, `${REMOTE_AGENT_NAME}.json`),
      JSON.stringify(agentConfig, null, 2) + '\n',
      { mode: 0o600 },
    );
  };

  const bindStorageDirectory = (rawStorageDir) => {
    if (!hostToolsOnly || !guestHomeSandbox) {
      return { ok: false, error: 'Storage directory binding is only supported in host-tools-only mode.' };
    }
    const res = bindHostToolsStorageToSandbox(
      guestHomeSandbox.guestHome,
      rawStorageDir,
      guestHomeSandbox.linkedPaths,
    );
    if (!res.ok) return res;
    boundStorageDir = res.resolvedStorageDir;
    activeAgentsDir = res.agentsDir;
    return res;
  };

  const hasStoredSession = (sessionId) => {
    if (!boundStorageDir) return false;
    return hasStoredSessionInDir(boundStorageDir, sessionId);
  };

  // Seed empty tools before first session/new so even initial discovery sees the agent.
  writeAgentConfig([], null);

  const cleanup = () => {
    safeRemoveSandboxDir(dir, guestHomeSandbox ? guestHomeSandbox.detachLinks : null);
  };

  return {
    dir,
    env: guestHomeSandbox ? guestHomeSandbox.env : null,
    writeAgentConfig,
    bindStorageDirectory: hostToolsOnly ? bindStorageDirectory : undefined,
    hasStoredSession: hostToolsOnly ? hasStoredSession : undefined,
    cleanup,
  };
}

function getLocalSpawnArgs() {
  const mode = readEngineMode();
  if (mode === 'v2') return LOCAL_V2_ARGS;
  return LOCAL_V3_ARGS;
}

function run(cliPath, verifiedAccountDir) {
  let accountEnv = null;
  let accountCacheDir = null;
  if (verifiedAccountDir) {
    if (isIsolationUnverified(verifiedAccountDir)) {
      exitAfterStderr(
        `[kiro-acp] Isolated account directory is unverified: ${verifiedAccountDir}. Sign in again from Model Providers.`,
        ACCOUNT_DIR_EXIT_CODE,
      );
      return;
    }
    try {
      accountEnv = buildAccountEnv(verifiedAccountDir);
      accountCacheDir = getAccountCacheDir(verifiedAccountDir);
    } catch (error) {
      exitAfterStderr(
        `[kiro-acp] Could not prepare isolated account environment: ${error && error.message ? error.message : String(error)}`,
        ACCOUNT_DIR_EXIT_CODE,
      );
      return;
    }
  }

  let remoteSandbox = null;
  let localIsolatedCwd = null;
  const cleanupLocalCwd = () => {
    if (!localIsolatedCwd) return;
    const dirToClean = localIsolatedCwd;
    localIsolatedCwd = null;
    try { fs.rmSync(dirToClean, { recursive: true, force: true }); } catch { /* ignore */ }
  };
  if (isRemoteWorkspace) {
    try {
      remoteSandbox = createRemoteWorkspaceSandbox({
        guestWorkspace: isGuestWorkspace,
        hostToolsOnly: isHostToolsOnly,
        accountDir: verifiedAccountDir,
      });
    } catch (error) {
      exitAfterStderr(
        `[kiro-acp] Could not prepare isolated remote workspace directory: ${error && error.message ? error.message : String(error)}`,
        UNSUPPORTED_MODE_EXIT_CODE,
      );
      return;
    }
  } else {
    try {
      localIsolatedCwd = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-kiro-cwd-'));
    } catch {
      localIsolatedCwd = null;
    }
  }

  // Guest/host-tools-only workspace env overrides HOME/XDG to the empty sandbox home (with only auth store linked).
  const childExtraEnv = remoteSandbox && remoteSandbox.env
    ? remoteSandbox.env
    : accountEnv;

  let child;
  try {
    child = spawnKiro(
      cliPath,
      isRemoteWorkspace ? REMOTE_ARGS : getLocalSpawnArgs(),
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        cwd: remoteSandbox ? remoteSandbox.dir : (localIsolatedCwd || undefined),
        env: childExtraEnv,
      },
    );
  } catch (error) {
    if (remoteSandbox) remoteSandbox.cleanup();
    cleanupLocalCwd();
    exitAfterStderr(
      `[kiro-acp] Could not start kiro-cli at ${cliPath}: ${error && error.message ? error.message : String(error)}`,
      NOT_FOUND_EXIT_CODE,
    );
    return;
  }

  let childExited = false;
  let stdoutClosed = false;
  let finished = false;
  let exitCode = null;
  let forceTimer = null;
  let flushTimer = null;

  const finalize = () => {
    if (finished) return;
    finished = true;
    clearTimeout(forceTimer);
    clearTimeout(flushTimer);
    if (remoteSandbox) remoteSandbox.cleanup();
    cleanupLocalCwd();
    const code = exitCode === null ? 0 : exitCode;
    if (process.stdout.writableNeedDrain) {
      process.stdout.once('drain', () => process.exit(code));
      const t = setTimeout(() => process.exit(code), 500);
      if (t.unref) t.unref();
      return;
    }
    process.exit(code);
  };

  const maybeFinalize = () => {
    if (finished) return;
    if (childExited && stdoutClosed) {
      finalize();
    } else if (childExited && !flushTimer) {
      flushTimer = setTimeout(finalize, FLUSH_TIMEOUT_MS);
      if (flushTimer.unref) flushTimer.unref();
    }
  };

  const terminateChild = () => {
    if (!childExited) {
      killTree(child, 'SIGKILL');
    }
    maybeFinalize();
  };

  const stop = (signal, explicitCode) => {
    if (typeof explicitCode === 'number') {
      exitCode = explicitCode;
    } else if (exitCode === null) {
      exitCode = exitCodeFor(null, signal || 'SIGTERM');
    }
    if (childExited) {
      maybeFinalize();
      return;
    }
    try { child.stdin.end(); } catch { /* ignore */ }
    killTree(child, signal || 'SIGTERM');
    if (!forceTimer) {
      forceTimer = setTimeout(terminateChild, SIGNAL_GRACE_MS);
      if (forceTimer.unref) forceTimer.unref();
    }
  };

  // Tool-name collision proxy (see mcp-proxy.cjs). Disable with KIRO_ACP_MCP_ALIAS=0.
  const mcpProxy = process.env.KIRO_ACP_MCP_ALIAS === '0' ? null : createMcpProxy({
    log: (line) => { try { process.stderr.write(`${line}\n`); } catch { /* ignore */ } },
  });
  const mcpProxyReady = mcpProxy ? mcpProxy.start().catch((e) => {
    process.stderr.write(`[kiro-acp] mcp proxy disabled: ${e && e.message ? e.message : e}\n`);
    return 'failed';
  }) : Promise.resolve('off');
  process.on('exit', () => { if (mcpProxy) mcpProxy.close(); });

  const restoreAliasTitles = (msg) => {
    if (!mcpProxy || !msg || typeof msg !== 'object') return msg;
    const fix = (obj) => {
      if (obj && typeof obj === 'object' && typeof obj.title === 'string') obj.title = mcpProxy.restoreTitle(obj.title);
    };
    if (msg.method === 'session/update' && msg.params) fix(msg.params.update);
    if (msg.method === 'session/request_permission' && msg.params) fix(msg.params.toolCall);
    return msg;
  };

  let stdoutBackpressured = false;
  const writeToCindy = (outgoing) => {
    try {
      const ok = process.stdout.write(JSON.stringify(restoreAliasTitles(outgoing)) + '\n');
      if (!ok && !stdoutBackpressured && child && child.stdout && !child.stdout.destroyed) {
        stdoutBackpressured = true;
        child.stdout.pause();
        process.stdout.once('drain', () => {
          stdoutBackpressured = false;
          try { if (!child.stdout.destroyed) child.stdout.resume(); } catch { /* ignore */ }
        });
      }
    } catch {
      stop('SIGTERM');
    }
  };

  const writeToAgent = (msg) => {
    try {
      child.stdin.write(JSON.stringify(msg) + '\n');
    } catch {
      // Child stdin already closed; exit handler manages teardown.
    }
  };

  const cachedCatalog = readModelCatalogCache();
  const initialContextWindows = cachedCatalog && cachedCatalog.contextWindows && typeof cachedCatalog.contextWindows === 'object'
    ? cachedCatalog.contextWindows
    : null;
  const fallbackModels = initialContextWindows ? Object.keys(initialContextWindows) : null;
  const defaultModelId = cachedCatalog && typeof cachedCatalog.defaultModel === 'string' ? cachedCatalog.defaultModel : null;

  const rawConfigWait = Number.parseInt(process.env.KIRO_ACP_CONFIG_WAIT_MS || '', 10);
  const asyncConfigWaitMs = Number.isFinite(rawConfigWait) && rawConfigWait >= 0 ? rawConfigWait : undefined;

  const bridge = createBridgeState(writeToCindy, {
    asyncConfigWaitMs,
    contextWindows: initialContextWindows,
    fallbackModels,
    defaultModelId,
    remoteWorkspace: remoteSandbox
      ? {
          dir: remoteSandbox.dir,
          writeAgentConfig: remoteSandbox.writeAgentConfig,
          bindStorageDirectory: remoteSandbox.bindStorageDirectory,
          hasStoredSession: remoteSandbox.hasStoredSession,
        }
      : null,
    guestWorkspace: isGuestWorkspace,
    hostToolsOnly: isHostToolsOnly,
    restoreTitle: mcpProxy ? (title) => mcpProxy.restoreTitle(title) : null,
    onBuiltinToolsDiscovered: mcpProxy ? (names) => mcpProxy.updateBuiltinTools(names) : null,
    onSessionClose: mcpProxy ? (sid) => mcpProxy.releaseSession(sid) : null,
    onAuthRequired: () => {
      clearUsageCache(accountCacheDir || undefined);
    },
    onRemoteViolation: () => {
      stop('SIGTERM', UNSUPPORTED_MODE_EXIT_CODE);
    },
    sendToAgent: writeToAgent,
    logStderr: (line) => {
      try { process.stderr.write(`${line}\n`); } catch { /* ignore */ }
    },
  });

  // Mark session activity asynchronously so worker.cjs uses the 5-minute active TTL.
  touchActiveTimestamp(Date.now(), accountCacheDir || undefined);

  // Sweep orphaned temp directories older than 24h asynchronously after startup.
  setImmediate(() => {
    cleanupStaleTempDirs(['cindy-kiro-remote-', 'cindy-kiro-guest-', 'cindy-kiro-hosttools-', 'cindy-kiro-cwd-']);
  });

  // Refresh per-model context windows asynchronously in the background if stale (> 30m).
  const catalogAgeMs = cachedCatalog && typeof cachedCatalog.updatedAt === 'number'
    ? Date.now() - cachedCatalog.updatedAt
    : Infinity;
  if (catalogAgeMs > 30 * 60 * 1000) {
    runKiroCommand(cliPath, ['chat', '--list-models', '-f', 'json'], 10000, {
      cwd: os.tmpdir(),
      env: childExtraEnv,
    })
      .then((res) => {
        if (!res.ok) return;
        const parsed = parseListModelsJson(res.stdout);
        if (Object.keys(parsed.contextWindows).length > 0) {
          bridge.setContextWindows(parsed.contextWindows);
          writeModelCatalogCache({
            updatedAt: Date.now(),
            defaultModel: parsed.defaultModel,
            contextWindows: parsed.contextWindows,
          });
        }
      })
      .catch(() => { /* ignore background refresh errors */ });
  }

  child.stderr.pipe(process.stderr, { end: false });

  const childRl = readline.createInterface({ input: child.stdout, crlfDelay: Infinity });
  childRl.on('line', (line) => {
    if (!line.trim()) return;
    let parsed;
    try {
      parsed = JSON.parse(line);
    } catch {
      process.stderr.write(`[kiro-acp] non-JSON stdout from kiro-cli: ${line.slice(0, 300)}\n`);
      return;
    }
    const { toClient, toAgent } = bridge.handleAgentMessage(parsed);
    for (const outgoing of toClient) {
      writeToCindy(outgoing);
    }
    for (const followUp of toAgent) {
      writeToAgent(followUp);
    }
  });
  childRl.on('close', () => {
    for (const pendingOut of bridge.flushAll()) {
      writeToCindy(pendingOut);
    }
    stdoutClosed = true;
    maybeFinalize();
  });

  const stdinRl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  // Session-open and normal lines preserve order, while `session/cancel` bypasses
  // MCP warmup wait so user cancellations are never delayed.
  let stdinChain = Promise.resolve();
  stdinRl.on('line', (line) => {
    if (line.includes('"session/cancel"')) {
      try {
        const quick = JSON.parse(line);
        if (quick && quick.method === 'session/cancel') {
          const { forward } = bridge.handleClientMessage(quick);
          if (forward !== null) {
            try { child.stdin.write((forward !== quick ? JSON.stringify(forward) : line) + '\n'); } catch { /* ignore */ }
          }
          return;
        }
      } catch {
        // Fall through to ordered handler.
      }
    }
    stdinChain = stdinChain.then(() => handleStdinLine(line)).catch((e) => {
      process.stderr.write(`[kiro-acp] stdin handling error: ${e && e.message ? e.message : e}\n`);
    });
  });
  const SESSION_OPEN = new Set(['session/new', 'session/load', 'session/resume']);
  async function handleStdinLine(line) {
    if (!line.trim()) return;
    let outgoingLine = line;
    try {
      const parsed = JSON.parse(line);
      let mcpModified = false;
      if (mcpProxy && parsed && SESSION_OPEN.has(parsed.method) && parsed.params && Array.isArray(parsed.params.mcpServers)) {
        if ((await mcpProxyReady) !== 'failed') {
          try {
            const before = parsed.params.mcpServers;
            const sessionKey = typeof parsed.params.sessionId === 'string' && parsed.params.sessionId.trim()
              ? parsed.params.sessionId.trim()
              : undefined;
            parsed.params.mcpServers = await mcpProxy.register(before, { warmup: isRemoteWorkspace, sessionKey });
            mcpModified = parsed.params.mcpServers !== before;
          } catch (e) {
            process.stderr.write(`[kiro-acp] mcp alias discovery failed, using servers as-is: ${e && e.message ? e.message : e}\n`);
          }
        }
      }
      if (parsed && parsed.method === 'session/prompt') {
        touchActiveTimestamp(Date.now(), accountCacheDir || undefined);
      }
      const { forward } = bridge.handleClientMessage(parsed);
      if (forward === null) return;
      outgoingLine = (forward !== parsed || mcpModified) ? JSON.stringify(forward) : line;
    } catch {
      // Forward raw line if not JSON.
    }
    try {
      child.stdin.write(outgoingLine + '\n');
    } catch {
      // Child stdin already closed; exit handler manages teardown.
    }
  }
  stdinRl.on('close', () => {
    stdinChain.finally(() => { try { child.stdin.end(); } catch { /* ignore */ } });
    if (!childExited && !forceTimer) {
      forceTimer = setTimeout(terminateChild, STDIN_END_GRACE_MS);
      if (forceTimer.unref) forceTimer.unref();
    }
  });

  child.stdin.on('error', () => {
    // EPIPE after child exited; exit handler manages teardown.
  });

  child.on('error', (error) => {
    childExited = true;
    stdoutClosed = true;
    exitCode = NOT_FOUND_EXIT_CODE;
    if (remoteSandbox) remoteSandbox.cleanup();
    cleanupLocalCwd();
    exitAfterStderr(
      `[kiro-acp] Failed to run kiro-cli: ${error && error.message ? error.message : String(error)}`,
      NOT_FOUND_EXIT_CODE,
    );
  });

  child.on('exit', (code, signal) => {
    childExited = true;
    if (exitCode === null) {
      exitCode = exitCodeFor(code, signal);
    }
    maybeFinalize();
  });

  process.stdout.on('error', () => stop('SIGTERM'));

  const signals = ['SIGTERM', 'SIGINT', 'SIGHUP'];
  if (process.platform === 'win32') signals.push('SIGBREAK');
  for (const sig of signals) {
    process.on(sig, () => stop(sig));
  }
  process.on('disconnect', () => {
    // Keep stdio relay alive; Electron UtilityProcess IPC disconnect does not end ACP.
  });
  process.on('uncaughtException', (error) => {
    try {
      process.stderr.write(`[kiro-acp] internal error: ${error && error.message ? error.message : String(error)}\n`);
    } catch {
      // ignore
    }
    stop('SIGTERM');
  });
  process.on('exit', () => {
    if (!childExited) killTree(child, 'SIGKILL');
    if (remoteSandbox) remoteSandbox.cleanup();
    cleanupLocalCwd();
  });
}

if (isHostToolsOnly && !isRemoteWorkspace) {
  exitAfterStderr(
    '[kiro-acp] Host-tools-only isolation requires --cindy-remote-workspace. kiro-cli was not started.',
    UNSUPPORTED_MODE_EXIT_CODE,
  );
} else {
  let verifiedAccountDir = null;
  if (accountDirArg.specified) {
    const check = validateAccountDir(accountDirArg.value, { mustExist: true });
    if (!check.ok) {
      exitAfterStderr(
        `[kiro-acp] Invalid --cindy-account-dir: ${check.error}`,
        ACCOUNT_DIR_EXIT_CODE,
      );
      return;
    }
    verifiedAccountDir = check.dir;
  }

  const choice = resolveKiroChoice();
  if (choice.path) {
    run(choice.path, verifiedAccountDir);
  } else if (choice.source === 'chosen') {
    exitAfterStderr(
      `[kiro-acp] The kiro-cli path configured in plugin settings is no longer available: ${choice.chosen}. Update it in the Amazon Kiro plugin settings or switch back to automatic detection.`,
      NOT_FOUND_EXIT_CODE,
    );
  } else {
    exitAfterStderr(
      '[kiro-acp] kiro-cli was not found on this computer. Install Kiro CLI from https://kiro.dev/cli/ and run "kiro-cli login", then start the task again.',
      NOT_FOUND_EXIT_CODE,
    );
  }
}
