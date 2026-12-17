# Amazon Kiro (ACP) · Cindy 执行引擎插件

通过 Agent Client Protocol（ACP）将本机安装的 Amazon Kiro 命令行工具（`kiro-cli`）接入 Cindy，作为独立模型供应商与任务执行引擎使用。

## 核心能力（v2.0.0）

- **独立供应商与多账号池**：支持在「设置 → 模型供应商 → Amazon Kiro」添加和管理多个目录隔离账号（Google、GitHub、AWS Builder ID 设备码登录）。每个账号通过 `--cindy-account-dir` 严格隔离凭据、配置与历史，并在登录前后执行空目录隔离校验（异常直接以退出码 `77` 退出，绝不静默回落默认账号）。
- **远程工作区与跨账号访客隔离**：
  - `--cindy-remote-workspace`：在独立临时沙箱中锁定 `cindy-remote` 代理，彻底禁用 Kiro 自带读写与终端工具，仅允许调用当前会话挂载的 Cindy MCP 工具。
  - `--cindy-guest-workspace`：额外构造隔离访客主目录，仅链接当前活跃账号凭据库，完全隐藏分享者的个人技能、自定义代理、配置与会话历史，并禁用 `session/list`（返回 `-32601`）。
  - **远程 MCP 并发预热与零解析流式代理**：建会话阶段并发预热远程 HTTP MCP 服务并由环回代理瞬时重放握手，自动化解工具重名冲突；普通 `tools/call` 响应采用零解析直通流式转发，消除大载荷内存与耗时开销。
  - **会话级 `systemPrompt` 透传**：按规范校验（`mode: "append"`、不超过 `32 KiB`）并转义 `@[` 规则展开后注入隔离代理指令。
- **Kiro v3 完整原生体验**：
  - 默认自动优先启用 `v3` 引擎（设置页支持 `自动 / v3 / v2` 一键切换），自动应答 `_kiro/terminal/shell_type`。
  - 实时同步各模型上下文窗口（`164K–1M`）、每轮上下文占用环与一键 `/compact` 压缩。
  - 经真机实测验证的 `v3` 轮次中并发转向（`_session/steering`），仅在 `v3` 引擎下声明。
  - 自动将 `todo_list` / `todo` 映射为 Cindy 任务进度清单（`plan`），并自动校验放行关联 Git 工作树目录。
  - 流式漏标 XML 过滤器（完整保护多反引号与 `~~~` 代码块）+ 单次自动纠偏 + 带抖动和 `Retry-After` 感知的瞬时错误重试。
- **性能与配额节流**：
  - `--version` 与 `whoami` 并行探测、在途请求合并、活跃 5 分钟 / 空闲 60 分钟缓存、渐进式用量预览、异步独立活跃时间戳文件（消除并发写覆盖竞争）以及跨进程持久化指数退避。
- **一键升级与全平台四语言支持**：
  - 在设置页直接检查 `kiro-cli` 更新并原地升级（自动脱敏日志并回检版本）。
  - 加固 Windows `.cmd`/`.bat` 白名单安全启动与整树进程清理，扩充 macOS / Windows / Linux 常见安装路径发现，内置完整中/英/日/韩四语言界面。

## 快速开始

1. 安装 [Kiro CLI](https://kiro.dev/cli/)（`kiro-cli`）。
2. 在 Cindy「设置 → 模型供应商 → Amazon Kiro」添加账号，或在终端运行 `kiro-cli login`。
3. 打开本插件设置页核对版本、检查 CLI 更新、切换引擎模式或配置自定义路径。
