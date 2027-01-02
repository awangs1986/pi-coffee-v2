# PI Coffee 发布验收与 READY 记录

适用 V1 和 V2。每个版本先解决冲突、验收并固定发布包，再推送发布提交。收到部署指令时先查已经验证的包。新对话、等待时间和切换机器本身都不要求重复验收。

## V2 2.0.4 起的自动记录

在指定测试机按[完整验收入口](../../scripts/acceptance/README.md)执行一次。该入口绑定受审提交、独立评审、工作树、测试计划、运行环境和制品。失败后保留现场，识别哪个阶段未通过。已通过的制品检查按原始收据与日志摘要续用。正式代码或测试源变更须冻结新候选。

在发布端使用与验收相同版本的 Node 和干净 Git 检出，仅核对已有文件。不要在发布端执行任何测试、构建或安装。发布者先核实来源和运维演练，再准备以下受控路径。

- `CANDIDATE` 包含测试机 output 下的五个原件、解包后的 recovery、外置 assets、ops、plan 及三份对应的 SHA-256 清单。再提供 manifests.sha256，按 host、web、browser 顺序列出 `提交号-角色/release.json` 的摘要。所有清单均使用 sha256sum 的两空格格式。
- `PACKAGES` 直接包含上述三个角色目录。保持权限、执行位和相对链接。务必先在私有目录核对压缩包来源、摘要和成员路径，禁止越界和特殊设备。
- 在候选目录的 `acceptance.md` 简述范围、失败和重试、跳过原因、运维演练及回退条件。不要放入密钥、对话、连接信息或原始日志。自动记录会引用它并绑定摘要。
- `FORGE_REPO` 是明确选定的 Gitea 仓库 HTTP(S) 地址，不带凭据、末尾斜杠或 .git，必须与 origin 一致。只用配置好的 Git 凭据，禁止将凭据传入命令参数。优先使用 HTTPS。

在版本根目录执行以下分步操作。

```sh
npm run release:ready -- verify --candidate "$CANDIDATE" --packages "$PACKAGES"
# 取得推送授权后按正常发布流程快进同一提交，等待所需的 CI。
npm run release:ready -- seal --candidate "$CANDIDATE" --packages "$PACKAGES" --forge "$FORGE_REPO"
npm run release:ready -- status --candidate "$CANDIDATE" --packages "$PACKAGES" --forge "$FORGE_REPO"
```

`verify` 读取原始评审、验收和制品日志，逐一核实展开的三角色文件、依赖、外置包、恢复工具、运维计划后写 VERIFIED。此前进度使用独立的草稿文件。首次使用不要预建 release.md。授权推送独立进行。只有 `seal` 能将 VERIFIED 提升到 READY，它实时核对 Gitea 主线、源码树和每一个必需状态检查。未配置必需检查时不宣称 CI 已通过。三个命令都不会发送推送、重启服务或执行测试。

同一条记录可重复核对。`status` 只读。运行环境、提交、清单、证据或远端身份不符时返回 BLOCKED 并保留既有记录，禁止据此切换。不要绕过缺失的记录或锁。进程异常退出时按 .record.lock 中的 PID 和时间核实是否仍有记录写入者。旧版本继续使用该版本原有发布证据，不能补签旧版为新版本。上线作业仍需独立授权、空闲门禁和切换后核对。

## 查哪一份

发布机服务账号保存 `~/.local/state/pi-coffee/release-ready/<仓库>/<版本>/<完整提交>/release.md`。仓库名为 `pi-coffee-server` 或 `PI-COFFEEV2`。在受控发布包旁保留同一记录和原始证据引用。不要把含提交号的记录写回该提交，否则会改变已验收的 SHA。版本、目标角色、提交、包摘要须同时匹配。只读短记录和摘要，存在差异时再查相应日志。

| 状态 | 含义 |
|---|---|
| PENDING | 尚有必需结果待确认。已通过的项目逐项保留。 |
| BLOCKED | 有失败、冲突、证据缺失或身份不一致。只处理具体阻塞。 |
| VERIFIED | 已完成推送前验收，等待远端提交及要求的检查结果。 |
| READY | 该范围的发布包已通过验收并与发布提交一致。部署授权和实际运行状态单独记录。 |

## 推送前完成

