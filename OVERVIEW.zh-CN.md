在 Paseo 中查看 Antigravity（AGY）的 token 用量、缓存表现和模型路由。会话弹窗显示当前会话的吞吐和耗时；统计看板汇总 AGY CLI 与 Desktop 用量，支持筛选请求、查看错误。

## 前置条件与使用

需要 Paseo 0.20.2 或更高版本，以及所选 daemon 主机上的 Antigravity 会话数据。从侧栏打开**AGY 统计看板**，也可以在聊天中运行 `/telemetry`。无需单独登录或配置 API 密钥。

## 设置、数据访问与限制

- **会话统计**：可从输入框上方的胶囊或工作区标题栏打开。其他受支持的 Provider 在本地日志或 Paseo 用量数据可用时也能查看单会话统计；历史看板只汇总 AGY 数据。
- **显示设置**：可切换 token 单位、货币、参考计价口径，以及是否纳入 AGY Desktop 数据。费用与缓存节省金额均为估算，不代表实际账单。
- **数据访问**：daemon 读取本地 Antigravity 会话数据库和转录；其他 Provider 的单会话统计使用相应的本地日志和 Paseo 记录。源数据库以只读方式查询，必要时创建本地临时 SQLite 快照读取 WAL 数据。统计结果、模型和项目元数据以及错误详情会经 Paseo 发送到已连接的客户端供展示。插件不会把这些数据上传到遥测服务，也不会发送给模型 Provider。只有主动复制错误或报告时才写入客户端剪贴板。

移植自 [WhiteBr1ck/agy-powertools](https://github.com/WhiteBr1ck/agy-powertools)。
