# R13 Linux 与 macOS 制品准备

[实现](provider/deploy.mjs) 由已经绑定测试机的连接调用。只在需要桌面时检查和传送组件。Host 的 `assets` 选项或环境变量 `COFFEE_DESKTOP_ASSETS` 指向服务器上的绝对目录。该目录属于受信发布端，不从任务消息中指定。候选代码不内置第三方压缩包，也不在测试机上访问下载站。

## 发布前放入的文件

R13.2 沿用已核验的 0.11.2 向导。Mac 首次设置还需同目录的 `PI-Coffee-Mac-Setup-0.11.2.tar.gz`，长度 46342 字节，SHA-256 为 `9ad5e9b3bf5f452150cdcf68fd260ad3897890efb10bf841785d3fbdde12c26b`。桌面包内的 provider/deploy.mjs 固定了压缩包与可执行文件摘要。仅在首次设置或用户继续时准备向导，状态查询不会重复传包。对已就绪的连接，日常桌面工具不依赖该向导窗口。

按目标选择一组。已有符合条件的系统 Node 时可以省去 Node 压缩包。文件名采用官方原名，下载后对照 [Node 22.23.5 摘要](https://nodejs.org/dist/v22.23.5/SHASUMS256.txt) 和 [Cua Driver 0.84.1 发行页](https://github.com/trycua/cua/releases/tag/cua-driver-rs-v0.84.1)。完整摘要固定在 [部署模块](provider/deploy.mjs) 和 [Mac 模块](device/mac.mjs)。

| 目标 | Node 运行时 | Cua Driver |
|---|---|---|
| Linux x86_64 | [node-v22.23.5-linux-x64.tar.xz](https://nodejs.org/dist/v22.23.5/node-v22.23.5-linux-x64.tar.xz) | [cua-driver-rs-0.84.1-linux-x86_64.tar.gz](https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.84.1/cua-driver-rs-0.84.1-linux-x86_64.tar.gz) |
| macOS Apple Silicon | [node-v22.23.5-darwin-arm64.tar.gz](https://nodejs.org/dist/v22.23.5/node-v22.23.5-darwin-arm64.tar.gz) | [cua-driver-rs-0.84.1-darwin-universal.tar.gz](https://github.com/trycua/cua/releases/download/cua-driver-rs-v0.84.1/cua-driver-rs-0.84.1-darwin-universal.tar.gz) |
| macOS Intel | [node-v22.23.5-darwin-x64.tar.gz](https://nodejs.org/dist/v22.23.5/node-v22.23.5-darwin-x64.tar.gz) | 同一个 Universal 包 |

Host 还需保留与 `provider/` 并列的 `device/` 目录，包含 `worker.mjs` 及其所有同级模块。KWin 可选插件沿用目标端已有的绝对路径及 SHA-256，不传送任意共享库。管理员预置的 Linux 座席服务另见 [Linux 会话说明](LINUX-SEAT.md)。部署模块不处理用户登录、安装系统服务或更改桌面设置。

## 连接和升级

1. 先核对内核和 CPU。仅支持表中组合。使用 SSH 非交互通道和固定 POSIX 命令，组件字节走标准输入。登录凭据、任务正文、启动参数和本地策略不拼入命令。系统 Node 从标准安装路径查找，要求 22.19 及以上。缺失时取上表版本，校验压缩包、解压二进制及实际版本。
2. 目标为当前用户私有的 `$HOME/.pi-coffee-desktop-r13`，要求权限 0700。助手按模块名、长度、摘要生成发布目录名，驱动按压缩包摘要命名。运行时以独立文件保存。新版本写临时目录，核对完成后在同一文件系统发布。旧目录保留，当前任务选取本次发布指定的绝对版本。发布端更换助手内容后，下一次建立连接会自动准备新目录。升级 Cua 或 Node 时应同时更新版本、文件名及摘要。
3. 目标命中已有版本仍复查字节和驱动版本，启动前再次核对助手各模块和驱动入口。Mac 同时核对应用签名。当前发布的同名文件出现损坏时返回错误，保留现场，不覆盖或运行。缺包返回 `deployment_asset_missing`，长度或摘要不符返回 `deployment_asset_mismatch`。安装没有变更任务结果，已发动作的结果不明时不借重连重放。
4. `prepareDeployment` 返回启动命令、驱动绝对路径及连接策略。上层 SSH 连接应允许约 75 MB 单件输入和首次安装用时。策略由设备会话解释，自动部署统一使用固定签名包。Mac 边界详见 [MAC.md](MAC.md)。

## 154 的验证与 GNOME 结论

[部署测试](test/deploy.test.mjs) 可在已授权的 Linux 测试机上设置 `PC_DEPLOY_ASSETS` 为上面的制品目录，运行 `node --test test/deploy.test.mjs`。测试把 `HOME` 限制为独立临时目录，实际解包和校验 Linux Node、Cua 及候选助手。覆盖冷装、仅复查不重复上传、保留旧版、拒绝损坏文件和启动前被替换的模块。此测试不连接图形会话，也不代替 Host 真实 SSH、登录恢复和桌面验收。未在 Mac 上执行。

154 的 GNOME Shell 48.7 在默认启动时会进入概览或首次欢迎页。仅凭 X11 的 `_NET_ACTIVE_WINDOW` 不能确认应用能收到输入。核读该版本安装的 `libshell-16.so` 中的 `sessionMode.js`、`layout.js`、`main.js` 和 `extensionSystem.js` 后，[独立桌面](device/virtual.mjs) 在私有 `XDG_DATA_DIRS` 中放入继承 user 的 coffee 模式，只对本次嵌套 Shell 关闭启动概览和欢迎页。原用户的 GNOME 配置保持不变。窗口激活、截图可见、点击有结果应分别记证。

GNOME Wayland 的 WinRects 扩展可报告位置、激活和截图。它显示的点击光圈不能证明事件已到应用。Cua 的 [坐标点击实现](https://github.com/trycua/cua/blob/7146d0d8ae3869bc5ddff8738603231f3a50bcbc/libs/cua-driver/rust/crates/platform-linux/src/tools/click.rs#L1815-L1855) 可以在后台单击时按像素命中 AT-SPI 动作。没有语义控件的原生画布另需实际指针送达证据。Mutter 和 KWin 的 [前台输入路径](https://github.com/trycua/cua/blob/7146d0d8ae3869bc5ddff8738603231f3a50bcbc/libs/cua-driver/rust/crates/platform-linux/src/wayland/mod.rs#L2459-L2482) 还受门户、libei 就绪和焦点复查影响。一次 `foreground_timeout` 不足以定位某个单一故障，也不能当作输入成功。
