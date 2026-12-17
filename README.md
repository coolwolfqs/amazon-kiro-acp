# Amazon Kiro (ACP) for Cindy

Run Cindy tasks with the locally installed Amazon Kiro CLI (`kiro-cli`) over the Agent Client Protocol (ACP).

## Key Features (v2.2.3)

- **Multi-Account Pool & Enterprise Pro Sign-In**: Add and manage isolated Kiro accounts (Google, GitHub, AWS Builder ID, and AWS IAM Identity Center Pro with optional start URL/region configuration) under **Settings → Model Providers → Amazon Kiro**. Each account uses a strictly isolated `--cindy-account-dir` with pre- and post-auth isolation verification (fail-closed exit code `77`, never falls back to default credentials).
- **Remote, Cross-Account Guest & Host-Tools-Only App Modes**:
  - `--cindy-remote-workspace`: Runs inside an ephemeral sandbox locked to `cindy-remote` with all built-in local file/shell tools disabled, allowing only attached session MCP tools.
  - `--cindy-guest-workspace`: Adds an isolated guest `HOME` linking only the active account's credential store while hiding the host's personal skills, agents, settings, and sessions, and disables `session/list` (`-32601`).
  - `--cindy-host-tools-only` (`hostToolsOnly: true`): Enforces single-HTTP-MCP app isolation, binds all Kiro session storage strictly inside `_meta.cindy.storageDirectory` (refusing to resume outside sessions), reports tools as `mcp:<server>:<tool>`, and confirms `_meta.cindy.hostToolsOnly: true` only after isolation succeeds.
  - **Cindy Context Snapshot v1 & `systemPrompt` Forwarding**: Negotiates `_meta.cindy.contextSnapshot` (`version: 1`, `<= 32 KiB`) with idempotent installation and `{ snapshotId }` receipts, plus `systemPrompt` fallback with `@[` rule-expansion escaping.
  - **Parallel MCP Pre-Warming & Zero-Parse Streaming Proxy**: Pre-warms remote HTTP/SSE MCP servers in parallel, dynamically learns Kiro built-in tools to resolve collisions, releases per-session routes on `session/close`, and streams `tools/call` responses with zero JSON re-parsing overhead.
- **Structured Error Recovery & Forward Protocol Resilience**:
  - Surfaces `error.data._meta.cindy` with `resetsAt` & `model` on `usage-limit`, sanitized `proxy` on `network-error`, 4-locale `action-required` with `open-plugin-settings`, pseudo-`end_turn` error banner detection, `auth-required` local cache invalidation, and `session/load`/`session/resume` legacy host compatibility guards.
  - Guarantees a `model` `configOption` fallback on `session/new` timeout, isolates local spawns in a dedicated empty `cwd`, and preserves forward passthrough for `subagents`, `elicitation/create`, `plan`, and unknown `_meta` fields.
- **Kiro v3 Native Experience**:
  - Automatic `v3` engine selection (with configurable `auto` / `v3` / `v2` switch in plugin settings) and built-in `_kiro/terminal/shell_type` responder.
  - Live context usage ring mapped to per-model context windows (`164K–1M`), per-turn `requestUsage` token deltas, model fallback logging, and native `/compact` bridging (`compacted: true`).
  - Verified mid-turn steering (`_session/steering` / `_meta.steering.supported: true` on v3 only), zero-leak model probing (`_kiro/session/delete`), live `todo_list` → `plan` mapping, and linked Git worktree detection.
  - Streaming leaked-XML tool-tag filter (preserving `` ``` `` and `~~~` fences) with single-shot recovery and jittered transient error retry (`Retry-After` aware).
- **Quota Sync, Diagnostics & Cross-Platform Support**:
  - Parallel `--version` + `whoami` detection, in-flight request coalescing, active 5-min / idle 60-min SWR caching (`cindy/harness-usage-preview`), one-click sanitized health diagnostics, and in-place `kiro-cli` updates.
  - Linear incremental scanning for streamed XML / SSE / update logs, extra binary-dir short caching, per-account/mode `listModels` concurrency isolation, and settings/main wait budgets covering slow `/usage` probes.
  - Safe Windows `.cmd`/`.bat` execution, process-group cleanup, expanded macOS/Windows/Linux binary discovery including `%LOCALAPPDATA%\Kiro-Cli`, 3-OS GitHub Actions CI, and complete English / Chinese / Japanese / Korean UI.

## Setup

1. Install [Kiro CLI](https://kiro.dev/cli/) (`kiro-cli`).
2. Sign in via **Settings → Model Providers → Amazon Kiro** or run `kiro-cli login` in your terminal.
3. Open the Amazon Kiro plugin settings to verify status, check CLI updates, adjust engine mode, or configure a custom executable path.
