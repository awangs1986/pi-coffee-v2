# 独立本机恢复入口

此入口仅适用于已获准接管的单机分离站点。代码交付不代表现场已经迁移。旧站点继续使用原有单次重启流程。禁止两个重启执行者或看门狗同时操作同一角色。

## 服务与权限

独立的 [系统服务](../../deploy/supervisor/pi-coffee-supervisor.service) 使用管理员安装的只读程序、配套 dist、依赖和 Linux 内核扩展。系统管理器分别拥有三个进程组，Supervisor 没有 Host、Web 的启动依赖。服务没有远程监听。仅注册独立的系统单元，禁止用 Agent 运行账号的用户服务或工作区脚本代替。首迁须另行批准，先确认无残留重启、维护或切换操作，验证原版本、退路和写入所有者。

按[配置示例](../../deploy/supervisor/site.example.json)登记已签收版本。配置目录和状态目录归服务账号所有且为 0700，配置、受信 CA 和独立合成登录材料为 0600。登记的服务必须使用不可由 Agent 修改的系统单元、固定独立版本目录及其中的 release.json。Supervisor 用系统管理器回读的单元名、启动实例和工作目录核对角色。变更期间不得替换目录、服务定义或工作目录映射。可选 extensionRoot 必须是同一管理员所有的独立 0700 目录。

只有获准的独立 Unix 操作员可加入 pi-coffee-operators 组。Supervisor 在每次连接上核对内核对端 UID，按当前登记映射账号，并在执行前重查。完整填写所有 Agent UID，禁止与操作员、服务管理账号重用。共享 UID 无法提供这种隔离。未证明隔离前不接管。配置变动后重查当前权限，状态目录、控制套接字和扩展目录变更需单独维护。作业号为小写 UUID，归发起账号所有。

## 操作与回执

先确认影响。重启 Web 会断开连接，可能需要重新登录。已运行的 Host 需要持锁排空及交接证明，本机基础恢复入口遇到这种请求会返回 host_drain_required。离线角色只调用 start，两端都离线时先拉起 Web 再拉起 Host。角色身份不明、旧程序不支持或缺少证据时保持阻断。此入口不发布新版本、不向模型提交指令、不创建备份。

在安装目录执行。变更前分配并保留一个新 UUID。连接中断后仅用该号查询。

```sh
node scripts/coffee-ctl.mjs status
OPERATION_ID="$(uuidgen)"
printf '%s\n' "$OPERATION_ID"
node scripts/coffee-ctl.mjs restart both "$OPERATION_ID" --confirm
node scripts/coffee-ctl.mjs result "$OPERATION_ID"
```

目标限于 host、web 和 both。服务端持久写入受理记录后返回。unknown 表示执行结果不明，保留原号并禁止新作业。查 systemd 原单元的 InvocationID、当前角色、签收记录与最后阶段，再进入获准的维护对账。不得删锁或更换操作号重试。

控制器在首次服务动作前的检查阶段中断时，确认未派发的重启或本机恢复会记为失败。已发出最后一个启动意图但缺回执时，用原号执行 `result` 仅回读原站点、启动实例、本机签收和业务信号。涉及在线 Host 的重启还须同号维护记录已经签收成功。若仅部分启动或缺少证明，保留 unknown，不补发服务命令。已登记本机签收的双端重启遇到 Web 离线时，先核对原 Host 和两端登记，再拉起并复核 Web，成功后才进入 Host 排空流程。

若中断发生在首次等待记录写入后、维护门发布前，原号查询须核实门禁和两端实例均与此前一致，并且没有先行发出服务动作，才可确认未执行。开机恢复在首个启动意图落盘前中断，会保留本次开机机会。已有启动意图且结果未决时仍禁止自动重试，正常停机不会被当作崩溃拉起。

健康检查只表示角色可达。完整业务探针限于已登记的本机 HTTPS Web，校验受信链和叶证书摘要，再使用私有合成会话访问身份、发布及工作区入口。缺少有效会话时记录 workspace_unverified。不会保存用户内容，不代表浏览器 WS 或原会话已恢复。没有相应证据的运维模型调用、重复工作、回退、备份和中断时长保持未知。

## 隔离验收

仅在新获准的可丢弃环境验证。对照系统管理器的独立进程组和单元，分别停止隔离 Host 和 Web，核对只读、撤权、重连和同号冲突。关闭 CLI 后看原号的真实代次及工作区读回。用断开的模型服务、进程、出站和用量记录核对零模型请求。故障注入、重启或站点首迁不属于日常只读检查。

