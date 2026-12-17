'use strict';

/**
 * Pure ACP JSON-RPC 2.0 protocol bridge helpers for Amazon Kiro CLI.
 *
 * Responsibilities:
 *   1. v3 mode compatibility: Kiro CLI v3 names its default mode "vibe" while
 *      exposing "plan". Cindy requires "default" / "ask" / "auto" alongside
 *      "plan" to allow auto-review permission mode and exiting plan mode.
 *      We map mode value "vibe" <-> "default" transparently.
 *   2. v3 async model catalog race: Kiro CLI v3 may resolve session/new ~50ms
 *      before async network.listAvailableModels pushes config_option_update.
 *      We hold the session/new response briefly until the populated model
 *      option arrives (up to ASYNC_CONFIG_WAIT_MS), then merge it in.
 *   3. v2 fallback: Kiro CLI v2 returns legacy `models` + `session/set_model`
 *      instead of `configOptions` + `session/set_config_option`. We synthesize
 *      a standard `configOptions` model entry and translate set requests.
 *   4. Leaked tool-call XML guard & single-shot auto-recovery:
 *      Experimental models (such as amazon-ergo) occasionally emit raw
 *      `<tool_use_purpose>...</tool_use_purpose>` / `<parameter name="...">...</parameter>`
 *      XML as plain `agent_message_chunk` text instead of invoking the tool.
 *      We filter leaked tags across streaming chunks (preserving fenced code
 *      blocks) and automatically trigger at most one recovery prompt within
 *      the same turn so the model invokes the tool properly.
 *   5. Error tagging & detail surfacing: Adds `error.data._meta.cindy` for
 *      auth / quota / overload / network errors and surfaces readable
 *      `error.data` details when upstream returns generic "Internal error".
 *   6. Real-time context usage ring & manual compaction:
 *      - Translates Kiro v3 `session_info_update` (`_meta.kiro.kind === "context_usage"`)
 *        into standard ACP `usage_update` (`{ used, size }`) using exact per-model
 *        context window sizes from `kiro-cli chat --list-models -f json`.
 *      - Injects `compact` into `available_commands_update` when Kiro v3 advertises
 *        `_kiro/session/compact`, and bridges `/compact` prompts directly to
 *        `_kiro/session/compact` with `_meta.cindy.compacted: true`.
 */

const fs = require('node:fs');
const path = require('node:path');

const ASYNC_CONFIG_WAIT_MS = 5000;
const MAX_TRANSIENT_RETRIES = 2;
const DEFAULT_RETRY_DELAYS_MS = Object.freeze([1500, 3000]);
const MAX_RETRY_AFTER_MS = 15000;
const MAX_TRACKED_SESSIONS = 64;
const MAX_SYSTEM_PROMPT_BYTES = 32 * 1024;
const MAX_CONTEXT_SNAPSHOT_BYTES = 32 * 1024;
const MAX_IMAGE_PROMPT_BYTES = 12 * 1024 * 1024;
const MAX_VISIBLE_SAMPLE_CHARS = 2048;
const MAX_PSEUDO_ERROR_TEXT_CHARS = 400;
const MAX_RESET_HORIZON_MS = 35 * 24 * 60 * 60 * 1000;
const MAX_WORKTREE_DEPTH = 32;
const DEFAULT_CONTEXT_WINDOW_FALLBACK = 200000;
const BUILTIN_CONTEXT_WINDOWS = Object.freeze({
  'auto': 1000000,
  'amazon-ergo': 1000000,
  'claude-opus-5.5': 1000000,
  'claude-sonnet-5.5': 1000000,
  'claude-haiku-5.5': 1000000,
  'claude-opus-5': 1000000,
  'claude-sonnet-5': 1000000,
  'claude-opus-4.8': 1000000,
  'claude-opus-4.7': 1000000,
  'claude-opus-4.6': 1000000,
  'claude-sonnet-4.6': 1000000,
  'claude-opus-4.5': 200000,
  'claude-sonnet-4.5': 200000,
  'claude-haiku-4.5': 200000,
  'gpt-5.6-sol': 986000,
  'gpt-5.6-terra': 986000,
  'gpt-5.6-luna': 986000,
  'grok-4.7': 500000,
  'kimi-k3': 1000000,
  'deepseek-3.2': 164000,
  'minimax-m2.5': 196000,
  'minimax-m2.1': 196000,
  'glm-5': 200000,
  'qwen3-coder-next': 256000,
});
const LEAKED_TAG_OPEN_RE = /<(tool_use_purpose|parameter|invoke|function_calls)\b[^>]*>/i;
const LEAKED_TAG_CLOSE_ORPHAN_RE = /<\/(?:tool_use_purpose|parameter|invoke|function_calls)>/i;
const LEAKED_TAG_PREFIXES = [
  '<tool_use_purpose',
  '</tool_use_purpose',
  '<parameter',
  '</parameter',
  '<invoke',
  '</invoke',
  '<function_calls',
  '</function_calls',
];

const RECOVERY_PROMPT_TEXT =
  'Your previous output accidentally printed raw tool-call XML tags (<tool_use_purpose>/<parameter>) as plain text instead of invoking the tool. Do not print raw XML tags; invoke the intended tool directly via structured tool calling now and continue the task.';

const CONTINUATION_RETRY_PROMPT_TEXT =
  'The previous request was interrupted by a transient network or upstream service error. Do not repeat steps or tool calls that already completed in this session; continue cleanly from where you left off.';

function idKey(id) {
  return typeof id === 'number' ? `n:${id}` : `s:${String(id)}`;
}

function asRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function asNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function buildModelConfigOption(modelsField) {
  const models = asRecord(modelsField);
  const available = Array.isArray(models.availableModels) ? models.availableModels : [];
  const seen = new Set();
  const options = [];

  for (const item of available) {
    const entry = asRecord(item);
    const value = asNonEmptyString(entry.modelId || entry.id || entry.value);
    if (!value || seen.has(value)) continue;
    seen.add(value);
    const name = asNonEmptyString(entry.name) || value;
    const description = asNonEmptyString(entry.description);
    options.push({
      value,
      name,
      ...(description ? { description } : {}),
    });
  }

  if (options.length === 0) return null;

  const reportedCurrent = asNonEmptyString(models.currentModelId);
  const currentValue = reportedCurrent && seen.has(reportedCurrent)
    ? reportedCurrent
    : options[0].value;

  return {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue,
    options,
  };
}

function hasPopulatedModelOption(configOptions) {
  if (!Array.isArray(configOptions)) return false;
  return configOptions.some((opt) => {
    if (!opt || typeof opt !== 'object') return false;
    if (opt.category !== 'model' && opt.id !== 'model') return false;
    return Array.isArray(opt.options) && opt.options.length > 0;
  });
}

function extractCurrentModelId(configOptions, modelsField) {
  if (Array.isArray(configOptions)) {
    const modelOpt = configOptions.find(
      (opt) => opt && typeof opt === 'object' && (opt.category === 'model' || opt.id === 'model'),
    );
    if (modelOpt) {
      const cur = asNonEmptyString(modelOpt.currentValue);
      if (cur) return cur;
    }
  }
  const models = asRecord(modelsField);
  return asNonEmptyString(models.currentModelId);
}

function isCompactPromptParams(params) {
  const prompt = params && Array.isArray(params.prompt) ? params.prompt : null;
  if (!prompt || prompt.length !== 1) return false;
  const block = prompt[0];
  if (!block || block.type !== 'text' || typeof block.text !== 'string') return false;
  return /^\/compact(?:\s+.*)?$/i.test(block.text.trim());
}

function sumBreakdownTokens(breakdown) {
  const b = asRecord(breakdown);
  let total = 0;
  for (const key of ['contextFiles', 'tools', 'memory', 'kiroResponses', 'yourPrompts', 'sessionFiles']) {
    const entry = asRecord(b[key]);
    if (typeof entry.tokens === 'number' && Number.isFinite(entry.tokens) && entry.tokens > 0) {
      total += Math.floor(entry.tokens);
    }
  }
  return total;
}

function buildUsageUpdateFromPercent(sessionId, rawPct, contextWindowSize, compacted = false) {
  if (!sessionId || typeof rawPct !== 'number' || !Number.isFinite(rawPct) || rawPct < 0) return null;
  const size = typeof contextWindowSize === 'number' && Number.isFinite(contextWindowSize) && contextWindowSize > 0
    ? Math.floor(contextWindowSize)
    : DEFAULT_CONTEXT_WINDOW_FALLBACK;
  const used = Math.min(size, Math.max(0, Math.round((Math.min(100, rawPct) / 100) * size)));
  if (used <= 0 && !compacted) return null;

  return {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'usage_update',
        used,
        size,
        ...(compacted ? { _meta: { cindy: { compacted: true } } } : {}),
      },
    },
  };
}

function buildUsageUpdateFromKiroContextInfo(sessionId, update, contextWindowSize, compacted = false, prevOutputTokens = null) {
  if (!sessionId || !update || update.sessionUpdate !== 'session_info_update') return null;
  const kiro = asRecord(asRecord(update._meta).kiro);
  const hasContextInfo = kiro.kind === 'context_usage' || kiro.contextUsage !== undefined || kiro.breakdown !== undefined || typeof kiro.usagePercentage === 'number';
  if (!hasContextInfo) return null;

  const size = typeof contextWindowSize === 'number' && Number.isFinite(contextWindowSize) && contextWindowSize > 0
    ? Math.floor(contextWindowSize)
    : DEFAULT_CONTEXT_WINDOW_FALLBACK;

  const ctxObj = asRecord(kiro.contextUsage);
  const rawPct = typeof kiro.usagePercentage === 'number'
    ? kiro.usagePercentage
    : (typeof ctxObj.usagePercentage === 'number' ? ctxObj.usagePercentage : NaN);

  const breakdown = asRecord(kiro.breakdown);
  const breakdownSum = sumBreakdownTokens(breakdown);
  const kiroRespEntry = asRecord(breakdown.kiroResponses);
  const cumulativeOutputTokens = typeof kiroRespEntry.tokens === 'number' && Number.isFinite(kiroRespEntry.tokens) && kiroRespEntry.tokens >= 0
    ? Math.floor(kiroRespEntry.tokens)
    : null;
  const outputDelta = (
    cumulativeOutputTokens !== null &&
    typeof prevOutputTokens === 'number' &&
    cumulativeOutputTokens > prevOutputTokens
  ) ? (cumulativeOutputTokens - prevOutputTokens) : null;

  const pctTokens = Number.isFinite(rawPct) && rawPct >= 0
    ? Math.round((Math.min(100, rawPct) / 100) * size)
    : 0;

  let used;
  if (breakdownSum > 0 && pctTokens > 0) {
    // Kiro rounds integer usagePercentage (typically to nearest 1% on 1M-window models).
    // When breakdownSum agrees within the quantization band, prefer exact breakdownSum
    // so token counts increase smoothly per turn without under-reporting missing buckets.
    const roundingBand = Number.isInteger(rawPct)
      ? Math.max(2000, Math.round(size * 0.006))
      : Math.max(1000, Math.round(size * 0.002));
    used = Math.abs(pctTokens - breakdownSum) <= roundingBand
      ? breakdownSum
      : Math.max(pctTokens, breakdownSum);
  } else {
    used = pctTokens > 0 ? pctTokens : breakdownSum;
  }
  used = Math.min(size, Math.max(0, Math.floor(used)));
  const isCompacted = Boolean(compacted || kiro.compacted || kiro.autoCompacted);
  if (used <= 0 && !isCompacted) return null;

  const cindyMeta = {};
  if (isCompacted) cindyMeta.compacted = true;
  if (outputDelta !== null) cindyMeta.requestUsage = { outputTokens: outputDelta };

  const notif = {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'usage_update',
        used,
        size,
        ...(Object.keys(cindyMeta).length > 0 ? { _meta: { cindy: cindyMeta } } : {}),
      },
    },
  };
  if (cumulativeOutputTokens !== null) {
    Object.defineProperty(notif, '__cumulativeOutputTokens', { value: cumulativeOutputTokens, enumerable: false });
  }
  return notif;
}

/**
 * Validate prompt content blocks and downgrade `resource` / `embedded_context`
 * blocks into text when running against an engine (like v2) that does not support
 * `promptCapabilities.embeddedContext`.
 */
function normalizePromptBlocks(blocks, { supportsEmbeddedContext = true } = {}) {
  if (!Array.isArray(blocks)) return { ok: true, blocks, changed: false };
  let changed = false;
  const out = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') {
      out.push(block);
      continue;
    }
    if (block.type === 'image') {
      const dataStr = typeof block.data === 'string' ? block.data : '';
      if (!dataStr && !block.uri) {
        return { ok: false, message: 'Invalid image prompt block: missing image data or uri.' };
      }
      if (dataStr) {
        const approxBytes = Math.floor((dataStr.length * 3) / 4);
        if (approxBytes > MAX_IMAGE_PROMPT_BYTES) {
          return { ok: false, message: `Image prompt block exceeds ${Math.round(MAX_IMAGE_PROMPT_BYTES / (1024 * 1024))} MiB limit.` };
        }
      }
      out.push(block);
      continue;
    }
    if (!supportsEmbeddedContext && (block.type === 'resource' || block.type === 'embedded_context')) {
      const res = asRecord(block.resource || block);
      const uri = asNonEmptyString(res.uri || block.uri) || 'context';
      const text = typeof res.text === 'string' ? res.text : (typeof block.text === 'string' ? block.text : '');
      if (text) {
        changed = true;
        out.push({ type: 'text', text: `[Context: ${uri}]\n${text}` });
        continue;
      }
    }
    out.push(block);
  }
  return { ok: true, blocks: changed ? out : blocks, changed };
}

const REMOTE_AGENT_NAME = 'cindy-remote';

const REMOTE_TOOL_KIND_MAP = Object.freeze({
  Bash: 'execute',
  BashOutput: 'read',
  KillShell: 'execute',
  Read: 'read',
  Write: 'edit',
  Edit: 'edit',
  MultiEdit: 'edit',
  NotebookEdit: 'edit',
  Glob: 'search',
  Grep: 'search',
  LS: 'read',
  WebFetch: 'fetch',
  WebSearch: 'search',
  TodoWrite: 'other',
  AskUserQuestion: 'other',
});

function detectDefaultShellType() {
  if (process.platform === 'win32') return 'powershell';
  const sh = String(process.env.SHELL || '').trim();
  const base = sh ? path.basename(sh).toLowerCase() : '';
  if (base === 'zsh' || base === 'bash' || base === 'fish' || base === 'sh') return base;
  return process.platform === 'darwin' ? 'zsh' : 'bash';
}

function escapeRuleExpansion(text) {
  return String(text || '').replace(/@\[/g, '@\\[');
}

/**
 * Validate and flatten Cindy's session-level `systemPrompt` parameter.
 * Follows Cindy ACP contract: `{ mode: 'append', content: [{ type: 'text', text }] }` <= 32 KiB.
 */
function parseClientSystemPrompt(raw) {
  if (raw === undefined || raw === null) return { ok: true, text: null };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, message: 'Invalid systemPrompt: expected an object.' };
  }
  if (raw.mode !== 'append') {
    return { ok: false, message: 'Invalid systemPrompt: mode must be "append".' };
  }
  const blocks = Array.isArray(raw.content)
    ? raw.content
    : (Array.isArray(raw.blocks) ? raw.blocks : null);
  if (!blocks || blocks.length === 0) {
    return { ok: false, message: 'Invalid systemPrompt: content must be a non-empty array of text blocks.' };
  }
  const parts = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') {
      return { ok: false, message: 'Invalid systemPrompt: every block must have type "text" and string text.' };
    }
    parts.push(block.text);
  }
  const combined = parts.join('\n').trim();
  if (!combined) {
    return { ok: false, message: 'Invalid systemPrompt: combined text must not be empty.' };
  }
  if (Buffer.byteLength(combined, 'utf8') > MAX_SYSTEM_PROMPT_BYTES) {
    return { ok: false, message: `Invalid systemPrompt: exceeds ${MAX_SYSTEM_PROMPT_BYTES} byte limit.` };
  }
  return { ok: true, text: escapeRuleExpansion(combined) };
}