1. 获取主线、计划合入分支、镜像和现网基线。先比对历史与能力，合入预期变更，处理未合并文件、冲突标记、版本号、锁文件、插件及依赖冲突。检查 Host、Web、浏览器资源、API/WS、CLI、服务配置、端口和数据格式能否兼容，按变更范围验证升级与回退。
2. 冻结正式版本、完整提交和树。把该提交的完整 Git bundle 交给授权测试机，在全新目录克隆并检出该 SHA，核对干净树、依赖锁和评审范围。开发阶段的定向检查保留。正式计划放在这次干净克隆里完成一次，按仓库的评审绑定、完整或低风险计划执行。保留克隆来源、评审、计划、环境、步骤和原始收据。不要进入生产 Host 跑测试。
3. 由同一构建生成所需角色包。验证暂存包、依赖、外置组件、关键流程与回退路径。保留不可变制品和文件清单，记录失败、重试、跳过依据和外部责任项。MISHU 保持关闭且不纳入专项。V2 仅验桌面接入、发现、拦截、路由和回执，插件内部行为由其团队负责。
4. 推送前重新获取远端，检查基线和快进关系。若基线变动，先重新协调，禁止覆盖或给新合并结果套旧收据。只推已验提交。V1 先推 GitHub，再快进 Gitea。V2 核对 Gitea 主线。推送后回读完整 SHA 和树，核对必需 CI 状态。全部符合后把 VERIFIED 原子更新为 READY。镜像失败先修复镜像，不为相同包重跑回归。

## 部署时只做必要工作

- 先核对原始收据、适用范围、目标运行时、配置、包 SHA-256、角色清单及解包文件。已有 READY 且一致时直接使用原包。不得用安装、构建、全量检查或 `verify --reuse` 探测状态，后者未命中会自动开测。状态查询可用 `verify.mjs --status` 指向原始 JSON，但查询不等于校验。
- 记录缺失先找既有收据、制品和部署证据，能证明的项目直接补录。仅文档跟进时保持原发布 SHA。实际包损坏先从可信归档恢复相同摘要的原包。外置配置或依赖变化只补相关验证。新代码、重建物、计划或依赖变化按适用规则重新验收，无法判定影响时执行完整计划。先说明哪一项失效及原因。不得省略必需检查、以摘要代替原始收据或掩盖后续失败。
- 每次检查授权、部署锁、现网身份、活动任务和队列、备份空间、维护窗口及回退可用性。仅现场繁忙时保留 READY，等待空闲。切换后验证服务、版本、实际提供的静态文件及必要的认证和用户路径。写入独立的 `deployment.md`，记录时间、角色、实际 SHA、健康与回退结果。不得把 READY 当作上线成功。

## 每个版本的短记录

```md
# 仓库 · 版本 · 完整 SHA
状态 PENDING
目标环境和角色
基线、冲突处理及最终树
干净克隆、运行时、评审、计划及依赖锁摘要
已测项、通过时间、失败及复测、跳过依据
受控原始收据路径、SHA-256
制品路径、包和各角色清单 SHA-256
配置及外置依赖、回退基线和演练
各远端推送回读、必需 CI、记录人和时间
缺口及责任方
```

不写密钥、完整环境、真实对话、设备凭据或数据快照。发现新的实质阻塞，撤回 READY 并保留历史记录。

## 为混合组合单独签发资格

原包继续按上文整包检查。仅更新 Browser 时，新 Browser 和原 Web、Host 是一个新的组合。主记录的 READY 不覆盖这种搭配。组合检查支持同一批三角色包中可定位的单独部件，不能用一个新插件目录代替受审包。变更部署或回退时仍须另查当前运行身份、兼容性、授权、锁和退路。

发布者准备以下受控材料。

- `--active` 和 `--target` 分别指向当前与目标的版本视图，与 `scripts/release-impact.mjs` 使用同一对输入。每份包含 `version`、完整 `commit` 和按名称索引的 `parts`，保留各部件的 `kind`、`digest` 和依赖声明。目标版本必须高于所有保留来源。回退使用原有记录，不能把回退签成新发布。
- `--archive` 下每个被引用的旧提交都有 `<完整提交>/source`、`candidate`、`packages` 三个目录，分别保存干净检出、验收原件和三角色包。读取各自签发时的 `remote-after.json` 和私有 READY 记录。缺原包、历史 READY 或原收据时暂停，不能补签旧版。旧提交无需仍是当前主线。
- `--combination` 指向独立目录。其 `selection.json` 的 `active` 和 `target` 分别逐项映射同名部件。Browser、Web、Host 的行形如 `{"role":"browser","commit":"<完整提交>"}`。包内的 `web-handler` 来自 Web，`business` 和 `plugin` 来自 Host。子部件同时列明非空 `files` 数组，使用包内的 `dist/…` 或 `node_modules/…` 路径。使用 `scripts/lib/release-combination.mjs` 的 `partDigest(manifest, files?)` 从原始角色清单取摘要。真实加载身份仍由现场核对。
- 先运行 `scope` 取得 PENDING 范围。它附带按对象键排序的两个输入摘要、各原包清单、配置、依赖锁、验收指纹和旧 READY 摘要。由指定测试机上的隔离兼容演练产生原始 `probe.log` 和 `probe.json`，后者包含 `formatVersion: 1`、`scope`、`status` 和 `logSha256`。只有实际演练通过、状态为 `passed`、完整范围与非空原日志的摘要都匹配时才可验证。不得手填结果、改写旧收据或用影响分析代替演练。只保留脱敏材料。