## 发布中心只读接入

独立 Host 和 Web 的原滚动入口可分别在原配置中登记 control 对象。每个进程使用独立的 socketPath 和固定的 supervisorUid，接入后关闭原标准输入命令入口。仅授权的 Supervisor 能连接角色套接字。各自的运行目录须归该角色账号所有，允许管理服务组遍历并连接，禁止其他用户写入。Supervisor 注册每个角色的同一 socketPath 及 uid，核对系统管理器启动实例与主进程 PID，再用 SO_PEERCRED 核实角色。旧服务没有对应信号时只显示可确认的实际状态，不能据端口接管。

在 Supervisor 配置登记 webUid，须对应独立 Web 服务账号，禁止与 CLI 操作员或 Agent 共用。Web 使用 PI_COFFEE_SUPERVISOR_SOCKET 指向 Supervisor 的管理套接字，仅允许以已认证账号中继获准请求。原 PI_COFFEE_MAINTENANCE_OPERATORS 名单和授权刷新仍适用。两端账号使用同一个 actor。配置 supervisor 的站点不再消费旧回退目录。每个允许观察发布中心的操作员须具有 status 和 releases 权限。

计划仍由各常驻角色从私有 plans 目录读取。在 Supervisor 的 releasePlans 数组中登记 key、role、side、combinationSha256。role 限 host 或 web，side 为 target 时核对正向候选，为 active 时核对退路。组合摘要必须来自原 READY，页面不可指定路径。Supervisor 另外核对可选 scheduler 对象登记的独立 unit、commit、instanceId 和 generation。实例必须来自已签收调度器，未核实的角色和调度器不得显示组合已对齐。

使用 `node scripts/coffee-ctl.mjs releases` 或打开发布中心。后台按分钟刷新已登记组合的只读预览，首次核对尚未完成、启动实例或代次改变和证据超出五分钟时保持待核实。刷新页面只读取角色与已绑定的预览，不重装、重建或重新验收。现有 READY 复核仍可能依赖远端，校验不可用时只显示可确认的本机事实。Web 另外从实际路由读回页面、网关、Host 和插件身份，拒绝跨账号复用结果。

## 发布纯前端版本

对独立 Web 角色登记 side 为 target 的页面候选和准确的组合摘要。需要同时满足已有组合 READY、仅有 assets 变化、原角色与启动实例可核对、浏览器资源预热成功。Web 角色的 control.supervisorSocket 指回管理套接字，角色在部署锁内以自身进程身份回询当前作业的意图和权限。使用独立合成会话及已固定 TLS 身份的 Web 入口核对首页、当前构建标记、新旧两个版本的 app.js 和实际发布身份。应用未切换或入口不可核实时不能签收。

CLI 操作员的 permissions 需包含 status、releases、deploy。发布中心另要求同一操作员的 webPermissions 明确包含 deploy。页面选择“查看发布影响”，核对目标、影响和代次后再确认。未确认不提交。页面只保存按账号分隔的原操作号，重新打开仅核对结果。CLI 从 releases 读取登记键、当前代次、完整组合摘要、目标版本与提交后，按以下顺序提交。

```sh
OPERATION_ID="$(uuidgen)"
printf '%s\n' "$OPERATION_ID"
node scripts/coffee-ctl.mjs deploy "$KEY" "$GENERATION" "$COMBINATION_SHA256" "$VERSION" "$COMMIT" "$OPERATION_ID" --confirm
node scripts/coffee-ctl.mjs result "$OPERATION_ID"
```

公共入口失联时仍可用本机 CLI 申请发布。受理后由守护服务在截止时间内等待已登记的角色，控制连接已经可用时可独立切换。只有角色与页面资源实际回读都符合时才显示发布已核验。未知作业保留原号，不得另起一次发布。

## 已签收组合的离线开机与崩溃恢复（SV-28）

仅适用于已另行获准接管的分离站点。普通发布、回退和预览仍核对 READY。只有两个常驻角色的初次载入可以使用本机签收。启动时复查已记录的 Node 版本、角色清单、激活代次、组合、插件选择、数据契约及选中制品。未结切换、混合代次、丢失或已更改的制品均阻止自动恢复。后台候选预览与离线启动无依赖，远端不可达时不能把预览失败当作服务故障。

