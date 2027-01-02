# 单机无感发布入口

## 支持范围

首次接入由运维在批准的维护窗口完成。稳定入口采用单一 all 角色，浏览器、Web 业务、Host 业务和工具实例由同一常驻进程同步提交。分开启动的旧 host、web 和现有维护脚本保持原约束。不要让第二套进程打开同一工作区。服务本身、身份进程、共享依赖或写入格式变化必须单独评估。Web 身份进程重启仍可能需要重新登录。

受支持的组合至少各含一个 browser、web-handler、business。可以加 runner.inspect，或在满足插件团队资格、实际安装与外部依赖完全匹配时加 desktop-runner。浏览器资源按 manifest.assets 计算摘要，业务入口从原包的 dist/src/web/business.js 和 dist/src/host/business.js 选择。未在组合内的文件不会随目录自动生效。跨 CLI 和授权协议的改动不能仅靠替换一个脚本上线。配置快照、未获资格的外置库、底层单写者和未知类型留给单独的维护流程。禁止把资格记录当成授权。

## 预备

按 [既有 READY 流程](release-ready.md) 生成两个向量和选择清单，绑定原始制品、旧包归档、评审和演练证据。当前工作目录应是可信的完整发布控制程序及其配套 dist 和依赖。用 `node scripts/release-impact.mjs active.json target.json` 复核影响。浏览器候选可提前执行 `node scripts/probe-browser-generation.mjs /absolute/staged-browser`。这些动作不切流量。

在用户私有且无符号链接的目录中准备配置，目录权限 0700，文件 0600。以下空间下限仅为示例，按实测容量指定。每个计划对应 plans 下的同名 JSON。计划字段与 qualifyCombination 输入相同，active、target 为对象，repo、candidate、packages、records、combination、archive 为绝对路径，forge 采用已有 READY 配置。初次在没有活动记录的根上以已核实的 active 启动。后续启动时，initial 指向含上次已生效视图的合格组合。配套全包和回退包必须保留。用于旧标签页的原始无版本 public 根只能在首次接入时冻结，之后禁止逐文件覆盖。

```json
{"root":"/srv/coffee/private/state","plans":"/srv/coffee/private/plans","initial":"release-a","minimumBytes":1073741824}
```

启用 Desktop 部件时由受信任入口另传独立的 desktop.root。未启用时不加载版本选择器。真实设备、驱动和 RDP 验收由插件团队负责。MISHU 基础包默认关闭。已有的显式授权按原配置保留，升级插件不会打开开关或自动派工。xAI OAuth 继续关闭。

## 首次启用和日常操作

确认旧服务已经按 [所有者交接](host-data-owner.md) 退出，满足原数据卷和受管备份的前置条件。入口使用 Node 22.23.2 和原服务环境。在受控服务管理器中运行一次 `node scripts/rolling-service.mjs /absolute/private/config.json`，保持该进程的专用标准输入只由授权的发布控制方持有。标准输入关闭不停止服务。无公开管理端口，也不把发布权限发给 Web 用户、工具或 Agent。共享系统用户无法提供强隔离，必须保护所有配置、命令管道和凭据。

逐行输入 JSON。每次先看 status 核实代次和真实进程，变更要有独立授权。以下为互相衔接的命令示例，回退以实际生效后的代次为准。

```json
{"action":"status"}
{"action":"activate","plan":"release-a","operationId":"release-a-01","expectedGeneration":0}
{"action":"rollback","plan":"release-a","operationId":"release-a-02","expectedGeneration":1}
```

发布控制程序只调用 status 核验组合凭据。空间、原数据所有者、恢复、真实运行摘要与候选检查都通过后才提交。回退仅改变后续路由，绝不恢复旧数据快照。新请求的业务摘要和页面标记、旧请求的原执行者、旧进程退出证明分别核实。review 或未决结果需要再查现场，不能立即重放交互。当前版本不会跨不兼容格式、未证实的外置更新或基础服务重启承诺无感。

