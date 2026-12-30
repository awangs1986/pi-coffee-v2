# R13.2 macOS 设置和桌面操作

**105 的辅助功能和录屏均已核实。** Mac 27.2.1 的控制台有顶层 IOConsoleLocked 标记，设备同时读取顶层和用户行，任一锁定信号都使日常输入停止。系统锁屏、未授予隐私权限和用户撤权是三个独立状态。

## 0.12.0 桌面操作

- 受信启动器核对应用进程及其创建时间。多窗启动可确认已启动，仍须按返回的窗口 ID 分别观察和选窗。
- 优先后台设置并独立核对值。复选框的原生布尔状态优先于同时存在的字符串。落盘和新进程重开单独验证。
- 前台点击或拖放前确认唯一的前台普通窗口。拖放另核对捕获、缩放、窗口边界和区域像素，起点和终点都在同一局部图中。例如 `{op:"drag",frame,x,y,toX,toY,durationMs:350}` 后接 `{op:"waitChange"}`。时长为 100 到 2000 毫秒。上游拖放没有绑定捕获编号的原子接口，复核与发送之间仍可能有极短的变化窗口。
- [锁屏续作](MAC-RESUME.md)要求同一原登录。重新观察后，原窗口引用和原控制视图一律失效。设备策略只允许等待本人解锁时，无法独立完成无人值守解锁。

## 0.11.2 向导拖动修复

首次向导把内容背景设为可移动，可能把拖图标识别为移动整个窗口。现在由标题栏负责移动，图标、名称、说明和卡片空白由同一个拖放区域处理。按下后移动满 3 点才发起一次原生文件拖放，载荷为实际签名应用的文件 URL。鼠标微小移动和单击不会触发拖放。授权是否完成仍由设备独立核验。

[AppKit 进程内回归](mac-guide/DragTests.m)在 Mac 构建机运行，核对原生视图命中、拖动条件、载荷、操作类型及窗口位置。测试未向系统设置发送输入，目标列表接收和系统开关由用户本人操作。若系统列表拒绝拖放，使用「显示应用」和系统添加入口。

## 首次接入

1. 在离线制品目录备好 Node、Cua Driver 和 `PI-Coffee-Mac-Setup-0.11.1.tar.gz`。Mac 正常使用无需联网或 Xcode。Web 保存并开启 macOS 桌面授权时发起一次，点击继续也可发起。代码位于 provider/setup.mjs、device/mac-setup.mjs 及源码包 mac-guide 目录。向导配置与常规任务生命周期分开，普通工具不能代替用户授权。
2. 私有部署按包散列及签名检查，安装原始签名的 CuaDriver.app，原生中文向导的拖放载荷就是该应用的文件 URL。向导会打开对应系统设置。列表中已有 Cua Driver 就直接打开开关。如果拖放不可用，点系统列表的添加按钮，再用「显示应用」定位签名应用。实际授权是否成功以驱动权限读回为准。
3. 仅给这次启动的 Cua 实例查询权限。锁屏时等待，不取图。Mac 原登录恢复后重新读状态。更换登录时旧向导停止。两项就绪后只验证向导自身的单个普通窗口，内存检查 PNG，丢弃像素。不会读取项目窗口或将截图送往 Host。系统若要求重开，点击「重新检测」只刷新向导自己的驱动。
4. 状态文件位于用户私有运行库，内容为步骤、状态、时间、向导进程和有限的可见性标志。页面查询只返回受限字段。向导关闭时回收自己的探测进程。点击稍后设置不撤销已给予系统的权限。正常任务仍逐次核对活动登录及真实权限。
5. 有 Xcode 的构建机可在 mac-guide 下执行 `sh build.sh <新的绝对输出目录>`。使用 AppKit，先跑状态断言，再构建 arm64 与 x86_64 Universal 应用。当前包使用本地 ad hoc 签名和 Host 固定散列，只供验证。外部分发应走正式 Developer ID 签名、公证和制品摘要更新。Mac 实机只验证了 Apple 芯片。

## 如何接入