### 站点接入

1. 先配置独立系统单元、受保护的角色状态和控制通道。每个角色由独立的服务账号持有，Agent 不能写管理配置或角色账本。由 Supervisor 独占自动恢复，受管角色使用 `Restart=no`，禁止其他自动启动入口。保留两个角色及共享组合所需的本地原包与归档。安装阶段用正常 READY 和真实角色入口启动，只有角色成功载入才能暂存该代启动依据。
2. 管理员在站点私有配置中加入下列字段。示例中的 UID 需在 `operators` 登记并拥有 `status` 和仅供内部作业使用的 `recover-local` 权限。另授首迁操作员 `accept-local`，需要核实实际入口和登录的 `workspaceProbe`。签收文件位于单独的管理员可写目录，服务账号可读取摘要。可用 systemd `StateDirectory` 和只读组访问安排权限。不要把管理配置或会话材料放入该目录。

```json
{
  "bootstrap": {
    "enabled": false,
    "operatorUid": 2100,
    "approval": "/var/lib/pi-coffee-startup/accepted.json",
    "desired": {"host":"running","web":"running"},
    "maxCrashes": 3,
    "intervalMs": 5000,
    "localWriters": false
  }
}
```

3. 维护者核实两端当前服务与待签收组合后，分配新操作号并使用 `node scripts/coffee-ctl.mjs accept-local "$OPERATION_ID" --confirm`。查询原操作号确认签收。只有在两轮实测角色、服务实例、组合、身份与工作区均通过时才会更新共享签收。后续发布在最终核验后更新同一份签收。角色各自的私有 `startup-<generation>.json` 仅保存已装载组合和本机包位置，单有该文件不能启动。
4. 在两个角色的私有配置中加入 `"bootstrap":{"approval":"/var/lib/pi-coffee-startup/accepted.json","uid":0}`，再次核实真实工作目录、单元和管理员 UID。此后初始启动不再读取仓库或查询 READY。站点配置中 `bootstrap.enabled=true` 才启用后台恢复。管理员计划停用某个角色时先将 `desired` 改为 `stopped`，全站维护时用 `maintenance`。同一 boot 中只在系统单元明确为 failed 时进行崩溃恢复，干净停机不会触发自动重启。

单一受控个人 Host 还可在证明调度和所有外部写者均可受控时，显式启用 `localWriters`，在 Host 的 `bootstrap` 增加指向控制套接字的 `handoffSocket`。Host 服务账号需有连接权限。只支持 system.slice 内 `KillMode=control-group` 的独立系统单元与 cgroup v2。旧组无进程、调度已停或不存在、全部旧根同代 active、原告警未变且实体写锁已成功独占时，Supervisor 才能将当前恢复作业的一次性确认交给内核核实的本次 Host 主进程。仍须完成原生写者检查。条件不符时走独立人工核实，不把旧确认存入配置。

### 失败与核查

`status` 和 `result` 沿用原作业可见范围。按 `trigger` 区分开机与崩溃，`actualRoles` 逐项记录结果，`generations` 仅在代次可证时返回。身份服务离线可出现服务已运行但工作区未验的情况。启动证明缺失、计数损坏、重复崩溃达上限或失去管理回执时停止自动尝试，先核实原作业和系统单元。重启 Supervisor 不重置本 boot 的启动次数。此流程不安装、拉取、编译、执行验收、启动模型或发起备份。仅在新获准隔离机完成 V06 的实际系统启动、故障及凭据损坏演练。

## 独立的人工回退

在 releasePlans 增加原组合的 side 为 active 的退路。Web 和 CLI 均需独立的 rollback 权限，不能用 deploy 代替。Web 另需原 PI_COFFEE_ROLLBACK_OPERATORS 名单、维护观察权限和 Supervisor 的 webPermissions 中的 rollback。启用 Supervisor 后，发布中心复用原确认流程和动词，直接提交受限意图，不会同时触发旧目录执行者。

取已生效版本的当前代次、已登记退路和反向预览。为人工回退分配新号。Supervisor 根据当前角色从原控制器核对上次发布的回执、已生效组合与真实版本，关联原号。其他操作员的原号留在管理账本，不通过新回执公开。旧发布的回执保持不变。

