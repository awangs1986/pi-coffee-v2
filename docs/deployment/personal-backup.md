# PI Coffee V2 个人备份与独立恢复

保留与备份匹配的恢复工具、恢复材料和源代码版本记录。请将管理员恢复材料与工具分开保管。恢复包包含私密数据，不要粘贴进对话、脚本参数或日志。本文的路径和作业号均为占位符。公开版须通过 `PI_COFFEE_BACKUP_ADMIN` 指定备份管理员，Host、Web 与运维工具应使用同一登录名。

## 制作和验证工具

在可信、干净的 Linux amd64 构建目录执行。目标目录必须不存在。

```sh
npm ci
npm run build
node scripts/package-recovery.mjs --output /private/new-recovery-tool --restic /opt/restic-0.19.1
```

将目录保存到独立介质。用另存的可信文件摘要核对 recovery-manifest.json 和清单所列文件。恢复时需要 Node.js 22.19+ 的 22.x 版本、Python 3.11+ 和 ionice。运行服务还需 systemd 用户管理器。备份 CLI 可以在没有原检出、npm、Web 和 Gitea 的主机上打开仓库。恢复到运行中的应用需要对应版本的 Host 和原生客户端。未知格式应保持拒绝，保留旧点。

## 源盘故障后的顺序

1. 保留故障现场和原备份盘。以有权恢复的用户在新盘上建立仅本人可读写的空目录 ROOT。管理员恢复文件 KEYFILE 的权限为 0600。TOOL 为工具所在目录，DISK 是仍然完整的仓库。不要在旧仓库上执行新建操作。
2. 按时间、账号和完整快照标识选择目标。每个所需的原生或服务快照分别导入。先核对时间与范围，再恢复。

```sh
node TOOL/src/backup-cli.js offline-open --root ROOT --recovery KEYFILE --destination DISK --binary TOOL/restic
node TOOL/src/backup-cli.js offline-list --root ROOT
node TOOL/src/backup-cli.js offline-import --root ROOT --snapshot FULL_SNAPSHOT_ID
```

3. 如果同时丢失 Gitea，先核对账户 ID 与工作区映射、数据库、服务配置、可执行文件版本和停止条件。在空目标预览 Gitea 恢复，只有确认目标、停写和回退点后才执行确认。已正常运行的 Gitea 不需要恢复。保持原目录和新文件分离。
4. 使用匹配版本的 Host 挂载已导入的作业目录，核对原始 HOME、任务路径和账号映射。PROFILE 为独立私有的恢复配置文件。先预览，再用返回的操作号、修订号和摘要确认。集合恢复使用同一检查点对应的所有成员。

```sh
node TOOL/src/restore-cli.js preview --profile PROFILE --task TASK --job JOB
node TOOL/src/restore-cli.js confirm --profile PROFILE --id OPERATION --revision REVISION --digest DIGEST
node TOOL/src/restore-cli.js collection-preview --profile PROFILE --scopes SCOPE1,SCOPE2 --jobs JOB
node TOOL/src/restore-cli.js collection-confirm --profile PROFILE --id OPERATION --digest DIGEST
```

5. 核对原生线程、消息顺序、附件内容、工作区、邻近健康任务和每个账号的身份；确认不会自动重发旧指令。遇到版本、路径、写入者或摘要不匹配时保留所有目录和回执，查明原因再预览。

生产磁盘文件与 Gitea 的计划窗口是北京时间 05:00，分别检查当日快照和回执。不要另外开启第二套定时任务或在窗口外补跑。原生任务检查点、磁盘文件备份和 Gitea 备份各自需要验证。

## 重新认定个人原生备份来源

管理员读取 `GET /api/backup` 的 `nativeSource` 查看来源资格。普通账号不返回该字段。`known` 表示来源已认定，捕获仍需独占写入窗口、完整原生会话与可用的恢复格式。磁盘和 Gitea 的状态各自检查。

| 原因 | 含义 |
|---|---|
| `unmanaged_writer` | 有未受管写入告警，仍需单独核实外部写者 |
| `source_changed` / `source_unverified` | 来源目录、写锁、告警、风险代次或认定记录变化，或无法核实 |
| `warning_missing` | 已记录的历史告警缺失，保留现场并核对原件 |
| `recovery_pending` | 恢复发布尚未结清，或无法验证发布屏障 |

