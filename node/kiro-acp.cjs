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
  killTree,
  parseListModelsJson,
  readModelCatalogCache,
  resolveKiroChoice,
  runKiroCommand,
  spawnKiro,
  touchActiveTimestamp,
  writeModelCatalogCache,
} = require('./resolve-kiro.cjs');
const { REMOTE_AGENT_NAME, createBridgeState } = require('./bridge.cjs');
const { createMcpProxy } = require('./mcp-proxy.cjs');

const STDIN_END_GRACE_MS = 5000;
const SIGNAL_GRACE_MS = 1500;
const FLUSH_TIMEOUT_MS = 2000;
const NOT_FOUND_EXIT_CODE = 127;
const UNSUPPORTED_MODE_EXIT_CODE = 78;
const LOCAL_ARGS = Object.freeze(['acp']);
const REMOTE_ARGS = Object.freeze(['acp', '--agent-engine', 'v3', '--workspace-trust=trusted']);

const argv = Array.isArray(process.argv) ? process.argv : [];
const isGuestWorkspace = argv.includes('--cindy-guest-workspace');
const isHostToolsOnly = argv.includes('--cindy-host-tools-only');
const isRemoteWorkspace = argv.includes('--cindy-remote-workspace');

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

function createRemoteWorkspaceSandbox() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-kiro-remote-'));
  const agentsDir = path.join(dir, '.kiro', 'agents');
  fs.mkdirSync(agentsDir, { recursive: true });

  const writeAgentConfig = (mcpServerNames) => {
    const tools = Array.isArray(mcpServerNames)
      ? mcpServerNames
          .filter((name) => typeof name === 'string' && name.trim().length > 0)
          .map((name) => `@${name.trim()}`)
      : [];
    const agentConfig = {
      name: REMOTE_AGENT_NAME,
      description: 'Isolated Cindy remote workspace agent (remote MCP tools only, local built-in tools disabled)',
      prompt: 'You are operating on a Cindy remote workspace. All project files and shell commands exist on the remote computer and MUST be accessed solely through the Cindy MCP tools attached to this session.',
      tools,
    };
    fs.writeFileSync(
      path.join(agentsDir, `${REMOTE_AGENT_NAME}.json`),
      JSON.stringify(agentConfig, null, 2) + '\n',
      { mode: 0o600 },
    );
  };

  // Seed empty tools before first session/new so even initial discovery sees the agent.
  writeAgentConfig([]);

  const cleanup = () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors on exit.
    }
  };

  return { dir, writeAgentConfig, cleanup };
}

function run(cliPath) {
  let remoteSandbox = null;
  if (isRemoteWorkspace) {
    try {
      remoteSandbox = createRemoteWorkspaceSandbox();
    } catch (error) {
      exitAfterStderr(
        `[kiro-acp] Could not prepare isolated remote workspace directory: ${error && error.message ? error.message : String(error)}`,
        UNSUPPORTED_MODE_EXIT_CODE,
      );
      return;
    }
  }

  let child;
  try {
    child = spawnKiro(
      cliPath,
      isRemoteWorkspace ? REMOTE_ARGS : LOCAL_ARGS,
      {
        stdio: ['pipe', 'pipe', 'pipe'],
        cwd: remoteSandbox ? remoteSandbox.dir : undefined,
      },
    );
  } catch (error) {
    if (remoteSandbox) remoteSandbox.cleanup();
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

  const writeToCindy = (outgoing) => {
    try {
      const ok = process.stdout.write(JSON.stringify(restoreAliasTitles(outgoing)) + '\n');
      if (!ok && child && child.stdout && !child.stdout.destroyed) {
        child.stdout.pause();
        process.stdout.once('drain', () => {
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

  const rawConfigWait = Number.parseInt(process.env.KIRO_ACP_CONFIG_WAIT_MS || '', 10);
  const asyncConfigWaitMs = Number.isFinite(rawConfigWait) && rawConfigWait >= 0 ? rawConfigWait : undefined;

  const bridge = createBridgeState(writeToCindy, {
    asyncConfigWaitMs,
    contextWindows: initialContextWindows,
    remoteWorkspace: remoteSandbox
      ? { dir: remoteSandbox.dir, writeAgentConfig: remoteSandbox.writeAgentConfig }
      : null,
    onRemoteViolation: () => {
      stop('SIGTERM', UNSUPPORTED_MODE_EXIT_CODE);
    },
    sendToAgent: writeToAgent,
    logStderr: (line) => {
      try { process.stderr.write(`${line}\n`); } catch { /* ignore */ }
    },
  });

  // Mark session activity asynchronously so worker.cjs uses the 5-minute active TTL.
  touchActiveTimestamp();

  // Sweep orphaned temp directories older than 24h asynchronously after startup.
  setImmediate(() => {
    cleanupStaleTempDirs(['cindy-kiro-remote-', 'cindy-kiro-guest-']);
  });

  // Refresh per-model context windows asynchronously in the background if stale (> 30m).
  const catalogAgeMs = cachedCatalog && typeof cachedCatalog.updatedAt === 'number'
    ? Date.now() - cachedCatalog.updatedAt
    : Infinity;
  if (catalogAgeMs > 30 * 60 * 1000) {
    runKiroCommand(cliPath, ['chat', '--list-models', '-f', 'json'], 10000, { cwd: os.tmpdir() })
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
  // Lines are processed strictly in order; session open requests may wait for MCP discovery.
  let stdinChain = Promise.resolve();
  stdinRl.on('line', (line) => {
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
      if (mcpProxy && parsed && SESSION_OPEN.has(parsed.method) && parsed.params && Array.isArray(parsed.params.mcpServers)) {
        if ((await mcpProxyReady) !== 'failed') {
          try {
            parsed.params.mcpServers = await mcpProxy.register(parsed.params.mcpServers);
          } catch (e) {
            process.stderr.write(`[kiro-acp] mcp alias discovery failed, using servers as-is: ${e && e.message ? e.message : e}\n`);
          }
        }
      }
      if (parsed && parsed.method === 'session/prompt') {
        touchActiveTimestamp();
      }
      const { forward } = bridge.handleClientMessage(parsed);
      const mcpModified = mcpProxy && parsed && SESSION_OPEN.has(parsed.method) && parsed.params && Array.isArray(parsed.params.mcpServers);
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
  });
}

if (isGuestWorkspace || isHostToolsOnly) {
  exitAfterStderr(
    '[kiro-acp] Cross-account guest sharing and host-tools-only isolation are not enabled yet. kiro-cli was not started.',
    UNSUPPORTED_MODE_EXIT_CODE,
  );
} else {
  const choice = resolveKiroChoice();
  if (choice.path) {
    run(choice.path);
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