```sh
ROLLBACK_ID="$(uuidgen)"
printf '%s\n' "$ROLLBACK_ID"
node scripts/coffee-ctl.mjs rollback "$KEY" "$GENERATION" "$COMBINATION_SHA256" "$OLD_VERSION" "$OLD_COMMIT" "$ROLLBACK_ID" --confirm
node scripts/coffee-ctl.mjs result "$ROLLBACK_ID"
```

此处仅限 Web 角色内经证明无数据读写变化的前端组合。独立角色禁止接收数据契约、数据格式或跨角色写入变化，未证明兼容不得切换。回退不恢复数据库、卷或工作区快照。退回后重新核对角色、实际旧版本、已服务页面与两代资源，再记录结果。

## 控制端中断后的原号对账

受理时保存操作号、账号、来源、规范请求、期限与它们的摘要。未开始切换即退出的发布会标记为失败。切换意图已经落盘后，失去控制连接的作业保持 unknown 并阻止新变更。不要删除锁、手工替换旧账本或换号重发。

重新连接后通过原号 result 或发布中心查询。一次查询最多做一轮有界核对。先确认调用者和当前权限，再等已接收的角色命令完成，持原部署锁回读实例、代次、原操作与实际成员。只有匹配既有未决决定时才允许控制器对账，绝不重发激活。实际旧组合未变且查明原命令没有生效时可结束为未生效。新组合必须在原实例上完整命中，真实资源和已启用的本地签收都符合才可补记成功。

维护仍未结束、角色已经换实例、任一证据相互矛盾时继续保留原号和最后安全阶段，不解除变更限制。当前账本损坏时只允许只读查询，先由获准的维护流程检查原始证据。

## 单插件升级

给独立 Host 的已验计划登记 role 为 host、side 为 target、plugin 为 runner.inspect 或 desktop-runner。只有已安装、前后兼容且只有该插件变化的组合可选。没有这种资格的其他插件需维护。操作员另需 upgrade-plugin 权限，Web 提交还须在 webPermissions 独立登记。身份与作用域仍由原入口核对。

```sh
node scripts/coffee-ctl.mjs upgrade-plugin "$PLUGIN" "$KEY" "$HOST_GENERATION" "$COMBINATION_SHA256" "$VERSION" "$COMMIT" "$OPERATION_ID" --confirm
```

目标版本和提交来自完整组合，实际生效插件另看回执的 member。核对 Host 当前代次、原权限状态和邻近角色。旧调用沿用旧实例，Host 不重启。读工具用合成参数核对实际加载的只读实现。桌面只读取已加载提供方的契约和状态，不操作设备。任何控制连接丢失只查原操作号。

### 受管站点的单任务撤权

设置 control 的常驻 Host 只接收经 Supervisor 验证的私有请求。管理员在站点私有配置中用 revocationPlans 登记允许操作的身份、Host 账号和任务。下例使用合成值。user 必须对应 Host 上的实际作用域。只有允许旧默认工作区的 Host 才可显式填 null。

```json
{
  "revocationPlans": [
    {"key":"sample-grant","actors":["id:7"],"user":"gitea-123","taskId":"example"}
  ]
}
```

仅向需要查证的操作员授予 status 和 revocation-status，实际撤权另授 revoke-tools。两项专用权限仅限独立本机 CLI，不能加入 webPermissions。先核对登记范围，查询得到 planSha256。确认要永久撤销该任务的测试机及个人协助权限后，将摘要填入 PLAN_SHA256，记录新操作号并提交一次。

```sh
node scripts/coffee-ctl.mjs revocation-status "$KEY"
OPERATION_ID="$(uuidgen)"
printf '%s\n' "$OPERATION_ID"
node scripts/coffee-ctl.mjs revoke-tools "$KEY" "$PLAN_SHA256" "$OPERATION_ID" --confirm
node scripts/coffee-ctl.mjs result "$OPERATION_ID"
```

Host 在写入前复核任务归属、当前站点授权和写者身份。accepted 仅表示受理。回执丢失或控制端重启后，只用原操作号查询，保留原计划直到对账完成。查询只读回原账号和任务的持久状态。只有 revoked 且在途与未决计数都为零才确认完成。pending 或 unknown 时不得重发或判断旧实例可退役。not_revoked 也不代表已有可用的设备授权。

### Host 业务边界

