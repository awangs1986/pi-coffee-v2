# Codex 单任务执行版本交接

受信管理器将 [CodexExecutorReplacement](../../plugin/runtime/codex/codex-executor.ts) 交给 HostServer.handoffTask。只能交接已装入、空闲、具备完整历史和已确认原生绑定的 Chat 或 Work。普通会话的空线程恢复规则保持原样，换代不允许创建线程、切换绑定或重放用户消息。

## 管理器提供的证据

- 使用同一账号的 `user`、`workspaces` 和 `taskId`。从已验收版本取得 `version` 及 Codex 可执行文件的规范绝对路径 `cli.path` 与原始 `cli.sha256`。CLI 及依赖使用受控的不可变目录。
- `runtime` 指定该账号的 `codexHome`、原设置文件位置 `mappingFile`、受保护的模型与提供方策略、环境、审批与沙箱配置。工作目录从注册表取得。通过 `coffeeTools` 回调申请本任务的新端点，不能复用旧令牌。普通 Chat 不获得 Work 工具，已配置的 Chat 协助入口仍须逐轮授权。Work 需要重新发现完整命名工具。
- `nativeCustody` 负责监督新进程组。`writers(context, phase)` 由管理器根据实际所有权和整个对应写者组的状态判定。仅关闭连接或观测到父进程退出都不足以确认静默。未知时保持未决。

## 原生恢复与回退

预检核对任务绑定、工作区、恢复代次、运行目录、设置和候选可执行文件。原执行者及其工厂已关闭，且写者证据为 `quiescent` 后，才允许一次恢复。专用 app-server 先查询原生元数据，再按原线程和目录执行 `thread/resume`。逐页读取历史，拒绝循环游标、重复轮次、格式缺失或达到读取上限仍未结束的历史。保留既有接管历史前缀。核对完整历史、最后可见条目、模型、思考档位、速度与上下文，失败即关闭候选工厂和工具端点。后续替换与正常关停也由会话的 `stop()` 完成资源释放。

如需回退，提供同一工作区的旧版 `fallback` 和受信任的 `verifyRollback(context)`。只有确认候选已经关闭、双方写者静默，且管理器根据受保护原生存储和回执证明 `compatible: true`、`unchanged: true`、`pending: false`，才重新打开旧版。单凭会话历史看起来相同不能证明没有新写入。

[隔离用例](../../test/codex-executor.test.ts) 经真实 Host 和 WS 使用可控 app-server 核对 205 轮历史及故障分支。指定测试机设置 `PI_COFFEE_MODE_TEST_CLI` 后，另用真实 Codex CLI、独立原生目录、临时 Git 项目和回环模型核对两个工作模式。已在 0.177.3 验证。其他版本须单独核对同等协议能力。
