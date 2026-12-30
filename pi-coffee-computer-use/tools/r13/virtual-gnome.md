# 专用虚拟 Wayland 桌面的像素点击

仅对本轮新建的 `gnome-wayland` 和 `kde-wayland` 私有虚拟桌面使用。要求 Host 策略 `display=virtual`、`allowVirtual=true` 和当前任务有前台权限。原登录、只读与后台任务不走这个分支。虚拟机内需要 Xvfb、xfwm4 以及目标桌面的相关包。原系统登录若需要用户确认 Portal，仍由其正常授权流程处理。

GNOME 上游将 [Mutter RemoteDesktop](https://raw.githubusercontent.com/GNOME/mutter/main/data/dbus-interfaces/org.gnome.Mutter.RemoteDesktop.xml) 和 [ScreenCast](https://raw.githubusercontent.com/GNOME/mutter/main/data/dbus-interfaces/org.gnome.Mutter.ScreenCast.xml) 标为私有接口。这里利用 [Mutter 嵌套显示接收 X11 宿主窗口事件](https://github.com/GNOME/mutter/blob/48.0/src/backends/x11/nested/meta-backend-x11-nested.c) 的正常机制。KDE 使用 KWin 的嵌套 X11 输出。专用 Xvfb 只承载这一层宿主窗口，xfwm4 给 Cua Driver 提供可核对的前台。无需改用户配置、模拟确认或调用私有远程桌面接口。

1. 内层 Cua Driver 继续在 Wayland 读取目标窗口、执行控件动作。图像点击仍须通过 inspect 选窗、按窗口 ID 请求控制及局部截图、run 携带当前帧并等待变化。
2. 点击前核验 systemd 临时单元、合成器程序与 PID、Xvfb 套接字、临时 Xauthority 归属和存活状态。独立的 Cua Driver 只连接本轮 Xvfb，且只接受唯一可见的合成器窗口。
3. 仅允许内外两帧尺寸可以按 1:1 像素映射且目标有焦点。点击点周围最多 49×49 像素应完全相同。尺寸、坐标、焦点或图像证据变化均拒绝。完整宿主帧只在设备内临时比对。
4. KWin 软件帧通过已核验的窗口身份和叠加检查后，额外的本地标识仅使用一次。传给宿主 Cua 的是它自己刚刚生成的真实帧号。点击只派发一次，无法确证时不改走其他路径。
5. 收尾同时关闭两个驱动并归还整个虚拟桌面。未决操作仍按 Host 原有记录核对。当前适用范围是前台单击和双击，普通键盘输入仍使用已有驱动路径。

154 的合成器测试中，软渲染下取得两次连续稳定局部帧约需 738 毫秒。早期 350 毫秒总预算可能在确认前结束。扩大回读时间不会增加派发次数。