当前可替换模块只处理创建、投递准入。核心仅发送动作、引擎、工作区类型、图片数量，要求返回单一布尔准入字段。业务模块只能收紧准入。核心在投递前重新确认任务身份、原生绑定与可用引擎，继续由原有工具注册表核对操作、权限、设备和回执。旧请求持有旧模块租约但没有快照授权。策略进程不接收用户数据、回调或写入接口，仅装载已核验的本站制品。

下一批可按独立协议拆出工具描述、目标推荐、仓库列表过滤和备份选择建议。每个模块需要单独的脱敏输入、精确输出格式和切换证据。当前这些变更仍按核心维护处理。凭据、原始消息、持久化、原生子进程、模块装载及所有权锁不随业务模块移动。
## 单插件回退

为原组合添加 side 为 active 的同一插件计划。另授 rollback-plugin 权限。Web 提交还须在 webPermissions 里独立登记，并沿用原 Web 回退名单。由角色持锁核对组合、当前插件成员、授权快照和读写兼容性，联合计划不接受未经批准的单端恢复。

```sh
node scripts/coffee-ctl.mjs rollback-plugin "$PLUGIN" "$KEY" "$HOST_GENERATION" "$COMBINATION_SHA256" "$RESULT_VERSION" "$RESULT_COMMIT" "$OPERATION_ID" --confirm
```

命令使用反向预览返回的结果组合版本和提交。混合版本仍沿用未退成员所在组合的版本。CLI 的 releases 和发布中心分别显示真实插件版本和已单独回退的成员。回执以 member 描述该插件，rollback 为 partial 表示部分回退。原开关、撤权决定和在途调用不随代码回退。失联只查原号。

## Pi 与 Codex 执行者交接

仅在已有写者监督、常驻 Host 已激活目标 READY 组合时使用。先按[执行者清单](../spec/executor-artifact.md)在 Host 私有 plans 目录分别核验目标和退路。Codex 须有指定 CLI 的 Chat 和 Work 验收记录，Pi 须有匹配的扩展与依赖。两份选择的来源必须对应组合的 target 和 active。启用 requiredPatch.host 时，须分别批准这两个方向，且当前 Host 和两侧来源均不得在 excluded 名单中。

在 Supervisor 私有配置加入 executorPlans。每项绑定一个站点账号、一个已打开的原任务、一个引擎及获准操作员。单用户站点的 user 填 null。key 是 Host 端 READY 计划键，profile、fallback 是两个 .executor.json 文件的键。以下采用合成值，登记时换成实际签收的组合摘要、产品版本和任务范围。Pi 另登记 engine 为 pi 的计划。

```json
{
  "executorPlans": [{
    "key": "pair-a",
    "actors": ["id:7"],
    "user": "gitea-123",
    "taskId": "sample",
    "engine": "codex",
    "profile": "codex-next",
    "fallback": "codex-prior",
    "combinationSha256": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    "version": "2.0.8"
  }]
}
```

操作员需有 status、executor-preview 权限。切换另需 upgrade-executor。先预览，核对引擎、代次、版本和等待原因，保存 executor.preview 的完整摘要。确认该账号在本引擎上新建的任务可以先接入新版，再用同一身份提交一次。

```sh
node scripts/coffee-ctl.mjs executor-preview "$KEY"
OPERATION_ID="$(uuidgen)"
printf '%s\n' "$OPERATION_ID"
node scripts/coffee-ctl.mjs upgrade-executor "$KEY" "$PREVIEW_SHA256" "$OPERATION_ID" --confirm
node scripts/coffee-ctl.mjs result "$OPERATION_ID"
```

ready 只表示原任务此刻能否交接。原线程有在途回复、审批、工具、队列或子任务时保留原执行者，自然等待至截止时间。操作不会发送模型提示、重放输入或强制中断。Host 复核实际启动文件、原生身份和写入所有者，交接成功还须读回同一原生会话的新所有者及其制品摘要。原任务不能交接时，先前已生效的新任务选择可能仍有效。

回执中 admitting 表示本账号和引擎已选择新版接单。current 和 previous 分别统计本次观察到的新版与其他执行会话，busy 为忙碌数量。succeeded 证明登记任务已交接，allRetired 只反映观察时该范围内是否还看得到旧会话。资源不足或仍有两代在用时不再引入下一代。断线或回执丢失只查原号，unknown 时保留原件和操作记录，不重新派发。

