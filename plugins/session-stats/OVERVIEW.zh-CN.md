为 Paseo 中所有 Provider 的对话提供实时吐字速度（tok/s）、首 Token 延迟（TTFT）、缓存命中率曲线、思考档位分布及 API 参考费用浮层。

## 工作方式

插件在聊天输入框底部（或工作区标题栏）添加一个紧凑速度胶囊，点击即可展开锚定式「会话统计」浮层，展示轮次与步数、实际模型、思考档位、累计 Token、缓存状态、平均/峰值/最近速度，以及近期吞吐与缓存命中率双线曲线图。

- **支持的 Provider**：对 Antigravity（AGY）提供完整只读 SQLite 与转录遥测，原生只读解析 LumenCortex SQLite 数据库（`$XDG_STATE_HOME/lumencortex/workspaces` 或 `~/.local/state/lumencortex/workspaces`），同时支持 Devin（`devin-acp`）、Claude Code、Codex、OMP、Pi、OpenCode 及通用 Paseo Provider 的本地日志、缓存新鲜度与用量统计。
- **与 `agy-telemetry` 自动共存去重**：同一台 Paseo daemon 同时安装本插件与 `agy-telemetry` 时，双方通过 `<paseoHome>/plugin-data/paseo-session-stats/owner.json` 共享 PID 心跳租约自动协商；`agy-telemetry` 运行时由其统一渲染底部拼接胶囊，本插件自动退让并停止重复轮询；停用或卸载 `agy-telemetry` 后本插件自动接管。

## 前置条件与使用

需要 macOS 或 Linux 上的 Paseo 0.18.2 及以上版本。打开任意 Agent 对话即可在输入框工具栏看到速度胶囊，点击查看详细会话统计；显示选项可在插件设置中调整。无需额外登录、API 密钥或构建步骤。

## 设置项、数据访问与限制

- **设置项**：支持切换 Token 单位、货币、参考计价口径、胶囊显示位置（输入框底部或工作区标题栏）及是否显示上下文胶囊。费用数值均为按参考单价估算，不代表官方账单。
- **数据访问**：daemon 以只读方式读取本地 Antigravity 与 LumenCortex SQLite 数据库（必要时创建本地临时 SQLite 快照读取 WAL 状态）及其他受支持 Provider 的本地会话日志或 Paseo 用量计数；租约状态保存在 Paseo 的 `plugin-data/paseo-session-stats` 目录。
- **网络与隐私**：插件不会向第三方遥测服务或模型 Provider 上传任何数据，所有统计均在 daemon 本机计算并仅返回给已连接的 Paseo 客户端展示。
