# Computer Use 命令行接入

支持 Node 22.19 及以上。命令行由同一套 Provider 发行包提供。首次 `inspect` 才触发设备准备。使用前由可信宿主把已授权的会话交给 CLI。用户无需在 Windows 上安装模型客户端、输入命令或重新配对。

## 运行独立示例

在空目录离线安装业务包或完整包，运行随包示例。

```sh
npm install --offline --ignore-scripts --no-audit --no-fund /absolute/path/computer-use-provider-0.16.0-rc.1.tgz
node node_modules/@computer-use/provider/examples/cli.mjs
```

示例启动多个真实 CLI 子进程，通过独立的内存设备完成后台改值、回读、原号查询和停止。不连接真实桌面。预期单行输出为

```json
{"evidence":"synthetic","readback":"Reviewed ✓","receipt":"verified","confirmed":true}
```

## 绑定一个任务

```js
import {createComputerUse} from '@computer-use/provider';
import {bindCli} from '@computer-use/provider/cli';

const provider = createComputerUse(options);
const session = await provider.open(binding);
const cli = await bindCli(session, {signal: options.signal});
try {
  await runAuthorizedAgentCommands(cli.env);
} finally {
  const receipt = await cli.close();
  await provider.shutdown();
  if (!receipt.confirmed || receipt.displayReturned === false) {
    throw Error('release_unconfirmed');
  }
}
```

`options`、`binding` 和 `runAuthorizedAgentCommands` 由宿主提供。一个会话绑定一个任务。CLI 复用同一会话的 SSH、权限上限、显示、写锁、截图和回执。可使用默认双向流。只有 SSH 单次命令时，宿主提供托管的 `execute` 和安装包目录，省略 `launch`。详见发行包 README 的接入说明。

宿主在当前进程中持有 Provider。接收端使用本地 Unix socket 或 Windows 命名管道，随机地址和会话令牌仅保存在本任务的 `cli.env`。通过进程环境把它交给对应 CLI 子进程。不要把环境写入提示词、参数、日志、共享配置或分发给其他任务。命令参数不接受主机地址、账号、授权对象或操作号。宿主必须保持事件循环可用，使用异步子进程，按命令传入 JSON 后结束标准输入。可参考 [示例](examples/cli.mjs)。

## 命令约定

调用 `computer-use <command>`。每个进程从标准输入读取一个 UTF-8 JSON 对象，再向标准输出写一行 JSON。无参数时传 `{}` 或关闭空输入。每次以返回值为准，进程退出码 0 仅表示顶层 `status` 为 `ok`。接收程序即使在非零退出码时也应解析标准输出。包含帧的返回值可能较大，示例使用 50 MiB 的输出缓冲上限。

| 命令 | 标准输入 | 行为 |
|---|---|---|
| `status` | `{}` | 查询本地缓存状态、权限和最近操作。无设备连接 |
| `inspect` | `{"window":"Review"}` | 首次只读。同名时从 `result.windows` 选择 ID 并先只读观察该 ID。可带 `query`、`offset`、`image`、`region` |
| `inspect` | `{"window":"<windowId>","requestControl":true}` | 按刚观察的 ID 获取控制视图。图像使用顶层 `image` 和同次 `result.frame`。只有已交付可点击帧才可按局部坐标输入 |
| `run` | `{"base":"<view>","steps":[{"op":"set","ref":"<controlId>","value":"Reviewed"}]}` | 消费本次控制视图。宿主端生成操作号。检查派发状态和业务结果，随后只读核验 |
| `receipt` | `{}` | 用最近的可信操作号查询证据 |
| `reconcile` | `{}` | 以同一操作号对账，再读回执。无法证明时保留未决 |
| `stop` | `{}` | 归还控制及本任务创建的显示，关闭本地入口。停止未确认或显示未归还时返回错误 |

## 断开与归还

工具切换前由宿主停止原调用方继续发起操作，再将现有会话交给 CLI。新的 CLI 入口要求重新观察和取权，不能复用旧视图。默认沿用会话中最近的操作号。如宿主已持有需要查询的原操作号，可以在绑定时通过 `receiptId` 指定。该参数只决定要查询的回执，不创建写权限。

发生 CLI 连接中断、工作进程退出、`effect_unknown` 或丢失标准输出时，不重发修改命令。先查 `status` 和 `receipt`。若连接已断，可重新只读观察并查询 `reconcile`。只有实际效果及原操作号证据一致才可继续。显示归还、停止和写入结果分开检查。

`stop`、`cli.close()`、原任务取消信号或空闲超时会关闭会话。默认空闲上限 5 分钟，可由宿主在绑定时传 `idleMs`。即使 CLI 子进程退出，宿主仍需在任务结束时调用 `cli.close()` 检查归还回执。不应把命令进程退出视作设备已释放。