新任务选择保存在当前常驻 Host 内。维护重启后重新核实选择，已交接的冷任务按[常驻服务恢复步骤](rolling-service.md)核验原包和绑定。未获准的站点不执行迁移或现场验收。

## 原重启入口

启用 Supervisor 的 Web 仍需配置 PI_COFFEE_RESTART_OPERATORS 和 PI_COFFEE_RESTART_STATE_DIR。后者只供未切换的旧版使用。切换前先核对旧目录没有待执行或结果未知的请求，停用旧触发器。保留回执供对账。Supervisor 对应操作员必须同时有 status、restart，且 webPermissions 显式包含 restart。只接受当前登录账号确认的双角色重启，不能在该入口安装版本。请求失败或回执丢失时只查原操作号，禁止再次写入旧触发器。没有完成在线 Host 维护接管的站点会拒绝中断现有 Host。

## Web 业务换代

在独立 Web 角色内登记只改动 dist/src/web/business.js 的两侧 READY 计划。使用 upgrade-web 或 rollback-web 权限，Web 入口还须分别登记 webPermissions，反向操作保留原回退名单。登录服务、监听器、共享授权契约变化需维护，不能借用业务处理器入口。

```sh
node scripts/coffee-ctl.mjs upgrade-web "$KEY" "$WEB_GENERATION" "$COMBINATION_SHA256" "$VERSION" "$COMMIT" "$OPERATION_ID" --confirm
```

兼容退回使用 rollback-web 和独立新号。先核对原发布再更换处理器，原有请求、桥和上传持有旧代引用。使用原合成会话读取真实工作区和处理器响应摘要，核对页面、监听进程及邻近角色未变。已注销的授权不得由发布或退回恢复。

### 紧急补丁优先

站点私有配置的 requiredPatch 以 host、web 分开登记。每项包含 excluded（已知故障的完整提交数组）和 approved（经核实包含修复的精确选择数组）。空 approved 表示暂无合格包。每项选择需要 commit、combination 和 side。正向为 target，退路为 active，单插件还必须指定 plugin。离线启动为 local，另须登记启动签收记录中的 proof。正反两个方向、混合插件和本地启动不能互相代用。变更后刷新预览，在实际操作前重新核对权限和身份。

status 的 patchRequired 表示仍在生效的补丁要求，端口恢复不撤销要求。patch_required 表示该角色无法安全切换。保留仍可用的实例，单独恢复未受影响的 Web，或登记带补丁的已验正向包和兼容退路。不得仅因版本号相同或健康端点正常标为修复。没有合格包时保留维护状态，另行决策。

### Host 核心维护与一次自动回退（SV-29）

本入口只切换独立 Host 系统单元。适用于已获准首迁、由 Supervisor 管理启动、使用共享维护准入文件的单机站点。要求原 Host、独立 Web 和唯一登记的调度器均可核实。另一个预安装 Host 单元必须处于静默状态，与原单元共享服务 UID、数据根、端口和控制通道，使用独立的角色状态目录和受保护的完整制品。两个单元不能被其他守护程序独立拉起。首迁和真实切换仍需另行授权。

在私有 `maintenance.plans` 目录登记已完成 READY 的冷切计划。其 active、target 都应给出明确数据读写范围。当前版须来自该计划验证过的归档，目标版须来自已暂存包。系统单元工作目录及 release.json 必须匹配原件。在 `maintenance.candidates` 登记 `key`、目标 `unit` 和 `commit`、冷切组合 `planSha256`、目标常驻业务组合 `hostCombination` 及布尔 `automaticRollback`。目标 Host 的私有 `bootstrap.coldCommit`、`bootstrap.coldCombination` 和 `initial` 对应受控启动的 READY 角色计划。只有本次受管切换窗口可首次载入该目标，常规开机仍验证已签收的本机组合。

维护预览需要 `status` 和 `maintenance-preview` 权限，确认还需要 `maintenance`。站点可另为候选登记 `notBefore`、`expiresAt` 毫秒时间窗。Web 发布中心还需要原维护操作员名单、`releases` 及明确的 `webPermissions` 委托。自动回退同时受原回退委托和 Web 回退名单约束。Web 预览只消费 Supervisor 后台核实的候选和实时 Host 活动，未完成核实时不允许确认。

