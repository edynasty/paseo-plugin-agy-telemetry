在 Paseo 中查看 Antigravity（AGY）的 token 用量、缓存命中率、模型路由与单会话吞吐表现，并集成了多账号智能路由、侧边栏额度条、子代理与产物面板以及自动上下文压缩功能。

## 工作方式

插件通过统一控制台界面与输入框底部左右分段胶囊整合四类能力：

- **深度遥测与会话统计**：读取本地 Antigravity CLI 与 Desktop SQLite 数据库及转录日志，提供会话吞吐速度、首字延迟（TTFT）、缓存命中率、路由变体、请求日志、错误明细、子代理吞吐/首字/缓存/耗时统计与历史用量图表；单会话统计同时支持只读解析本地 LumenCortex SQLite 数据库（`$XDG_STATE_HOME/lumencortex/workspaces` 或 `~/.local/state/lumencortex/workspaces`）、大体积 JSONL 日志流式增量解析、全 Provider 缓存新鲜度展示及其他主流 Provider 的 Paseo 用量记录。
- **多账号路由与额度监控**：使用 Paseo 的 `plugin-data/antigravity-accounts` 目录管理多账号配置，支持从非 AGY Provider 切换时预选与路由 Antigravity 账号，通过本地 `agy` CLI 探测 Gemini 与 Claude/GPT 额度窗口，并在检测到 Google AI Ultra 账号且本地 `omp` 登录同邮箱时自动展示 Oh My Pi 月度额度。
- **自动上下文压缩**：支持全局默认 384K 与按模型单独设置上下文上限（`modelThresholds`）、AGY 1.5.32+ 原生无缝阈值注入（`AGY_CLI_AUTO_COMPACT_OVERRIDE`）、可选回合开始前自动压缩开关（`turnStartCompact`）、长任务中途 PreInvocation 刹车压缩续跑，以及受安静空闲与转录检查点保护的单轮结束兜底压缩。
- **自动共存让位**：当同一台 Paseo daemon 同时启用了独立的 `antigravity-accounts`、`paseo-agy-auto-compact` 或 `paseo-session-stats` 插件时，本插件会自动检测并让出重叠的钩子、用量源、后台轮询与重复界面元素，避免冲突与重复展示。

## 前置条件与使用

需要 macOS 或 Linux 上的 Paseo 0.20.2 及以上版本。可从侧边栏打开 **Antigravity 控制台**（与独立控制台共存时显示为 **AGY 统计看板**），在设置中打开 **AGY Powertools**，或在对话中输入 `/telemetry`。多账号与额度探测需要本机已安装 `agy` CLI；Ultra 月度额度需要本机 `omp` CLI 可用并登录对应邮箱。

## 能力、设置、数据访问与限制

- **设置项**：可配置 token 单位、货币、参考计价口径、是否纳入 Desktop App 数据、胶囊位置、多账号切换与兜底策略，以及自动压缩阈值、触发策略、冷却时间和自定义续跑提示词。费用与缓存节省金额均为参考估算，不代表官方账单。
- **数据访问与本地写入**：会话数据库与转录文件以只读方式查询（必要时创建本地临时 SQLite 快照读取 WAL 状态）。多账号元数据、额度缓存与自动压缩配置保存在 Paseo 的 `plugin-data` 目录。仅当用户在设置中主动点击挂载 PreInvocation 刹车钩子时，才会校验 `~/.gemini/config/hooks.json`（拒绝覆盖损坏或并发变更的 JSON、保留软链并将原文件备份为 `hooks.json.bak`），随后写入对应条目并将脚本写入 `plugin-data/paseo-agy-auto-compact`。
- **网络与隐私**：插件不会向第三方遥测服务上传任何数据；账号登录与额度查询仅在 daemon 本机调用本地 `agy`（及可选 `omp`）CLI。只有主动复制错误详情或导出 Markdown 报告时才会写入客户端剪贴板。

部分统计逻辑移植自 [WhiteBr1ck/agy-powertools](https://github.com/WhiteBr1ck/agy-powertools)。
