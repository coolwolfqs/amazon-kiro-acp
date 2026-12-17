# Amazon Kiro (ACP) · Cindy 执行引擎插件

通过 Agent Client Protocol（ACP）将本机安装的 Amazon Kiro 命令行工具（`kiro-cli`）接入 Cindy，作为独立模型供应商与任务执行引擎使用。

## 核心能力（v2.2.3）

- **独立供应商、多账号池与企业 Pro 登录**：支持在「设置 → 模型供应商 → Amazon Kiro」添加和管理多个目录隔离账号（Google、GitHub、AWS Builder ID 设备码、AWS IAM Identity Center Pro 企业登录，可在插件设置页预配 Start URL 与 AWS 区域）。每个账号通过 `--cindy-account-dir` 严格隔离凭据、配置与历史，并在登录前后执行空目录隔离校验（异常直接以退出码 `77` 退出，绝不静默回落默认账号）。
- **远程工作区、跨账号访客隔离与同账号本机应用限制模式**：
  - `--cindy-remote-workspace`：在独立临时沙箱中锁定 `cindy-remote` 代理，彻底禁用 Kiro 自带读写与终端工具，仅允许调用当前会话挂载的 Cindy MCP 工具。
  - `--cindy-guest-workspace`：额外构造隔离访客主目录，仅链接当前活跃账号凭据库，完全隐藏分享者的个人技能、自定义代理、配置与会话历史，并禁用 `session/list`（返回 `-32601`）。
  - `--cindy-host-tools-only`（`hostToolsOnly: true`）：强制单 HTTP MCP 服务接入，将会话历史严格绑定在 `_meta.cindy.storageDirectory`（拒绝恢复目录外会话），以 `mcp:<server>:<tool>` 规范标识应用工具，并在隔离生效后返回 `_meta.cindy.hostToolsOnly: true` 确认。
  - **Cindy 会话上下文快照 v1 与 `systemPrompt` 透传**：按 `§4.6.4.4` 协商 `_meta.cindy.contextSnapshot`（`version: 1`、`<= 32 KiB`），支持幂等安装与 `{ snapshotId }` 回执，以及 `systemPrompt` 降级与 `@[` 规则展开转义。
  - **远程 MCP 并发预热与零解析流式代理**：支持 HTTP/SSE 远程服务冲突代理与动态内置工具表采集，会话关闭自动释放路由，普通 `tools/call` 采用零解析直通流式转发。
- **结构化错误自愈与前瞻协议韧性**：
  - 完整上报 `error.data._meta.cindy`：`usage-limit` 附带 `resetsAt` 重置时间戳与 `model`、`network-error` 附带脱敏 `proxy`、新增四语 `action-required` 一键跳转插件设置、识别仅吐告警文本却 `end_turn` 的伪成功轮次、`auth-required` 自动联动失效本地账号缓存，并针对 `session/load`/`session/resume` 做好旧版 Cindy 兼容保护。
  - `session/new` 模型目录超时自动从缓存目录兜底生成 `model` 配置项；本机启动使用独立空工作目录避免共用 `TMPDIR`；完整无损透传 `subagents`、`elicitation/create`、`plan` 与未知 `_meta` 扩展字段。
- **Kiro v3 完整原生体验**：
  - 默认自动优先启用 `v3` 引擎（设置页支持 `自动 / v3 / v2` 一键切换），自动应答 `_kiro/terminal/shell_type`；探测完成后通过 `_kiro/session/delete` 零垃圾回收临时会话。
  - 实时同步各模型上下文窗口（`164K–1M`）、每轮上下文占用环、步级 `requestUsage`、模型回退记录与一键 `/compact` 压缩（`compacted: true`）。
  - 经真机实测验证的 `v3` 轮次中并发转向（`_session/steering`）、`todo_list` → `plan` 清单映射与关联 Git 工作树目录校验放行。
  - 流式漏标 XML 过滤器（完整保护多反引号与 `~~~` 代码块）+ 单次自动纠偏 + 带抖动和 `Retry-After` 感知的瞬时错误重试。
- **性能节流、一键诊断与三平台 CI**：
  - 并行探测、活跃 5 分钟 / 空闲 60 分钟 SWR 缓存与渐进预览、设置页一键脱敏健康诊断（含 Cindy 协议就绪度）、一键原地升级 `kiro-cli`，并接入 macOS / Linux / Windows 三平台 GitHub Actions CI；Windows 自动探测覆盖 `%LOCALAPPDATA%\Kiro-Cli` 安装目录。
  - 流式 XML / SSE / 更新日志线性增量处理、额外 bin 目录短缓存、`listModels` 按账号/模式隔离并发，设置页余量与主进程等待均覆盖慢 `/usage` 探测。

## 快速开始

1. 安装 [Kiro CLI](https://kiro.dev/cli/)（`kiro-cli`）。
2. 在 Cindy「设置 → 模型供应商 → Amazon Kiro」添加账号，或在终端运行 `kiro-cli login`。
3. 打开本插件设置页核对版本、检查 CLI 更新、切换引擎模式或配置自定义路径。