### 复用已有定时备份

启用个人备份或受管仓库的 Host 在数据写入契约不变时，由原所有者核对定时策略、最近一次原生任务、全部受保护作用域、认证库存、恢复点和仓库读回结果。本地仓库还要核实原目的卷、所用仓库和剩余容量。独立仓库由原授权客户端按作用域查询。沿用调度健康口径，调度器和库存最近 120 秒可核实，成功作业和覆盖的恢复点不超过 24 小时。服务备份成功不能替代原生任务保护。未接入该调度的站点不能将普通读写兼容检查记作已验证定时备份。

授权操作员在预览与原作业回执中核对 `protection.kind=scheduled`、`job` 和 `digest`。作业号对应原备份尝试，摘要绑定调度代次、快照、检查点及清单。路由发布前复核证据未变化。此路径不会创建快照、暂停调度器或恢复旧数据。回退使用当前的保护证据和旧程序的读取能力，保留切换后新增的任务、原生会话和队列。

| 预览阻断 | 现场核对 |
|---|---|
| `backup_schedule`、`backup_scope` | 原调度策略、最近一次尝试、告警及受保护范围 |
| `backup_expired`、`backup_coverage` | 调度心跳、认证库存、任务与恢复点的对应关系和时效 |
| `backup_repository`、`backup_changed` | 原仓库、可读取的成功作业、容量及窗口内证据变化 |
| `incompatible_data_format` | 实际写入格式、各部件与前后读者范围。转至独立维护或迁移评估 |

写入格式变化不使用定时备份作单独依据。沿用[维护发布的恢复资料](coffee-supervisor.md)，核实原格式、作业与计划、检查点、演练及有效期。选择后启动前和最终签收前均复核。若证据失效，按原号核实当前状态，不能重发停启或以旧快照替代程序退回。

### 只回退单个插件

若已激活的多成员计划中只有一个插件故障，可沿用原计划的 READY 资格，在受信控制管道的 rollback 命令加上 plugin。支持 `runner.inspect` 和已启用的 `desktop-runner`。不能从命令指定包、路径、摘要或替代设备。下例从原计划切入后的第 1 代开始，先只恢复检查插件，读取状态，随后按实际代次退回剩余成员。

```json
{"action":"rollback","plan":"release-a","operationId":"repair-inspect","expectedGeneration":1,"plugin":"runner.inspect"}
{"action":"status"}
{"action":"rollback","plan":"release-a","operationId":"restore-rest","expectedGeneration":2}
```

单插件回退前，控制器在部署锁内核对原资格、已记录组合、逐项来源、实际实例、兼容性和数据保护。成功后若还有其他成员在新版，账本保留 `side: target`，并在 `rolledBackPlugins` 列出已恢复的成员。重开时 initial 仍要引用原计划。控制器从两套已验来源复原该组合并核对完整摘要。后续整组回退只处理剩余差异。所有成员已回到原版时，账本直接记录 `side: active`。已撤销的权限、未决操作和已经送达的设备输入都不能借回退重新执行。

若单插件操作的结果不明，先查询原操作号。只有结果为 pending 时，才使用原操作号、原预期代次、同一计划以及相同的 plugin 对账。例如第一条命令的对账请求为 `{"action":"reconcile","plan":"release-a","operationId":"repair-inspect","expectedGeneration":1,"side":"active","plugin":"runner.inspect"}`。

### 连接中断时查询

受信控制端先请求 `{"action":"result","operationId":"release-a-01"}`。同一操作号只允许同一组合、方向、插件范围和预期代次。查询成功返回历史结果，不重新预备，也不改变已在更新后创建的会话。部署账本记录摘要、提交、代次、状态、插件范围和关联号，写入同目录临时文件并同步后原子替换。