1. 先按[数据根交接](host-data-owner.md)确认 Host 的唯一所有权。仅完成交接不能解除告警。确认本次维护授权，停止外部写入并核对调度器、旧进程组、所有受管工作区、原生目录和备份来源。保留 `unmanaged-writer-seen`、监督记录和原写锁。不要删除标记、改写资格记录或重放任务。
2. 在独立个人 Host 的受信启动作业中，仅本次使用 `host --requalify-personal-fd=3`。父进程按私有交接通道方式继承双工套接字，使用 [confirmPersonalSource](../../scripts/lib/host-handoff.mjs) 的独立核实函数。仅在本次候选服务和外部写者均已核实且具备来源认定授权时返回 `true`。不接受 Host 交接确认代替此步骤。没有独立核实能力时保持拒绝，不向浏览器开放命令入口。
3. Host 在实际物理发布锁下，比对确认前后的完整监督记录、告警身份、来源集和写入屏障，另存私有认定收据。每次识别到新的未受管写入都会更换风险代次，原告警保留。超时、断连或启动失败后先核对现场和原收据，再决定恢复步骤。禁止把一次性参数留在自动启动配置中。
4. 重新读取管理员状态，核对 `known` 与 `requalifiedAt`。来源变更后重新核实。实际捕获和空目标恢复演练分别签收。该流程依赖受信操作员对外部写者的排查，内核建议锁不能限制绕开协议的同账号程序。

## 原生数据兼容性

Codex 0.159.1 与 0.177.3 分别使用自己的恢复格式。先用生成检查点的 CLI 版本恢复，再另行升级。不要把新数据库的版本字段改成旧版本。CLI 可用于对话不代表其存储格式已纳入备份。0.177.3 的 SQLx 主库、历史库和独立回合元数据都需要核验。未知结构或缺少必要文件时查阅最后成功时间，暂停切换。恢复到已有其他任务的新盘时，允许重新分配内部 SQLite 行号，原生线程和回合标识保持不变。

在独立测试账户执行下列演练。先完成构建，准备固定版本的 Restic 和 Codex 0.177.3。两个场景都使用本地 Responses 服务、临时合成任务及独立的恢复目录。第二次在目标盘先建立一条健康对话。检查两条对话的历史，并确认重开没有自动提交请求。

```sh
export PI_COFFEE_TEST_RESTIC=/opt/restic-0.19.1
node scripts/probe-v2-mixed-recovery.mjs /opt/codex-0.177.3/node_modules/.bin/codex
node scripts/probe-v2-mixed-recovery.mjs /opt/codex-0.177.3/node_modules/.bin/codex --neighbor
```

两种目标各保留独立的 `stage=personal-recovery` 脱敏结果，附候选提交、隔离环境、恢复工具摘要和实际 CLI 版本。检查合成告警先阻止新捕获并保留上一个检查点。此用例在独占的合成来源上调用独立认定接口，不需要用户凭据或真实调度器。随后核对认定之后的新检查点、加密仓库回读和独立工具导入，再经本地 Host 预览与确认恢复。目标使用自己的写锁和监督目录。

空目标须从零个任务开始，有邻居的目标须另外检查原工作区内容、绑定和消息顺序。两者均要验证工作台任务清单、两个恢复的工作区、两份附件、Pi 原生会话及 Codex 重开历史。恢复期间的额外模型请求数应为零。失败时保留所在步骤与脱敏错误，不能凭脚本存在、单一目标通过或来源已认定签收恢复能力。

### 受管开机和个人备份（SV-36）

已按[多代登记](host-data-owner.md#已登记个人卷的多代换号sv-34待隔离挂载验收)和[离线签收](coffee-supervisor.md)完成准备的个人 Host，可在角色私有配置的 `bootstrap` 中启用 `personalVolume: true`。需要同一配置的 `handoffSocket` 和站点的 `localWriters`。自动启动不会建立第一代基线。遇到换号时，必须有完整关闭代，在原锁下核实历史、调度和发布状态，由本次 Supervisor 作业通过一次性挑战授权。调度进程未能核实停机、锁冲突、制品证据缺失或数据身份不明时停止接管，核实原因后按原作业处理。未换号的普通启停不额外占用调度器锁。

有 `status`、`releases` 及独立 `backup-status` 权限的操作员可在发布中心或 `coffee-ctl.mjs releases` 分别查看调度单元状态、Host 报告的个人备份来源资格及本次生效卷代次。Host 离线或观察过期时不推断来源可用。现场证据不包含设备记录、账号备份内容或原生路径。角色可用、调度器运行、来源已认定和恢复点可读是四项独立事实。最近已确认备份和恢复资格仍在原有管理员备份页按账号核实。

恢复不改调度策略，不创建额外快照，不清除告警或恢复资格。定时作业继续走原调度器和备份资格检查。需要在授权隔离机用合成调度观察常规启停、换号及故障恢复前后的运行记录。
