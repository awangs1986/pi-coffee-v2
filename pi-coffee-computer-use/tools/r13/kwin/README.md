# PI Coffee 可选 KWin 组件

此目录为 Debian 13.6 amd64 的可复现构建说明。组件针对 KWin 6.3.6、Qt 6.8.2 和 KF6 6.13.0。部署前对照 [abi.lock](abi.lock) 中的包版本。KWin 正在运行的版本也应一致。其它版本须按当地 ABI 构建和验证。

## 输入与来源

* [Cua AI 官方 KWin Target Helper](https://github.com/trycua/cua/tree/7146d0d8ae3869bc5ddff8738603231f3a50bcbc/libs/cua-driver/kwin-target-helper) 固定提交 `7146d0d8ae3869bc5ddff8738603231f3a50bcbc`，两个输入由 [source.lock](source.lock) 校验，保留 [MIT 版权及许可全文](LICENSE.cua)。
* [trixie.lock](trixie.lock) 记录 Debian 签名仓库索引中 22 个构建包的归档路径和 SHA-256。只提取头文件及 Qt moc 工具，链接目标已安装的 KWin 和 Qt 动态库。
* [private_includes.inc](private_includes.inc) 与 [private_frame.inc](private_frame.inc) 为本仓增加的 QPainter 单窗只读方法。构建时校验原件后加入 Cua 的 TargetApi，未改写原有协议版本、焦点或输入门控。可选包内 `source/kwin_target_helper.cpp` 为实际编译源，`source/pinned/` 为原件。

## 构建和打包

在已授权、版本吻合的构建机上使用普通用户，需有 Bash、curl、dpkg、g++ 和基础工具。下列命令在本目录中执行，每个输出目录必须是新的。若使用离线缓存，可按两个清单准备 `input/pinned/` 和 `input/packages/` 后从第二条命令开始。

```sh
./fetch.sh input
./build.sh input out
./bundle.sh input out asset
```

若 Debian 当前镜像已轮换，可从 snapshot.debian.org 取得对应版本并按清单复核。构建不写系统目录，不安装软件，不连接桌面。包内 `SHA256SUMS` 覆盖装载物、说明、输入源文件和构建脚本。随附 Debian KWin 版权说明及 GPL 文本，不包含系统共享库或第三方驱动程序。

## 使用

把资产保存在设备受信的私有目录。将策略 `kwinHelper.path` 设为目标设备上的绝对文件名 `<asset>/kwin/effects/plugins/cua_kwin_target_helper.so`，并按实物指定 `kwinHelper.sha256`。本次在 154 的两次独立构建均为 `1764c4ca62f2eeb77babc3a6f5944ce42f9072c2c2f08066ac7948efc8571c92`。授权策略另设 `allowKwinCapture: true`、`display: "virtual"`、`allowVirtual: true` 和 `desktop: "kde-wayland"`。不将插件安装到用户平时的 KDE 或系统插件路径。

软件帧只供本次私有嵌套 KWin 使用。它核对调用进程、控制器父进程、会话用户、锁屏、当前桌面、UUID 和 PID，只支持无子表面、无变换、当前可见的共享内存窗口，最多 600 万像素、编码 8 MiB。图像按当前窗口裁切，客户区外保留透明边框。实际点击依赖 PI Coffee 对外层 Cua 实时图像的校验。原有用户登录不调用这一私有方法。
