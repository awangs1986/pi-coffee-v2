# CoffeeLab · macOS 双窗样本

只在已授权的独立 Mac 桌面试验中运行。用新目录构建，构建脚本调用 Apple clang 和本地 ad hoc 签名，不下载依赖。无需网络、辅助功能或录屏权限即可显示样本。桌面助手使用它自身的权限。

```sh
sh build.sh "$PWD/out"
mkdir -m 700 "$PWD/data"
```

样本可执行文件为 `out/CoffeeLab.app/Contents/MacOS/CoffeeLab`，唯一参数为本轮 `data` 的绝对路径。该目录必须为当前用户持有的 0700 目录，仅供本轮使用。启动路径和目录参数由验证方传给受信启动器，勿使用用户文稿目录。两个窗口的标题均为 Coffee Twin，标签分别为 Station A、Station B。先检查选窗回执，逐一用返回的 ID 区分两窗。编辑前重新获取该 ID 的控制视图。

- Note 为原生输入框。Write 将当前文字按 UTF-8 原样写入 A.txt 或 B.txt，成功后显示 Written。已有文件时拒绝覆盖。再次以同目录启动会加载已有内容，在对应窗口显示 Reopened。
- Finish 退出该样本进程及两窗。180 秒后样本会自行结束。只有先观察到 finish 事件，再看到两窗的 exit 事件，并核实原进程不再存在，才能证明主动退出。
- 自绘 Canvas 的主色由 #F5962F 变为 #2FC57A。将 Drag source 拖到本窗的 Drop target 可以单独验证拖放。只接受本进程本窗口的自有拖放类型，不传用户文件。应用不生成键鼠事件。
- A.jsonl、B.jsonl 每行仅包含 event、count、active，以及成功写入时的 sha256。active 表示本应用在前台且该窗口为键盘焦点窗口。计数按窗口、事件名称和进程分别累计。重开追加到同一日志。样本只记录自己收到的事件，不读取其他应用或全局输入。

## 几何参考

窗口为 420 × 350 逻辑点，含透明标题栏。下表从窗口左上角起算，供独立核对样本内部布局。实际截图应以当次观察为准并核对 Retina 比例。不要把这些数值作为通用驱动的应用规则。

| 区域 | 左上角 | 尺寸 |
|---|---|---|
| Note | 24, 81 | 372 × 34 |
| Canvas | 24, 184 | 372 × 62 |
| Drag source | 24, 266 | 146 × 58 |
| Drop target | 250, 266 | 146 × 58 |

确认本轮应用已退出后移除本次生成的构建目录和数据目录。正式报告只保留脱敏结果和摘要。

## 在 Mac 对已打包版本验收

在 0700 的私有临时目录下放置 out 和经核对的 package，解包后在 package 内执行 `shasum -a 256 -c FILES.sha256`。打包版不携带测试，将本次源码的 test 复制到 package 下。PC_LAB_ROOT 指向私有临时目录，CUA 指向已核验的 0.84.1 CLI。只运行对应场景。

- 已解锁时执行 `node package/test/mac-live.mjs`。默认使用原生样本和本地 worker。设 PC_INTERRUPT=1 可增加两次真实驱动的只读观察，在两次之间向测试对象附加临时锁定信号，不修改机器的锁。真实锁定时不得用此项作为已解锁的替代证据。
- 若已有基于已核实主机指纹的同机 SSH 复用连接，PC_SSH_CONTROL 指向本次私有目录下的套接字，PC_V2 指向构建后的 V2 根目录，可另加 Codex 和 Pi 的只读 HTTP 测试。两者只看两个合成窗口。只在 Mac 本机运行，无法复用时停止。
- 系统自然锁屏后，`node package/test/mac-locked-live.mjs` 实测默认拒绝、短时等待及取消。对应的 HTTP 锁屏测试为 `PC_EXPECT_LOCKED=1 node package/test/mac-http-live.mjs`，仍需上述连接和构建。两项均不派发桌面输入。
- 真实系统通过认证后仍须单独核验同一登录、重新观察、业务结果和保护状态。超时、用户主动解锁或模拟服务均不能计入自动解锁成功。
