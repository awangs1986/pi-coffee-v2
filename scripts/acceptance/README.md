# V2 Linux 发布验收

只在指定的隔离测试机运行。不要在生产 Host 执行。流程只生成候选包与原始收据，不推送主线、不签发 READY、不切换服务。签发规则见 [发布验收与 READY](../../docs/deployment/release-ready.md)。

## 准备测试机

使用非 root 的专用 Linux x86_64 账号。需要用户态 systemd 与 D-Bus、cgroup v2、可用的用户命名空间及 Bubblewrap、Git、Bash、util-linux、GNU coreutils、tar、gzip、Python 3、C 编译器、SSH 客户端、sshpass、浏览器依赖和中英文字体。WSL2 需先启用硬件虚拟化和 systemd。在 Linux 文件系统上用短路径工作目录，避开挂载的 Windows 盘。使用干净环境，保留用户总线，不带入生产密钥、上游登录、Git 配置或真实任务。

三个必需的环境变量使用绝对路径。

| 变量 | 内容 |
| --- | --- |
| COFFEE_TOOLS_ROOT | 下表所列测试工具的根目录 |
| COFFEE_NODE_ROOT | Node 22.23.2 完整发行目录，含 bin/node、bin/npm、include/node/node_api.h |
| COFFEE_NPM_CACHE | 当前测试账号专用的 npm 缓存 |
| COFFEE_NPM_MODE | 可选。默认 offline，首次补齐锁定依赖时可用 prefer-offline |
| COFFEE_WORKERS | 可选。1 至 4，默认 2 |

| 工具根下的相对位置 | 用途 |
| --- | --- |
| cut-tools/gitea-1.27.3-linux-amd64 | 只启动合成回环 Gitea |
| cut-tools/restic | 固定 0.19.1 的 Linux amd64 可执行文件，强制核对归档版本的 SHA-256 |
| cut-tools/bin/node | 可选的同版独立 Node，存在时优先，需配套 cut-tools/include/node 头文件 |
| cli159/node_modules/.bin/codex 与 cli159/coffee-codex | 0.159.1，后者可为相对链接 |
| cli177/node_modules/.bin/codex | 0.177.3，脚本自动设置 PI_COFFEE_MODE_TEST_CLI，验证双模式模板和当前版接入 |
| cpu-browser | 与候选锁文件匹配的 Playwright Chromium headless shell |
| v1 | 旧版纯程序，含 VERSION、package.json、dist、node_modules，供新旧版本交接演练 |

## 一次准备

先冻结完整提交，独立评审通过后出具包含完整提交号的 review.md。通过可信通道分别获得最终提交、树、完整 Git bundle 和通过评审原文的 SHA-256。脚本不会代替评审或判断评审者身份。不要直接信任与输入一起传来的摘要。

在测试机新建专用 0700 目录，直接放入下列常规文件。入口脚本须从目标提交的 scripts/acceptance/ 原样提取，保持 LF，避免依赖未提交的修改。初次执行前由发布者核对三个入口的可信来源；克隆后脚本也会将其与正式提交逐字节比较。

```text
run.sh
post.sh
check.mjs
candidate.bundle
review.md
assets/coffee-094.zip
r16/  # 288282a 完整交付目录内的六个原始文件
```

完整 Git bundle 至少需要一个指向该提交的分支或 HEAD 引用，不得依赖本地 Git 仓库。设备包固定 R14.2 / 0.9.4，核验摘要和 Provider 0.13.2。2.1.0 同时核验 R16 288282a 完整清单、实际 Host 安装树和回退组合。使用隔离样例验证接入，不连接真实设备。

在上述目录使用以下接口。先设置环境变量和四个可信输入，使用驻留的测试机终端或独立用户作业。WSL2 要确保外层命令等待作业结束。

```bash
args=("$COMMIT" "$TREE" "$BUNDLE_SHA256" "$PASSED_REVIEW_SHA256")
bash run.sh "${args[@]}" all
```

## 失败续接

默认 all 按 prepare、verify、post、archive 顺序运行，从缺失的阶段开始。也可以将 all 替换为单一阶段名。工作目录有排他锁。每次先看 attempts.log、对应的 *.exit、测试机作业状态与原始日志。执行状态不明时不要重复发起。