预览只显示变更角色、版本提交、授权范围计数、活动和排队状态、等待上限、保护要求和退路。预览摘要绑定操作员、站点计划、原始签收、实例、维护代次、原生所有者、轮次和队列，最多有效两分钟。按确认开始冻结新准入，默认等已有任务自然结束。任务、写入者、未决设备或队列不明时保持阻断，只查原号。等待、从旧进程确认退出到新进程健康的可观测停机区间、核验、回退分开记录。未知时间留空。需要改变模式时仍按同一作业的授权流程办理。

冻结会暂停 Host 队列投递。Web 和 CLI 都由 Supervisor 在冻结前向原 Host 复核队列。出现 `pending_queue` 时，先让原 Host 处理待投递项，再重新预览。主动中断也不能跳过这一步。若待投递项在冻结后、尚未派发中断或停机时才出现，控制器取消本次切换，核实仍为原 Host 后解除冻结。已保留的未发项仍按原摘要核对。出现 `unknown_delivery` 时按原请求号对账，不得重发。

```sh
node scripts/coffee-ctl.mjs maintenance-preview "$PLAN_KEY"
node scripts/coffee-ctl.mjs maintenance "$PLAN_KEY" "$PLAN_SHA256" "$OPERATION_ID" "$FINGERPRINT" "$EXPIRES_AT" --confirm
node scripts/coffee-ctl.mjs result "$OPERATION_ID"
```

原 CLI 仅传计划摘要和操作号的普通等待格式继续有效。Web 请求必须携带预览摘要。换终端或页面重开后按原操作号读回，避免重复提交。

不兼容的读写范围转为独立迁移。兼容的写入格式变化还需要登记 `recoveryFile`，文件由独立恢复保障流程提供，按作业绑定 `operationId`、`planSha256`、`before`、`target`、`format`、`expiresAt`（毫秒）、`checkpoint` 和 `exercise` 摘要，以及 `passed` 和 `protected`。证据变化或失效时停止。维护作业不创建全量快照，不会以恢复快照替代程序回退。

切换后的启动失败仅有一次独立 60 秒恢复窗口。回退需原计划许可、当前操作员仍有权、旧提交满足紧急修复要求、读写格式兼容、角色和写者状态明确。签收前再核对旧角色、页面、授权工作区、调度器及监控。发布失败会保留 `activation=failed` 和原始原因，即便 `rollback=succeeded` 也不会显示发布成功。无法证明命令效果时保留维护状态，以原号只读对账，不重发启停命令。签收后保留 `cold-selection.json` 和对应单元登记，不能删除登记或把旧配置直接覆盖为当前版本。

## Host 准入换代与分离角色联合决定

独立 Host 业务使用 upgrade-host 和 rollback-host。只有已验证的 dist/src/host/business.js 可走此路径。核心保留写入锁、数据及原生会话、投递和授权裁决。旧请求持有原来取得的业务租约。签收同时需要真实准入读取、核心所有者身份及已授权的工作区读回，禁止使用模型请求来验收。

```sh
node scripts/coffee-ctl.mjs upgrade-host "$KEY" "$HOST_GENERATION" "$COMBINATION_SHA256" "$VERSION" "$COMMIT" "$OPERATION_ID" --confirm
```

相互依赖的 Web 和 Host 业务按三份 READY 登记。releasePlans 中将 role 设为 pair，key 和 combinationSha256 对应联合封存计划，host 和 web 各为含 key 和 combinationSha256 的本地计划引用。各自的计划仍由本端从受保护的 plans 和 groups 读取。两种新旧混合顺序均可用、两端分别只变更相应业务、联合摘要和目标一致时才接受。不能证明双向兼容时标为需要维护。

```sh
node scripts/coffee-ctl.mjs upgrade-pair "$KEY" "$HOST_GENERATION" "$WEB_GENERATION" "$GROUP_SHA256" "$VERSION" "$COMMIT" "$OPERATION_ID" --confirm
```

联合操作需 upgrade-pair 或 rollback-pair，Web 还须有相应 webPermissions，回退沿用原回退名单。正向先 Host 后 Web，反向顺序相反。每个参与者核对自己的本地计划、代次、实例和原决策。两端全部实际回读通过才签收。只一端生效、失去回执或任一成员身份不明时保留现场和原操作号，不重发任何切换。

### 受管站点边界

参照[首次接管与退出](supervisor-handover.md)及[随版本交付的运维技能](../../deploy/supervisor/skills/coffee-supervisor/SKILL.md)。已接管的角色由唯一 Supervisor 接收作业，旧触发目录停止接单。尚未接管时沿用原流程。首次迁移、停服、隔离演练均单独授权，不能把候选或演练摘要视为已在本站生效。

