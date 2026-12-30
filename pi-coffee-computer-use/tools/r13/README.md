# PI Coffee Desktop Provider 0.12.0 · R13.2 候选

通用入口仍为 `desktop.status`、`desktop.inspect`、`desktop.run` 和 Work 的 `report`。Windows 使用已验证的 R12 代码与原助手 0.9.0。Linux 和 macOS 使用设备端 R13 助手及 Cua Driver 0.84.1。未改生产环境。105 已完成首次授权，实际验证了双窗选择、后台写入、保存重开、前台点击、拖放及真实应用的后台控件。

## 接入方准备

1. 从 V2 42d0e85 干净检出应用完整 R13 补丁，其中含 npm 包及锁文件。已有 R12 代码时参考源码树的 `v2/README.md`。不要叠加两个完整补丁。
2. 按 [制品说明](DEPLOY.md) 准备 Host 受信制品目录。Mac 首次设置需另放入 `PI-Coffee-Mac-Setup-0.11.2.tar.gz`。Host 需 SSH 客户端，使用密码时还需 sshpass。保留 Runner 既有的主机指纹核验。传输仅用于安装、启动和保持一条绑定到当前电脑的助手消息通道。没有常开入站端口。
3. Web 选择电脑的原生系统，保存 SSH 设置和桌面授权。可通过 Host 选项 `posixFile` 或 `PI_COFFEE_DESKTOP_POSIX_FILE` 指向 Host 账号持有的 0600 文件。使用受信 Runner 的完整版本标识，配置变更应重新确认匹配。文件和应用参数不会进入模型工具。
4. 保存并开启一台 Mac 的桌面授权后，Web 调用可信的 `setupMac` 接口启动一次中文向导。仅该入口可以引导设置。列表已有 Cua Driver 时打开开关即可，否则拖入向导图标。点「显示应用」定位实际应用。普通任务不会启动授权向导或替用户选择权限。详见 [Mac 设置](MAC.md)。
5. 未提供设备策略时只使用已登录的活动桌面，不自行开新显示或恢复锁屏。锁屏自动接续使用示例策略，原先未锁的桌面保持未锁。恢复失败保留具体原因。以下为 [Linux](LINUX-SEAT.md) 示例。[Mac 续作](MAC-RESUME.md) 支持等待原用户解锁，再重新观察。主动解锁依赖另行配置的认证服务，105 未部署该服务。

```json
{
  "version": 1,
  "devices": [{
    "scope": "<Host 账号标识>",
    "platform": "linux",
    "revision": "<Runner 目标的完整 revision>",
    "policy": {
      "display": "original",
      "allowReconnect": true,
      "whenLoggedOut": "virtual",
      "allowVirtual": true,
      "desktop": "xfce"
    }
  }]
}
```

`whenLoggedOut` 只在此账号没有图形登录且没有指定旧实例、会话或请求新系统登录时生效。不会在锁屏被拒、身份不明或多个登录时切换。需要独立无人值守桌面可直接配置 `display: "virtual"` 和 `allowVirtual: true`。它使用新的临时配置和显示，退出随之回收。持久结果要保存到临时配置以外的任务路径。独立环境共用原用户文件访问权限，不提供进程安全隔离。Linux 需 systemd 用户管理器、Xvfb、xauth、xprop、D-Bus、AT-SPI 和相应桌面组件。桌面选项为 `xfce`、`gnome-x11`、`gnome-wayland`、`kde-x11`、`kde-wayland`。默认生命周期 1800 秒，可用 `maxSeconds` 在 30 到 14400 秒间调整。见 [Wayland 条件](WAYLAND.md) 和[嵌套指针](virtual-gnome.md)。

可选的 `apps` 为受信应用名到 `{executable,args,cwd}` 的表。只使用已配置的绝对可执行路径、固定参数和可选工作目录。应用名必须可匹配窗口标题或应用名称。仅在两次确认没有窗口、持有 control 权限和一次性 launchRef 时启动。启动后核对创建的进程和窗口。会自行转交给其他进程的启动器可能无法证明启动成功。仅独立桌面支持受信 `startup` 数组，每项为 `{executable,args}`，在创建时运行，不适用于只看或只后台任务。无需预置软件业务规则。

## 动作和结果

- 第一次 inspect 指定应用名或标题，按返回 ID 选择窗口。同名时先观察选中的 ID。编辑再次用该 ID 和 requestControl。每条 run 只发一个动作，可带读回条件。语义设值、执行按钮、明确标有 select 的项优先用后台。选择要读回同一行的选中状态。打开、保存还需各自取证。
- 可用能力取自当前窗口和当前授权。未请求图片和取图失败分列。可读控件不能证明可以发指针，前台焦点也不能保证系统允许投递。只在新鲜、已聚焦、坐标可证的裁图上使用 click 或 doubleClick，再接 waitChange。Mac 还支持 drag，起止点均为局部图内的原始像素，派发前复核同一区域和焦点。动作后需两个一致的新画面。变化仅表示区域变化。按键仅支持一个键或一个组合键。
- Host 的 `saveTarget` 按任务返回受信路径及预期内容。保存前后分别核实文件，只有新建或字节变化且内容匹配才写入原操作号。关闭原进程、再次读取新窗口并由受信 Host 核对路径与完整控件内容后，`verifyReopenedText` 才可完成重开证明。
- 不执行不确定动作重试。相同编号重查回执。设备写入结果未知时冻结后续派发。只有受信 Host 独立核验后可调用 POSIX 会话的 `resolveUncertain`，传入原操作号、证据 UUID 及已核实的 verified 或 not_sent。保留原未知回执。这个接口不暴露给模型，跨代未决操作需原绑定的恢复流程。
- 结束前调用 `checkResources`，提醒只针对本任务登记的实例，未知单列。正常退出后再核验。虚拟显示由本次临时服务回收，原桌面的普通应用不强杀。Linux 已接续的原锁屏由独立同账号进程持有租约，Host 失联、设备 worker 退出时执行归还。没有收到归还证据时继续显示未确认。

## 在测试机还原

在专用测试机上执行 `node tools/r13/build.mjs <R12-0.10.0.tgz> <新目录> <npm-cli.js>`。输入必须是原始 R12 发布候选包。脚本校验整体和逐文件摘要，再离线打包、复核内容并在干净目录加载。源码回归时将 R12 包去掉第一层目录名解到临时 R13 副本的 windows 目录。按源码树的 154 验证说明选择实机范围。切勿把真实文档或个人桌面作为测试样本。
