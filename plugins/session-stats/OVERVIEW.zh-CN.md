# 会话速度与遥测（Paseo Session Stats）

为 Paseo 所有 Provider 会话提供输入框底部速度胶囊与锚定式「会话统计」浮层，实时展示吐字速度（tok/s）、首 Token 延迟（TTFT）、近期吞吐与缓存命中率曲线、思考档位分布及 API 参考费用。

## 支持的 Provider

- **Antigravity (AGY)**：纯只读 SQLite + transcript 全量遥测（流式速度、TTFT、缓存热度、思考档位、路由异族提示、子智能体汇总）
- **Devin / `devin-acp`**、**Claude Code**、**Codex**、**OMP / Pi**、**OpenCode** 及其他通用 Paseo Provider

## 与 `agy-telemetry` 共存去重

如果同一台 Paseo 主机同时安装了 `agy-telemetry`（完整版 Antigravity 控制台）与本插件，双方会通过 `<paseoHome>/plugin-data/paseo-session-stats/owner.json` 共享 PID 心跳租约自动识别：

- 同时运行时由 `agy-telemetry` 统一渲染底部拼接胶囊，本插件自动退让并停止重复轮询；
- 仅安装本插件（或停用 `agy-telemetry` 后），本插件自动接管并在底部工具栏展示独立速度胶囊。
