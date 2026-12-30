# Linux 原登录桌面

`device/seat.mjs` 由设备上的已认证 SSH 同账号工作进程加载。调用方应当用可信本地策略传入参数，禁止使用模型参数、页面文案或操作参数生成恢复授权。需要 systemd-logind、该账号的 systemd 用户管理器和本机图形会话。为避免选错登录，只接唯一、活动、属于当前非 root 用户且绑定本地 seat 的 X11 或 Wayland 会话。用户命令环境的 DISPLAY、外来会话的 XAUTHORITY 和未筛选的系统环境不传给驱动。

- `prepareSeat({policy,signal,authorized,takeover,resume,restore,login})` 返回 `{env,instance,sessionId,type,desktop,reconnected,newLogin,current,release}`。环境只供创建本机子进程，不能写入模型结果、对话、日志或操作回执。实例标识绑定 boot ID、UID、会话、seat、类型、会话 leader 和单调时钟创建时间。
- `policy.sessionId`、`policy.seat`、`policy.expectedInstance` 可以限定已有登录。显式 `allowReconnect:true` 才能请求恢复锁定的原会话。默认由 loginctl 对已选登录请求系统许可，未授权时不弹窗、不改权限、不自行提权。若登录管理器拒绝，报告 desktop_authentication_required；未观察到解锁则报告 desktop_resume_unconfirmed。系统返回成功后仍要复核同一实例的 LockedHint。此信号只描述登录管理器观察到的状态，驱动仍须检查目标窗口和锁屏。
- 需要本地受管认证时注入 `resume(identity)` 和 `restore(identity)`。参数包含 id、uid、instance、seat、type、leader、timestamp、signal。回调在系统正常认证后完成，拒绝或异常应抛错。不得向模型或命令行传递口令。归还使用独立的截止信号。原登录在任务开始前已活动且未锁时不作锁回操作。
- `authorized()` 与 `takeover()` 返回当前授权与用户接管状态。signal 绑定整个桌面会话。每次输入前 await current()，中途锁屏、登录变化、显示套接字替换、授权失效和接管都使本次操作权永久失效。中断后先核原号，再用新会话重新观察。禁止旧票据续用。结束必须 await release()，原锁屏接续后核对锁回。用户已接管、身份有变或未核实归还时不声明成功。SSH 断线或服务退出由上层收尾机制负责调用 release，被强制终止的进程不能自行证明已归还。
- 重启后若已无原会话，带原 ID 或 instance 的请求失败。若无人登录，仅在另有 `allowLogin:true` 和可信 `login({uid,seat,signal})` 服务时可发起一次新登录。服务须确认目标未被他人占用，完成系统正常登录，返回活动会话 `{id}`，并负责失败或超时的回收。未接此服务时返回 desktop_login_service_missing。独立 Xvfb 不能证明找回上次原登录或未保存内容。
- 同 UID 同时只能持有一个原桌面租约。独立任务不能占用另一个任务的正在恢复的原显示。驱动侧未确认操作应由 Host 按设备单独隔离。

`test/seat.test.mjs` 使用受控 logind、文件元数据和授权服务，在 154 的 Node 22 上通过，真实桌面、用户接管和重启另计。

