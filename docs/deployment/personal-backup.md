# PI Coffee V2 个人备份与独立恢复

保留与备份匹配的恢复工具、恢复材料和源代码版本记录。请将管理员恢复材料与工具分开保管。恢复包包含私密数据，不要粘贴进对话、脚本参数或日志。本文的路径和作业号均为占位符。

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

## 原生数据兼容性

Codex 0.159.1 与 0.177.3 分别使用自己的恢复格式。先用生成检查点的 CLI 版本恢复，再另行升级。不要把新数据库的版本字段改成旧版本。CLI 可用于对话不代表其存储格式已纳入备份。0.177.3 的 SQLx 主库、历史库和独立回合元数据都需要核验。未知结构或缺少必要文件时查阅最后成功时间，暂停切换。恢复到已有其他任务的新盘时，允许重新分配内部 SQLite 行号，原生线程和回合标识保持不变。

在独立测试账户执行下列演练。先完成构建，准备固定版本的 Restic 和 Codex 0.177.3。两个场景都使用本地 Responses 服务、临时合成任务及独立的恢复目录。第二次在目标盘先建立一条健康对话。检查两条对话的历史，并确认重开没有自动提交请求。

```sh
export PI_COFFEE_TEST_RESTIC=/opt/restic-0.19.1
node scripts/probe-v2-mixed-recovery.mjs /opt/codex-0.177.3/node_modules/.bin/codex
node scripts/probe-v2-mixed-recovery.mjs /opt/codex-0.177.3/node_modules/.bin/codex --neighbor
```