- prepare 在空仓库核对 bundle，干净克隆、检出并核对树，从 Git 读取 VERSION，按锁文件安装依赖。若安装中断，保留失败目录并换新的私有目录重新准备。需要安装浏览器时，先执行 prepare，再在 candidate 下用 `PLAYWRIGHT_BROWSERS_PATH="$COFFEE_TOOLS_ROOT/cpu-browser" ./node_modules/.bin/playwright install --only-shell chromium` 补齐后执行 all。
- verify 执行原生评审收据与仓库完整三步计划，检查主程序、浏览器和 GoalPlus，MISHU 专项排除，xAI OAuth 关闭。检查 [run.sh](run.sh) 中 `--acceptance-log` 指定的完整日志和 `verified.json`。仅对有完整终态的失败或已确认中断，处理原因后显式执行 `bash run.sh "${args[@]}" verify`。程序查验原进程已退出、提交和源码、评审收据、计划、Node 可执行文件、依赖、构建产物和历次日志。通过后保留 previous/ 中的历次原件，从首个未通过步骤继续。若只剩 goalplus-activation，前两步不会重跑。新日志按原字节保留已通过的连续步骤，再写入新步骤的输出，COFFEE_REMOTE_P0 必须仅出现一次。verified.json 的 resumedFrom 指明来源和复用步数，归档与签收均复核原件。运行中、记录不全、进程消失但无终态或证据变化时停止，先按原记录对账。改动源码、测试、评审或入口脚本时须重新冻结并使用新目录。
- post 核对完整收据与依赖，生成 Host、Web、Browser 和恢复工具。27 项检查覆盖回环 HTTP、桌面插件注册与缺失、真实 CLI 协议、授权回执、启动、恢复、交接和浏览器。失败后查看 post.log 与 results/，处理已知原因后使用 all，仅续跑未通过项。每个已通过标记同时绑定输入和对应日志摘要，已失败的日志另存。不会自动重试未确认的执行。
- archive 在打包前核对源码身份、评审、所有检查、角色清单、展开文件、依赖、恢复包与服务响应。已存在 output/ 时拒绝再次打包。不得删除标记绕过核对。

## 备份身份和自动重试

完整计划在执行 ordinary-backup-composition 的昂贵场景前核对合成管理员、策略、登记、客户端和请求身份。私有版本沿用 Host 内置管理员。再对独立 Host 的同一个备份状态接口核实管理员可管理、普通用户被拒。身份不符和真实授权异常均阻断验收，不改变生产鉴权。

`--retry-unstarted-tests` 仅允许 Linux 在启动应用测试或隔离运行时测试时，内核返回 EAGAIN、无 PID 且未发出启动事件的单元重试一次。测试一旦开始，超时、断言、错误输出均不能触发重跑。手动续办仍按上节的原件规则执行。

[完整验收日志](run.sh) 中的 `COFFEE_BACKUP_PREFLIGHT`、`COFFEE_TEST_ATTEMPT` 和 `COFFEE_BACKUP_CASES` 分别记录预检结果与耗时、每次尝试的结果与耗时、备份文件的执行范围。验收归档和签发重新读取原件，核对 `verified-summary.json` 的 `application`。缺首败、先失败后越权重试、预检缺证或备份用例未全通过均不能签发。预检包含在应用测试耗时内。

## 交付

在 output/ 运行 `sha256sum -c SHA256SUMS`。向发布机传输全套五个文件，并通过可信通道复核清单自身摘要及各原件。原始日志和收据只保存在受控目录。发布时继续核对外置设备包、独立运维方案、回退演练、Gitea 主线与适用 CI。

| 文件 | 内容 |
| --- | --- |
| verified-summary.json | 版本对应的完整提交、树、步骤、角色清单摘要和接入结论 |
| verified.tgz | 原始 verified.json、评审收据、评审文件及输入身份 |
| proof.tgz | 正式日志、失败记录、27 项制品证据和入口脚本 |
| release.tar.gz | packages 下三种不可变应用包，以及 recovery 恢复工具 |
| SHA256SUMS | 以上四个文件的 SHA-256 清单 |

