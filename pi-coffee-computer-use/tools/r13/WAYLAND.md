# R13 的 Wayland 桌面

[会话准备](device/wayland.mjs)根据目标会话的环境选择后端。Xfce、GNOME X11、KDE X11 沿用 X11 路径。原生 Wayland 设置 `CUA_DRIVER_RS_ENABLE_WAYLAND=1` 并移除 `DISPLAY`。能使用 AT-SPI 时优先操作控件。控件写入、收到窗口画面、焦点确认和输入送达分别验证。会话关闭或合成器 D-Bus 所有者变化后，旧窗口引用和画面失效。

## 已有登录

| 桌面 | 获取窗口信息 | 权限和失败表现 |
|---|---|---|
| GNOME | Cua 的 [WinRects](https://github.com/trycua/cua/tree/7146d0d8ae3869bc5ddff8738603231f3a50bcbc/libs/cua-driver/wayland-helper) 提供 PID、窗口 ID、几何与焦点。接受协议 9–13。 | 先识别已运行扩展。只有 `allowWinRects` 才准备扩展。检查 Shell 45–49、现有版本、用户禁用状态和两个文件的摘要。禁用或同名不同内容时保留原状。若 Shell 尚未索引新扩展则返回 `winrects_login_required`。 |
| KDE Plasma | Cua 的 [KWin 适配器](https://github.com/trycua/cua/blob/7146d0d8ae3869bc5ddff8738603231f3a50bcbc/libs/cua-driver/docs/kwin-window-capture.md) 使用 Plasma UUID 与 ScreenShot2。可选的 [KWin effect](kwin/README.md) 返回窗口和焦点。 | 依赖 `allowKwinCapture` 及设备已启用的 `cua-driver kwin-capture`。尊重门户已保存的拒绝。未获授权、版本不匹配或不能核实合成器时，不使用辅助输入。协议 1 仅供识别，协议 2 还要求前台、键盘焦点和唯一的原生窗口匹配。 |

保留原用户的安全设置，不重启 Shell，不替换已有扩展，不在真实会话自动装入 KWin 插件。原生 Wayland 可能需要一次系统门户授权，后台文本与真实前台鼠标应按各自回执判断。既有桌面的恢复由[座席层](LINUX-SEAT.md)负责。

## 新建无人值守桌面

`display: "virtual"` 和 `allowVirtual: true` 由设备策略指定。[启动器](device/virtual.mjs)给每个任务新建 HOME、运行目录、D-Bus、Xvfb 和 systemd 用户服务。应用在嵌套 Wayland 合成器内运行。关闭后检查服务回收和挂载情况。这种模式创建全新桌面，不能接续已有应用的未保存内容。

* GNOME 在临时 schema 中启用固定的 WinRects 13 和私有 Shell 模式，避免登录概览遮住任务。无须切换用户原有设置。
* KDE 在临时目录准备 Plasma 的应用菜单，供 KService 索引经授权的 Cua desktop entry。启动前只在该目录执行官方 `kwin-capture on`。合成器用 `setpriv --no-new-privs` 独立启动，单独隔离它的系统总线，避免接收原登录的锁屏信号。私有锁屏仍然有效。
* 无 GPU 渲染节点的虚拟机可能只能运行 QPainter。KWin 6.3.6 的 [ScreenShot2 效果依赖 OpenGL](https://github.com/KDE/kwin/blob/v6.3.6/src/plugins/screenshot/screenshot.cpp#L92-L95)。仅当原生单窗回图明确返回 `surface_identity_unproven`，才尝试可选插件里的软件帧方法。它只读取指定窗口，窗口边框没有客户区内容的地方透明。权限、图层、尺寸、缩放或 UUID 无法匹配时拒绝回图。
* [嵌套指针](device/virtual-gnome.mjs)只服务这两种新建桌面。外层 xfwm4 管理唯一合成器窗口。执行前比对进程、服务、显示套接字、Xauthority、焦点、窗口位置和点击周围像素。内层软件帧只获得本次包装器的一次性引用。实际点击使用另一个 Cua 实例刚刚取得的外层捕获编号。未送达或结果不明时记录真实结果，不发第二次。

## 154 上的验收边界

使用 Debian 13.6 的 GNOME 48.7、KWin 6.3.6 与 Cua Driver 0.84.1。运行 [Wayland 回归](test/wayland.test.mjs) 时提供 `CUA`、`PC_KWIN_TEST_HELPER` 和 `PC_KWIN_TEST_SHA256`，以覆盖文件安装与校验。真实 [lab](test/lab.test.mjs) 另设 `SAMPLE` 及 `PC_LAB=gnome-wayland,kde-wayland`。测试应用只记录自己的事件。验收需确认控件读回、PNG 尺寸、操作前后相同区域变色、关闭结果和显示回收。

KDE 专项诊断中，GTK 自绘目标收到一次按下和一次释放，两次均命中，计数从 0 变为 1。局部图为 425 × 130，橙色像素从 10,713 变为 0，绿色像素达到 10,742。按钮中心恰好压在深色文字上，单像素断言会误报。上述结果适用于新建独立桌面，不推及原登录中的 GPU、全屏游戏或系统授权。