/**
 * Validate Cindy's optional `_meta.cindy.contextSnapshot` (version 1) payload.
 * Per Cindy §4.6.4.4, unknown versions or oversized payloads MUST gracefully
 * fall back to the legacy prompt flow rather than rejecting the session.
 */
function parseClientContextSnapshot(raw, maxBytes = MAX_CONTEXT_SNAPSHOT_BYTES) {
  if (raw === undefined || raw === null) return { status: 'none' };
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { status: 'fallback', reason: 'not-an-object' };
  }
  if (raw.version !== 1) {
    return { status: 'fallback', reason: 'unsupported-version' };
  }
  const snapshotId = typeof raw.snapshotId === 'string' ? raw.snapshotId.trim() : '';
  if (!snapshotId) {
    return { status: 'fallback', reason: 'missing-snapshot-id' };
  }
  if (typeof raw.text !== 'string') {
    return { status: 'fallback', reason: 'invalid-text' };
  }
  const trimmed = raw.text.trim();
  if (!trimmed) {
    return { status: 'fallback', reason: 'empty-text' };
  }
  const limit = typeof maxBytes === 'number' && maxBytes > 0 ? maxBytes : MAX_CONTEXT_SNAPSHOT_BYTES;
  if (Buffer.byteLength(raw.text, 'utf8') > limit) {
    return { status: 'fallback', reason: 'exceeds-max-bytes' };
  }
  return {
    status: 'ok',
    snapshotId,
    text: escapeRuleExpansion(trimmed),
  };
}

function stripCindySessionMeta(params, { stripContextSnapshot = false, stripHostToolsOnly = false } = {}) {
  if (!params || typeof params !== 'object') return params;
  const meta = asRecord(params._meta);
  const cindyMeta = asRecord(meta.cindy);
  let changed = false;
  const nextCindy = { ...cindyMeta };
  if (stripContextSnapshot && Object.prototype.hasOwnProperty.call(nextCindy, 'contextSnapshot')) {
    delete nextCindy.contextSnapshot;
    changed = true;
  }
  if (stripHostToolsOnly) {
    if (Object.prototype.hasOwnProperty.call(nextCindy, 'hostToolsOnly')) {
      delete nextCindy.hostToolsOnly;
      changed = true;
    }
    if (Object.prototype.hasOwnProperty.call(nextCindy, 'storageDirectory')) {
      delete nextCindy.storageDirectory;
      changed = true;
    }
  }
  if (!changed) return params;
  const nextMeta = { ...meta };
  if (Object.keys(nextCindy).length > 0) {
    nextMeta.cindy = nextCindy;
  } else {
    delete nextMeta.cindy;
  }
  const nextParams = { ...params };
  if (Object.keys(nextMeta).length > 0) {
    nextParams._meta = nextMeta;
  } else {
    delete nextParams._meta;
  }
  return nextParams;
}

function applySessionResultCindyMeta(response, { contextSnapshotId = null, hostToolsOnlyAck = false } = {}) {
  if (!response || !response.result || typeof response.result !== 'object') return response;
  if (!contextSnapshotId && !hostToolsOnlyAck) return response;
  const existingMeta = asRecord(response.result._meta);
  const existingCindy = asRecord(existingMeta.cindy);
  const nextCindy = {
    ...existingCindy,
    ...(contextSnapshotId ? { contextSnapshot: { snapshotId: contextSnapshotId } } : {}),
    ...(hostToolsOnlyAck ? { hostToolsOnly: true } : {}),
  };
  return {
    ...response,
    result: {
      ...response.result,
      _meta: {
        ...existingMeta,
        cindy: nextCindy,
      },
    },
  };
}

function isHttpMcpServerConfig(srv) {
  if (!srv || typeof srv !== 'object') return false;
  const name = typeof srv.name === 'string' ? srv.name.trim() : '';
  if (!name) return false;
  const url = typeof srv.url === 'string' ? srv.url.trim() : '';
  if (!/^https?:\/\//i.test(url)) return false;
  const type = typeof srv.type === 'string' ? srv.type.trim().toLowerCase() : '';
  if (type && type !== 'http' && type !== 'streamable-http' && type !== 'streamable_http') {
    return false;
  }
  return true;
}

function buildFallbackModelConfigOption(fallbackModels, defaultModelId) {
  if (!Array.isArray(fallbackModels) || fallbackModels.length === 0) return null;
  const seen = new Set();
  const options = [];
  for (const item of fallbackModels) {
    const id = typeof item === 'string'
      ? item.trim()
      : (item && typeof item.id === 'string' ? item.id.trim() : '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const name = item && typeof item === 'object' && typeof item.name === 'string' && item.name.trim()
      ? item.name.trim()
      : id;
    options.push({ value: id, name });
  }
  if (options.length === 0) return null;
  const currentValue = (typeof defaultModelId === 'string' && seen.has(defaultModelId.trim()))
    ? defaultModelId.trim()
    : (seen.has('auto') ? 'auto' : options[0].value);
  return {
    type: 'select',
    id: 'model',
    name: 'Model',
    category: 'model',
    currentValue,
    options,
  };
}

/**
 * Resolve verified common `.git` directories for linked Git worktrees so
 * sandboxed local git commands work without trusting forged `.git` pointers.
 */
function resolveWorktreeGitDirs(cwd) {
  if (typeof cwd !== 'string' || !cwd.trim() || !path.isAbsolute(cwd)) return [];
  let dir;
  try {
    dir = fs.realpathSync(cwd);
  } catch {
    return [];
  }
  for (let depth = 0; depth < MAX_WORKTREE_DEPTH; depth += 1) {
    const dotGit = path.join(dir, '.git');
    try {
      const st = fs.lstatSync(dotGit);
      if (st.isDirectory()) return [];
      if (st.isFile()) {
        const content = fs.readFileSync(dotGit, 'utf8').trim();
        const match = content.match(/^gitdir:\s*(.+)$/i);
        if (!match) return [];
        const rawGitDir = match[1].trim();
        const resolvedGitDir = fs.realpathSync(path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(dir, rawGitDir));
        const backPointerPath = path.join(resolvedGitDir, 'gitdir');
        const commonPointerPath = path.join(resolvedGitDir, 'commondir');
        if (!fs.existsSync(backPointerPath) || !fs.existsSync(commonPointerPath)) return [];
        const backPointer = fs.readFileSync(backPointerPath, 'utf8').trim();
        const resolvedBack = fs.realpathSync(path.isAbsolute(backPointer) ? backPointer : path.resolve(resolvedGitDir, backPointer));
        const resolvedDotGit = fs.realpathSync(dotGit);
        if (resolvedBack !== resolvedDotGit) return [];

        const commonRel = fs.readFileSync(commonPointerPath, 'utf8').trim();
        const resolvedCommon = fs.realpathSync(path.isAbsolute(commonRel) ? commonRel : path.resolve(resolvedGitDir, commonRel));
        const worktreesDir = path.join(resolvedCommon, 'worktrees');
        if (
          !fs.existsSync(path.join(resolvedCommon, 'HEAD')) ||
          !fs.existsSync(path.join(resolvedCommon, 'objects')) ||
          !fs.existsSync(worktreesDir)
        ) {
          return [];
        }
        const relToWorktrees = path.relative(worktreesDir, resolvedGitDir);
        if (!relToWorktrees || relToWorktrees.startsWith('..') || path.isAbsolute(relToWorktrees)) {
          return [];
        }
        return [resolvedCommon];
      }
    } catch {
      return [];
    }
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
  return [];
}

function mapTodoStatusToPlan(rawStatus) {
  const s = String(rawStatus || '').trim().toLowerCase();
  if (s === 'done' || s === 'completed' || s === 'complete' || s === 'skipped' || s === 'cancelled' || s === 'canceled') {
    return 'completed';
  }
  if (s === 'in_progress' || s === 'inprogress' || s === 'running' || s === 'active') {
    return 'in_progress';
  }
  return 'pending';
}

function extractPlanUpdateFromTodoToolCall(sessionId, update) {
  if (!sessionId || !update || typeof update !== 'object') return null;
  const title = String(update.title || update.name || '').trim().toLowerCase();
  if (title !== 'todo_list' && title !== 'todo' && !title.endsWith('/todo_list') && !title.endsWith('/todowrite') && title !== 'todowrite') {
    return null;
  }
  const input = asRecord(update.rawInput);
  const rawItems = Array.isArray(input.tasks)
    ? input.tasks
    : (Array.isArray(input.todos)
        ? input.todos
        : (Array.isArray(input.items)
            ? input.items
            : (Array.isArray(input.steps) ? input.steps : null)));
  if (!rawItems || rawItems.length === 0) return null;
  const entries = [];
  for (const item of rawItems) {
    if (!item || typeof item !== 'object') continue;
    const content = asNonEmptyString(item.task_description || item.content || item.title || item.description || item.text);
    if (!content) continue;
    entries.push({
      content: content.slice(0, 300),
      priority: 'medium',
      status: mapTodoStatusToPlan(item.status || (item.completed === true ? 'completed' : 'pending')),
    });
  }
  if (entries.length === 0) return null;
  return {
    jsonrpc: '2.0',
    method: 'session/update',
    params: {
      sessionId,
      update: {
        sessionUpdate: 'plan',
        entries,
      },
    },
  };
}

function restoreRemoteToolFields(toolObj, restoreAliasTitle) {
  if (!toolObj || typeof toolObj !== 'object') return toolObj;
  const rawTitle = typeof toolObj.title === 'string' ? toolObj.title : '';
  const unaliased = typeof restoreAliasTitle === 'function' ? restoreAliasTitle(rawTitle) : rawTitle;
  const match = unaliased.match(/^@cindy_exec\/(.+)$/);
  if (!match) {
    if (unaliased !== rawTitle) return { ...toolObj, title: unaliased };
    return toolObj;
  }
  const restoredTitle = match[1];
  const next = { ...toolObj, title: restoredTitle };
  if ((!next.kind || next.kind === 'other') && REMOTE_TOOL_KIND_MAP[restoredTitle]) {
    next.kind = REMOTE_TOOL_KIND_MAP[restoredTitle];
  }
  return next;
}

/**
 * Normalize app tool identity for Cindy host-tools-only mode (§4.6.4.1):
 * requires `name: "mcp:<server>:<tool>"` on tool_call / permission requests.
 */
function formatHostToolsOnlyToolCall(toolObj, allowedMcpServers, restoreAliasTitle) {
  if (!toolObj || typeof toolObj !== 'object') return toolObj;
  const rawTitle = typeof toolObj.title === 'string' ? toolObj.title.trim() : '';
  const unaliased = typeof restoreAliasTitle === 'function' ? restoreAliasTitle(rawTitle) : rawTitle;
  const kiroMeta = asRecord(asRecord(toolObj._meta).kiro);
  let server = null;
  let tool = null;

  const mcpColonMatch = (typeof toolObj.name === 'string' ? toolObj.name.trim() : '').match(/^mcp:([^:]+):(.+)$/);
  if (mcpColonMatch) {
    server = mcpColonMatch[1].trim();
    tool = mcpColonMatch[2].trim();
  }
  if (!server || !tool) {
    const atMatch = unaliased.match(/^@([^/\s]+)\/(.+)$/);
    if (atMatch) {
      server = atMatch[1].trim();
      tool = atMatch[2].trim();
    }
  }
  if (!server || !tool) {
    const metaServer = asNonEmptyString(kiroMeta.serverName);
    const metaTool = asNonEmptyString(kiroMeta.toolName) || (unaliased && !unaliased.startsWith('@') ? unaliased : null);
    if (metaServer && metaTool) {
      server = metaServer;
      tool = metaTool;
    }
  }
  if ((!server || !tool) && allowedMcpServers && allowedMcpServers.size === 1 && unaliased && !unaliased.startsWith('@')) {
    server = allowedMcpServers.values().next().value;
    tool = unaliased;
  }
  if (!server || !tool) {
    if (unaliased !== rawTitle) return { ...toolObj, title: unaliased };
    return toolObj;
  }
  const canonicalName = `mcp:${server}:${tool}`;
  const nextTitle = unaliased && !unaliased.startsWith('@') ? unaliased : tool;
  if (toolObj.name === canonicalName && toolObj.title === nextTitle) return toolObj;
  return {
    ...toolObj,
    name: canonicalName,
    title: nextTitle,
  };
}

function isAllowedRemoteToolCall(toolObj, allowedMcpServers) {
  const obj = asRecord(toolObj);
  const kiroMeta = asRecord(asRecord(obj._meta).kiro);
  const title = typeof obj.title === 'string' ? obj.title : '';

  // Kiro v3 lazy MCP tool loader ("Tool Load" with rawInput.id = "tool::<server>::<tool>")
  // Fail closed if rawInput.id is missing or does not match an allowed MCP server.
  if (title === 'Tool Load') {
    const rawId = asNonEmptyString(asRecord(obj.rawInput).id);
    if (!rawId) return false;
    const m = rawId.match(/^tool::([^:]+)::/);
    if (!m) return false;
    return allowedMcpServers.has(m[1]);
  }

  // Direct MCP server call
  const serverName = asNonEmptyString(kiroMeta.serverName);
  if (serverName) {
    return allowedMcpServers.has(serverName);
  }
  const titleMatch = title.match(/^@([^/]+)\//);
  if (titleMatch) {
    return allowedMcpServers.has(titleMatch[1]);
  }
  const consentResource = asNonEmptyString(asRecord(kiroMeta.consent).resource);
  if (consentResource && consentResource.includes('/')) {
    const resServer = consentResource.split('/')[0];
    if (allowedMcpServers.has(resServer)) return true;
  }
  return false;
}

function lockConfigOptionsToRemoteMode(configOptions) {
  if (!Array.isArray(configOptions)) return configOptions;
  return configOptions.map((opt) => {
    if (!opt || typeof opt !== 'object') return opt;
    if (opt.type !== 'select' || (opt.category !== 'mode' && opt.id !== 'mode')) return opt;
    return {
      ...opt,
      currentValue: 'default',
      options: [{ value: 'default', name: 'Default' }],
    };
  });
}

function normalizeModeConfigOptions(configOptions) {
  if (!Array.isArray(configOptions)) {
    return { configOptions, mappedVibeToDefault: false };
  }
  let mappedVibeToDefault = false;
  const next = configOptions.map((opt) => {
    if (!opt || typeof opt !== 'object') return opt;
    if (opt.type !== 'select' || (opt.category !== 'mode' && opt.id !== 'mode')) {
      return opt;
    }
    if (!Array.isArray(opt.options)) return opt;
    const hasVibe = opt.options.some((item) => item && item.value === 'vibe');
    const hasDefault = opt.options.some((item) => item && item.value === 'default');
    if (!hasVibe || hasDefault) return opt;

    mappedVibeToDefault = true;
    const mappedOptions = opt.options.map((item) => {
      if (item && item.value === 'vibe') {
        return { ...item, value: 'default' };
      }
      return item;
    });
    return {
      ...opt,
      currentValue: opt.currentValue === 'vibe' ? 'default' : opt.currentValue,
      options: mappedOptions,
    };
  });
  return { configOptions: next, mappedVibeToDefault };
}

function serializeErrorText(errorObj) {
  const err = asRecord(errorObj);
  const dataStr = typeof err.data === 'string'
    ? err.data
    : (err.data !== undefined ? JSON.stringify(err.data) : '');
  return `${err.message || ''} ${dataStr}`.toLowerCase();
}

function extractRetryAfterMs(errorObj) {
  const err = asRecord(errorObj);
  const data = asRecord(err.data);
  const raw = data.retryAfterMs ?? data.retry_after_ms ?? data.retryAfter ?? data.retry_after;
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 0) {
    const ms = raw > 1000 ? raw : raw * 1000;
    return Math.min(MAX_RETRY_AFTER_MS, Math.max(250, Math.round(ms)));
  }
  const text = serializeErrorText(errorObj);
  const m = text.match(/retry[- ]after[:=\s]+(\d+(?:\.\d+)?)\s*(ms|s|sec|seconds)?/i);
  if (m) {
    const val = Number(m[1]);
    if (Number.isFinite(val) && val > 0) {
      const unit = (m[2] || 's').toLowerCase();
      const ms = unit === 'ms' ? val : val * 1000;
      return Math.min(MAX_RETRY_AFTER_MS, Math.max(250, Math.round(ms)));
    }
  }
  return null;
}

function computeRetryDelayMs(baseDelayMs, errorObj, disableJitter = false) {
  const retryAfter = extractRetryAfterMs(errorObj);
  if (retryAfter !== null) return retryAfter;
  if (!baseDelayMs || baseDelayMs <= 0) return 0;
  if (disableJitter) return baseDelayMs;
  const jitter = 0.8 + Math.random() * 0.4; // +/- 20%
  return Math.max(100, Math.round(baseDelayMs * jitter));
}

function isRetryablePromptError(errorObj) {
  if (!errorObj || typeof errorObj !== 'object') return false;
  const code = errorObj.code;
  // Never retry protocol / invalid params / auth errors.
  if (code === -32600 || code === -32601 || code === -32602 || code === -32000) {
    return false;
  }

  const text = serializeErrorText(errorObj);
  const cindyErr = classifyCindyError(errorObj, text);
  if (cindyErr) {
    return cindyErr.kind === 'network-error' || cindyErr.kind === 'overloaded';
  }

  // Never retry deterministic non-transient errors.
  if (/context length|token limit|too large|payload too large|invalid argument|invalid request|bad request|malformed|schema|validation|model not found|unknown model|session not found|unsupported|forbidden|permission denied|unauthorized|not logged in|cancelled|canceled|aborted/i.test(text)) {
    return false;
  }

  // Explicit transient network / stream / gateway failures.
  if (/econnreset|econnrefused|etimedout|enotfound|eai_again|epipe|socket hang up|fetch failed|request timed out|timed out|timeout|network|connection closed|connection reset|stream error|tls|502|503|504|529|bad gateway|gateway timeout|temporarily/i.test(text)) {
    return true;
  }

  // Kiro CLI surfaces generic upstream / stream disconnects as plain "-32603 Internal error".
  if (code === -32603) {
    const trimmedMsg = String(errorObj.message || '').trim().toLowerCase();
    if (!trimmedMsg || trimmedMsg === 'internal error' || /internal|upstream|stream|eof|broken pipe/i.test(text)) {
      return true;
    }
  }

  return false;
}

const ACTION_REQUIRED_TEMPLATES = Object.freeze({
  'v3-required': {
    userMessage: 'Remote or restricted workspace requires Kiro CLI v3. Update kiro-cli or switch Engine Mode to Auto/v3 in Amazon Kiro plugin settings.',
    userMessages: {
      en: 'Remote or restricted workspace requires Kiro CLI v3. Update kiro-cli or switch Engine Mode to Auto/v3 in Amazon Kiro plugin settings.',
      'zh-CN': '远程或受限工作区需要 Kiro CLI v3 引擎。请在 Amazon Kiro 插件设置中升级 kiro-cli 或将引擎模式切换为自动/v3。',
      ja: 'リモート／制限ワークスペースには Kiro CLI v3 が必要です。Amazon Kiro プラグイン設定で kiro-cli を更新するかエンジンを自動/v3 に切り替えてください。',
      ko: '원격 또는 제한 작업 공간에는 Kiro CLI v3가 필요합니다. Amazon Kiro 플러그인 설정에서 kiro-cli를 업데이트하거나 엔진을 자동/v3로 전환하세요.',
    },
    action: 'open-plugin-settings',
  },
  'remote-agent-missing': {
    userMessage: 'Kiro CLI failed to load the isolated workspace agent. Check kiro-cli version and engine settings in Amazon Kiro plugin settings.',
    userMessages: {
      en: 'Kiro CLI failed to load the isolated workspace agent. Check kiro-cli version and engine settings in Amazon Kiro plugin settings.',
      'zh-CN': 'Kiro CLI 未能加载隔离工作区代理配置。请打开 Amazon Kiro 插件设置检查 kiro-cli 版本并运行一键诊断。',
      ja: 'Kiro CLI が隔離ワークスペースエージェントを読み込めませんでした。Amazon Kiro プラグイン設定でバージョンと診断を確認してください。',
      ko: 'Kiro CLI가 격리된 작업 공간 에이전트를 불러오지 못했습니다. Amazon Kiro 플러그인 설정에서 버전과 진단을 확인하세요.',
    },
    action: 'open-plugin-settings',
  },
  'no-model-catalog': {
    userMessage: 'Kiro CLI returned no model catalog for this session. Check your login, network proxy, or run diagnostics in Amazon Kiro plugin settings.',
    userMessages: {
      en: 'Kiro CLI returned no model catalog for this session. Check your login, network proxy, or run diagnostics in Amazon Kiro plugin settings.',
      'zh-CN': 'Kiro CLI 未返回当前会话的模型目录。请打开 Amazon Kiro 插件设置检查登录状态、代理连通性或运行一键诊断。',
      ja: 'Kiro CLI からモデル一覧が返されませんでした。Amazon Kiro プラグイン設定でログイン・プロキシを確認するか診断を実行してください。',
      ko: 'Kiro CLI가 이 세션의 모델 목록을 반환하지 않았습니다. Amazon Kiro 플러그인 설정에서 로그인·프록시를 확인하거나 진단을 실행하세요.',
    },
    action: 'open-plugin-settings',
  },
  'cli-config-error': {
    userMessage: 'Kiro CLI reported a configuration or engine compatibility issue. Open Amazon Kiro plugin settings to inspect diagnostics or update kiro-cli.',
    userMessages: {
      en: 'Kiro CLI reported a configuration or engine compatibility issue. Open Amazon Kiro plugin settings to inspect diagnostics or update kiro-cli.',
      'zh-CN': 'Kiro CLI 报告了配置或引擎兼容性异常。请打开 Amazon Kiro 插件设置运行诊断或升级 kiro-cli。',
      ja: 'Kiro CLI で設定またはエンジン互換性の問題が発生しました。Amazon Kiro プラグイン設定で診断を確認するか kiro-cli を更新してください。',
      ko: 'Kiro CLI에서 설정 또는 엔진 호환성 오류가 발생했습니다. Amazon Kiro 플러그인 설정에서 진단을 확인하거나 kiro-cli를 업데이트하세요.',
    },
    action: 'open-plugin-settings',
  },
});

function buildActionRequiredMeta(templateKey) {
  const tpl = ACTION_REQUIRED_TEMPLATES[templateKey] || ACTION_REQUIRED_TEMPLATES['cli-config-error'];
  return {
    kind: 'action-required',
    userMessage: tpl.userMessage,
    userMessages: { ...tpl.userMessages },
    action: tpl.action,
  };
}

function sanitizeProxyEndpoint(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim().replace(/^["'<(]+|[.,;:'")>]+$/g, '');
  if (!trimmed) return null;
  // Full URL with scheme: strip user:pass@ credentials and path/query/hash.
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      if (!parsed.hostname) return null;
      const host = parsed.hostname.includes(':') && !parsed.hostname.startsWith('[')
        ? `[${parsed.hostname}]`
        : parsed.hostname;
      const portPart = parsed.port ? `:${parsed.port}` : '';
      return `${parsed.protocol}//${host}${portPart}`.slice(0, 120);
    } catch {
      return null;
    }
  }
  // Bare host:port (strip any embedded user:pass@).
  const stripped = trimmed.includes('@') ? trimmed.slice(trimmed.lastIndexOf('@') + 1) : trimmed;
  const hostPortMatch = stripped.match(/^(\[?[A-Za-z0-9._:-]+\]?:\d{1,5})$/);
  return hostPortMatch ? hostPortMatch[1].slice(0, 120) : null;
}

