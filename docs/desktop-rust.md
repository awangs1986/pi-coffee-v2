# Rust Computer Use 0.17.0 RC 接入

候选由 [be9f99a](https://github.com/awangs1986/pi-coffee-computer-use/commit/be9f99ac9b56749cbd5887c635aa678b28b7edb9) 标识。适配参考该提交的 `tools/rust/integration/v2-249c02e.patch`，保留当前 V2 的任务、代次、授权检查和 MAYDAY 原机登录规则。分支名和历史现场记录中的 `58651b8` 不能代替交付身份。

## 发布入口

- R12 交付各平台的原始 `pair.json`、`release.json`、`index.mjs`、`cu-provider` 和 `computer-use-windows.zip` 或相应的 POSIX `.tar.gz`。按已审核的 `pair.json` SHA-256 存入受控只读目录 `$PI_COFFEE_RUST_ASSETS/<sha256>/`。保留原始文件和可执行位。没有可信交付时不填猜测值。
- 在有真实交付的发布提交中，`src/host/desktop-rust.pin.json` 是平台名到上述 64 位摘要的 JSON 对象。构建只复制该索引到 `dist/src/host/desktop-rust.pin.json`。普通 Host 发现随包索引即优先装载。没有索引时，隔离端可由受信配置 `PI_COFFEE_RUST_PAIRS` 提供平台名到 `{directory,sha256}` 的对象。没有任何 Rust 选择时沿用原 R14/R16 部署。已明确选择 Rust 但校验失败的平台不改用旧包。
- 沿用 READY 组合和 `desktop-runner` 原控制方。选择 Host 角色的单个索引文件，`kind=plugin`、`version=0.17.0`、`assets` 等于索引文件 SHA-256、`digest` 由既有 `partDigest` 计算，`coexist=false`。初次装载、独立替换和回退均走 `desktopMemberSource → DesktopReleases → loadDesktopPackage`。该入口只用于已接入 Rust 的兼容组合。旧架构首次接入和不兼容变更沿用原维护流程。候选缺失任何平台则不切换。回退依赖前版索引对应的原始只读目录，保留至回退期结束。停止及未决引用未释放前不替换。
- 受管 Host 普通重启先验证已批准的本地启动凭证或既有活动记录、READY 组合和随包索引。只有外部配套制品缺失、失效或提供方被禁用时，才保留已选身份并报告 `ready=false`，不注册桌面能力，也不切到其他版本。普通 Work 可继续。原回执库只读核验，无法确认控制权归还或仍有未决回执时不得替换。首次冷切换、升级和回退仍需完整装载。
- 独立停用沿用既有插件策略。新版本装载或回退时，`PI_COFFEE_DESKTOP_SSH=off` 和受管配置限制仍有效。只读配对使用 `PI_COFFEE_R16_MODE=view`，不会自动取得写入能力。

## 授权和核验

`configuredDesktopProvider` 验证清单及制品，`CoffeeTools` 仅对当前目标平台、账号、任务、代次和授权创建绑定。平台从已选登录取得。Web 只为已验配平台显示新增选项，已有 POSIX 登录需经专用测试机设置明确保存才有相应设备授权。已有合法 SSH 登录即使桌面不可用也可继续使用。设备会话及助手握手由上游负责。显示设置只查状态，不自动启用 RDP。

V2 的 Pi 扩展和 Codex MCP 合成调用验证接口发现、原号和回传。无副作用的本地 `desktop.status` 返回 `unverified` 不能证明远端可用。真实模型自主选择与各平台实际握手须分别记录。Windows 与 Linux 按平台取证，macOS 未验记为 NOT RUN。验收遵循 [V2 边界](r12-desktop.md#验证边界)，不代跑设备功能用例。

## 传包与输入回执

四级传包由上游 `cu-provider/src/deploy.rs` 的 `TIERS` 和 `prepare_package` 控制。仅安装包使用 LocalSend、SCP、SSH 二进制流、PowerShell 分块顺序。已发后超时、已发但退出码非零、操作号不符均无法证明未发送。V2 在 LocalSend 中绑定授权域和任务代次。SCP 仅对本地上传进程确定未能启动的情况返回该号 `not_sent`。其余情况交由 Provider 核验原暂存文件的大小、摘要和原号状态，禁止按新号再传。只凭进程退出不能证明远端文件完整。

`DesktopTurn` 派发输入前由 `DesktopJournal` 持久化未决操作。传输退路不用于输入。没有原号的成功结果不会解除未决。Web 仅显示当前授权登录、任务和代次关联的原号、派发状态和已知阶段、原因与效果代码。窗口文本、原始输入、截图和路径不进入该日志。只读观察的图像随当前工具结果交付。

## 停用、停止和归还

有设备控制时，Web 经原操作员与代次校验后把桌面开关交给 Host。Host 先拒绝新调用，撤销既有任务的桌面绑定，再等同一实例收尾。重开只对新轮次生效。停用不撤销独立的 SSH 命令和文件通道。单纯退出、超时、撤销被受理都不能证明显示会话已归还。

同一会话重复收尾只调用一次关闭。关闭确认读取该账号、任务、代次、目标、原轮次的既有 withdrawal 记录。原输入未决仍保留原号。收到 `stop_unknown` 时不能把进程退出当成停止确认。收到 `display_return_unconfirmed` 时单独显示归还未确认，Web 不报告停用完成。停止后有待查的安装包或输入回执，可由同一 Provider 核实。未决状态保留在原日志中，阻止另一个版本替换或回退。切勿手工删除原日志来放行替换。
