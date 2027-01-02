# Host 一致性导出

切换调度前按[备份调度交接与退回](backup-handover.md)分别核对暂停、原仓实读、正式授权和排空。隔离演练不会变更调度或签发生产资格。

独立 Backup 插件通过本机受信 CLI `scripts/pi-coffee` 访问现有 Host。将已审查的可执行文件作为 `pi-coffee` 交给受权本机维护者或受信调度调用方。Rust 的 `sourceBinary` 使用实际安装文件的绝对路径。Host 和本机客户端须设置相同的 `PI_COFFEE_BACKUP_ADMIN`（小写登录名），未配置时禁止调用。沿用受信本机运行环境中的 `PI_COFFEE_HOST_PORT` 和 `PI_COFFEE_HOST_TOKEN`，仅连接回环地址。不得向浏览器、普通 Work、请求文件或日志下发 Host 令牌。Web 无来源导出代理。

Host 配置 `PI_COFFEE_BACKUP_CLI` 和 `PI_COFFEE_BACKUP_PLUGIN_ROOT` 选择独立插件。保留原有本地来源控制目录及卷身份、写者锁、恢复意图。`PI_COFFEE_BACKUP_USERS` 列出可管理账号，`PI_COFFEE_GITEA_ACCOUNTS_FILE` 提供每个账号的原身份绑定。缺少真实身份、来源资格或发布版本证据时导出失败。目的仓、磁盘和密钥由 Rust 管理。不要在旧调度仍可写入时切换真实仓库。

```sh
pi-coffee backup-source describe
pi-coffee backup-source export --request "$REQUEST_JSON"
pi-coffee backup-source status --operation-id "$OP"
pi-coffee backup-source release --operation-id "$OP"
```

请求文件由调用者持有，使用私有目录。任务选择示例如下。

```json
{"schemaVersion":1,"operationId":"aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa","format":"coffee-source-bundle-v1","selection":{"kind":"tasks","tasks":[{"scope":"alice","taskId":"task-1"}]}}
```

单个账号使用 `{"kind":"account","scope":"alice"}`，所有获准账号使用 `{"kind":"all"}`。不接受活库路径或请求自报的权限。每次新操作使用唯一 UUID。已派发后断线只查询原号。不同选择不复用同一操作。未取得一致切面时保留上次恢复点，不停止原生任务。新封存只在原有数据所有者的同一写入租约内生成。空账号使用具有明确 scope 的真实 account 对象，成员只列实际 Pi 或 Codex 任务。完整 Gitea 服务点由独立服务采集流程证明，Host 导出不宣称已覆盖服务。

成功后将 `result.bundleDirectory` 与同一操作号交给 Rust 的 `run --bundle`。目录只供获准的插件读取，可能包含可迁移凭据。成员的 `sources` 保留原生恢复键、角色和 `objectId`，其指向的对象可以是组内共享目录的后代。`mode` 是包内实测权限，`sourceMode` 记录原来源权限。原始清单字节及其换行共同参与摘要。

处理完并解除引用后方可申请释放。Host 复核 Rust 原号、作业号、包 ID、摘要、`snapshot-read` 和 `releaseEligible`。回执不全、仍在使用或结果不明均保留材料。不采用调用者自报的成功状态。只清理已验证的封存副本，保留原操作回执。

## Web 和本机命令行手动备份

管理员可在任务备份窗口选择账号、当前可见的任务，或在插件支持时选择全部账号及 Gitea。全体操作需要预先配置可信的 Gitea 维护配置和可暂停写入的窗口。命令行同样受现有本机授权约束。请求只包含业务选择和新的操作号。

```json
{"schemaVersion":1,"operationId":"cccccccc-cccc-4ccc-8ccc-cccccccccccc","selection":{"kind":"account","scope":"alice"}}
```

```sh
pi-coffee backup run --request "$REQUEST_JSON"
pi-coffee backup status --operation-id "$OP"
```

两端都使用 `/api/backup` 的 `plugin-run`、`plugin-status`。Host 只将已封存的目录和操作号交给 Rust，调用环境不携带 Host 令牌。全体操作传 `--manual-all true`，由 Rust 按既有受信配置执行 Gitea 服务备份。使用同一原号查询父作业和服务结果。手动操作不会改写日程或触发当天的定时入口。

