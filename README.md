# Amazon Kiro (ACP) for Cindy

Run Cindy tasks with the locally installed Amazon Kiro CLI (`kiro-cli`) over the Agent Client Protocol (ACP).

## Key Features (v2.0.0)

- **Multi-Account Pool & Standalone Provider**: Add and manage isolated Kiro accounts (Google, GitHub, AWS Builder ID via device flow) under **Settings → Model Providers → Amazon Kiro**. Each account uses a strictly isolated `--cindy-account-dir` with pre- and post-auth isolation verification (fail-closed exit code `77`, never falls back to default credentials).
- **Remote & Cross-Account Guest Sharing**:
  - `--cindy-remote-workspace`: Runs inside an ephemeral sandbox locked to `cindy-remote` with all built-in local file/shell tools disabled, allowing only attached session MCP tools.
  - `--cindy-guest-workspace`: Adds an isolated guest `HOME` linking only the active account's credential store while hiding the host's personal skills, agents, settings, and sessions, and disables `session/list` (`-32601`).
  - **Parallel MCP Pre-Warming & Zero-Parse Streaming Proxy**: Pre-warms remote HTTP MCP servers in parallel and replays `initialize` + `tools/list` instantaneously over loopback, resolves tool-name collisions automatically, and streams `tools/call` responses with zero JSON re-parsing overhead.
  - **Session `systemPrompt` Forwarding**: Validates (`mode: "append"`, `<= 32 KiB`), escapes rule syntax (`@[`), and injects session instructions cleanly.
- **Kiro v3 Native Experience**:
  - Automatic `v3` engine selection (with configurable `auto` / `v3` / `v2` switch in plugin settings) and built-in `_kiro/terminal/shell_type` responder.
  - Live context usage ring mapped to per-model context windows (`164K–1M`) and native `/compact` bridging.
  - Verified mid-turn steering (`_session/steering` / `_meta.steering.supported: true` on v3 only).
  - Live `todo_list` / `todo` mapping to Cindy `plan` checklists and automatic linked Git worktree detection.
  - Streaming leaked-XML tool-tag filter (preserving `` ``` `` and `~~~` fences) with single-shot recovery and jittered transient error retry (`Retry-After` aware).
- **Quota Sync & Performance**:
  - Parallel `--version` + `whoami` detection, in-flight request coalescing, active 5-min / idle 60-min caching, stale-while-revalidate preview (`cindy/harness-usage-preview`), decoupled async activity tracking, and persistent exponential failure backoff.
- **One-Click CLI Updates & Cross-Platform Support**:
  - Check for updates (`kiro-cli update --check`) and upgrade in place (`kiro-cli update`) directly from plugin settings with sanitized live logs.
  - Safe Windows `.cmd`/`.bat` execution, process-group cleanup, expanded macOS/Windows/Linux binary discovery, and complete English / Chinese / Japanese / Korean UI.

## Setup

1. Install [Kiro CLI](https://kiro.dev/cli/) (`kiro-cli`).
2. Sign in via **Settings → Model Providers → Amazon Kiro** or run `kiro-cli login` in your terminal.
3. Open the Amazon Kiro plugin settings to verify status, check CLI updates, adjust engine mode, or configure a custom executable path.
