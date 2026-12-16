# Amazon Kiro (ACP)

Connects the locally installed **Amazon Kiro CLI (`kiro-cli`)** to Cindy as an ACP task execution engine, using your local Kiro login and credit quota.

## Prerequisites & Setup

1. Install **Kiro CLI** on this computer: https://kiro.dev/cli/
2. Sign in once in your terminal:
   ```bash
   kiro-cli login
   ```
3. Verify login status:
   ```bash
   kiro-cli whoami
   ```
4. Open the **Amazon Kiro** plugin settings in Cindy to confirm status (`Ready`), discovered models, and credit balance.

## Configuration Guide

- **Custom `kiro-cli` Path**: Leave blank for automatic detection (`PATH`, `~/.local/bin`, `/opt/homebrew/bin`, etc.), or enter an absolute binary path and click **Save path**.
- **Model Selection & Efforts**: Manage enabled models and default choice under **Settings → Model Providers → Amazon Kiro**. Supported models expose native reasoning effort sliders in Cindy's chat page.
- **Credits & Quota**: Automatically reports your Kiro plan, remaining plan credits, trial/bonus credits, and reset dates to Cindy's model selector, status bar, and settings page without consuming credits (5-minute active TTL / 60-minute idle cache; click **Refresh quota** to force-refresh).
- **Context Ring & `/compact`**: Live context usage and exact per-model context windows (`164K–1M`) are bridged to Cindy's chat-page context ring every turn, and `/compact` invokes Kiro's native compaction (`_kiro/session/compact`).
- **Allow Remote Calls (Same-Account Computers)**: Enable **Allow remote calls** in the plugin settings to let your other computers signed in to the same Cindy account use this computer's Kiro CLI without installing it locally. Remote tasks launch inside an ephemeral empty temp directory with an isolated `cindy-remote` agent that disables all Kiro built-in local file/shell tools and allows only Cindy's remote MCP tools (`cindy_exec`, etc.).

## Changelog

### 1.3.1
- Fixed remote-workspace `session/new` async `config_option_update` race during `cindy-remote` mode locking so model catalogs arriving mid-lock are preserved and merged.
- Extended leaked tool-call XML fence protection to tilde fences (`~~~`) and variable-length backtick fences (`>= 3`).
- Scoped `usage-cache.json` and detected plan metadata to the current signed-in `accountFingerprint` so switching Kiro accounts never serves stale balances; preserved `stale` flag when quota refresh fails.
- Hardened the loopback MCP collision proxy (`Host` loopback check, 10 MiB body cap, upstream request timeout + abort on client disconnect, unique sanitized route prefixes, exact title suffix restore).
- Aligned with Cindy official repository review & packaging standards: removed `color-scheme:` from `settings.html`, switched to relative script path, completed 4-locale manifest declarations (`en`, `zh-CN`, `ja`, `ko`), and added offline contract & bridge/worker unit tests.

### 1.3.0
- Fix MCP tools silently shadowed when several servers expose the same name (Kiro exposes MCP tools by bare name). A loopback proxy lists each HTTP MCP server's tools before session start and renames only names that collide across servers or with Kiro built-ins to `<server>__<tool>`, mapping calls back; non-colliding servers stay direct. Tool card and approval titles show the original name. Set `KIRO_ACP_MCP_ALIAS=0` to disable.

### 1.2.1
- Fixed chat-page context ring on real Cindy Desktop (`clientInfo.name === "cindy"`, where `kiro-cli 3.11+` defaults to the v2 ACP engine): bridged both v2 `_kiro.dev/metadata` (`contextUsagePercentage`) and v3 `session_info_update` into standard ACP `usage_update`, and mapped v2 `_kiro.dev/commands/available` (`/compact`) to `available_commands_update`.
- Fixed remote workspace isolation under `clientInfo.name === "cindy"` by explicitly passing `--agent-engine v3 --workspace-trust=trusted` and waiting for async model catalog hydration after `cindy-remote` mode lock.

### 1.2.0
- Added same-account remote workspace support (`remoteWorkspace: true`): remote tasks launch in an isolated temp directory with built-in local tools disabled, allowing only Cindy-provided remote MCP tools and restoring `cindy_exec` tool names.
- Fixed chat-page context ring updates so every turn reliably reports `usage_update` with exact per-model context windows and smooth token increments.
- Fixed Chinese/English auto-detection in plugin settings (`context.uiLocale`), added an in-page Auto / 中文 / EN preview switcher, and expanded bilingual configuration & changelog docs.

### 1.1.0
- Added Kiro credit quota reporting (`reportsUsage` + throttled caching + settings quota card) and plan display in `accountStatus`.
- Added per-model context window discovery, live context usage bridging, native `/compact` support, chat-page work modes (`default` / `plan`), and model grouping.

### 1.0.1 / 1.0.0
- Initial public release with Kiro CLI v2/v3 ACP bridge, zero-credit model & effort probing, `vibe` ↔ `default` mode compatibility, leaked tool-call XML filtering, and transient network error auto-retry.

## Security Notes

- Credentials remain managed solely by `kiro-cli` on your computer; this plugin never reads or stores Kiro tokens.
- Cross-account friend sharing (`guestWorkspace`) is currently disabled fail-closed until full user-profile isolation is verified.