本版完成归档后，原输出与独立 archived.ok 同时保留。在同一隔离目录以 all 重新进入时，仅核验原输入、验收和输出清单。匹配时 attempts.log 增加一次 reuse，不再次安装、构建、运行用例或重打包。单阶段 archive 仍拒绝覆盖。标记缺失或变化时保留原件并报告失配位置，不能自行补签。发布端继续独立核实实际制品。

## 按内容复用的隔离验收与交付

仅限同一受信任的专用构建账号。在运行 `run.sh` 前将 `COFFEE_CONTENT_ROOT` 设为该账号独占的绝对目录，权限 0700，与候选在同一 Linux 文件系统。不要在任意 PR 间共享可写缓存，或将构建缓存挂入生产。未设置时沿用原流程。内容缓存不提供验收资格。

- `prepare` 在全新克隆中核对 Node 的实际文件摘要、版本、架构、平台、npm 工具及安装选项、根依赖、锁文件、工作区和本地依赖包输入。仅排除版本递增工具修改的项目版本字段。命中时重算整个已安装树摘要，核对文件不可写，再按原相对路径建立只读引用。损坏、歧义或目录重定向均拒绝。未命中按原选项执行一次 `npm ci`。在 `install.log` 查具体输入、安装与复用结果、耗时和内容摘要。
- `npm run build` 另核对浏览器 vendor 构建脚本、入口和实际安装树。只在输入和已有输出一致时复用 vendor，主程序和验证计划仍按照本次候选执行。在 [完整验收日志](run.sh) 查 vendor 记录。Host/Web 的 `release.json` 另存运行时、锁定输入和依赖摘要。受单链接约束的 Pi 执行器和桌面 Provider 等仍用独立文件。复用不会移走旧文件或释放运行引用。
- `archive` 保留五份原件的文件名和完整内容。用规范化的 GNU tar 头及 gzip 生成 `release.tar.gz`，在 `proof.tgz` 中附 `stage-index.json`，记录全部文件的摘要、可执行属性、相对链接、运行时及打包时间。即使未走增量路径，原整包仍可传送和验证。

**增量交付**需要接收端能只读访问原验收目录的 `output` 和 `stage`。在隔离的接收机使用已核定的同版脚本、相同 Node 二进制和兼容的 GNU tar，传入只读挂载位置、接收账号专用的 0700 目录及通过可信通道取得的 `SHA256SUMS` 文件摘要。使用规范绝对路径。该命令仅处理文件。

```sh
node scripts/release-content.mjs deliver "$MOUNTED_RUN" "$INBOX" "$INVENTORY_SHA256"
```

接收端只读取四项小原件（清单、摘要及两个证据包）及本地缺少的文件内容。按摘要和可执行位在 `$INBOX/.objects` 复用只读文件，重新合成完整压缩包并核对所有原摘要，成功后一次性公布 `$INBOX/<commit>/{output,stage,delivery.json}`。其中 `stage/packages` 和 `stage/recovery` 仍须经过既有候选核实和 READY 门禁。若输出已存在或 `.busy` 锁尚在，先对账，不覆盖、不清锁。旧包或不满足增量条件时选用原完整传输方式。

`delivery.json` 记录原件清单摘要、源端打包时长、实际读取的源端文件字节、其中的依赖字节、按内容复用的字节、接收时长及含本地重建和核验的总耗时。文件字节不含挂载协议的元数据及链路开销。构建端限制为 16 项、6 GiB，满额不收录新内容。接收端限制 20 万个对象、6 GiB，达到上限即停止接收。不会自动淘汰或更改任何旧版本，容量不足时由授权操作者另选隔离目录或走整包路径。

## 按已审差异选择验收

默认仍为 complete 三步骤及 27 项制品检查。开发用的 `--risk low` 没有发布资格。#23 和 #24 作为同一个发布单元，先在受审的最终提交按完整门禁验收、归档和签收。首次发布以及签发器、权限、协议、持久化、依赖或未知影响的变更不能用新规则给自身减项。