Host 将已授权测试机标为 `macos`，使用 [POSIX 制品配置](DEPLOY.md)。Apple 芯片和 Intel 共用 Cua Universal 应用，Node 按目标架构选包。R13 候选以 macOS 14 及以上为首批目标，参见 [Cua 平台支持表](https://cua.ai/docs/cua-driver/concepts/platform-support)。仅在原用户当前控制台实际解锁后操作应用。

1. `provider/deploy.mjs` 在用户私有目录下准备已校验版本。每个版本保留稳定路径。开发者直接调用 `prepareMac` 时也可指定一个已安装的同版 CLI，旁边要有签名的 `CuaDriver.app`，或保留默认路径 `/Applications/CuaDriver.app`。设备端单独准备版本可使用 `policy.macArchive` 指向本机的绝对文件路径，Host 自动分发时统一使用受信制品目录。
2. `device/mac.mjs` 根据 `IOConsoleUsers` 和 `/dev/console` 核对控制台用户、会话代次和锁屏状态。校验签名应用的文件摘要、`codesign` 和 CLI 版本。仅启动自己的应用实例，使用短路径私有 Unix socket 和 PID 文件。通过 [LaunchServices 启动方式](https://github.com/trycua/cua/blob/7146d0d8ae3869bc5ddff8738603231f3a50bcbc/libs/cua-driver/rust/crates/cua-driver/src/cli.rs#L2002-L2011) 让进程拥有独立 TCC 身份。
3. 日常任务关闭驱动首次引导以及自动化请求弹窗，保留驱动标准授权策略。只用 `check_permissions({"prompt":false})` 读取 [进程归属](https://github.com/trycua/cua/blob/7146d0d8ae3869bc5ddff8738603231f3a50bcbc/libs/cua-driver/rust/crates/platform-macos/src/tools/check_permissions.rs#L383-L417)。只有本轮 PID、`driver-daemon`、`com.trycua.driver` 三者同时匹配才接受权限状态。需要用户在系统设置中完成一次 [辅助功能和屏幕录制授权](https://cua.ai/docs/cua-driver/guides/permissions)。缺少辅助功能时停止。缺少录屏权限时继续观察可读取的控件，并明确报告不能取图。Tahoe 等系统的录屏开关不足以证明直接捕获权限，首次截图仍需实机确认。
4. 复用 [桌面动作实现](device/desktop.mjs)。先按窗口名观察，同名先选返回的 ID，再按 ID 申请控制。AX 可操作项和只读观察项分开，按当前快照的 token 发动作。Mac [set_value](https://github.com/trycua/cua/blob/7146d0d8ae3869bc5ddff8738603231f3a50bcbc/libs/cua-driver/rust/crates/platform-macos/src/tools/set_value.rs#L55-L101) 原生参数没有 `delivery_mode`。编辑后独立重读控件，值可见也不能证明已保存到磁盘。前台路径额外核对当前活动进程、Space 和普通窗口顺序，排除系统共享指示器。局部图采用原始 PNG 像素裁剪，不以屏幕逻辑点换算。只有同一有效捕获和区域才允许点按，回看局部变化后仍需核对任务结果。
5. 会话切换、锁屏、PID 变化或权限撤回后停止使用旧绑定。任务结束或取消时，只向本轮 socket 和 PID 发停止请求。回收无法确认时报告失败。不会停用户事先启动的 Cua 服务。

## 证据边界

[模拟测试](test/mac.test.mjs) 覆盖控制台切换、权限归属与撤回、错包拒绝、控件映射、焦点、像素裁剪、失败回执、取消清理，以及经过标准输入输出 MCP、窗口观察、授权、写入、独立读回的串联用例。上游 [窗口读取源码](https://github.com/trycua/cua/blob/7146d0d8ae3869bc5ddff8738603231f3a50bcbc/libs/cua-driver/rust/crates/platform-macos/src/tools/get_window_state.rs#L725-L790) 明确控件树可能不完整。看不到条目时不推断该功能不存在。

105 的 Apple 芯片实机已完成授权、后台控件、中文输入、存盘重开和 Retina 局部图操作。以下是跨机验收矩阵，含尚未验证的场景。

- Apple 芯片与 Intel 各自完成已签名包启动、PID 文件和 socket 归属、控制台字段及普通 SSH 会话下 LaunchServices 可用性检查。
- 首次授权、录屏未授权、已授权、撤销授权四种状态分别检查。关注 Tahoe 额外提示，确认任务本身不会代用户操作系统授权界面。
- 两个同名窗口中只改指定控件，独立读回。观察后台操作对用户焦点的实际影响，再核验前台快捷键、跨 Space、Retina 窗口和双屏局部图的位置。
- 在控制后锁屏、换用户、关闭应用、断连和撤销任务，确保旧动作不再送出，回收私有实例并保留用户原服务。