如果已经封存，但 Host 在启动 Rust 之前无法读到首次状态，查询可返回 `state=pending`、`dispatch=not_sent`、`canResume=true` 和原 `operationId`。查询本身不发起备份。确认原选择后，在 Web 点击“按原号继续备份”，或再次以原请求文件执行 `pi-coffee backup run --request "$REQUEST_JSON"`。Host 重新核对原范围和 Rust 状态，复用原封存包。只有 Rust 明确无记录且 Host 的未派发证明仍有效时才派发一次。缺少证明的旧回执、已派发后失联或已有不明确的作业记录都不允许重发。

如果连接超时或原作业仍未决，保留原号并查询。不得另发写入或把旧恢复点视为本次成功。`bytesAdded` 来自 Rust 的实际增量，缺测时为 null。服务点或单点读回缺证时不能声明完整全体成功。已有引用时保留材料，引用解除后可用原操作号按上一节申请释放。

## 独立日程

只有独立 Rust 调度器执行 `schedule-tick` 或 `schedule-daemon`。二者选其一。按现有插件维护命令配置信任范围、时区、触发时间、Gitea 服务配置及 `sourceBinary`。该字段指向以上已安装的本机客户端。日程调用方只继承 `PI_COFFEE_BACKUP_ADMIN`、本机端口和原有受信的 `PI_COFFEE_BACKUP_INVENTORY_TOKEN_FILE` 绝对路径。令牌文件须为本机服务账号所有的私有普通文件。客户端自行读取，勿将令牌值写入插件环境、CLI 参数或日程策略。

