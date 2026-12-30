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
