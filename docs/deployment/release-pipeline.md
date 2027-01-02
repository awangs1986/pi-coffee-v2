# 从获批提交发布小补丁

适用于已接管的独立 Web 站点和具备站点安装权限的原 CI。调用方使用可信安装目录中的工具、原有运维账户和私有描述文件。无需 Agent、对话历史或模型登录。每份计划只对应一份最终提交、一个发布操作号、一个回退操作号。

本轮支持两个可核实的改动范围。其一是 workbench.css 已有主题色值，其二是 context-status.js 已有中文提示。两者都只切换 Browser，保留原 Web 处理器。这是首个窄发布路径。完整计划、签发规则变更、其他角色和需要停机的升级继续使用[原正式流程](release-ready.md)。首次启用前，#23 和 #24 必须在同一候选按原完整规则共同签收。没有该版本完整 READY 时不启用简化检查。

## 操作者

1. 选定干净检出的最终提交和可快进的私有 Gitea main。核实现场 Supervisor、现用组合、归档、备份和原服务权限。先部署受信工具，站点上不运行构建或测试。
2. 调用 `node scripts/release-closeout.mjs verification-plan /private/plan.json` 查看双差异、计划和 reviewLine。按[分级验收说明](../../scripts/acceptance/README.md)由独立评审人核对，把完整提交和该行写进评审原件。通过受信通道固定其摘要。获得该提交的推送和部署许可后再运行 run。
3. 唯一发布命令驱动隔离构建、验收、打包、传输、相邻版本兼容演练、整包与组合核验、快进、远端核验与签发，以及本站授权切换及健康读回。下列命令的 SHA 必须是完整小写提交号。按原站点权限单独批准回退时才运行 rollback。

```sh
node scripts/release-pipeline.mjs run /private/plan.json --confirm "$FINAL_SHA"
node scripts/release-pipeline.mjs status /private/plan.json
node scripts/release-pipeline.mjs rollback /private/plan.json --confirm "$ORIGINAL_SHA"
node scripts/release-pipeline.mjs compare /private/old.json /private/first.json /private/second.json
```

### 私有描述文件

JSON 文件属当前操作者，权限 0600，使用规范绝对路径。以下各组字段放在同一对象中。描述文件不能指定命令、套接字、密钥或调用函数。

| 字段 | 来源及含义 |
| --- | --- |
| scope, repo, forge, branch, reviewBase, siteConfig | 使用 site、受审干净检出、与 origin 一致的无凭据 Gitea URL、main、完整评审基线提交，以及[现场身份](release-ready.md)配置。siteConfig 的 control 是 managed |
| target | 只含 commit、tree 和 version，取自最终 Git 提交 |
| key, operationId, rollbackId | 原站点授权安装的 Browser 计划名、两个不同的 UUIDv4。两个入口沿用站点的原账号 |
| active, selection | 上一实际运行的完整 active 视图及对应单侧 selection，取自原组合清单。包括 browser 和 web-handler 两个原件，不能把预检时间或树附加到该视图 |
| files, inputs, reviewFile, reviewSha256 | 配置及外置清单路径、获准的运维输入目录、独立评审原件路径、受信的 SHA-256。见[隔离准备](release-runner.md) |
| jobs, archive, records, combination | 前三个为原有的私有作业、版本归档和签收记录根。combination 为本次专用空目录，均须规范绝对路径。归档保留各版本 source、candidate 和 packages |
| runner | 独立 Linux 验收机的 SSH 别名、机器身份、受控共享路径和工具。按[隔离准备](release-runner.md)配置。只通过原 SSH 配置处理凭据 |
| frozenAt, reviewedAt | 如有受信的实际冻结和完成评审时刻，两者一起填入 Unix 毫秒。缺少时只统计程序可观测区间，并在对比中说明起点 |

### 站点交接与断线

既有站点安装步骤应消费 `jobs/<operationId>/registration.json`。该私有文件只在重新核对 READY 后写出，包含精确计划和双向登记资料。安装者独立核对所批准的提交、原件、站点和权限，再按[原控制方登记](release-activate.md)发布。流水线无权修改 Supervisor 授权策略、改由未接管的站点执行或为未批准的 key 创建权限。若缺少授权安装步骤、窗口过期或登记不匹配，现场阻断。不得将单独的 READY 当成部署成功。

在受管站点的浏览器资源确认框中，可填写同一暂存作业的发布号或回退号。两个方向各使用自己的原号。填写后先查号，已有回执只读。没有可见回执不证明从未派发，仅当确已核实尚未提交该号时，才可另行确认首次提交。回执未知时不要新建编号。留空保留原有的新作业方式。