如果显示 pending，保持原常驻进程并在相同管道发送 `{"action":"reconcile","operationId":"release-a-01","expectedGeneration":0,"plan":"release-a","side":"target"}`。回退操作的 side 为 active。核实同一所有者后，全部处于新视图则补读回执，全部在原视图则记为 aborted。与操作前后任一已核准组合都不符、出现第三种摘要、写者不明或整个管理进程已退出时保留未决，进入人工维护。严禁删除锁、复制旧数据库或猜测重试。review 状态只有经重新授权、同一组合且现场仍完全匹配时可以选择对应的兼容反向操作。旧页面只保留原来已发布的白名单资源。不会按超时自动删除历史文件。

### 执行者排空

定向更新 CLI 时，可信管理程序先从已验包创建 [Pi](../spec/pi-executor-handoff.md) 或 [Codex](../spec/codex-executor-handoff.md) 的 ExecutorReplacement，再对当前已打开任务调用 owner.drainExecutor(target,replacement)。不向浏览器、Agent 或标准输入的 JSON 命令开放可执行文件选择和写入证明。整个排空期间保留原生管道和队列。同一任务只允许一项排空，其他任务仍能答题与接单。处于等待状态时可取消排空，不取消用户任务。

返回句柄的 observe() 区分 draining、blocked、retired、rolled_back 和 unknown。进行中的交接不能从外面取消。管理端 status 汇总执行者、Web、Host 和插件的剩余引用。后台任务、长期 Goal、工具停止未确认或待答问题仍在时不强制结束。只有可信的静默证据和原生恢复成功才能报告旧执行者退役。资源不足时推迟新的换代，原制品和已发布页面资源单独保留。

### 单机路由限制

更新入口必须连接自身的 Host。去掉 PI_COFFEE_HOST_URL 覆盖，Host 监听 127.0.0.1 或包含回环的 IPv4 全接口。多账号路由文件只支持共享 Host 模式，要求 PI_COFFEE_SHARED_HOST=1、固定的本机端口、每行 hostUrl 等于 ws://127.0.0.1:该端口/host、hostToken 与常驻 Host 一致。由身份组件按账号派生作用域，禁止文件额外注入 user。每次重读都重新校验。分离 Host 的路由继续使用原维护入口。

### 紧急撤销单个任务的工具权限