### 冷切的独立远端核对

Supervisor 的系统单元保持仅回环联网和禁止访问家目录。启用 L4 之前另行安装 [只读核验服务](../../deploy/supervisor/pi-coffee-forge-witness.service)，使用独立低权限账号。该账号的 0600 私有配置提供 supervisorUid、socketPath、repo 和 forge，分别指管理服务 UID、专用 Unix 套接字、含目标提交的只读干净检出和固定 Gitea 仓库地址。仓库源和凭据助手由管理员预置，不能使用 Agent 可写的检出或用户家目录里的凭据。网络访问限站点 Gitea 及其名称解析。

在 Supervisor 的 maintenance.forgeWitness 登记核验服务 uid、socketPath 和同一 forge。核对资料及制品放在受信服务目录，不能放在系统保护的家目录。只有管理服务能请求登记仓库的当前主线、树和所需 CI 状态。制品、原始记录和清单仍由管理器自己核对。缺失、超时、版本变化或核验失败阻止新冷切。已签收组合的离线开机不依赖该服务。

### 跨入口核对同一发布

发布中心和 coffee-ctl 使用同一站点的 Supervisor。操作员的 CLI 身份和 Web 委托由受保护的 operators 记录绑定。先在一个入口确认一次，另一个使用 `result OPERATION_ID` 或发布中心的操作号查询框。只有原有同账号和对应操作权限可以查看 Web 回执。查询未决作业只走原号对账，不重复发送切换指令。浏览器资源、业务或插件核验通过后可对照部件摘要及发起入口。回退使用独立操作号，原发布对当前操作者可见时回执附原号。原发布结论保留。

releasePlans 的单向登记可带毫秒时间戳 notBefore 和 expiresAt，前者包含、后者不包含。沿用未限定时间的旧登记。预览过滤窗口外计划，派发和生效前再核对。不改变 READY、站点接管、身份、排他锁、数据保护或当前代次的既有检查。

### 维护时明确中断

先运行 `coffee-ctl maintenance-preview KEY`。默认等待排空。只有本次预览的 forceAvailable 为真时，具备维护、预览及 force 权限的操作者可以在首次确认中选择主动中断。

```sh
coffee-ctl maintenance KEY PLAN_SHA256 OP_ID FINGERPRINT EXPIRES_AT --interrupt --confirm
coffee-ctl result OP_ID
```

发布中心采用相同预览和原号。Web 委托还需站点为该操作者明确配置 maintenance-preview、maintenance 和 force 的 webPermissions。只读预览不触发取消。操作员未配置 forceScopes 时仅覆盖本人对应的 Host 账号。共享站点必须由现有管理员为该操作者显式登记所覆盖的账号名列表，空列表不授予任何范围。只有已识别的受管实例全部在授权内、目标回合、队列和代次均未变化时才可以中断。用户任务、机器名、会话正文和进程号不在网页展示。

由等待改为中断时，在原作业等待阶段使用 `coffee-ctl force OP_ID --confirm` 或在发布中心同号明确确认。无有效范围预览的旧式等待命令保持等待。权限撤销、实例或回合变化时停止，不能扩大确认范围。取消前先冻结和核对持久状态，由 Host 通过原适配器请求取消，Supervisor 必须确认原受管单元已经退出。核对 cancelMs、exitMs 和 exitConfirmed，失联或超时只查原作业。cancelStatus 为 unknown 时，cancelMs 表示观测截止前的等待长度，不能据此宣称 CLI 已退出。

### 中断途中断线

在原站点的发布中心或 `coffee-ctl result OP_ID` 查看原作业。Host 只为当前作业保留最后一次中断的私有确认。Supervisor 对照操作号、原 Host 实例、维护代次、原生写者、任务及队列摘要。若只是取消应答丢失，能在原期限内确认已取消并验证静默时，原作业可继续。没有再次取消的路径。

控制器重启后可以从仍在运行的原 Host 核对迟到回执。此时 cancelStatus=reconciled 仅证明原取消已确认。不能证明确已退出时保留原号、维护门和未决状态，不能另起一次切换。成功切换及合法回退前均核对实际任务目录、原生身份、未派发队列和原来的写者静默。无证据不自动补发，未完成回答保持中断。