CLI 的 status 读取同号 Supervisor 记录，不改写本地作业。即使网页已先完成切换，原命令也会先核对签收、组合、实际角色和代次，再接续原记录。已受理、响应丢失或结果未决时只查原号。回退使用关联回退号，仅恢复合法旧程序，不还原用户快照。

作业和接收端的排他锁由操作系统持有。进程退出后自动释放，锁文件继续保留。遇到 job_locked 时核对原作业并等执行者退出，禁止删锁、替换锁文件或按 PID 猜测解锁。升级控制工具前须确认旧版执行者已退出，不能让旧版文件锁和新版租约同时管理同一作业。旧版仅留 preparing 或 probing 布尔标记时，缺少区分是否派发的证据，维持人工核对。

准备或兼容检查在首次 SSH 派发前保存原号和摘要。明确未派发的本地错误可在修正输入后沿原计划继续，保留中断目录。SSH 进程已创建且结果未明时，使用原命令只复核原验收归档或兼容检查输出。缺少原件、内容不符或仍在运行时阻断，不启动第二次远端验收。已签发而尚未派发的站点登记问题消除后可按原命令继续。

原始依据保存在归档及 `jobs/<operationId>/job.json`，摘要为 deployment.md。compare 仅接受三个互异提交和作业的已核实读回，顺序为旧基线、第一补丁、第二补丁。报告首个实际读回前的墙钟、分阶段时间和字节数，回退另列；嵌套时间不相加。低风险补丁 15 分钟为初始工程目标。未执行阶段标记 not_run。缺少首轮真实应用记录时保留缺口，不能用历史失败时长或隔离探针补写。

### 接入受信 CI 的自动登记

新组合需在原 CI 预先安装以下四个固定步骤。使用独立受保护的作业定义、工具目录和原有运维身份。不得从候选分支读取 CI 定义，或把安装账号、权限文件交给操作者进程。每个步骤仅在上一项成功且操作号相同时运行。用户只批准最终提交，后续步骤由 CI 自动串行执行。若站点未完成授权接入，保留阻断，不能以手动切换预制包验收。

| 顺序 | 原执行身份 | 固定入口 |
|---|---|---|
| 1 | 对应操作员 | `node scripts/release-pipeline.mjs stage /private/plan.json --confirm "$FINAL_SHA"` |
| 2 | Web 私有计划安装者 | `node scripts/release-register.mjs web /private/approval.json /private/registration.json --confirm "$REGISTRATION_SHA256"` |
| 3 | Supervisor 配置安装者 | `node scripts/release-register.mjs supervisor /private/approval.json /private/registration.json --confirm "$REGISTRATION_SHA256"` |
| 4 | 第一步同一操作员 | `node scripts/release-pipeline.mjs run /private/plan.json --confirm "$FINAL_SHA"` |

第一步执行至推送后核对和签发，只有 `status=staged` 且摘要与操作号齐备才进入安装。CI 将受保护输出的 `registrationSha256` 单独传为 `REGISTRATION_SHA256`。私有工件通道将该次登记件按原字节交给两位安装者。禁止直接用待验文件的散列代替受信输出。第 4 步沿用原作业和签发记录，重新核对站点、预览、授权及代次后执行。只能通过同号状态观察已派发意图。单独获准的回退仍使用原 rollback 命令及操作号。

两位安装者各自的原有受保护作业从授权记录生成私有 `approval.json`。两个私有目录须归对应身份所有，目录 0700，文件 0600，路径使用绝对规范名。共同字段为 `operationId`、`key`、`commit`、`activeCommit`、`archive`、`records`、`combination`、`forge`、`expiresAt`（毫秒时间戳）、`rollback`（只有允许登记退路时为 true）。这些值来自本次独立批准及站点的固定路径，不从登记件提取。Web 另需原 `plans` 目录。Supervisor 另需原 `supervisor` 配置文件路径及批准时该文件的 `siteSha256`。站点策略更新和该安装作业须串行。操作号、批准、路径、时间窗或摘要变化均须先对账。

安装步骤只给未占用的 key 写入本组合。Web 不覆盖旧计划。Supervisor 在同目录以 `.before-操作号` 后缀保存完整配置原件，仅追加限定窗口的发布登记，其他字段及原有授权保持不变。相同安装重读原件，内容冲突拒绝。安装器不运行候选、调用 Git、切换服务或改变接管状态。组合本身须能由常驻 Web 按原有访问权限重新查验。缺少归档可见性、系统服务授权或 CI 身份隔离时保持阻断。

CI 以请求动作对应的终态及回执判断成功。若请求回退时前一发布仍未决，本次只核对原发布。即使发布已证实成功，回退命令仍返回非零，且不会自动提交回退。相反方向同样处理。查明原作业后，仅在回退授权仍有效且未派发的情况下按原回退号继续。