参考 [loginctl](https://manpages.debian.org/trixie/systemd/loginctl.1.en.html) 和 [logind D-Bus 会话属性与 Lock、Unlock 信号](https://www.freedesktop.org/software/systemd/man/latest/org.freedesktop.login1.html)。

## 可选的一次性管理员授权

同账号的普通 loginctl 请求被桌面策略拒绝时，管理员可以预先为**一个已锁定的原登录**启动短时服务。无需改 PAM、polkit、sudoers、锁屏策略或 SSH 配置。该服务不接收密码、终端输入、脚本或任意命令，也不创建系统登录。它只请求 logind 正常恢复指定会话，桌面管理器仍可拒绝，不能据此承诺所有发行版均可解锁。

1. 管理员独立核对目标 UID、logind 会话 ID、seat 和已锁状态。将审阅过的 `device/seat-admin.mjs` 和 `device/seat-service.mjs` 一同置于由 root 持有且普通账号不可写的安装目录。Node 可执行文件和全部祖先目录也应受信。不要将 SSH 工作目录或用户上传的助手包作为特权程序执行。
2. 在管理员可信会话中从该目录启动一次。下例数字仅作格式示例，依次为目标 UID、原会话 ID、seat、有效秒数。有效期为 10 至 300 秒，包含等待连接的时间。保持管理员进程运行，看到 `seat_service_ready` 才表示服务可用。无常驻安装。

   ```sh
   /usr/bin/env -i PATH=/usr/bin:/bin /usr/bin/node --disable-sigusr1 /opt/pi-coffee/seat-admin.mjs 1000 7 seat0 120
   ```

3. 在对应设备的可信策略中同时开启 `"display":"original"`、`"seatService":true`、`"allowReconnect":true`，建议同时设置 `"seat":"seat0"` 和实际 `"sessionId"`。只有锁定时才会申请恢复。若启用了该通道却无法确认服务或身份，则停止，不自动转走其他恢复通道。普通客户端的模块为 `seat.mjs`、`seat-client.mjs`、`seat-service.mjs`。
4. 管理员服务为每个 UID 建立独立 `/run/pi-coffee-seat-<uid>/lease.sock`，父目录由管理员持有，套接字仅目标用户可连接。不会覆盖已有目录。开始前和归还前均核对原 UID、seat、会话 ID、图形协议、引导实例、leader 和单调时间。正常归还、连接意外消失、时限届满或服务收到 SIGINT、SIGTERM、SIGHUP 时，对仍可确认的原会话请求锁回并复核。若外部已重新锁定，则租约结束。身份变化、接管或无法核对时不会对替换会话发命令。
5. 用户明确接管时，受信调用方将 takeover 回调置真，或管理员向这个短时进程发送 SIGUSR2。它停止控制并让出桌面，不把人工接管说成已锁回。用户移动鼠标本身不表示接管。服务被强制终止、主机断电及系统无法响应时无法仅靠该进程证明归还。请另查 logind 和 Host 上一轮回执。

### 与既有受管登录服务对接

若管理员已有正常系统认证与登录服务，可以在相同受管路径独立实现以下协议。它与随附的单次恢复服务互斥。只有 `allowLogin:true`、`seatService:true`、明确的 `seat`，且没有旧会话 ID 和旧实例限制、当前账号没有图形登录时，客户端才会发起新登录。服务必须自行确认没有占用其他人的桌面，完成正常身份认证，独立处理连接中断和超时回收。随附的管理员程序**拒绝新登录**。

协议使用每行一个有界 UTF-8 JSON 对象，每行上限 1024 字节。连接只用于同一会话的一次申请及一次归还。服务只在达到目标状态后确认。客户端将自行再读 logind 并核验实例。示例中的实例占位符需要替换为真实摘要。

```json
{"v":1,"op":"login","uid":1000,"seat":"seat0"}
{"v":1,"state":"ready","id":"7","instance":"<64位小写十六进制摘要>"}
{"v":1,"op":"return"}
{"v":1,"state":"locked"}
```

实例值为 Node 的 `JSON.stringify([bootId,uid,id,seat,type,leader,timestampMonotonic])` 对应 UTF-8 字节的 SHA-256，只有 UID 为数字。其余均为字符串，bootId 去掉尾部换行。恢复已有登录的首条请求为 `op:"resume"`，除版本、UID 和 seat 外还有 id、instance、type、leader、timestamp。接管时最后一对消息改为 `op:"takeover"` 和 `state:"released"`。任何其他回复均无法证明成功。

在 154 使用受控 logind、临时 Unix socket 和模拟外部认证服务执行 `node --test tools/r13/test/seat.test.mjs`。20 项覆盖原登录身份、归还、接管、无登录时的受管服务交接、失联与迟到的恢复等情况。未通过该测试操作真实用户会话或修改系统配置。

## R13 集成后的失联处理

发行包中的 worker 使用独立同账号的 [seat-guard.mjs](device/seat-guard.mjs) 持有原登录租约。正常释放、输入通道关闭、Host 心跳超时和 worker 意外退出时尝试锁回。临时守护进程也有独立心跳截止时间。若守护进程与 worker 同时丢失，不能单靠本机制证明归还。

已在 154 的原 GNOME Wayland 登录下验证同账号恢复、独立应用读回、锁回以及单独强制退出测试 worker 后的锁回。原登录实例未改变。未重启机器，未触发真实 PAM 登录。明确配置的无登录独立桌面分流见 [接入说明](README.md)。
