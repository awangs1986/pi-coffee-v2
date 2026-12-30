# 给 PI Coffee V2 的 LocalSend 接入回函

2026-12-29 · 对应《PI Coffee V2 通用 LocalSend 调用指南》本地集成提交 `b04ce503dc5af81afca5b3dd59e928ff52005a98`。据指南，V2 的通用服务和受控探针已有实现，O3 仍需正式工厂接线与实际双包验证。

**本版替代此前提案版适配器。** 现有 R16 的 `TransferRequest` 足够。随附的 `localsend.mts` 是 Host 侧的参考实现，只依赖 Node 和 Provider 的公开类型。把它放在 V2 的 Host 适配层即可。无需改 Agent 工具协议、安装另一个服务或打新包。普通文件、Web 附件和 `receive` 由 V2 继续维护，安装包只用 `bind / send / status`。

仍使用 `288282a full` 的成对制品。V2 如果还固定在 f440cbd，需同步更新依赖锁、制品清单和设备 ZIP。两套都叫 0.16.0-rc.1。

| 身份 | 期望值 |
|---|---|
| buildId | `b0760d5d33877562877e82f420a484fb35ebbb72e988150bbcd04f972841f538` |
| Provider tgz SHA-256 | `39eeb65872e957be7061733eb2357174cc701137f2930aac4ffa0ce9b8eaf711` |
| Windows ZIP SHA-256 | `46775e43229a529abdfc99f5bcfc7e5452e7059cbe6e038df4c81ea4bf1813b7` |
| Windows ZIP 字节 | 62,929,579 |

## 在 Windows 受管工厂接线

把 `src/main.ts` 已有的 TransferServer 经 `desktop-r10.ts` 继续传到 `desktop-r16.ts`。下例的 `selected` 为 V2 现有 `LocalSendTarget`，固定 scope、task、target、revision、windows、current、execute。复用 V2 已核验的 SSH 路由，execute 将私密授权经 `localSendInput` 传递。目标端须有原生 PowerShell 与 curl.exe，能访问 Host 公布的 HTTPS 地址。缺少 TLS、可信地址或服务时省略首级。每个会话使用独立的绑定和两组事件数组。

```ts
import {createComputerUse, type Transfer} from '@computer-use/provider'
import {bindR16Transfer, type ServiceEvent} from './localsend.mjs'

const receipts: ServiceEvent[] = []
const attempts: Parameters<NonNullable<Transfer['onAttempt']>>[0][] = []
const managed = bindR16Transfer({
  binding, target: selected, signal: hostAbort.signal,
  current: (_, target) => target.current(),
  ...(directAvailable ? {server: transferServer} : {}),
  scp: uploadOnce,
  remainingMs: () => inspectDeadlineMs - performance.now(),
  reserveMs,
  onStart: entry => saveTransferIdentity(binding, entry),
  onReceipt: event => { receipts.push(event) },
  onAttempt: event => { attempts.push({...event}) }
})
const provider = createComputerUse({
  assets, execute, launch, extensions, root, ...managed
})
const session = await provider.open(binding)
```

- `managed` 的 `current`、`signal`、`transfer` 一起传入，不要再被旧字段覆盖。保留 `extensions.display`。不支持双向流时省略 `launch`。传入 `channel` 会绕开受管准备。仅首次合规 `inspect({window})` 触发准备，最后照常核对 `session.close()`。
- `selected.current()` 复核账号、任务、端点、登录、连接版本和授权。换目标或撤权时 Host 立即中止 `hostAbort`，同时让实时复核返回 false。单级超时和整会话停止分开处理。
- Provider 核准的 `source` 传给 `local`，`destination` 作为 Windows 绝对路径传给 `remote`，反斜杠转成正斜杠。`size` 映射成 `bytes`，同时传 `sha256` 和组合后的 `signal`。父目录已存在，每级使用不同的全新临时文件。不要从模型参数接收路径，不再使用提案版的 `refs`。
- `saveTransferIdentity` 由 Host 实现。发送前保存原绑定、独立传输号、字节数和摘要，保留进程重启后的核对依据。服务的进程内回执有时效。不要把桌面写操作号拿来当传输号。用同一绑定的 `uploadOnce` 提供原生 SCP，尤其是密码认证场景。旧的 4 MiB 专用入口不适用。
- `remainingMs` 与观察期限共用时钟。Provider 检查缓存和本地 ZIP 后才读取 `transfer.timeoutMs`，不要展开复制 `managed.transfer` 或替换其 `onAttempt`。扣除 `reserveMs` 后在已提供的前两级之间均分。R16 共用单级限时，启用 V2 直传时每级最多 120 秒，仅有 SCP 时最多 180 秒。预留校验、后备、显示和握手时间，总期限由 Host 控制。

