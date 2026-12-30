# R16 Windows 安装包传输接入

接口见[公共类型](provider/index.d.mts)。源码仓库的 `ARCHITECTURE.md` 说明传输顺序和验收，`tools/r16/test/deploy-transfer.test.mjs` 提供部署用例。

首次 `inspect` 经受信宿主绑定到目标，使用 `execute` 探测 PowerShell 和缓存。匹配版本、清单、文件数及全部文件摘要时跳过传包。需要传输时，从 `assets` 读取同批 ZIP，对照随 Provider 分发的 `pins.json`，本地核验通过后才会尝试投递。分级传输适用于受管入口。已有 `channel` 的接入方自行管理部署。

## 接入方提供的能力

以下为接入示意。普通 SSH 执行、双向流和两种文件传输使用同一已绑定账号、目标、端口和主机密钥校验。`uploadWithLocalSend` 是宿主提供的适配函数名，PI Coffee 通用 LocalSend 的真实接口待接入方提供。

```js
import {createComputerUse,openSshScp} from '@computer-use/provider';

const provider=createComputerUse({
  assets,execute,launch,current,signal,
  transfer:{
    localSend:uploadWithLocalSend,
    scp:openSshScp({host,username,port,knownHosts,identityFile}),
    onAttempt:recordTransfer
  }
});
```

- `transfer.localSend` 和 `transfer.scp` 都是可选的 `async (request) => void`。没有相应能力时省略该项。没有 `transfer` 时仍支持 SSH 二进制流和 PowerShell 分块。
- `request.context` 为受信绑定，`request.signal` 控制取消和超时。`source` 是本地已核验的 ZIP 绝对路径，`destination` 是此次在目标机分配的 Windows 临时文件绝对路径，`size` 为 ZIP 字节数，`sha256` 为小写十六进制摘要。回调负责写入该文件，在传输结束并关闭文件后完成。失败可抛出异常。不要解压、安装、启动助手、替换目标或自行重试其他协议。
- `openSshScp` 使用原生 `scp`、批处理模式和严格主机密钥验证，默认端口为 22。传入可信的绝对 `knownHosts` 路径，可选绝对 `identityFile` 路径。使用 OpenSSH 连接复用时，可通过 `controlPath` 指定当前账号、主机和端口对应的控制套接字。若已有独立的 SSH 认证或连接策略，直接提供宿主绑定的原生 `scp` 回调。凭据留在宿主。
- `transfer.timeoutMs` 分别限制前两级的每次传输，默认 180000 毫秒。回调收到中止信号应停止传输并回收自身资源。超时或报错后，若授权和绑定仍有效，Provider 先核对该次临时文件。即使传输回执丢失，完整文件仍能进入安装。下一次尝试使用新的随机文件名。
- `execute` 收到二进制流时应保持原始字节，发送完毕关闭标准输入。若整包通道不可用而命令通道可用，最后一级将 ZIP 按 1 MiB 分块，每次仅通过标准输入传递一块的 Base64 文本，PowerShell 解码后按编号写入、合并，再核对整包。任一级完成验证即停止传输。解压、安装和启动错误分别报告。

## 验收与诊断

可选 `transfer.onAttempt` 接收 `{method,state,size,sha256}`。方法依次为 `localSend`、`scp`、`stream`、`chunks`。状态为 `unavailable`、`failed` 或 `verified`。保存这些事件可以区分能力缺失、投递失败与已核验。遥测异常不影响安装。四级均未取得完整副本时会返回 `desktop_transfer_failed`。SSH、本地包和绑定错误可提前终止准备。

验收请另记实际握手与首次窗口结果。`deployment.cached` 记录缓存命中，`deployment.deviceHash` 标识本批 ZIP，`deployment.bytes` 只计最终核验通过的包大小，缓存命中时为零。它不统计重试和 Base64 编码开销。当前自动化用例通过真实 Windows PowerShell 和隔离的本地目录验证 ZIP 安装，LocalSend 与文件传输回调采用受控故障。跨机服务和宿主联调证据应单列。