已配置 control 的受管 Host 通过[独立 CLI 的单任务撤权入口](coffee-supervisor.md#受管站点的单任务撤权)操作。下述标准输入只适用于仍使用旧私有管道的站点。

同一私有管理管道接受 `{"action":"revoke-tools","user":"gitea-123","taskId":"example"}`。user 必须是 Host 实际作用域。只有允许旧默认工作区时才可显式传 null。不存在的任务、缺失账号或额外参数都会被拒绝。撤销同时约束测试机和 SSHME，跨进程保留，不能靠更换插件或登录恢复。revoked 表示已完成，pending 表示仍有在途或未决动作，unknown 表示尚无可靠停止证据。后两者都不能当成可重发或可退役的证明。

### 私有管道中的原生交接

只在完整组合激活并核实身份、具有原生写者监督的条件下使用。先将 [可信执行者清单](../spec/executor-artifact.md) 写入 plans 下的私有文件，例如 pi205.executor.json。管理者只能指定清单键。命令不接受程序路径、凭据或写入权声明。

```json
{"action":"executor-identity","user":"gitea-123","taskId":"example"}
{"action":"drain-executor","user":"gitea-123","taskId":"example","owner":"上一步返回的64位摘要","expectedGeneration":1,"operationId":"move-001","plan":"release-a","profile":"pi205","fallback":"pi204"}
{"action":"executor-result","operationId":"move-001"}
{"action":"cancel-drain","operationId":"move-001"}
```

第一步不打开冷任务。请按实际情况替换示例账号、任务和代次。只有当前生效组合和生效提交可以提供候选。fallback 指向同一组合另一端的已验执行者清单，示例中为 pi204.executor.json。提供该清单时必须能核实它对应正在运行的旧执行者。候选未启动成功、证明未发生写入且所有写者均已静默时才允许恢复旧执行者。未提供合格退路或状态不明时保留未决，不得猜测重试。确认身份后原执行者变化时重新获取摘要。draining 期间查询结果，取消只对尚未开始交接的等待有效。退出前再次查结果以持久化终态。管理进程意外退出后若仅存意图，结果为 unknown，必须按原生交接记录对账，不能换操作号强行重试。发布和任务交接分别使用独立编号。

如果整个常驻进程因维护退出，已转交的冷任务不会自动降级到旧 CLI。先核对任务与原生记录和当前生效的合格来源，再经私有管道执行 `{"action":"restore-executor","user":"gitea-123","taskId":"example","expectedGeneration":1,"plan":"release-a","profile":"pi205"}`。若任务实际已退回前版，profile 应指向当前组合中经核实的对应前版。仅在原件、任务绑定和写者静默均得到 Host 核实时恢复该任务的路由，不自动打开任务或发起模型请求。来源不再可用或有未决写者时保持阻断，保留原件及记录，先处理维护对账。

### 如何判断旧版是否可接回

- 任务仍有未决写入、后台活动、队列尾写或待答问题时等待原执行者，不能看到页面空闲就认定可以交接。
- 提供 fallback 后，交接时才检查旧程序与已验证的原件是否一致。证明工作区未写入时使用有界的文件系统元数据采样，单次最多 2 万项、8 MiB 路径及估算元数据、3 秒。遇到符号链接、特殊文件、读取错误或超出上限时，缺少证明就不自动恢复。日常发消息不执行这项扫描。
- Codex 的候选程序一旦开始执行，单靠原生历史未变不足以证明没有外部副作用。没有充分证据时保留原生记录并单独冻结受影响任务。不要擅自重发命令、清空回执、解除锁或切回默认工厂。
- 保留任何旧页面时必须一并保留 browser-retention 和 browser-readers.json。收到发布请求先检查所有已保留页面的协议。只保留静态文件或仅核对最近两版不能证明兼容。

### 切换前预览

在原受信管道提交 `{"action":"preview","plan":"release-a","expectedGeneration":0}`。服务从预登记计划用 status 复核 READY 与组合范围，在锁内核对实际成员、旧读者、数据保护与余量，并预备、释放候选。预览不会切换接单指针、分配操作号或改变代次。返回 eligible 只表示该时刻通过，实际 activate 仍会在锁内复核。缺失证据或不兼容时保留当前服务。用 side 为 active 预览退回，可加已支持的单个 plugin。

### 独立 Web 常驻入口

新配置可以在原有私有配置上加 `"role":"web"`，使用独立的 root、计划和操作管道。默认 all 的行为不变。首次接管仍需安排 Web 维护，保留原身份和路由配置。该入口不启动 Host，不取得其数据租约，使用正常远端 Host 路由。独立组合只允许一项 browser 和可选的一项 web-handler，禁止声明任何数据格式变化。两侧必须各自通过相同的组合资格验证。初次选择后，更新不能偷偷增删控制器。仅允许 status、result、preview、activate、rollback 和 reconcile。业务切换沿用原监听器、身份和桥，status 的 webDraining 用于观察旧引用。已建立的流不改派。涉及 Host 的同版本联动不能通过手动先后更换两个互不兼容的计划完成。

### 分离 Host 准入和兼容组合

在 Host 私有配置指定 `role=host` 使用独立的 resident.lock、管理管道与计划目录。该角色只接受唯一 business 和受支持的工具成员，数据保护沿用真实 Host 的租约与检查点。Web 的私有控制器不持有 Host 的数据根。

可信管理者可用 `scripts/lib/split-transition.mjs` 的 `coordinateSplit({root,owners,plans},request)`，持有两个独占的私有命令管道，各自提供 `command(request)`。root 是两端共同管理的私有决策目录。

1. 分别预验并封存 Host、Web、联合三份 READY。协调者配置 `plans.host`、`plans.web`、`plans.group` 三个私有目录。各端常驻服务的 `plans` 指向本端计划目录，`groups` 指向已登记的联合计划目录。在两份本端计划的顶层设置同一个 `group` 键，例如 `"group":"pair1"`。启动和恢复时服务从 initial 计划读出这个键，独立核验 `groups/pair1.json`。既有独立计划可以不声明 group。
2. 联合计划须逐项等于两端旧版及目标版的并集，包含版本、提交、部件及其依赖、选取文件、源版本与归档证据。数据约束归 Host。每个新旧读者均须能读取对端两代提供的协议，Web 还检查更早保留页面的依赖。各端仅从自己的封存包加载本地成员。缺失任一份证据或必须同步生效时，改走维护窗口。
3. 示例请求为 `{"operationId":"switch1","host":"server","web":"site","group":"pair1","hostGeneration":0,"webGeneration":0,"side":"target"}`。代次从两个服务的 status 读取。管理者预览时和执行时同时固定本端与联合摘要，命令不可提供替代契约。切换先 Host 再 Web，回退使用新操作号、实际代次与 `side=active`，先 Web 再 Host。分组后不接受单端插件回退或缺失联合基线的更新。
4. 提交决策后失联，用同一请求只查回执和当前代次。任一不一致为 review，人工核对已生效成员，禁止把未结操作当作失败自动重发。该入口仅用于可独立切换的组合，不支持跨进程原子修改存储格式。

### 独立 Host 上按任务交接

role=host 复用同一套执行者清单与私有命令。在 executor-identity 之后，用 `{"action":"executor-preflight","user":"gitea-123","taskId":"example","owner":"上一步返回的摘要"}` 读取原生、队列与工具边界。ready 只说明当前可交接，实际 drain-executor 仍按原生绑定、引擎、所有者和组合代次再检查。blocked 时继续保留活动执行者，可用同一任务的排空流程等待自然收尾。不得把预检当作对同账号其他任务的许可。结果不明确时只查询 executor-result。

### 独立维护器的冷切换契约

在具有服务级权限的独立作业调用 scripts/lib/cold-transition.mjs 的 coldTransition({root,file,op,adapter})。root 是与更新控制器共享的私有操作目录，file 是同一维护记录。op 绑定 operationId、before 和 target 完整 SHA、mode 为 ordinary 或 force、deadline 为绝对毫秒数。文件锁内先匹配原操作号，无法核实的作业只对账。操作完成后查看 maintenance-操作号.json 和 timing-操作号.json。重启 Web 或首次身份迁移应另排维护。

失联后可由受信维护进程调用 `coldResult({root,file,op})` 只读查询原操作。它不执行任何停止、启动、备份或回退。仅当持久化的操作绑定一致、当前准入记录属于同一操作、原版本和目标均相符、实际版本与终态一致时，才可从已提交的准入决定恢复丢失的二级回执。此时返回 `source=admission` 和 `timings=null`，不捏造耗时。未找到请求返回 `not_found`，无法证明终态返回 `unknown`，两者都不授权重发。正常激活和回退在恢复监控与最终签收前都复核授权。

停机前无法写入进度时，恢复已暂停的监控并核对原版本，不停机。原 Host 的停机回执丢失时，只核实它是否已静默，不重复发出停机请求。

发出停机请求后若激活失败或超时，同一作业有一次独立的 60 秒回退窗口。回退时 authorize 收到原操作信息，另含 phase 为 rollback、current 为回退开始时选中的提交、activationDeadline 为原截止时间，deadline 改为本次回退的绝对截止时间。canRecover 也收到该回退截止时间。适配器须按剩余时间限制每项操作，不能单凭原激活授权放行回退。停机、重新选择旧包和启动前均复核授权，窗口不续期。授权或安全证据不足、超时或核验失败时，保留阻断和原操作号，查询结果为 unknown。

站点必须提供受信的服务管理适配器。不要直接把 HTTP 请求或 Agent 数据作为参数。authorize 必须匹配操作者、范围和中断决定，escalated 只读同一作业的升级授权，qualify 只复核已签发 READY、切换范围、实际前版与回退兼容性。current 返回实际选中提交。inspect 汇总所有注册作用域和冷任务，返回 busy 数量、writes、devices 布尔值及 queues。queues 用 maintenance-drain.mjs 的 queueEvidence 处理已验证且按任务固定顺序排列的完整队列。任何未知视为未结。已有私有 Host 入口 maintenance-work 仅补充已打开任务。interrupt 只能使用绑定同一 operationId 和 expectedGeneration 的 interrupt-managed，核对成功才返回 true。不能只按字符串匹配旧 guard 结果。

pause/resume 暂停与恢复本次接管的自动恢复入口，stop 只处理确认过身份的调度器和 Host，quiescent 核验所有进程组、外部写者、租约和回执，select 只选密封包，start 接收目标和阶段计时器。需要私有交接时用 timing.measure('handoff', ...) 绑定 confirmHostHandoff。listen 和 business 分别核实监听和授权只读工作区。check 返回 host 的实际 SHA、web、assets、workspace、monitoring 四项核验布尔值及 schedulers 数量。canRecover 另行验证回退读取兼容、无新写入和目标可安全停机。所有动作自行约束剩余时限、核实身份，严格返回 true。未签收或未知时保留证据，不能强改账本和清除失败标记。未完成对应站点适配、故障演练和首迁前不能切生产。

### Supervisor 托管的在线 Host 维护

仅在完成分离接管、所有作用域和自动恢复归属已核实的站点启用。将 `maintenance.file` 登记为预置 ready 的绝对路径，将 `maintenance.shared` 设为 true。管理员安装独立 root 拥有的 2750 目录，专用组仅包含受信 Host 和 Web 服务。准入记录为 root 持有、服务组可读的 0640 文件。两端和传输入口使用相同的 `PI_COFFEE_MAINTENANCE_FILE`，设置 `PI_COFFEE_SUPERVISOR_GATE=1`。传统单账号私有准入文件仍执行原权限校验。管理器须能够写相应目录。管理员核实两个服务的安装文件与控制套接字，角色不得由 Agent 账号启动。配置 `bootstrap` 的站点还会在停机前后复核已签收组合。

独立运维 CLI 的 `restart host OPERATION_ID --confirm` 默认等待运行工作结束。查看同一操作号的 `task-wait` 阶段。只有该作业的原操作员同时获授 `force` 权限并另行确认后，才能用 `force OPERATION_ID --confirm` 升级。该命令不创建第二份作业。原 `restart both` 及网页双端重启沿用已经说明全站任务中断的确认。排空阶段不批量取消排队输入。对未确定的发送、设备动作、上传、未决写入或无法核实的冷任务停止切换。

Host 只读盘点各账号实际注册表、未打开的任务、队列、命令日志和工具回执，只把数量和摘要提交给受信维护器。冻结后核对队列与任务集合。中断动作绑定同一操作号、维护代次和本次运行代次，写入意图成功后才发给原 Host。停机只向已登记服务的主进程请求正常退出，等待原控制组静默。双端重启先恢复独立 Web，再核实 Host 和授权工作区。无法确认停机或实际运行身份时保留阻断和原作业号。时长分别记录等待和实际不可用时间，恢复不创建备份或重新安装。

### 受管站点边界

参照[首次接管与退出](supervisor-handover.md)及[随版本交付的运维技能](../../deploy/supervisor/skills/coffee-supervisor/SKILL.md)。已接管的角色由唯一 Supervisor 接收作业，旧触发目录停止接单。尚未接管时沿用原流程。首次迁移、停服、隔离演练均单独授权，不能把候选或演练摘要视为已在本站生效。