## 助手投递的降级顺序

只在缺包或缓存不合格时传输。普通文件仍走 V2 的 `runner.transfer`，其发布和后备规则独立。

| 顺序 | R16 路径 | 失败后 |
|---|---|---|
| 1 | `transfer.bind(selected).send(file)` 一次 | 服务缺席、发送前失败或同号 `not_sent` 后，原目标仍有效且无完整副本才进入下一级 |
| 2 | 同一 SSH 目标的原生 `scp` | [OpenSSH 9.0 起默认走 SFTP](https://man.openbsd.org/scp.1#HISTORY)。没有再调用独立的 sftp 客户端。副本不完整则继续 |
| 3 | 通过 SSH 标准输入写 ZIP 原始字节并发送 EOF | 未形成完整文件且命令通道仍可用时继续 |
| 4 | 每块原始数据最多 1 MiB，经 Base64 文本送入 Windows PowerShell，按编号合并 | 校验仍失败就停止，不启用坏包 |

只有同号 `staged`、字节数和 SHA-256 全部符合才算收到有效服务回执。服务调用抛错或同号 `unknown` 时，在原授权和时限内只查一次 `status(operationId)`。无论是否拿到回执，Provider 都在原机复核暂存文件。完整则安装一次。若回执仍未知或不匹配且副本无法核实，适配器在收到首级失败事件时中止本次准备，保留未决，禁止重投。Host 应结合 `onReceipt`、`onAttempt` 和保存的传输号区分未决与撤权，不能只看 Provider 的停止原因。启动、握手和应用动作不随传包重试。

## 如何关闭 O3

1. 复用 V2 已有的 154 双向 HTTPS 记录。其 SSH 接收端是隔离夹具，不能代替 Windows 跨机验收。
2. 在真实工厂使用同一套双包做两次独立会话。首次缺包须有通用服务同号回执、正确大小和摘要、唯一一次 `localSend:verified`，核对实际窗口与握手。复用须 `cached=true`、0 字节、两组事件均为空。按会话分别留存，不能拼接不同任务的事件。
3. 用 `review-evidence.mjs` 的 `reviewLocalSend(release, delivery)` 做离线一致性检查。`release` 取发布记录的 `buildId/hash/deviceBytes`。在已有 `delivery` 的 `hostCommit/cold/warm/attempts/reuseAttempts` 上补充 `receipts/reuseReceipts`。后两项来自适配器 `onReceipt`。查询补回的有效回执可计入。缺摘要、仅凭远端文件核验成功或改走 SCP 均不能签收直传。普通 `reviewEvidence` 仍接受符合要求的降级。离线检查无法鉴别来源，核验人要另查实际 Host、服务日志、传输号及接收端。

**本仓验证范围**　153 上 16 项定向测试通过，含前三路故障后 PowerShell 文本重组。真实 Windows PowerShell 完成隔离 ZIP 的校验、解压和复用。通用服务、SSH、SCP、握手与窗口用受控样本。未改 V2 原仓，未取得生产直传证据。无需重跑此前 136 项。

**V2 其余独立事项**　具名 SSH 登录需接入同一桌面授权。设备 CLI 的 JSON 回包需支持协议上限 48 MiB，避免沿用探测命令的 64 KiB 截断。Host CLI 写入需与 Registry 共用操作号和账本，在此之前只开放只读入口。RS-11 续轮和真实回退各自验收。