在新版本干净检出中用 Bash 执行。下列四步分阶段运行，签发仍须先取得推送授权并完成主线回读。

```bash
args=(--candidate "$CANDIDATE" --packages "$PACKAGES" --archive "$ARCHIVE"
      --active "$ACTIVE" --target "$TARGET" --combination "$COMBINATION")
node scripts/release-ready.mjs scope "${args[@]}"
# 在指定测试机完成本组合的隔离演练并核回原件
node scripts/release-ready.mjs verify "${args[@]}"
# 获准推送同一提交后，核对主线和必需检查
node scripts/release-ready.mjs seal "${args[@]}" --forge "$FORGE_REPO"
node scripts/release-ready.mjs status "${args[@]}" --forge "$FORGE_REPO"
```

组合记录位于原记录目录下的 `combinations/<组合摘要>/`，与整包分别从 VERIFIED 升为 READY。主记录先行签发后不能追加未经推送前核验的组合。重复查询用 `status`，不装包、不重建、不复测、不创建记录。部署控制器调用 `qualifyCombination({candidate, packages, archive, combination, active, target, forge})` 时传入已解析的现场视图和目标视图。默认只读，返回的 `deployment: "unchecked"` 表示尚无现场切换结论。只接受与本次选择相符的 READY，输入、记录、主线或必需检查不符时保持原路由。

## 组合候选自动收尾

在开发收尾时用 `node scripts/release-closeout.mjs verify /绝对路径/候选.json` 调用正式的组合核验。描述文件归发布用户独占，字段为原有组合的 active 和 target 对象、repo、records、archive、candidate、packages、combination 六个绝对路径和 forge 地址。旧程序、制品、验收、回退材料和组合演练仍按上文准备。输出的 impact 展示依赖影响和最小范围，维护分类不授予热更权限。

保留 verify 的完整返回值为同一描述文件的 verified 字段。经授权推送后以 seal 代替 verify，重新核对原组合记录并核实主线和检查结果。status 查询只读。命令不执行发布、变更主线或切换角色。资格与实际切换分别记录。

在上述描述中把上次 verify、seal 或 status 输出作为 prior 后，调用 `node scripts/release-closeout.mjs resume 描述文件`。此入口只读。相符时返回原状态与 reused，失配时报告 invalidated 范围和首个阻断原因。未证实的阶段保留原记录待查。不能拿 prior 代替原始收据，或用 resume 直接签发 READY。

### 受管站点边界

参照[首次接管与退出](supervisor-handover.md)及[随版本交付的运维技能](../../deploy/supervisor/skills/coffee-supervisor/SKILL.md)。已接管的角色由唯一 Supervisor 接收作业，旧触发目录停止接单。尚未接管时沿用原流程。首次迁移、停服、隔离演练均单独授权，不能把候选或演练摘要视为已在本站生效。

## 冻结前与推送前的双差异检查

P0 固定发布入口先执行 `node scripts/release-closeout.mjs preflight PLAN.json`。沿用私有描述文件要求。仅输出只读证据，`PREFLIGHT` 不授予发布权限。描述文件使用以下字段。

- `repo` 为绝对路径，`forge` 为对应 origin 的无凭据 Gitea 地址，`branch` 为 main。提供 `operationId`（UUID）、`reviewBase`（完整提交）与 `target` 的 commit、tree、version。候选须已在干净检出上解决合入问题。
- `files.configuration` 和 `files.external` 为候选配置文件及外部依赖清单绝对路径。现场以 `scope=site` 和 `siteConfig` 指向 release-audit 的站点配置。该配置的 configuration、external 指向现用文件，提供 hostUnit、webUnit 和适用的 schedulerUnit。control 为 managed 时向已安装的 Supervisor 查询角色和接管状态。不能证实时阻断。禁止把控制器不可达认作旧控制方。
- 隔离演练使用 `scope=isolated`，允许本地裸仓库并由 observation 提供隔离站点的 release-audit 原件。该输入不能证明生产身份。对每个实际角色分别核对树和变更路径，不能用评审差异替代。

受管站点始终核对 Supervisor 的 `status` 和 `releases`。已登记调度器的提交、版本及代次进入冻结清单，即使描述文件遗漏了 `schedulerUnit`。提供该字段时还须核对该单元实际进程的提交和版本。身份不符或证据不足时，预检报告 `unknown_scheduler` 并阻断长验收。

保留输出原件。将该结果作为同一描述文件的 frozen，在推送前用 `before-push` 复核原主线，实际切换前用 `before-switch` 核对目标提交已是主线。两次都重新核实候选、配置、外置依赖和观察到的角色。缺少本地历史时先找回对应历史，解决冲突或改动最终提交时重新冻结。原签收、现场授权、控制方及互斥检查仍适用。计时记录的 events 可嵌套，wallMs 取首尾区间。未进入阶段标记 not_run。

独立小补丁从[获批提交到站点读回](release-pipeline.md)沿用本页的签发与现场边界。