正式启用另须操作者授权。在备选提交的干净仓库中使用已审核的 #18 预检描述，设置 `COFFEE_APPROVED_RULES` 为上述已完成完整签收的规则提交。运行下列只读命令。

```bash
node scripts/release-closeout.mjs verification-plan "$DESCRIPTOR"
```

程序重新核实目标主线、评审基线、运行角色相对候选的实际 Git 差异及外部摘要。已签发规则提交也必须是本次主线的祖先。除纯版本号调整外，当前仅支持下列闭合范围。

- `online` 仅支持 `public/workbench.css` 中已有 `--coffee` 和 `--coffee-soft` 的六位十六进制颜色替换。检查构建、静态检查、页面与相邻兼容、实际浏览器布局及 GoalPlus。
- `local` 允许 `public/context-status.js` 的中文显示字面量替换，保留布局检查，并增加压缩反馈正反例及 Codex 适配器集成。逻辑、导入或接口变动均返回完整计划。
- 两种受限计划均检查三角色包、两条 HTTP 路径、独立恢复包、菜单和浏览器控制。热更、停服和回退仍由原站点控制方独立核实。计划结果不会改变原授权。

独立审查者确认冻结范围和必需步骤后，原始评审 `review.md` 才可逐字包含输出的单行 `reviewLine`。按原入口绑定评审摘要并执行。没有该行走完整计划，重复、失配或已撤销的选择会阻断验收。不能由模型或验收器自动签批。验收机和签发端必须使用同一个获准的规则提交。

签发端沿用组合归档目录，单独核实候选时由 `COFFEE_RULES_ARCHIVE` 指定同样的目录。签发端重新打开 `<归档>/<规则提交>/{source,candidate,packages}` 及受控记录目录，验证完整门禁的 READY、原评审、日志、实际制品和已封存的主线检查。没有完整来源或仅有另一份受限签收均不能启用该计划。新验收的 `verified.json` 另含 `stepLogs`，每个通过步骤按 [完整验收日志](run.sh) 的起止字节和摘要复查。资格只覆盖本次提交和组合。

依据 [ADR-0027](../../docs/adr/0027-p0-deployment.md)，`release-combination` 读取旧来源时由 `release-candidate` 按原评审中的规则提交重算计划，复核原规则的完整 READY，再由组合端核对旧包自身的 READY。当前授权更新或撤下不改变历史证据。新候选仍按当前 `COFFEE_APPROVED_RULES` 核实受限计划。隔离验收机读取上一份原件时沿用原规则重算，两次规则不同则记录 `scope_changed` 并执行本次步骤。

### 同版本续办与跨版本步骤复用

`release-closeout.mjs status` 和 `resume` 对照同一提交、角色组合和原收据。返回的 `progress.completed` 列出已核实步骤，`progress.reused` 列出引用的原步骤。`promotion_and_seal` 表示仍须按授权推进主线并签发，`site_checks` 表示仍需站点安全检查。这两个命令都不安装、不构建、不执行测试和切换。

两档受限计划的下一次候选可在隔离验收机设置 `COFFEE_REUSE_FROM`，值为上一主线候选的验收根目录，包含 `candidate/`、`verified.json`、[完整验收日志](run.sh)、`review.md` 及历次原件。只对上版真正执行过的 GoalPlus 独立工作区测试核对复用。构建、界面、安装后的实际激活与发布核验仍按本次执行。没有上一候选则直接执行。完整计划从不引用其他版本的测试结果。

每个受限步骤的 `stepLogs` 记录执行或复用、原因及日志边界。两组真实差异、原授权范围和控制方、规则版本、配置、外置依赖、锁、工具链、测试环境及实际安装清单必须满足同一工作区契约。Vitest 的结果缓存不属于输入。变动则重验，篡改、缺失或不一致的原件会阻断引用。

归档继续读取原始评审、步骤日志和首败链。发布端还会从组合归档的上一主线提交目录独立重验整个旧包和它自身的 READY，不能传入单份组合签收代替。只有核实原始步骤和本次候选的全部剩余证据，才可为本次提交独立签发。