旧的 Host 周期采集和仓库作业只在旧引擎模式工作。卸载不改变持久化选择，授权退回见[独立备份插件](../backup-plugin.md#卸载与退回)。选择外部引擎时，旧的在线写入命令拒绝运行。已启动的旧调度进程仍须按迁移窗口经过排空与核实。此设置不会自行停服或迁移原仓。系统级低频容灾和离线恢复命令保持独立。

管理员在备份窗口选择一个账号，点击“查看每日计划”查询 Rust 的实际运行状态。只读查询不推动调度。日程的聊天封存按原作业中已读回且无引用的聊天回执释放，整体状态仍需等待所要求的服务点。停用、失联或恢复点过期时，不以旧成功代替新备份。

同格式发布继续核对 120 秒内的真实调度检查、24 小时内同一版本策略的成功作业，以及每个在管账号的实际恢复点。缺证不以手动作业或临时全量替代。通常聊天、Work 和 Host 启动不依赖这次发布检查。

## 原任务恢复

`scripts/pi-coffee backup-source` 的恢复子命令只接收受信维护端的私有请求。沿用 Host 本机管理员认证、已登记范围、Data Owner 和已有的任务恢复协调器。插件仅能从 Restic 提取到空目录。它不选择在线目标、不写活跃原生库。

1. 使用配套 Rust CLI 的 `offline-extract --root "$ROOT" --job "$JOB" --operation-id "$EXTRACTION_ID" --output "$EMPTY"`。保留原始清单与提取回执，确认 snapshotId、输出目录和 manifestSha256 对应。需要还在有效期内且未被释放的同号引用。Host 从 `retention-status` 按范围和目录摘要定位引用，取得共享锁后重新读取。旧材料若不具备已封存来源位置与身份，使用原匹配版本的恢复工具。
2. 按协议创建预览文件，执行 `pi-coffee backup-source restore-preview --request "$PREVIEW_JSON"`。文件字段为 `schemaVersion=1`、全新的 `operationId`、原 `jobId`、`materialDirectory`、原始 `manifestSha256`、`selection`。单任务使用 `{"kind":"tasks","tasks":[{"scope":"alice","taskId":"lost"}]}`，账号和任务必须已授权。默认 `mode=missing-only`。明确选择 `replace` 且确有替换时，先由现有 Rust 写者取得新安全恢复点并验证，再由数据所有者核对要替换的每个原件。
3. 核对实际范围和安全恢复点。批准后，确认文件只能带 `schemaVersion`、原 `operationId`、预览 `revision` 和 `digest`，通过 `pi-coffee backup-source restore-confirm --request "$CONFIRM_JSON"` 提交。身份、来源、目标、提取引用变化或有竞争写者时，旧确认失效。
4. 失联后执行 `pi-coffee backup-source restore-status --operation-id "$RESTORE_OP"`。同号不重发。恢复完成、验证结束且无需继续使用后，才可通过 Rust 原入口 `offline-extract --root "$ROOT" --job "$JOB" --release "$EXTRACTION_ID"` 明确释放。预览待确认、已开始发布或结果未决时保留引用和材料。此接入未开放独立强制取消操作。

封存包以受保护的任务对象记录原生文件位置，清单和 Web 不含原路径。恢复方先对照真实 Gitea 用户 ID、登录名及原任务账号，再只投影已授权成员的封存对象。会话文件和合并目标由 Pi、Codex 原有适配器在实际账号根目录与注册表下二次检查。单任务不切换 Gitea 服务，不还原凭据或重放历史输入。

## 单账号恢复

使用同一 `backup-source restore-preview` 请求，将 `selection` 设为 `{"kind":"account","scope":"alice"}`。任务与账号共用原号空间。已用于任务的操作号不能更改为账号恢复，反之亦然。预览由已有 `AccountRecoveryCoordinator` 生成。核对 `rows` 中待恢复、保留、延期和冲突的任务，核对 `vector` 中各组的检查点、时间和共享依赖。预览阻塞时不能确认。确认文件仍只有协议版本、操作号、修订号和摘要。

从 Rust 提取物读取该账号的身份对象，并对照 Host 当前实际 Gitea 用户 ID、登录名和任务运行账号。空账号可核实身份但不会从同包其他账号借用任务。默认保留健康任务和其他账号，不把归档令牌、全局登录设置或其他账号的原生记录写到活库。共享依赖的核对、原生合并及预检仍走原数据所有者与子任务恢复入口。

确认后用 `restore-status` 查询同一账号操作及各子任务的真实进度。中断或部分完成时不要重新创建恢复作业或释放提取引用。单账号恢复不操作 Gitea 服务，也不代替整体灾难恢复验收。

## 整站恢复的原号关联

仅在已获准的隔离重建或维护窗口操作。使用匹配版本的 Rust 工具在私有空目录执行离线核验、开库及导入。核对同一仓库、原聊天作业和 Gitea 服务点的快照号、清单摘要、版本及账号范围。新环境需要由维护者重新核准的 Gitea 服务配置和现有账号绑定。不要从提取目录直接执行控制脚本。

1. 在独立 Gitea 维护端对核实的服务点执行 `gitea-preview`。将其返回的计划号用于本次整站恢复的 `operationId`。申请整站恢复的 `jobId` 仍是聊天封存作业号，`selection` 使用 `{"kind":"all"}`。使用实际离线提取目录和聊天清单摘要。默认模式为 `missing-only`，与独立服务计划保持一致。
2. 本机授权的 `pi-coffee backup-source restore-preview` 经 `PI_COFFEE_GITEA_BACKUP_PROFILE` 只读查询同号服务计划，并按各账号的实际提取引用核对仓库与范围。所有受管账号均须有相应身份原件。新站点如尚无可核实的身份绑定，先通过已批准的独立服务恢复流程重建并核验绑定。检查每个账号的任务、保留项、冲突和原生 ID。
3. 只有独立服务维护者可在获准窗口执行 `gitea-confirm`。确认前复核服务目标、模式和服务计划摘要。通过 `gitea-status --operation-id` 核对已发布和健康状态，检查仓库、附件、OAuth 登录和账号对应关系。服务未决或证据不符时，Host 不发布账号。
4. 经授权对账号集合执行 `backup-source restore-confirm`，只发送 schemaVersion、原 operationId、revision 和整站预览 digest。现有数据所有者逐账号按原计划发布，替换仍须实际安全恢复点。中断时用 `restore-status` 核对服务、各账号和任务的进度。重复确认只返回原进展，不重派未知写入。
5. 逐项确认原生 ID、工作区、历史和续作，过期凭据走原生登录。直到所有引用解除且恢复结论明确，才可由维护者按原提取号释放 Rust 引用。释放不会删除离线提取目录。

### 恢复引用跨进程保护

恢复需要 Rust 声明 `durableRestorePins`。预览、确认及替换安全点的提取，在共享锁内按提取号和恢复号登记持久使用标记。退出进程只释放瞬时锁。预览待确认、部分提交和结果未知时，仍拒绝显式释放。只有原恢复方确认完成才撤销对应标记，其他操作的引用保持不变。遇到已完成但清理被打断的情况，按原确认号、修订和摘要对账，不另派发布。文件实际提取引用仍由 Rust 原命令释放。

## 原生登录材料的边界

个人 Host 切换独立插件后，只有经现有管理员和账号范围核验的全体封存才纳入 Pi、Codex 的原生 `auth.json`。任务与账号导出不带共享原生登录。只有核实服务计划和原提取引用的整站恢复可以补回原位置缺失的原生配置。现有配置和登录始终保留，单任务和单账号恢复不会启用原生配置发布。恢复文件不代表凭据仍有效，过期时按原生登录流程处理。