function extractSanitizedProxy(text, proxyEnv) {
  const s = typeof text === 'string' ? text : '';
  const urlInText = s.match(/(?:proxy(?:connect)?[^a-z0-9]*|via\s+)(https?:\/\/[^\s"'<>]+|socks5h?:\/\/[^\s"'<>]+)/i);
  if (urlInText) {
    const clean = sanitizeProxyEndpoint(urlInText[1]);
    if (clean) return clean;
  }
  const tcpInText = s.match(/proxyconnect\s+tcp:\s*dial\s+tcp\s+([^\s:]+:\d{1,5}|\[[^\]]+\]:\d{1,5})/i);
  if (tcpInText) {
    const clean = sanitizeProxyEndpoint(tcpInText[1]);
    if (clean) return clean;
  }
  const env = proxyEnv && typeof proxyEnv === 'object' ? proxyEnv : process.env;
  if (env) {
    for (const key of ['HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy', 'ALL_PROXY', 'all_proxy']) {
      const val = env[key];
      if (typeof val === 'string' && val.trim()) {
        const clean = sanitizeProxyEndpoint(val);
        if (clean) return clean;
      }
    }
  }
  return null;
}

function parseResetTimestampMs(text, dataObj, nowMs = Date.now()) {
  const data = asRecord(dataObj);
  if (typeof data.resetsAt === 'number' && Number.isFinite(data.resetsAt)) {
    const ms = data.resetsAt > 1e12 ? Math.floor(data.resetsAt) : Math.floor(data.resetsAt * 1000);
    if (ms > nowMs && ms - nowMs <= MAX_RESET_HORIZON_MS) return ms;
  }
  if (typeof data.resetsAt === 'string' && data.resetsAt.trim()) {
    const parsed = Date.parse(data.resetsAt.trim());
    if (Number.isFinite(parsed) && parsed > nowMs && parsed - nowMs <= MAX_RESET_HORIZON_MS) return parsed;
  }
  if (typeof data.retryAfter === 'number' && Number.isFinite(data.retryAfter) && data.retryAfter > 0) {
    const ms = Math.floor(nowMs + data.retryAfter * 1000);
    if (ms - nowMs <= MAX_RESET_HORIZON_MS) return ms;
  }

  const s = typeof text === 'string' ? text : '';
  const isoMatch = s.match(/\b(\d{4}-\d{2}-\d{2}[tT]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[zZ]|[+-]\d{2}:?\d{2}))\b/);
  if (isoMatch) {
    const parsed = Date.parse(isoMatch[1].toUpperCase());
    if (Number.isFinite(parsed) && parsed > nowMs && parsed - nowMs <= MAX_RESET_HORIZON_MS) {
      return parsed;
    }
  }
  const relMatch = s.match(/(?:retry[- ]after|try again in|resets? in|wait)\s+(\d+(?:\.\d+)?)\s*(seconds?|secs?|s|minutes?|mins?|m|hours?|hrs?|h|days?|d)\b/i);
  if (relMatch) {
    const amount = Number(relMatch[1]);
    const unit = relMatch[2].toLowerCase();
    let mult = 1000;
    if (unit.startsWith('m')) mult = 60 * 1000;
    else if (unit.startsWith('h')) mult = 60 * 60 * 1000;
    else if (unit.startsWith('d')) mult = 24 * 60 * 60 * 1000;
    if (Number.isFinite(amount) && amount > 0) {
      const ms = Math.floor(nowMs + amount * mult);
      if (ms > nowMs && ms - nowMs <= MAX_RESET_HORIZON_MS) return ms;
    }
  }
  return null;
}

function classifyCindyError(errorObj, precomputedText, context = {}) {
  const err = asRecord(errorObj);
  const data = asRecord(err.data);
  const existingMeta = asRecord(asRecord(data._meta).cindy);
  if (existingMeta.kind) return null;

  const ctx = asRecord(context);
  const method = typeof ctx.method === 'string' ? ctx.method : '';
  const isHistoryOpen = method === 'session/load' || method === 'session/resume';
  const currentModelId = typeof ctx.currentModelId === 'string' && ctx.currentModelId.trim()
    ? ctx.currentModelId.trim()
    : null;
  const nowMs = typeof ctx.nowMs === 'number' && Number.isFinite(ctx.nowMs) ? ctx.nowMs : Date.now();
  const text = typeof precomputedText === 'string' ? precomputedText : serializeErrorText(errorObj);

  if (/proxyconnect|socks connect|http 407|proxy authentication|econnreset|econnrefused|enotfound|etimedout|eai_again|socket hang up|fetch failed|request timed out|connection closed|connection reset|network error|proxy error|dns/i.test(text)) {
    // Per Cindy §4.6.4.2: avoid emitting non-account network-error on session/load|resume
    // so older Cindy hosts do not misclassify transient connectivity issues as broken history.
    if (isHistoryOpen) return null;
    const proxy = extractSanitizedProxy(text, ctx.proxyEnv);
    return proxy ? { kind: 'network-error', proxy } : { kind: 'network-error' };
  }
  if (
    err.code === -32000 ||
    /not logged in|unauthenticated|authentication required|auth required|expired token|invalid token|credentials|unauthorized|please log in|kiro-cli login/i.test(text)
  ) {
    return { kind: 'auth-required' };
  }
  if (/usage limit|credit limit|quota exceeded|rate limit|too many requests|monthly limit|out of credits/i.test(text)) {
    const resetsAt = parseResetTimestampMs(text, data, nowMs);
    return {
      kind: 'usage-limit',
      ...(resetsAt ? { resetsAt } : {}),
      ...(currentModelId ? { model: currentModelId } : {}),
    };
  }
  if (/overloaded|service unavailable|temporarily unavailable|capacity|throttl/i.test(text)) {
    return { kind: 'overloaded' };
  }
  if (!isHistoryOpen) {
    if (/requires kiro cli v3|unsupported agent engine|agent engine v3/i.test(text)) {
      return buildActionRequiredMeta('v3-required');
    }
    if (/did not load the isolated|failed to activate isolated remote workspace agent/i.test(text)) {
      return buildActionRequiredMeta('remote-agent-missing');
    }
    if (/returned no model catalog/i.test(text)) {
      return buildActionRequiredMeta('no-model-catalog');
    }
    if (/invalid agent config|failed to parse agent|kiro-cli.*not found|config file.*corrupt/i.test(text)) {
      return buildActionRequiredMeta('cli-config-error');
    }
  }
  return null;
}

function detectPseudoSuccessError(visibleText, context = {}) {
  const trimmed = typeof visibleText === 'string' ? visibleText.trim() : '';
  if (!trimmed || trimmed.length > MAX_PSEUDO_ERROR_TEXT_CHARS) return null;
  if (trimmed.includes('```')) return null;
  const standaloneBanner = /^(?:error\s*:\s*|warning\s*:\s*|⚠️\s*)?(?:you(?:'ve| have) reached your (?:monthly |weekly |daily )?(?:credit|usage|rate) limit|usage limit(?: reached| exceeded)?|credit limit(?: reached| exceeded)?|quota exceeded|out of credits|rate limit exceeded|too many requests|not logged in|authentication required|your session has expired|please run [`'"]?kiro-cli login[`'"]?|service (?:is )?(?:currently )?(?:overloaded|unavailable))/i;
  if (!standaloneBanner.test(trimmed)) return null;
  const cindyMeta = classifyCindyError({ code: -32603, message: trimmed }, trimmed, context);
  if (!cindyMeta || (cindyMeta.kind !== 'usage-limit' && cindyMeta.kind !== 'auth-required' && cindyMeta.kind !== 'overloaded')) {
    return null;
  }
  return { message: trimmed, cindyMeta };
}

function extractReadableErrorDetail(data) {
  if (typeof data === 'string' && data.trim()) {
    return data.trim().slice(0, 220);
  }
  if (data && typeof data === 'object' && !Array.isArray(data)) {
    for (const key of ['message', 'detail', 'error', 'reason', 'details']) {
      if (typeof data[key] === 'string' && data[key].trim()) {
        return data[key].trim().slice(0, 220);
      }
    }
  }
  return null;
}

function enrichErrorIfNeeded(msg, context = {}) {
  if (!msg || !msg.error || typeof msg.error !== 'object') return msg;
  const cindyError = classifyCindyError(msg.error, undefined, context);

  let nextMessage = msg.error.message;
  if (
    typeof nextMessage === 'string' &&
    /^internal error$/i.test(nextMessage.trim())
  ) {
    const detail = extractReadableErrorDetail(msg.error.data);
    if (detail && !/^internal error$/i.test(detail)) {
      nextMessage = `${nextMessage}: ${detail}`;
    }
  }

  if (!cindyError && nextMessage === msg.error.message) return msg;

  const existingData = msg.error.data && typeof msg.error.data === 'object' && !Array.isArray(msg.error.data)
    ? msg.error.data
    : (msg.error.data !== undefined ? { detail: msg.error.data } : {});
  const existingMeta = asRecord(existingData._meta);

  return {
    ...msg,
    error: {
      ...msg.error,
      ...(cindyError && cindyError.kind === 'action-required' ? { code: -32603 } : {}),
      message: nextMessage,
      ...(cindyError
        ? {
            data: {
              ...existingData,
              _meta: {
                ...existingMeta,
                cindy: cindyError,
              },
            },
          }
        : {}),
    },
  };
}

function couldBeLeakedTagPrefix(fragment) {
  if (!fragment || !fragment.startsWith('<')) return false;
  if (fragment.includes('>')) return false;
  if (fragment.length > 64) return false;
  const lower = fragment.toLowerCase();
  return LEAKED_TAG_PREFIXES.some((prefix) => prefix.startsWith(lower) || lower.startsWith(prefix));
}

function createLeakedXmlStreamFilter() {
  let buffer = '';
  let activeTag = null;
  let activeCloseRe = null;
  let activeCloseLen = 0;
  let eatNextNewline = false;
  let fenceChar = null;
  let fenceLen = 0;
  let atLineStart = true;
  let detected = false;

  function emitPlainSpanUntilNextLt(startPos, len, emit) {
    const nextLt = buffer.indexOf('<', startPos + 1);
    const spanEnd = nextLt === -1 ? len : nextLt;
    const span = buffer.slice(startPos, spanEnd);
    const fenceMatch = span.match(/(?:^|\n)[ \t]*(?:`{3,}|~{3,})[^\n]*\n?/);
    if (fenceMatch) {
      const cutEnd = startPos + fenceMatch.index + fenceMatch[0].length;
      const beforeAndFence = buffer.slice(startPos, cutEnd);
      updateFenceTracker(beforeAndFence);
      emit(beforeAndFence);
      return cutEnd;
    }
    if (nextLt === -1) {
      const lastNl = span.lastIndexOf('\n');
      if (lastNl !== -1) {
        const tailPart = span.slice(lastNl + 1);
        if (/^[ \t]*(?:`{1,16}|~{1,16})[^\n]*$/.test(tailPart) && tailPart.length <= 64) {
          const safeEnd = startPos + lastNl + 1;
          const safe = buffer.slice(startPos, safeEnd);
          updateFenceTracker(safe);
          emit(safe);
          return safeEnd;
        }
      }
      updateFenceTracker(span);
      emit(span);
      return len;
    }
    updateFenceTracker(span);
    emit(span);
    return spanEnd;
  }

  function updateFenceTracker(text) {
    let i = 0;
    while (i < text.length) {
      if (atLineStart) {
        let j = i;
        while (j < text.length && (text[j] === ' ' || text[j] === '\t')) j++;
        const ch = text[j];
        if (ch === '`' || ch === '~') {
          let k = j;
          while (k < text.length && text[k] === ch) k++;
          const runLen = k - j;
          if (runLen >= 3) {
            if (!fenceChar) {
              const nlIdx = text.indexOf('\n', k);
              const rest = nlIdx === -1 ? text.slice(k) : text.slice(k, nlIdx);
              if (ch !== '`' || !rest.includes('`')) {
                fenceChar = ch;
                fenceLen = runLen;
              }
            } else if (ch === fenceChar && runLen >= fenceLen) {
              const nlIdx = text.indexOf('\n', k);
              const rest = nlIdx === -1 ? text.slice(k) : text.slice(k, nlIdx);
              if (/^[ \t\r]*$/.test(rest)) {
                fenceChar = null;
                fenceLen = 0;
              }
            }
            i = k;
            atLineStart = false;
            continue;
          }
        }
        if (j > i) {
          i = j;
          continue;
        }
      }

      if (text[i] === '\n') {
        atLineStart = true;
      } else {
        atLineStart = false;
      }
      i++;
    }
  }

  function push(chunk) {
    if (typeof chunk !== 'string' || chunk.length === 0) return '';
    buffer += chunk;
    const len = buffer.length;
    let pos = 0;
    const parts = [];
    let partLength = 0;
    const emit = (text) => {
      if (!text) return;
      parts.push(text);
      partLength += text.length;
    };

    while (pos < len) {
      if (eatNextNewline) {
        if (buffer.charCodeAt(pos) === 13 && pos + 1 === len) break;
        eatNextNewline = false;
        if (buffer.startsWith('\r\n', pos)) {
          pos += 2;
          continue;
        }
        if (buffer.charCodeAt(pos) === 10) {
          pos += 1;
          continue;
        }
      }

      if (activeTag) {
        activeCloseRe.lastIndex = pos;
        const closeMatch = activeCloseRe.exec(buffer);
        if (closeMatch) {
          pos = closeMatch.index + closeMatch[0].length;
          activeTag = null;
          activeCloseRe = null;
          activeCloseLen = 0;
          eatNextNewline = true;
          continue;
        }
        // Keep only enough tail to detect a split closing tag across chunks.
        if (len - pos > activeCloseLen) {
          pos = len - activeCloseLen;
        }
        break;
      }

      if (fenceChar) {
        const nlIdx = buffer.indexOf('\n', pos);
        if (nlIdx === -1) {
          const rest = buffer.slice(pos);
          const partialCloseRe = fenceChar === '~'
            ? /^[ \t]*~{1,16}[ \t\r]*$/
            : /^[ \t]*`{1,16}[ \t\r]*$/;
          if (atLineStart && partialCloseRe.test(rest)) break;
          emit(rest);
          updateFenceTracker(rest);
          pos = len;
          break;
        }
        const line = buffer.slice(pos, nlIdx + 1);
        emit(line);
        updateFenceTracker(line);
        pos = nlIdx + 1;
        continue;
      }

      const ltIdx = buffer.indexOf('<', pos);
      if (ltIdx === -1) {
        const lastNl = buffer.lastIndexOf('\n');
        const tailStart = lastNl < pos ? pos : lastNl + 1;
        const tailPart = buffer.slice(tailStart);
        if ((lastNl >= pos || atLineStart) && /^[ \t]*(?:`{1,16}|~{1,16})[^\n]*$/.test(tailPart) && tailPart.length <= 64) {
          const safe = buffer.slice(pos, tailStart);
          if (safe) {
            emit(safe);
            updateFenceTracker(safe);
          }
          pos = tailStart;
          break;
        }
        const rest = buffer.slice(pos);
        emit(rest);
        updateFenceTracker(rest);
        pos = len;
        break;
      }

      if (ltIdx > pos) {
        const prefix = buffer.slice(pos, ltIdx);
        const fenceMatch = prefix.match(/(?:^|\n)[ \t]*(?:`{3,}|~{3,})[^\n]*\n?/);
        if (fenceMatch) {
          const cutEnd = pos + fenceMatch.index + fenceMatch[0].length;
          const beforeAndFence = buffer.slice(pos, cutEnd);
          emit(beforeAndFence);
          updateFenceTracker(beforeAndFence);
          pos = cutEnd;
          continue;
        }
        emit(prefix);
        updateFenceTracker(prefix);
        pos = ltIdx;
        continue;
      }

      // buffer[pos] === '<'
      const gtIdx = buffer.indexOf('>', pos);
      if (gtIdx === -1) {
        const fragment = buffer.slice(pos);
        if (couldBeLeakedTagPrefix(fragment)) {
          // Wait for more bytes to decide if this is a leaked tag.
          break;
        }
        // Not a leaked tag prefix; emit up to the next '<' in one pass.
        pos = emitPlainSpanUntilNextLt(pos, len, emit);
        continue;
      }

      const candidateTag = buffer.slice(pos, gtIdx + 1);
      const openMatch = candidateTag.match(LEAKED_TAG_OPEN_RE);
      if (openMatch && openMatch.index === 0) {
        const tagName = openMatch[1].toLowerCase();
        // `<parameter` must carry `name=` so normal prose like `<parameter>` isn't stripped.
        if (tagName === 'parameter' && !/\bname\s*=/i.test(candidateTag)) {
          emit(candidateTag);
          updateFenceTracker(candidateTag);
          pos = gtIdx + 1;
          continue;
        }
        detected = true;
        activeTag = tagName;
        activeCloseRe = new RegExp(`</${tagName}>`, 'gi');
        activeCloseLen = tagName.length + 3;
        pos = gtIdx + 1;
        continue;
      }

      const orphanCloseMatch = candidateTag.match(LEAKED_TAG_CLOSE_ORPHAN_RE);
      if (orphanCloseMatch && orphanCloseMatch.index === 0) {
        detected = true;
        pos = gtIdx + 1;
        eatNextNewline = true;
        continue;
      }

      // Ordinary '<...>' text (e.g. HTML/generics/URL): emit through next '<' in one pass.
      pos = emitPlainSpanUntilNextLt(pos, len, emit);
    }

    buffer = pos >= len ? '' : buffer.slice(pos);
    if (partLength === 0) return '';
    return parts.length === 1 ? parts[0] : parts.join('');
  }

  function flush() {
    if (activeTag) {
      buffer = '';
      activeTag = null;
      activeCloseRe = null;
      activeCloseLen = 0;
      return '';
    }
    const rest = buffer;
    buffer = '';
    if (rest) updateFenceTracker(rest);
    return rest;
  }

  return {
    push,
    flush,
    hasDetectedLeak() {
      return detected;
    },
  };
}

function createBridgeState(emitCallback, options = {}) {
  const pendingInitializeIds = new Set();
  const pendingSessionOpens = new Map();
  const pendingSetModels = new Map();
  const pendingSetConfigs = new Map();
  const pendingCompacts = new Map();
  const pendingRemoteModeLocks = new Map();
  const sessions = new Map();
  const remoteWorkspace = options.remoteWorkspace && typeof options.remoteWorkspace === 'object'
    ? options.remoteWorkspace
    : null;
  const guestWorkspace = Boolean(options.guestWorkspace);
  const hostToolsOnly = Boolean(options.hostToolsOnly);
  const restoreAliasTitle = typeof options.restoreTitle === 'function' ? options.restoreTitle : null;
  const shellType = typeof options.shellType === 'string' && options.shellType.trim()
    ? options.shellType.trim()
    : detectDefaultShellType();
  const onRemoteViolation = typeof options.onRemoteViolation === 'function' ? options.onRemoteViolation : null;
  const onSessionClose = typeof options.onSessionClose === 'function' ? options.onSessionClose : null;
  const onBuiltinToolsDiscovered = typeof options.onBuiltinToolsDiscovered === 'function' ? options.onBuiltinToolsDiscovered : null;
  const onAuthRequired = typeof options.onAuthRequired === 'function' ? options.onAuthRequired : null;
  const fallbackModels = Array.isArray(options.fallbackModels) ? options.fallbackModels : null;
  const defaultModelId = typeof options.defaultModelId === 'string' && options.defaultModelId.trim()
    ? options.defaultModelId.trim()
    : null;
  const proxyEnv = options.proxyEnv && typeof options.proxyEnv === 'object' ? options.proxyEnv : process.env;
  let clientOfferedContextSnapshotV1 = false;
  let boundHostStorageDir = null;
  const allowedRemoteMcpServersBySession = new Map(); // sessionId -> Set<string>
  let latestAllowedRemoteMcpServers = new Set();
  const seenRemoteToolCalls = new Set();
  const seenPlanDigests = new Map();
  const activePrompts = new Map(); // sessionId -> promptState
  const deferredSessionOpens = new Map(); // sessionId -> held
  const discardedResponseKeys = new Set(); // late responses after timeout/cleanup

  function discardResponseKey(key) {
    if (!key) return;
    discardedResponseKeys.add(key);
    while (discardedResponseKeys.size > 256) {
      const oldest = discardedResponseKeys.values().next().value;
      if (oldest === undefined) break;
      discardedResponseKeys.delete(oldest);
    }
  }

  function getAllowedRemoteServersForSession(sessionId) {
    if (sessionId) {
      // Fail closed: a known session must have its own allowlist entry.
      return allowedRemoteMcpServersBySession.get(sessionId) || new Set();
    }
    return latestAllowedRemoteMcpServers;
  }

  function isConfigOptionUpdateNotification(msg) {
    return Boolean(
      msg &&
      msg.method === 'session/update' &&
      msg.params &&
      msg.params.update &&
      msg.params.update.sessionUpdate === 'config_option_update',
    );
  }

  function findActivePromptByRequestKey(key) {
    if (!key) return null;
    for (const st of activePrompts.values()) {
      if (key === st.currentRequestIdKey || (st.pendingRequestKeys && st.pendingRequestKeys.has(key))) {
        return st;
      }
    }
    return null;
  }

  function cleanupSession(sessionId) {
    if (!sessionId) return;
    const promptState = activePrompts.get(sessionId);
    if (promptState) {
      clearPromptRetryTimer(promptState);
      activePrompts.delete(sessionId);
    }
    const deferred = deferredSessionOpens.get(sessionId);
    if (deferred) {
      if (deferred.timer) clearTimeout(deferred.timer);
      deferredSessionOpens.delete(sessionId);
    }
    for (const [key, reqInfo] of pendingSessionOpens) {
      if (reqInfo && reqInfo.requestedSessionId === sessionId) {
        discardResponseKey(key);
        pendingSessionOpens.delete(key);
      }
    }
    for (const [key, reqInfo] of pendingSetModels) {
      if (reqInfo && reqInfo.sessionId === sessionId) {
        discardResponseKey(key);
        pendingSetModels.delete(key);
      }
    }
    for (const [key, reqInfo] of pendingSetConfigs) {
      if (reqInfo && reqInfo.sessionId === sessionId) {
        discardResponseKey(key);
        pendingSetConfigs.delete(key);
      }
    }
    for (const [key, reqInfo] of pendingCompacts) {
      if (reqInfo && reqInfo.sessionId === sessionId) {
        discardResponseKey(key);
        pendingCompacts.delete(key);
      }
    }
    for (const [key, reqInfo] of pendingRemoteModeLocks) {
      if (reqInfo && reqInfo.sessionId === sessionId) {
        if (reqInfo.timer) clearTimeout(reqInfo.timer);
        discardResponseKey(key);
        pendingRemoteModeLocks.delete(key);
      }
    }
    sessions.delete(sessionId);
    allowedRemoteMcpServersBySession.delete(sessionId);
    seenPlanDigests.delete(sessionId);
    earlyConfigOptions.delete(sessionId);
    if (onSessionClose) {
      try { onSessionClose(sessionId); } catch { /* ignore */ }
    }
  }
  const contextWindows = new Map(Object.entries(BUILTIN_CONTEXT_WINDOWS));
  if (options.contextWindows && typeof options.contextWindows === 'object') {
    const entries = options.contextWindows instanceof Map
      ? Array.from(options.contextWindows.entries())
      : Object.entries(options.contextWindows);
    for (const [k, v] of entries) {
      if (typeof k === 'string' && typeof v === 'number' && Number.isFinite(v) && v > 0) {
        contextWindows.set(k, Math.floor(v));
      }
    }
  }
  const sendAgentCallback = typeof options.sendToAgent === 'function' ? options.sendToAgent : null;
  const logStderr = typeof options.logStderr === 'function' ? options.logStderr : null;
  const asyncConfigWaitMs =
    typeof options.asyncConfigWaitMs === 'number' &&
    Number.isFinite(options.asyncConfigWaitMs) &&
    options.asyncConfigWaitMs >= 0
      ? options.asyncConfigWaitMs
      : ASYNC_CONFIG_WAIT_MS;
  const maxTransientRetries = typeof options.maxTransientRetries === 'number'
    ? options.maxTransientRetries
    : MAX_TRANSIENT_RETRIES;
  const retryDelaysMs = Array.isArray(options.retryDelaysMs) && options.retryDelaysMs.length > 0
    ? options.retryDelaysMs
    : DEFAULT_RETRY_DELAYS_MS;

  const earlyConfigOptions = new Map();
  let modeDefaultIsVibe = false;
  let supportsKiroCompact = Boolean(options.supportsKiroCompact);
  let supportsKiroSteering = Boolean(options.supportsKiroSteering);
  let supportsEmbeddedContext = options.supportsEmbeddedContext !== undefined ? Boolean(options.supportsEmbeddedContext) : true;
  let internalPromptSeq = 0;

  function setContextWindows(nextMap) {
    if (!nextMap || typeof nextMap !== 'object') return;
    const entries = nextMap instanceof Map ? Array.from(nextMap.entries()) : Object.entries(nextMap);
    for (const [k, v] of entries) {
      if (typeof k === 'string' && typeof v === 'number' && Number.isFinite(v) && v > 0) {
        contextWindows.set(k, Math.floor(v));
      }
    }
  }

  function ensureSession(sessionId) {
    if (!sessionId) return null;
    let state = sessions.get(sessionId);
    if (state) {
      // Refresh LRU order on access without allocating new state.
      sessions.delete(sessionId);
      sessions.set(sessionId, state);
      return state;
    }
    state = {
      modelOption: null,
      usesLegacySetModel: false,
      modeDefaultIsVibe: false,
      remoteLocked: false,
      currentModelId: null,
      lastUsage: null,
      lastCumulativeOutputTokens: null,
      compacting: false,
      sawUsageDuringCompact: false,
    };
    sessions.set(sessionId, state);
    while (sessions.size > MAX_TRACKED_SESSIONS) {
      let evictKey = null;
      for (const candidateKey of sessions.keys()) {
        if (candidateKey === sessionId) continue;
        if (activePrompts.has(candidateKey) || deferredSessionOpens.has(candidateKey)) continue;
        const candidate = sessions.get(candidateKey);
        if (candidate && candidate.compacting) continue;
        evictKey = candidateKey;
        break;
      }
      if (evictKey === null) break;
      sessions.delete(evictKey);
      allowedRemoteMcpServersBySession.delete(evictKey);
      seenPlanDigests.delete(evictKey);
      earlyConfigOptions.delete(evictKey);
    }
    return state;
  }

  function resolveSessionContextWindow(sessionId) {
    const state = sessionId ? sessions.get(sessionId) : null;
    const modelId = state && state.currentModelId ? state.currentModelId : 'auto';
    if (contextWindows.has(modelId)) {
      return contextWindows.get(modelId);
    }
    return DEFAULT_CONTEXT_WINDOW_FALLBACK;
  }

  function emit(msg) {
    if (typeof emitCallback === 'function') {
      emitCallback(msg);
    }
  }

  function enrichAndNotify(msg, context = {}) {
    const enriched = enrichErrorIfNeeded(msg, { ...context, proxyEnv });
    const kind = asRecord(asRecord(asRecord(asRecord(enriched && enriched.error).data)._meta).cindy).kind;
    if (kind === 'auth-required' && onAuthRequired) {
      try { onAuthRequired(); } catch { /* ignore */ }
    }
    return enriched;
  }

  function clearPromptRetryTimer(promptState) {
    if (promptState && promptState.retryTimer) {
      clearTimeout(promptState.retryTimer);
      promptState.retryTimer = null;
    }
  }

  function applyOutboundConfigNormalization(configOptions, sessionId) {
    const { configOptions: baseNormalized, mappedVibeToDefault } = normalizeModeConfigOptions(configOptions);
    const normalized = remoteWorkspace ? lockConfigOptionsToRemoteMode(baseNormalized) : baseNormalized;
    const modelId = extractCurrentModelId(normalized);
    if (sessionId) {
      const existing = ensureSession(sessionId);
      if (mappedVibeToDefault) existing.modeDefaultIsVibe = true;
      if (modelId) existing.currentModelId = modelId;
    }
    if (mappedVibeToDefault) {
      modeDefaultIsVibe = true;
    }
    return normalized;
  }

  function recordAndFilterUsageUpdate(sessionId, usageNotif, compacted) {
    if (!sessionId || !usageNotif) return null;
    const sessionState = ensureSession(sessionId);
    const nextUsed = usageNotif.params.update.used;
    const nextSize = usageNotif.params.update.size;
    const prev = sessionState.lastUsage;
    const promptForSession = activePrompts.get(sessionId) || null;
    const inActiveTurn = Boolean(promptForSession);
    const forceForTurn = inActiveTurn && !promptForSession.emittedUsageUpdate;
    if (typeof usageNotif.__cumulativeOutputTokens === 'number') {
      sessionState.lastCumulativeOutputTokens = usageNotif.__cumulativeOutputTokens;
    }
    if (compacted || (usageNotif.params.update._meta && usageNotif.params.update._meta.cindy && usageNotif.params.update._meta.cindy.compacted)) {
      sessionState.sawUsageDuringCompact = true;
    }
    const hasRequestUsage = Boolean(usageNotif.params.update._meta && usageNotif.params.update._meta.cindy && usageNotif.params.update._meta.cindy.requestUsage);
    const changed = compacted || hasRequestUsage || forceForTurn || !prev || prev.used !== nextUsed || prev.size !== nextSize;
    sessionState.lastUsage = { used: nextUsed, size: nextSize };
    if (changed) {
      if (inActiveTurn) promptForSession.emittedUsageUpdate = true;
      return usageNotif;
    }
    return null;
  }

  function normalizeNotification(msg) {
    if (!msg) return [];
    if (msg.method === '_kiro.dev/metadata' && msg.params) {
      const sid = asNonEmptyString(msg.params.sessionId);
      const rawPct = msg.params.contextUsagePercentage;
      if (sid && typeof rawPct === 'number' && Number.isFinite(rawPct) && rawPct >= 0) {
        const sessionState = ensureSession(sid);
        const compacted = Boolean(sessionState && sessionState.compacting);
        const size = resolveSessionContextWindow(sid);
        const usageNotif = buildUsageUpdateFromPercent(sid, rawPct, size, compacted);
        const emitUsage = recordAndFilterUsageUpdate(sid, usageNotif, compacted);
        if (emitUsage) {
          return [msg, emitUsage];
        }
      }
      return [msg];
    }
    if (msg.method === '_kiro.dev/commands/available' && msg.params) {
      if (onBuiltinToolsDiscovered && Array.isArray(msg.params.tools)) {
        const builtinNames = msg.params.tools
          .filter((t) => t && (t.source === 'built-in' || t.source === 'builtin') && typeof t.name === 'string')
          .map((t) => t.name);
        if (builtinNames.length > 0) {
          try { onBuiltinToolsDiscovered(builtinNames); } catch { /* ignore */ }
        }
      }
      if (!Array.isArray(msg.params.commands)) return [msg];
      const sid = asNonEmptyString(msg.params.sessionId);
      const hasCompact = msg.params.commands.some((cmd) => {
        const name = asNonEmptyString(cmd && cmd.name);
        return name === '/compact' || name === 'compact';
      });
      if (sid && hasCompact) {
        return [
          msg,
          {
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: sid,
              update: {
                sessionUpdate: 'available_commands_update',
                availableCommands: [
                  {
                    name: 'compact',
                    description: 'Compact conversation history to free context window',
                  },
                ],
              },
            },
          },
        ];
      }
      return [msg];
    }
    if (msg.method === '_kiro/tools/didChange' && msg.params) {
      if (onBuiltinToolsDiscovered && Array.isArray(msg.params.tools)) {
        const builtinNames = msg.params.tools
          .filter((t) => t && (t.source === 'built-in' || t.source === 'builtin') && typeof t.name === 'string')
          .map((t) => t.name);
        if (builtinNames.length > 0) {
          try { onBuiltinToolsDiscovered(builtinNames); } catch { /* ignore */ }
        }
      }
      if (remoteWorkspace) {
        const sid = asNonEmptyString(msg.params.sessionId);
        const st = sid ? sessions.get(sid) : null;
        if (st && st.remoteLocked && Array.isArray(msg.params.tags)) {
          const builtinTag = msg.params.tags.find((t) => t && t.source === 'builtin');
          if (builtinTag) {
            const reason = `[kiro-acp] Remote workspace violation: built-in tool tag "${builtinTag.tag}" remained enabled after isolation.`;
            if (logStderr) logStderr(reason);
            if (onRemoteViolation) onRemoteViolation(reason);
            return [];
          }
        }
      }
      return [msg];
    }
    if (remoteWorkspace && msg.method === 'session/request_permission' && msg.params) {
      const sid = asNonEmptyString(msg.params.sessionId);
      const allowedServers = getAllowedRemoteServersForSession(sid);
      const toolCall = asRecord(msg.params.toolCall);
      const checkObj = {
        ...toolCall,
        _meta: msg.params._meta || toolCall._meta,
      };
      if (!isAllowedRemoteToolCall(checkObj, allowedServers)) {
        const reason = `[kiro-acp] Remote workspace violation: blocked non-MCP permission request for "${toolCall.title || 'unknown'}".`;
        if (logStderr) logStderr(reason);
        if (onRemoteViolation) onRemoteViolation(reason);
        return [];
      }
      const restored = hostToolsOnly
        ? formatHostToolsOnlyToolCall(toolCall, allowedServers, restoreAliasTitle)
        : restoreRemoteToolFields(toolCall, restoreAliasTitle);
      if (restored !== toolCall) {
        return [{
          ...msg,
          params: {
            ...msg.params,
            toolCall: restored,
          },
        }];
      }
      return [msg];
    }
    if (msg.method !== 'session/update' || !msg.params || !msg.params.update) {
      return [msg];
    }
    const sessionId = asNonEmptyString(msg.params.sessionId);
    const update = msg.params.update;
    if (update.sessionUpdate === 'config_option_update' && Array.isArray(update.configOptions)) {
      if ((pendingSessionOpens.size > 0 || pendingRemoteModeLocks.size > 0) && sessionId && hasPopulatedModelOption(update.configOptions)) {
        earlyConfigOptions.set(sessionId, update.configOptions);
      }
      const normalized = applyOutboundConfigNormalization(update.configOptions, sessionId);
      return [{
        ...msg,
        params: {
          ...msg.params,
          update: {
            ...update,
            configOptions: normalized,
          },
        },
      }];
    }
    if (update.sessionUpdate === 'available_commands_update' && Array.isArray(update.availableCommands) && supportsKiroCompact) {
      const hasCompact = update.availableCommands.some((cmd) => cmd && cmd.name === 'compact');
      if (!hasCompact) {
        return [{
          ...msg,
          params: {
            ...msg.params,
            update: {
              ...update,
              availableCommands: [
                ...update.availableCommands,
                {
                  name: 'compact',
                  description: 'Compact conversation history to free context window',
                },
              ],
            },
          },
        }];
      }
      return [msg];
    }
    if (update.sessionUpdate === 'session_info_update' && sessionId) {
      const sessionState = ensureSession(sessionId);
      const kiroInfo = asRecord(asRecord(update._meta).kiro);
      if (kiroInfo.modelFallback && typeof kiroInfo.modelFallback === 'object') {
        const fb = asRecord(kiroInfo.modelFallback);
        const fromModel = asNonEmptyString(fb.fromModel || fb.requestedModel || fb.from);
        const toModel = asNonEmptyString(fb.toModel || fb.actualModel || fb.to);
        if (toModel) sessionState.currentModelId = toModel;
        if (logStderr) {
          logStderr(`[kiro-acp] model fallback in session ${sessionId}: ${fromModel || 'requested'} -> ${toModel || 'fallback'}${fb.reason ? ` (${fb.reason})` : ''}`);
        }
      }
      const compacted = Boolean(sessionState && sessionState.compacting);
      const size = resolveSessionContextWindow(sessionId);
      const usageNotif = buildUsageUpdateFromKiroContextInfo(
        sessionId,
        update,
        size,
        compacted,
        sessionState.lastCumulativeOutputTokens,
      );
      const emitUsage = recordAndFilterUsageUpdate(sessionId, usageNotif, compacted);
      if (emitUsage) {
        return [msg, emitUsage];
      }
      return [msg];
    }
    if (update.sessionUpdate === 'current_mode_update') {
      if (remoteWorkspace && update.currentModeId === REMOTE_AGENT_NAME) {
        return [{
          ...msg,
          params: {
            ...msg.params,
            update: { ...update, currentModeId: 'default' },
          },
        }];
      }
      if (update.currentModeId === 'vibe') {
        const sessionState = sessionId ? sessions.get(sessionId) : null;
        if (modeDefaultIsVibe || (sessionState && sessionState.modeDefaultIsVibe)) {
          return [{
            ...msg,
            params: {
              ...msg.params,
              update: {
                ...update,
                currentModeId: 'default',
              },
            },
          }];
        }
      }
    }
    const promptForChunk = sessionId
      ? activePrompts.get(sessionId)
      : (activePrompts.size === 1 ? activePrompts.values().next().value : null);
    if (
      update.sessionUpdate === 'agent_message_chunk' &&
      update.content &&
      update.content.type === 'text' &&
      typeof update.content.text === 'string' &&
      promptForChunk
    ) {
      const filteredText = promptForChunk.streamFilter.push(update.content.text);
      if (promptForChunk.streamFilter.hasDetectedLeak()) {
        promptForChunk.sawLeakedToolXml = true;
      }
      if (filteredText.length === 0) {
        return [];
      }
      promptForChunk.hadVisibleOutput = true;
      if (typeof promptForChunk.visibleTextSample === 'string' && promptForChunk.visibleTextSample.length < MAX_VISIBLE_SAMPLE_CHARS) {
        const remaining = MAX_VISIBLE_SAMPLE_CHARS - promptForChunk.visibleTextSample.length;
        promptForChunk.visibleTextSample += filteredText.slice(0, remaining);
      }
      if (filteredText !== update.content.text) {
        return [{
          ...msg,
          params: {
            ...msg.params,
            update: {
              ...update,
              content: {
                ...update.content,
                text: filteredText,
              },
            },
          },
        }];
      }
    }
    if (update.sessionUpdate === 'tool_call' || update.sessionUpdate === 'tool_call_update') {
      if (promptForChunk) {
        promptForChunk.hadToolCall = true;
      }
      if (remoteWorkspace) {
        const allowedServers = getAllowedRemoteServersForSession(sessionId);
        const callId = asNonEmptyString(update.toolCallId);
        const hasIdentityFields = Boolean(
          (typeof update.title === 'string' && update.title.trim()) ||
          asNonEmptyString(asRecord(asRecord(update._meta).kiro).serverName) ||
          asNonEmptyString(asRecord(asRecord(asRecord(update._meta).kiro).consent).resource),
        );
        const mustValidate = update.sessionUpdate === 'tool_call' || hasIdentityFields || (callId && !seenRemoteToolCalls.has(callId));
        if (mustValidate) {
          if (!isAllowedRemoteToolCall(update, allowedServers)) {
            const reason = `[kiro-acp] Remote workspace violation: blocked non-MCP ${update.sessionUpdate} "${update.title || 'unknown'}".`;
            if (logStderr) logStderr(reason);
            if (onRemoteViolation) onRemoteViolation(reason);
            return [];
          }
          if (callId) {
            seenRemoteToolCalls.add(callId);
            if (seenRemoteToolCalls.size > 2000) {
              const first = seenRemoteToolCalls.values().next().value;
              if (first !== undefined) seenRemoteToolCalls.delete(first);
            }
          }
        }
        const restored = hostToolsOnly
          ? formatHostToolsOnlyToolCall(update, allowedServers, restoreAliasTitle)
          : restoreRemoteToolFields(update, restoreAliasTitle);
        if (restored !== update) {
          return [{
            ...msg,
            params: {
              ...msg.params,
              update: restored,
            },
          }];
        }
      } else if (sessionId) {
        const planNotif = extractPlanUpdateFromTodoToolCall(sessionId, update);
        if (planNotif) {
          const digest = JSON.stringify(planNotif.params.update.entries);
          if (seenPlanDigests.get(sessionId) !== digest) {
            seenPlanDigests.set(sessionId, digest);
            if (seenPlanDigests.size > MAX_TRACKED_SESSIONS) {
              const oldestKey = seenPlanDigests.keys().next().value;
              if (oldestKey !== undefined) seenPlanDigests.delete(oldestKey);
            }
            return [msg, planNotif];
          }
        }
      }
    }
    return [msg];
  }

  function flushDeferredSessionOpen(sessionId, updatedConfigOptions) {
    const held = sessionId ? deferredSessionOpens.get(sessionId) : null;
    if (!held) return [];
    deferredSessionOpens.delete(sessionId);
    if (held.timer) clearTimeout(held.timer);

    const out = [];
    const rawOptions = updatedConfigOptions || asRecord(held.response.result).configOptions;
    const normalizedOptions = applyOutboundConfigNormalization(rawOptions, held.sessionId);
    const response = applySessionResultCindyMeta({
      ...held.response,
      result: {
        ...asRecord(held.response.result),
        configOptions: normalizedOptions,
      },
    }, {
      contextSnapshotId: held.contextSnapshotId || null,
      hostToolsOnlyAck: Boolean(held.hostToolsOnlyAck),
    });

    out.push(response);
    for (const buffered of held.buffered) {
      if (isConfigOptionUpdateNotification(buffered)) continue;
      const normalizedList = normalizeNotification(buffered);
      for (const item of normalizedList) {
        if (item) out.push(item);
      }
    }
    return out;
  }

  function failDeferredSessionOpenOnTimeout(sessionId) {
    const held = sessionId ? deferredSessionOpens.get(sessionId) : null;
    if (!held) return;
    const rawOptions = asRecord(held.response.result).configOptions;
    const hasModeOption = Array.isArray(rawOptions) && rawOptions.some(
      (o) => o && o.type === 'select' && (o.category === 'mode' || o.id === 'mode'),
    );
    const fallbackOpt = hasModeOption ? buildFallbackModelConfigOption(fallbackModels, defaultModelId) : null;
    if (fallbackOpt) {
      const mergedOptions = Array.isArray(rawOptions)
        ? [...rawOptions.filter((o) => !(o && (o.category === 'model' || o.id === 'model'))), fallbackOpt]
        : [fallbackOpt];
      if (logStderr) {
        logStderr(`[kiro-acp] model catalog timed out for ${sessionId}; synthesizing fallback model configOption from cached catalog`);
      }
      for (const outMsg of flushDeferredSessionOpen(sessionId, mergedOptions)) {
        emit(outMsg);
      }
      return;
    }
    deferredSessionOpens.delete(sessionId);
    if (held.timer) clearTimeout(held.timer);
    emit(enrichAndNotify({
      jsonrpc: '2.0',
      id: held.response.id,
      error: {
        code: -32001,
        message: 'Kiro returned no model catalog for this session',
      },
    }, { method: held.method || 'session/new' }));
  }

  function deferSessionOpen(sessionId, response, buffered = [], meta = {}) {
    const existing = deferredSessionOpens.get(sessionId);
    if (existing && existing.timer) clearTimeout(existing.timer);
    const timer = setTimeout(() => failDeferredSessionOpenOnTimeout(sessionId), asyncConfigWaitMs);
    if (timer.unref) timer.unref();
    deferredSessionOpens.set(sessionId, {
      sessionId,
      response,
      buffered,
      method: meta.method || 'session/new',
      contextSnapshotId: meta.contextSnapshotId || null,
      hostToolsOnlyAck: Boolean(meta.hostToolsOnlyAck),
      timer,
    });
  }

  function buildTrailingFlushNotification(promptState) {
    if (!promptState || !promptState.streamFilter) return null;
    const rest = promptState.streamFilter.flush();
    if (!rest) return null;
    return {
      jsonrpc: '2.0',
      method: 'session/update',
      params: {
        sessionId: promptState.sessionId,
        update: {
          sessionUpdate: 'agent_message_chunk',
          content: { type: 'text', text: rest },
        },
      },
    };
  }

  function handleClientMessage(msg) {
    if (!msg || typeof msg !== 'object') return { forward: msg };

    const method = msg.method;
    const hasId = msg.id !== undefined && msg.id !== null;

    if (hasId && method === 'initialize') {
      const initCindyMeta = asRecord(asRecord(asRecord(msg.params)._meta).cindy);
      const offeredSnap = asRecord(initCindyMeta.contextSnapshot);
      clientOfferedContextSnapshotV1 = offeredSnap.version === 1;
      pendingInitializeIds.add(idKey(msg.id));
      return { forward: msg };
    }

    if (hasId && (guestWorkspace || hostToolsOnly) && method === 'session/list') {
      emit({
        jsonrpc: '2.0',
        id: msg.id,
        error: {
          code: -32601,
          message: hostToolsOnly
            ? 'session/list is disabled in host-tools-only mode'
            : 'session/list is disabled in guest workspace mode',
        },
      });
      return { forward: null };
    }

    if (method === 'session/close' || method === 'session/delete') {
      const sid = asNonEmptyString(asRecord(msg.params).sessionId);
      if (sid) cleanupSession(sid);
      return { forward: msg };
    }

    if (method === 'session/cancel') {
      const params = asRecord(msg.params);
      const sessionId = asNonEmptyString(params.sessionId);
      const targets = sessionId
        ? (activePrompts.has(sessionId) ? [activePrompts.get(sessionId)] : [])
        : Array.from(activePrompts.values());
      for (const promptState of targets) {
        promptState.cancelled = true;
        if (promptState.retryTimer) {
          // Cancel happened during retry backoff: stop timer and immediately settle
          // Cindy's pending session/prompt with cancelled stopReason.
          clearPromptRetryTimer(promptState);
          const clientId = promptState.clientId;
          activePrompts.delete(promptState.sessionId);
          emit({ jsonrpc: '2.0', id: clientId, result: { stopReason: 'cancelled' } });
        }
      }
      return { forward: msg };
    }

    if (hasId && method === '_session/steering') {
      const params = asRecord(msg.params);
      const sessionId = asNonEmptyString(params.sessionId);
      const promptBlocks = Array.isArray(params.prompt)
        ? params.prompt
        : (Array.isArray(params.content) ? params.content : null);
      const promptState = sessionId ? activePrompts.get(sessionId) : null;
      if (!supportsKiroSteering || !promptState || promptState.cancelled) {
        emit({
          jsonrpc: '2.0',
          id: msg.id,
          result: { outcome: 'promptRequired', reason: 'noRunningTurn' },
        });
        return { forward: null };
      }
      if (!promptBlocks || promptBlocks.length === 0) {
        emit({
          jsonrpc: '2.0',
          id: msg.id,
          error: { code: -32602, message: 'Steering request requires a non-empty prompt array.' },
        });
        return { forward: null };
      }
      const normalizedSteer = normalizePromptBlocks(promptBlocks, { supportsEmbeddedContext });
      if (!normalizedSteer.ok) {
        emit({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: normalizedSteer.message } });
        return { forward: null };
      }
      clearPromptRetryTimer(promptState);
      const steerId = `kiro-acp-steer-${++internalPromptSeq}`;
      const steerKey = idKey(steerId);
      promptState.pendingRequestKeys.add(steerKey);
      promptState.latestRequestId = steerId;
      promptState.latestRequestIdKey = steerKey;
      promptState.currentRequestId = steerId;
      promptState.currentRequestIdKey = steerKey;
      promptState.sawLeakedToolXml = false;
      promptState.streamFilter = createLeakedXmlStreamFilter();
      emit({
        jsonrpc: '2.0',
        id: msg.id,
        result: { outcome: 'injected' },
      });
      return {
        forward: {
          jsonrpc: '2.0',
          id: steerId,
          method: 'session/prompt',
          params: {
            sessionId,
            prompt: normalizedSteer.blocks,
          },
        },
      };
    }

    if (hasId && method === 'session/prompt') {
      const params = asRecord(msg.params);
      const sessionId = asNonEmptyString(params.sessionId);
      const normalizedBlocks = normalizePromptBlocks(params.prompt, { supportsEmbeddedContext });
      if (!normalizedBlocks.ok) {
        emit({ jsonrpc: '2.0', id: msg.id, error: { code: -32602, message: normalizedBlocks.message } });
        return { forward: null };
      }
      const effectiveParams = normalizedBlocks.changed
        ? { ...params, prompt: normalizedBlocks.blocks }
        : params;
      if (sessionId && supportsKiroCompact && isCompactPromptParams(effectiveParams)) {
        const compactReqId = `kiro-acp-compact-${++internalPromptSeq}`;
        const sessionState = ensureSession(sessionId);
        sessionState.compacting = true;
        sessionState.sawUsageDuringCompact = false;
        pendingCompacts.set(idKey(compactReqId), {
          clientId: msg.id,
          sessionId,
        });
        return {
          forward: {
            jsonrpc: '2.0',
            id: compactReqId,
            method: '_kiro/session/compact',
            params: { sessionId },
          },
        };
      }
      if (sessionId) {
        const isV2Compact = !supportsKiroCompact && isCompactPromptParams(effectiveParams);
        if (isV2Compact) {
          const sessionState = ensureSession(sessionId);
          sessionState.compacting = true;
          sessionState.sawUsageDuringCompact = false;
        }
        const prevPrompt = activePrompts.get(sessionId);
        if (prevPrompt) clearPromptRetryTimer(prevPrompt);
        const initialKey = idKey(msg.id);
        activePrompts.set(sessionId, {
          clientId: msg.id,
          currentRequestId: msg.id,
          currentRequestIdKey: initialKey,
          latestRequestId: msg.id,
          latestRequestIdKey: initialKey,
          pendingRequestKeys: new Set([initialKey]),
          sessionId,
          originalParams: effectiveParams,
          streamFilter: createLeakedXmlStreamFilter(),
          sawLeakedToolXml: false,
          hadVisibleOutput: false,
          visibleTextSample: '',
          hadToolCall: false,
          emittedUsageUpdate: false,
          isCompactTurn: isV2Compact,
          xmlRecoveryUsed: false,
          transientRetryCount: 0,
          retryTimer: null,
          cancelled: false,
        });
      }
      return { forward: normalizedBlocks.changed ? { ...msg, params: effectiveParams } : msg };
    }

    if (hasId && (method === 'session/new' || method === 'session/load' || method === 'session/resume')) {
      const params = asRecord(msg.params);
      const cindyMeta = asRecord(asRecord(params._meta).cindy);
      const requestedSessionId = asNonEmptyString(params.sessionId);

      // Strict host-tools-only enforcement (§4.6.4.1).
      let effectiveRemoteCwd = remoteWorkspace ? remoteWorkspace.dir : null;
      if (hostToolsOnly) {
        if (!remoteWorkspace) {
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32603, message: 'Host-tools-only mode requires isolated remote workspace sandbox.' },
          });
          return { forward: null };
        }
        if (cindyMeta.hostToolsOnly !== true) {
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32602, message: 'Host-tools-only session requires _meta.cindy.hostToolsOnly: true.' },
          });
          return { forward: null };
        }
        const storageDir = asNonEmptyString(cindyMeta.storageDirectory);
        if (!storageDir) {
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32602, message: 'Host-tools-only session requires _meta.cindy.storageDirectory.' },
          });
          return { forward: null };
        }
        let candidateStorageKey = storageDir;
        try {
          if (fs.existsSync(storageDir)) {
            candidateStorageKey = fs.realpathSync(storageDir);
          }
        } catch {
          // Validation below handles unreadable/invalid paths.
        }
        if (boundHostStorageDir && boundHostStorageDir !== candidateStorageKey && boundHostStorageDir !== storageDir) {
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32602, message: 'Host-tools-only process is already bound to a different storageDirectory.' },
          });
          return { forward: null };
        }
        const rawServers = Array.isArray(params.mcpServers) ? params.mcpServers : [];
        if (rawServers.length !== 1 || !isHttpMcpServerConfig(rawServers[0])) {
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32602, message: 'Host-tools-only mode requires exactly one HTTP MCP server in mcpServers.' },
          });
          return { forward: null };
        }
        if (typeof remoteWorkspace.bindStorageDirectory !== 'function') {
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32603, message: 'Host-tools-only storage isolation handler is unavailable.' },
          });
          return { forward: null };
        }
        const bound = remoteWorkspace.bindStorageDirectory(storageDir);
        if (!bound || !bound.ok || !bound.workspaceDir) {
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            error: {
              code: -32602,
              message: `Invalid host-tools-only storageDirectory: ${(bound && bound.error) || 'binding failed'}`,
            },
          });
          return { forward: null };
        }
        boundHostStorageDir = bound.resolvedStorageDir || storageDir;
        effectiveRemoteCwd = bound.workspaceDir;

        if (method === 'session/load' || method === 'session/resume') {
          if (!requestedSessionId || typeof remoteWorkspace.hasStoredSession !== 'function' || !remoteWorkspace.hasStoredSession(requestedSessionId)) {
            emit({
              jsonrpc: '2.0',
              id: msg.id,
              error: {
                code: -32602,
                message: 'Refusing to resume session outside the host-tools-only storageDirectory.',
              },
            });
            return { forward: null };
          }
        }
      }

      // Parse optional Cindy contextSnapshot v1 (§4.6.4.4, disabled in hostToolsOnly).
      let contextSnapshotId = null;
      let contextSnapshotText = null;
      if (remoteWorkspace && !hostToolsOnly && cindyMeta.contextSnapshot !== undefined) {
        const snap = parseClientContextSnapshot(cindyMeta.contextSnapshot, MAX_CONTEXT_SNAPSHOT_BYTES);
        if (snap.status === 'ok') {
          contextSnapshotId = snap.snapshotId;
          contextSnapshotText = snap.text;
        }
      }

      let systemPromptText = null;
      if (!contextSnapshotText && params.systemPrompt !== undefined) {
        const sp = parseClientSystemPrompt(params.systemPrompt);
        if (!sp.ok) {
          emit({
            jsonrpc: '2.0',
            id: msg.id,
            error: { code: -32602, message: sp.message },
          });
          return { forward: null };
        }
        systemPromptText = sp.text;
      }

      const allowedSet = new Set();
      if (remoteWorkspace) {
        const servers = Array.isArray(params.mcpServers) ? params.mcpServers : [];
        for (const srv of servers) {
          if (srv && typeof srv.name === 'string' && srv.name.trim()) {
            allowedSet.add(srv.name.trim());
          }
        }
        latestAllowedRemoteMcpServers = allowedSet;
        if (requestedSessionId) allowedRemoteMcpServersBySession.set(requestedSessionId, allowedSet);
      }
      pendingSessionOpens.set(idKey(msg.id), {
        method,
        requestedSessionId,
        allowedRemoteServers: remoteWorkspace ? allowedSet : null,
        contextSnapshotId,
        hostToolsOnlyAck: hostToolsOnly,
      });
      if (remoteWorkspace) {
        const appendixText = contextSnapshotText || systemPromptText;
        if (typeof remoteWorkspace.writeAgentConfig === 'function') {
          remoteWorkspace.writeAgentConfig(Array.from(allowedSet), appendixText);
        }
        const stripped = stripCindySessionMeta(params, {
          stripContextSnapshot: true,
          stripHostToolsOnly: hostToolsOnly,
        });
        const cleanParams = { ...stripped, cwd: effectiveRemoteCwd || remoteWorkspace.dir };
        delete cleanParams.systemPrompt;
        return {
          forward: {
            ...msg,
            params: cleanParams,
          },
        };
      }
      // Local session: attach verified linked Git worktree common dirs if present.
      const worktreeDirs = resolveWorktreeGitDirs(params.cwd);
      const hasSystemPromptField = Object.prototype.hasOwnProperty.call(params, 'systemPrompt');
      const hasContextSnapshotField = Object.prototype.hasOwnProperty.call(cindyMeta, 'contextSnapshot');
      if (worktreeDirs.length > 0 || hasSystemPromptField || hasContextSnapshotField) {
        const cleanParams = stripCindySessionMeta({ ...params }, { stripContextSnapshot: true });
        delete cleanParams.systemPrompt;
        if (worktreeDirs.length > 0) {
          const existing = Array.isArray(cleanParams.additionalDirectories) ? cleanParams.additionalDirectories : [];
          const merged = existing.slice();
          for (const d of worktreeDirs) {
            if (!merged.includes(d)) merged.push(d);
          }
          cleanParams.additionalDirectories = merged;
        }
        return {
          forward: {
            ...msg,
            params: cleanParams,
          },
        };
      }
      return { forward: msg };
    }

    if (hasId && method === 'session/set_config_option') {
      const params = asRecord(msg.params);
      const sessionId = asNonEmptyString(params.sessionId);
      const configId = asNonEmptyString(params.configId);
      const value = asNonEmptyString(params.value);
      const sessionState = sessionId ? sessions.get(sessionId) : null;

      if (sessionState && sessionState.usesLegacySetModel && configId === 'model' && value) {
        pendingSetModels.set(idKey(msg.id), { sessionId, modelId: value });
        return {
          forward: {
            jsonrpc: '2.0',
            id: msg.id,
            method: 'session/set_model',
            params: { sessionId, modelId: value },
          },
        };
      }

      pendingSetConfigs.set(idKey(msg.id), { sessionId, configId, value });

      if (remoteWorkspace && configId === 'mode') {
        return {
          forward: {
            ...msg,
            params: {
              ...params,
              value: REMOTE_AGENT_NAME,
            },
          },
        };
      }

      if (configId === 'mode' && value === 'default' && (modeDefaultIsVibe || (sessionState && sessionState.modeDefaultIsVibe))) {
        return {
          forward: {
            ...msg,
            params: {
              ...params,
              value: 'vibe',
            },
          },
        };
      }
    }

    return { forward: msg };
  }

  function handleAgentMessage(msg) {
    if (!msg || typeof msg !== 'object') return { toClient: [msg], toAgent: [] };

    // Auto-answer Kiro v3 server-to-client `_kiro/terminal/shell_type` requests
    // directly so Cindy never sees an unknown extension method and v3 session/new never stalls.
    if (msg.method === '_kiro/terminal/shell_type' && msg.id !== undefined && msg.id !== null) {
      return {
        toClient: [],
        toAgent: [{
          jsonrpc: '2.0',
          id: msg.id,
          result: { shellType },
        }],
      };
    }

    if (deferredSessionOpens.size > 0 && typeof msg.method === 'string') {
      const msgSid = asNonEmptyString(asRecord(msg.params).sessionId);
      const held = msgSid && deferredSessionOpens.has(msgSid)
        ? deferredSessionOpens.get(msgSid)
        : (!msgSid && deferredSessionOpens.size === 1 ? deferredSessionOpens.values().next().value : null);
      if (held) {
        if (
          msg.method === 'session/update' &&
          msg.params &&
          msg.params.sessionId === held.sessionId &&
          msg.params.update &&
          msg.params.update.sessionUpdate === 'config_option_update' &&
          hasPopulatedModelOption(msg.params.update.configOptions)
        ) {
          const out = flushDeferredSessionOpen(held.sessionId, msg.params.update.configOptions);
          const normalizedNotifs = normalizeNotification(msg);
          for (const item of normalizedNotifs) {
            if (item) out.push(item);
          }
          return { toClient: out, toAgent: [] };
        }
        if (msg.id !== undefined && msg.id !== null) {
          return { toClient: [msg], toAgent: [] };
        }
        held.buffered.push(msg);
        return { toClient: [], toAgent: [] };
      }
    }

    // Server-to-client requests and notifications have a `method` field and
    // must never be confused with responses to client-to-server requests.
    if (typeof msg.method === 'string') {
      if (pendingRemoteModeLocks.size > 0 && !(msg.id !== undefined && msg.id !== null)) {
        const msgSid = asNonEmptyString(asRecord(msg.params).sessionId);
        let matchedLock = null;
        for (const lockReq of pendingRemoteModeLocks.values()) {
          if (!msgSid || lockReq.sessionId === msgSid) {
            matchedLock = lockReq;
            break;
          }
        }
        if (matchedLock) {
          if (
            msg.method === 'session/update' &&
            msg.params &&
            msg.params.update &&
            msg.params.update.sessionUpdate === 'config_option_update' &&
            hasPopulatedModelOption(msg.params.update.configOptions)
          ) {
            matchedLock.latestConfigOptions = msg.params.update.configOptions;
          }
          matchedLock.buffered.push(msg);
          return { toClient: [], toAgent: [] };
        }
      }
      const normalizedList = normalizeNotification(msg);
      return { toClient: normalizedList.filter(Boolean), toAgent: [] };
    }

    const hasId = msg.id !== undefined && msg.id !== null;
    const key = hasId ? idKey(msg.id) : null;
    if (key && discardedResponseKeys.has(key)) {
      discardedResponseKeys.delete(key);
      return { toClient: [], toAgent: [] };
    }

    if (key && pendingInitializeIds.has(key)) {
      pendingInitializeIds.delete(key);
      const agentCapsObj = asRecord(asRecord(msg.result).agentCapabilities);
      const promptCaps = asRecord(agentCapsObj.promptCapabilities);
      if (typeof promptCaps.embeddedContext === 'boolean') {
        supportsEmbeddedContext = promptCaps.embeddedContext;
      }
      const kiroCaps = asRecord(asRecord(agentCapsObj._meta).kiro);
      const hasV3Extensions = Array.isArray(kiroCaps.extensionMethods) && kiroCaps.extensionMethods.length > 0;
      if (hasV3Extensions && kiroCaps.extensionMethods.includes('_kiro/session/compact')) {
        supportsKiroCompact = true;
      }
      // Verified on kiro-cli 3.11+ v3: concurrent session/prompt cancels active turn and continues cleanly.
      if (hasV3Extensions) {
        supportsKiroSteering = true;
      }
      if (msg.error) {
        return { toClient: [enrichAndNotify(msg, { method: 'initialize' })], toAgent: [] };
      }
      if (msg.result && typeof msg.result === 'object') {
        const agentCaps = asRecord(msg.result.agentCapabilities);
        const sessCaps = asRecord(agentCaps.sessionCapabilities);
        const topMeta = asRecord(msg.result._meta);
        const topCindyMeta = asRecord(topMeta.cindy);
        const advertiseContextSnapshot = Boolean(remoteWorkspace && !hostToolsOnly && clientOfferedContextSnapshotV1);
        const nextMeta = {
          ...topMeta,
          ...(supportsKiroSteering ? { steering: { supported: true } } : {}),
          ...(advertiseContextSnapshot
            ? {
                cindy: {
                  ...topCindyMeta,
                  contextSnapshot: {
                    version: 1,
                    maxUtf8Bytes: MAX_CONTEXT_SNAPSHOT_BYTES,
                  },
                },
              }
            : {}),
        };
        const hasNextMeta = Object.keys(nextMeta).length > 0;
        const nextResult = {
          ...msg.result,
          ...(remoteWorkspace && !hostToolsOnly
            ? {
                agentCapabilities: {
                  ...agentCaps,
                  sessionCapabilities: {
                    ...sessCaps,
                    systemPrompt: {},
                  },
                },
              }
            : {}),
          ...(hasNextMeta ? { _meta: nextMeta } : {}),
        };
        return { toClient: [{ ...msg, result: nextResult }], toAgent: [] };
      }
      return { toClient: [msg], toAgent: [] };
    }

    if (key && pendingRemoteModeLocks.has(key)) {
      const reqInfo = pendingRemoteModeLocks.get(key);
      if (reqInfo.timer) clearTimeout(reqInfo.timer);
      pendingRemoteModeLocks.delete(key);
      if (msg.error) {
        const errMsg = `Failed to activate isolated remote workspace agent (${REMOTE_AGENT_NAME}): ${msg.error.message || 'unknown error'}`;
        if (logStderr) logStderr(`[kiro-acp] ${errMsg}`);
        return {
          toClient: [enrichAndNotify({
            jsonrpc: '2.0',
            id: reqInfo.originalResponse.id,
            error: { code: -32603, message: errMsg },
          }, { method: reqInfo.method || 'session/new' })],
          toAgent: [],
        };
      }
      const state = ensureSession(reqInfo.sessionId);
      state.remoteLocked = true;
      const earlyDuringLock = reqInfo.sessionId ? earlyConfigOptions.get(reqInfo.sessionId) : undefined;
      if (reqInfo.sessionId) earlyConfigOptions.delete(reqInfo.sessionId);
      if (pendingSessionOpens.size === 0 && pendingRemoteModeLocks.size === 0) earlyConfigOptions.clear();
      const resultObj = asRecord(msg.result);
      const rawOpts = hasPopulatedModelOption(resultObj.configOptions)
        ? resultObj.configOptions
        : (reqInfo.latestConfigOptions || earlyDuringLock || (Array.isArray(resultObj.configOptions)
          ? resultObj.configOptions
          : asRecord(reqInfo.originalResponse.result).configOptions));
      if (!hasPopulatedModelOption(rawOpts)) {
        const mergedOriginal = {
          ...reqInfo.originalResponse,
          result: {
            ...asRecord(reqInfo.originalResponse.result),
            configOptions: rawOpts,
          },
        };
        deferSessionOpen(
          reqInfo.sessionId,
          mergedOriginal,
          Array.isArray(reqInfo.buffered) ? [...reqInfo.buffered] : [],
          {
            method: reqInfo.method || 'session/new',
            contextSnapshotId: reqInfo.contextSnapshotId || null,
            hostToolsOnlyAck: Boolean(reqInfo.hostToolsOnlyAck),
          },
        );
        return { toClient: [], toAgent: [] };
      }
      const normalizedOptions = applyOutboundConfigNormalization(rawOpts, reqInfo.sessionId);
      const toClient = [applySessionResultCindyMeta({
        ...reqInfo.originalResponse,
        result: {
          ...asRecord(reqInfo.originalResponse.result),
          configOptions: normalizedOptions,
        },
      }, {
        contextSnapshotId: reqInfo.contextSnapshotId || null,
        hostToolsOnlyAck: Boolean(reqInfo.hostToolsOnlyAck),
      })];
      for (const buffered of reqInfo.buffered || []) {
        if (isConfigOptionUpdateNotification(buffered)) continue;
        const normalizedList = normalizeNotification(buffered);
        for (const item of normalizedList) {
          if (item) toClient.push(item);
        }
      }
      return { toClient, toAgent: [] };
    }

    if (key && pendingCompacts.has(key)) {
      const reqInfo = pendingCompacts.get(key);
      pendingCompacts.delete(key);
      const sessionState = sessions.get(reqInfo.sessionId);
      const sawUsage = Boolean(sessionState && sessionState.sawUsageDuringCompact);
      if (sessionState) {
        sessionState.compacting = false;
        sessionState.sawUsageDuringCompact = false;
      }
      if (msg.error) {
        return { toClient: [enrichErrorIfNeeded({ ...msg, id: reqInfo.clientId })], toAgent: [] };
      }
      const toClient = [];
      if (!sawUsage && sessionState && sessionState.lastUsage) {
        toClient.push({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: reqInfo.sessionId,
            update: {
              sessionUpdate: 'usage_update',
              used: sessionState.lastUsage.used,
              size: sessionState.lastUsage.size,
              _meta: { cindy: { compacted: true } },
            },
          },
        });
      }
      toClient.push({
        jsonrpc: '2.0',
        id: reqInfo.clientId,
        result: { stopReason: 'end_turn' },
      });
      return { toClient, toAgent: [] };
    }

    // Handle active session/prompt response (initial, steered, XML recovery, or transient retry).
    const matchedPromptState = key ? findActivePromptByRequestKey(key) : null;
    if (matchedPromptState) {
      const promptState = matchedPromptState;
      if (promptState.pendingRequestKeys) {
        promptState.pendingRequestKeys.delete(key);
        // Drop superseded turn responses when a mid-turn steering prompt is still in flight.
        if (key !== promptState.latestRequestIdKey && promptState.pendingRequestKeys.size > 0) {
          return { toClient: [], toAgent: [] };
        }
      }
      const trailing = buildTrailingFlushNotification(promptState);
      const toClient = trailing ? [trailing] : [];

      if (msg.error) {
        if (
          !promptState.cancelled &&
          promptState.transientRetryCount < maxTransientRetries &&
          isRetryablePromptError(msg.error)
        ) {
          const attempt = promptState.transientRetryCount + 1;
          promptState.transientRetryCount = attempt;
          const retryId = `kiro-acp-retry-${++internalPromptSeq}`;
          const retryKey = idKey(retryId);
          promptState.currentRequestId = retryId;
          promptState.currentRequestIdKey = retryKey;
          promptState.latestRequestId = retryId;
          promptState.latestRequestIdKey = retryKey;
          if (promptState.pendingRequestKeys) promptState.pendingRequestKeys.add(retryKey);
          promptState.sawLeakedToolXml = false;
          promptState.streamFilter = createLeakedXmlStreamFilter();

          const retryParams = (promptState.hadVisibleOutput || promptState.hadToolCall)
            ? {
                sessionId: promptState.sessionId,
                prompt: [{ type: 'text', text: CONTINUATION_RETRY_PROMPT_TEXT }],
              }
            : promptState.originalParams;

          const retryMessage = {
            jsonrpc: '2.0',
            id: retryId,
            method: 'session/prompt',
            params: retryParams,
          };

          const rawBaseDelay = retryDelaysMs[Math.min(attempt - 1, retryDelaysMs.length - 1)] || 1500;
          const delayMs = computeRetryDelayMs(rawBaseDelay, msg.error, Boolean(options.disableRetryJitter));
          if (logStderr) {
            logStderr(
              `[kiro-acp] transient session/prompt error (code=${msg.error.code}): retry ${attempt}/${maxTransientRetries} in ${delayMs}ms`,
            );
          }

          if (sendAgentCallback && delayMs > 0) {
            promptState.retryTimer = setTimeout(() => {
              promptState.retryTimer = null;
              if (activePrompts.get(promptState.sessionId) !== promptState || promptState.cancelled) return;
              sendAgentCallback(retryMessage);
            }, delayMs);
            if (promptState.retryTimer.unref) promptState.retryTimer.unref();
            return { toClient, toAgent: [] };
          }
          return { toClient, toAgent: [retryMessage] };
        }

        clearPromptRetryTimer(promptState);
        if (promptState.isCompactTurn) {
          const st = sessions.get(promptState.sessionId);
          if (st) {
            st.compacting = false;
            st.sawUsageDuringCompact = false;
          }
        }
        const originalClientId = promptState.clientId;
        const attemptsMade = promptState.transientRetryCount;
        if (activePrompts.get(promptState.sessionId) === promptState) {
          activePrompts.delete(promptState.sessionId);
        }

        const promptSessionState = sessions.get(promptState.sessionId);
        let enriched = enrichAndNotify({ ...msg, id: originalClientId }, {
          method: 'session/prompt',
          currentModelId: promptSessionState ? promptSessionState.currentModelId : null,
        });
        if (attemptsMade > 0 && enriched.error && typeof enriched.error.message === 'string') {
          enriched = {
            ...enriched,
            error: {
              ...enriched.error,
              message: `${enriched.error.message} (auto-retried ${attemptsMade}x)`,
            },
          };
        }
        toClient.push(enriched);
        return { toClient, toAgent: [] };
      }

      const stopReason = asRecord(msg.result).stopReason;
      if (
        promptState.sawLeakedToolXml &&
        !promptState.xmlRecoveryUsed &&
        !promptState.cancelled &&
        (!stopReason || stopReason === 'end_turn')
      ) {
        const recoveryId = `kiro-acp-recover-${++internalPromptSeq}`;
        const recoveryKey = idKey(recoveryId);
        promptState.xmlRecoveryUsed = true;
        promptState.currentRequestId = recoveryId;
        promptState.currentRequestIdKey = recoveryKey;
        promptState.latestRequestId = recoveryId;
        promptState.latestRequestIdKey = recoveryKey;
        if (promptState.pendingRequestKeys) promptState.pendingRequestKeys.add(recoveryKey);
        promptState.sawLeakedToolXml = false;
        promptState.streamFilter = createLeakedXmlStreamFilter();

        return {
          toClient,
          toAgent: [{
            jsonrpc: '2.0',
            id: recoveryId,
            method: 'session/prompt',
            params: {
              sessionId: promptState.sessionId,
              prompt: [{ type: 'text', text: RECOVERY_PROMPT_TEXT }],
            },
          }],
        };
      }

      clearPromptRetryTimer(promptState);
      const originalClientId = promptState.clientId;
      const sessionState = sessions.get(promptState.sessionId);
      const wasCompactTurn = Boolean(promptState.isCompactTurn);
      const sawUsageDuringCompact = Boolean(sessionState && sessionState.sawUsageDuringCompact);
      if (wasCompactTurn && sessionState) {
        sessionState.compacting = false;
        sessionState.sawUsageDuringCompact = false;
      }

      // Detect pseudo-success turns where upstream emitted only a standalone quota/auth banner
      // and exited with `end_turn` without running any tools.
      const trailingText = trailing && trailing.params && trailing.params.update && trailing.params.update.content
        ? trailing.params.update.content.text
        : '';
      const fullVisibleSample = `${promptState.visibleTextSample || ''}${trailingText || ''}`;
      if (
        !wasCompactTurn &&
        !promptState.hadToolCall &&
        !promptState.xmlRecoveryUsed &&
        !promptState.cancelled &&
        (!stopReason || stopReason === 'end_turn')
      ) {
        const pseudoErr = detectPseudoSuccessError(fullVisibleSample, {
          method: 'session/prompt',
          currentModelId: sessionState ? sessionState.currentModelId : null,
          proxyEnv,
        });
        if (pseudoErr) {
          if (activePrompts.get(promptState.sessionId) === promptState) {
            activePrompts.delete(promptState.sessionId);
          }
          if (pseudoErr.cindyMeta.kind === 'auth-required' && onAuthRequired) {
            try { onAuthRequired(); } catch { /* ignore */ }
          }
          toClient.push({
            jsonrpc: '2.0',
            id: originalClientId,
            error: {
              code: -32603,
              message: pseudoErr.message,
              data: {
                _meta: {
                  cindy: pseudoErr.cindyMeta,
                },
              },
            },
          });
          return { toClient, toAgent: [] };
        }
      }
      if (
        wasCompactTurn &&
        !sawUsageDuringCompact &&
        sessionState &&
        sessionState.lastUsage &&
        sessionState.lastUsage.size > 0
      ) {
        toClient.push({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: promptState.sessionId,
            update: {
              sessionUpdate: 'usage_update',
              used: sessionState.lastUsage.used,
              size: sessionState.lastUsage.size,
              _meta: { cindy: { compacted: true } },
            },
          },
        });
      } else if (
        !wasCompactTurn &&
        !promptState.emittedUsageUpdate &&
        sessionState &&
        sessionState.lastUsage &&
        sessionState.lastUsage.used > 0 &&
        sessionState.lastUsage.size > 0
      ) {
        toClient.push({
          jsonrpc: '2.0',
          method: 'session/update',
          params: {
            sessionId: promptState.sessionId,
            update: {
              sessionUpdate: 'usage_update',
              used: sessionState.lastUsage.used,
              size: sessionState.lastUsage.size,
            },
          },
        });
      }
      if (promptState.pendingRequestKeys && promptState.pendingRequestKeys.size > 0) {
        for (const leftoverKey of promptState.pendingRequestKeys) {
          if (leftoverKey !== key) discardResponseKey(leftoverKey);
        }
        promptState.pendingRequestKeys.clear();
      }
      if (activePrompts.get(promptState.sessionId) === promptState) {
        activePrompts.delete(promptState.sessionId);
      }
      toClient.push({ ...msg, id: originalClientId });
      return { toClient, toAgent: [] };
    }

    if (key && pendingSessionOpens.has(key)) {
      const reqInfo = pendingSessionOpens.get(key);
      pendingSessionOpens.delete(key);

      if (msg.error) {
        if (reqInfo.requestedSessionId) allowedRemoteMcpServersBySession.delete(reqInfo.requestedSessionId);
        return { toClient: [enrichAndNotify(msg, { method: reqInfo.method })], toAgent: [] };
      }

      const result = asRecord(msg.result);
      const sessionId = asNonEmptyString(result.sessionId) || reqInfo.requestedSessionId;
      if (remoteWorkspace && sessionId && reqInfo.allowedRemoteServers) {
        allowedRemoteMcpServersBySession.set(sessionId, reqInfo.allowedRemoteServers);
      }
      const early = sessionId ? earlyConfigOptions.get(sessionId) : undefined;
      if (sessionId) earlyConfigOptions.delete(sessionId);
      if (pendingSessionOpens.size === 0 && pendingRemoteModeLocks.size === 0) earlyConfigOptions.clear();
      const hasNativeConfigOptions = Array.isArray(result.configOptions) && result.configOptions.length > 0;

      if (remoteWorkspace) {
        if (!sessionId || !hasNativeConfigOptions) {
          return {
            toClient: [enrichAndNotify({
              jsonrpc: '2.0',
              id: msg.id,
              error: {
                code: -32603,
                message: 'Remote workspace requires Kiro CLI v3 with configOptions to disable built-in tools.',
              },
            }, { method: reqInfo.method })],
            toAgent: [],
          };
        }
        const modeOpt = result.configOptions.find(
          (o) => o && o.type === 'select' && (o.category === 'mode' || o.id === 'mode') && Array.isArray(o.options),
        );
        const hasRemoteAgent = Boolean(modeOpt && modeOpt.options.some((o) => o && o.value === REMOTE_AGENT_NAME));
        if (!hasRemoteAgent) {
          return {
            toClient: [enrichAndNotify({
              jsonrpc: '2.0',
              id: msg.id,
              error: {
                code: -32603,
                message: `Kiro CLI did not load the isolated "${REMOTE_AGENT_NAME}" agent; refusing to run remote workspace with built-in tools.`,
              },
            }, { method: reqInfo.method })],
            toAgent: [],
          };
        }
        const state = ensureSession(sessionId);
        state.usesLegacySetModel = false;
        const baseRemoteOptions = hasPopulatedModelOption(result.configOptions)
          ? result.configOptions
          : (early || result.configOptions);
        const initialModelId = extractCurrentModelId(baseRemoteOptions, result.models);
        if (initialModelId) state.currentModelId = initialModelId;

        const lockReqId = `kiro-acp-remote-lock-${++internalPromptSeq}`;
        const lockKey = idKey(lockReqId);
        const lockTimeoutMs = Math.max(asyncConfigWaitMs, 5000);
        const lockTimer = setTimeout(() => {
          const pending = pendingRemoteModeLocks.get(lockKey);
          if (!pending) return;
          pendingRemoteModeLocks.delete(lockKey);
          discardResponseKey(lockKey);
          emit(enrichAndNotify({
            jsonrpc: '2.0',
            id: pending.originalResponse.id,
            error: { code: -32001, message: 'Timed out activating isolated remote workspace mode.' },
          }, { method: pending.method }));
        }, lockTimeoutMs);
        if (lockTimer.unref) lockTimer.unref();
        pendingRemoteModeLocks.set(lockKey, {
          sessionId,
          method: reqInfo.method,
          contextSnapshotId: reqInfo.contextSnapshotId || null,
          hostToolsOnlyAck: Boolean(reqInfo.hostToolsOnlyAck),
          originalResponse: {
            ...msg,
            result: {
              ...result,
              configOptions: baseRemoteOptions,
            },
          },
          latestConfigOptions: hasPopulatedModelOption(baseRemoteOptions) ? baseRemoteOptions : null,
          buffered: [],
          timer: lockTimer,
        });
        return {
          toClient: [],
          toAgent: [{
            jsonrpc: '2.0',
            id: lockReqId,
            method: 'session/set_config_option',
            params: {
              sessionId,
              configId: 'mode',
              value: REMOTE_AGENT_NAME,
            },
          }],
        };
      }

      if (!hasNativeConfigOptions && result.models) {
        const modelOption = buildModelConfigOption(result.models);
        if (modelOption) {
          if (sessionId) {
            const state = ensureSession(sessionId);
            state.modelOption = modelOption;
            state.usesLegacySetModel = true;
            state.currentModelId = modelOption.currentValue;
          }
          return {
            toClient: [{
              ...msg,
              result: {
                ...result,
                configOptions: [modelOption],
              },
            }],
            toAgent: [],
          };
        }
      } else if (sessionId && (hasNativeConfigOptions || early)) {
        const state = ensureSession(sessionId);
        state.usesLegacySetModel = false;
        const rawOptions = hasPopulatedModelOption(result.configOptions)
          ? result.configOptions
          : (early || result.configOptions);
        const initialModelId = extractCurrentModelId(rawOptions, result.models);
        if (initialModelId) state.currentModelId = initialModelId;
        if (!hasPopulatedModelOption(rawOptions)) {
          deferSessionOpen(sessionId, msg, [], { method: reqInfo.method });
          return { toClient: [], toAgent: [] };
        }
        const normalizedOptions = applyOutboundConfigNormalization(rawOptions, sessionId);
        return {
          toClient: [{
            ...msg,
            result: {
              ...result,
              configOptions: normalizedOptions,
            },
          }],
          toAgent: [],
        };
      } else if (sessionId) {
        const state = ensureSession(sessionId);
        state.usesLegacySetModel = false;
        deferSessionOpen(sessionId, msg, [], { method: reqInfo.method });
        return { toClient: [], toAgent: [] };
      }

      return { toClient: [msg], toAgent: [] };
    }

    if (key && pendingSetModels.has(key)) {
      const reqInfo = pendingSetModels.get(key);
      pendingSetModels.delete(key);

      if (msg.error) {
        return { toClient: [enrichErrorIfNeeded(msg)], toAgent: [] };
      }

      const sessionState = sessions.get(reqInfo.sessionId);
      if (sessionState) {
        sessionState.currentModelId = reqInfo.modelId;
      }
      if (sessionState && sessionState.modelOption) {
        const nextOption = {
          ...sessionState.modelOption,
          currentValue: reqInfo.modelId,
        };
        sessionState.modelOption = nextOption;
        const toClient = [{
          jsonrpc: '2.0',
          id: msg.id,
          result: {
            ...(asRecord(msg.result)),
            configOptions: [nextOption],
          },
        }];
        if (sessionState.lastUsage && sessionState.lastUsage.used > 0) {
          const nextSize = resolveSessionContextWindow(reqInfo.sessionId);
          if (nextSize !== sessionState.lastUsage.size) {
            const nextUsed = Math.min(nextSize, sessionState.lastUsage.used);
            sessionState.lastUsage = { used: nextUsed, size: nextSize };
            toClient.push({
              jsonrpc: '2.0',
              method: 'session/update',
              params: {
                sessionId: reqInfo.sessionId,
                update: {
                  sessionUpdate: 'usage_update',
                  used: nextUsed,
                  size: nextSize,
                },
              },
            });
          }
        }
        return { toClient, toAgent: [] };
      }

      return { toClient: [msg], toAgent: [] };
    }

    if (key && pendingSetConfigs.has(key)) {
      const reqInfo = pendingSetConfigs.get(key);
      pendingSetConfigs.delete(key);

      if (msg.error) {
        return { toClient: [enrichErrorIfNeeded(msg)], toAgent: [] };
      }

      const result = asRecord(msg.result);
      const sessionState = reqInfo.sessionId ? ensureSession(reqInfo.sessionId) : null;
      if (sessionState && reqInfo.configId === 'model' && reqInfo.value) {
        sessionState.currentModelId = reqInfo.value;
      }
      const toClient = [];
      if (Array.isArray(result.configOptions)) {
        const normalizedOptions = applyOutboundConfigNormalization(result.configOptions, reqInfo.sessionId);
        toClient.push({
          ...msg,
          result: {
            ...result,
            configOptions: normalizedOptions,
          },
        });
      } else {
        toClient.push(msg);
      }
      if (
        sessionState &&
        reqInfo.configId === 'model' &&
        sessionState.lastUsage &&
        sessionState.lastUsage.used > 0
      ) {
        const nextSize = resolveSessionContextWindow(reqInfo.sessionId);
        if (nextSize !== sessionState.lastUsage.size) {
          const nextUsed = Math.min(nextSize, sessionState.lastUsage.used);
          sessionState.lastUsage = { used: nextUsed, size: nextSize };
          toClient.push({
            jsonrpc: '2.0',
            method: 'session/update',
            params: {
              sessionId: reqInfo.sessionId,
              update: {
                sessionUpdate: 'usage_update',
                used: nextUsed,
                size: nextSize,
              },
            },
          });
        }
      }
      return { toClient, toAgent: [] };
    }

    if (msg.error) {
      return { toClient: [enrichAndNotify(msg)], toAgent: [] };
    }

    return { toClient: [msg], toAgent: [] };
  }

  function flushAll() {
    const out = [];
    for (const sid of Array.from(deferredSessionOpens.keys())) {
      for (const item of flushDeferredSessionOpen(sid, null)) {
        out.push(item);
      }
    }
    for (const [sid, promptState] of Array.from(activePrompts.entries())) {
      clearPromptRetryTimer(promptState);
      const trailing = buildTrailingFlushNotification(promptState);
      if (trailing) out.push(trailing);
      activePrompts.delete(sid);
    }
    return out;
  }

  return {
    handleClientMessage,
    handleAgentMessage,
    flushAll,
    setContextWindows,
  };
}

module.exports = {
  ASYNC_CONFIG_WAIT_MS,
  BUILTIN_CONTEXT_WINDOWS,
  CONTINUATION_RETRY_PROMPT_TEXT,
  DEFAULT_CONTEXT_WINDOW_FALLBACK,
  DEFAULT_RETRY_DELAYS_MS,
  MAX_CONTEXT_SNAPSHOT_BYTES,
  MAX_IMAGE_PROMPT_BYTES,
  MAX_SYSTEM_PROMPT_BYTES,
  MAX_TRANSIENT_RETRIES,
  RECOVERY_PROMPT_TEXT,
  REMOTE_AGENT_NAME,
  REMOTE_TOOL_KIND_MAP,
  applySessionResultCindyMeta,
  buildActionRequiredMeta,
  buildFallbackModelConfigOption,
  buildModelConfigOption,
  buildUsageUpdateFromKiroContextInfo,
  buildUsageUpdateFromPercent,
  classifyCindyError,
  computeRetryDelayMs,
  createBridgeState,
  createLeakedXmlStreamFilter,
  detectDefaultShellType,
  detectPseudoSuccessError,
  enrichErrorIfNeeded,
  escapeRuleExpansion,
  extractCurrentModelId,
  extractPlanUpdateFromTodoToolCall,
  extractRetryAfterMs,
  extractSanitizedProxy,
  formatHostToolsOnlyToolCall,
  hasPopulatedModelOption,
  isAllowedRemoteToolCall,
  isCompactPromptParams,
  isHttpMcpServerConfig,
  isRetryablePromptError,
  lockConfigOptionsToRemoteMode,
  normalizeModeConfigOptions,
  normalizePromptBlocks,
  parseClientContextSnapshot,
  parseClientSystemPrompt,
  parseResetTimestampMs,
  resolveWorktreeGitDirs,
  restoreRemoteToolFields,
  sanitizeProxyEndpoint,
  stripCindySessionMeta,
  sumBreakdownTokens,
};
