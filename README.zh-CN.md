# Amazon Kiro（ACP 执行引擎）

将本机安装的 **Amazon Kiro 命令行工具（`kiro-cli`）** 通过代理客户端协议（ACP）接入 Cindy，作为任务执行引擎，直接复用本机 Kiro 登录态与信用点额度。

## 安装与登录

1. 在本机安装 **Kiro CLI**：https://kiro.dev/cli/
2. 在终端完成一次登录：
   ```bash
   kiro-cli login
   ```
3. 确认登录状态：
   ```bash
   kiro-cli whoami
   ```
4. 在 Cindy 插件设置页确认状态为「已就绪」，即可在对话页选择 Amazon Kiro 模型开始使用。

## 配置与使用说明

- **自定义 `kiro-cli` 路径**：留空默认自动从系统 `PATH`、`~/.local/bin`、`/opt/homebrew/bin` 等目录查找；如安装在非默认位置，可填写绝对路径并点击「校验并保存」。
- **模型与对话页选项**：在「设置 → 模型供应商 → Amazon Kiro」中管理模型开关与默认模型；支持对话页模式菜单（逐项确认 / 自动审批 / 计划模式 / 全部允许）、模型分组与 14 个模型的思考深度滑杆。
- **账号余量查询**：零消耗读取本机 Kiro 套餐、月度主额度、赠金额度与重置日期，并同步展示在模型选择器、状态栏和插件设置页；内置活跃 5 分钟 / 空闲 60 分钟缓存，可在设置页点击「刷新余量」立即更新。
- **上下文占用环与 `/compact`**：实时上报各模型真实上下文窗口（`164K–1M`）与每轮占用 token，点亮对话页上下文环，并支持一键 `/compact` 调用 Kiro 原生压缩（`_kiro/session/compact`）。
- **允许被远程调用（同账号多电脑）**：开启插件设置里的「允许被远程调用」开关后，登录同一 Cindy 账号的其他电脑可免装调用本机 Kiro；远程任务会在独立临时空目录启动受限的 `cindy-remote` Agent，彻底关闭 Kiro 自带的本机读写/终端工具，仅放行 Cindy 传入的远程 MCP 工具（如 `cindy_exec`），绝不修改用户全局 `~/.kiro` 配置。

## 更新日志

### 1.3.1
- 修复远程工作区 `session/new` 在锁定 `cindy-remote` 模式期间收到异步 `config_option_update` 导致模型目录丢失的问题。
- 扩展流式工具 XML 过滤器的代码块保护：支持波浪号围栏（`~~~`）与任意长度（`>= 3`）反引号围栏，合法代码示例不再被误过滤。
- 为 `usage-cache.json` 与套餐识别加入当前登录账号指纹（`accountFingerprint`）隔离，切换账号不再混用旧额度缓存；额度刷新失败时保留 `stale` 过期提示。
- 加固本机 MCP 回环代理安全与稳定性：增加 `127.0.0.1` / `localhost` Host 校验（防 DNS rebinding）、10 MiB 请求体上限、上游请求超时与断连中止、重名服务前缀去重及工具标题精确后缀还原。
- 对齐 GitHub 官方仓审核与打包规范：移除 `settings.html` 中的 `color-scheme` CSS 限制、改用相对脚本路径、补全 `en` / `zh-CN` / `ja` / `ko` 四语言资源，并增加离线契约与核心单测。

### 1.3.0
- 修复 MCP 工具同名被覆盖：Kiro 按裸工具名暴露 MCP 工具，多个服务同名（如 Cindy 多个服务都用 `list_tools`/`call_tool` 入口）时只剩一个，其余静默不可用。入口新增本机回环代理：建会话前列出各 HTTP MCP 服务的工具，仅对跨服务重名或与 Kiro 内置工具重名的工具改名为 `<服务>__<工具名>`，调用时还原原名；无冲突的服务保持直连。工具卡片与审批标题还原为原名。可设环境变量 `KIRO_ACP_MCP_ALIAS=0` 关闭。

### 1.2.1
- 修复真实 Cindy 桌面端（握手 `clientInfo.name === "cindy"` 时 `kiro-cli 3.11+` 自动使用 v2 引擎）下上下文环不显示的问题：同时将 v2 的 `_kiro.dev/metadata`（`contextUsagePercentage`）与 v3 的 `session_info_update` 桥接为标准 ACP `usage_update`，并将 v2 的 `_kiro.dev/commands/available` 中的 `/compact` 映射为 Cindy 可识别的压缩能力。
- 修复同账号远程调用在 `clientInfo.name === "cindy"` 时可能降级到 v2 的问题：远程模式显式传入 `--agent-engine v3 --workspace-trust=trusted`，并在锁定 `cindy-remote` 后等待异步模型目录补齐。

### 1.2.0
- 新增同账号「允许被远程调用」（`remoteWorkspace: true`）：远程任务自动在临时空目录隔离运行、彻底关闭本机自带工具、仅放行 Cindy 远程 MCP 工具并还原 `cindy_exec` 工具名与参数。
- 修复对话页上下文环不显示的问题：确保每轮对话内必发标准 ACP `usage_update`，在百分比精度内优先上报精确分项 token 数。
- 修复设置页未正确识别 `context.uiLocale` 导致中文界面显示英文的问题，新增页内「自动 / 中文 / EN」临时切换与完整中英文配置和更新说明。

### 1.1.0
- 新增账号信用点余量查询（`reportsUsage` + 节流缓存 + 设置页余量卡片）及套餐显示。
- 新增各模型精确上下文窗口探测、实时上下文环桥接、`/compact` 原生压缩、对话页工作模式上报与模型分组。

### 1.0.1 / 1.0.0
- 首个公开市场版本：支持 Kiro CLI v2/v3 ACP 桥接、零消耗模型与思考深度探测、`vibe` ↔ `default` 权限模式兼容、流式异常 XML 过滤与瞬时网络报错自动退避重试。

## 安全说明

- 登录凭据完全由本机 `kiro-cli` 自行管理，本插件不读取、不存储任何令牌或密钥。
- 跨账号好友分享（`guestWorkspace`）当前默认 fail-closed 关闭，仅开放同账号多电脑远程调用。
