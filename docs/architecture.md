# 架构与源码导览

[首页](../README.md) · [部署](deployment.md) · [运维](operations.md)

## 先理解三个生命周期

**页面**记录用户正在看什么。**工作台会话**记录任务归属、目录、引擎、队列与运行状态。**原生会话**由 Pi 或 Codex 持有，保存各自的模型上下文。切换标签页主要改变页面状态。重启 Host 则需要恢复工作台状态和原生绑定，不能用“首页能打开”推断任务可以继续执行。

| 组件 | 核心职责 | 建议从这里读起 |
|---|---|---|
| Browser | 任务列表、流式渲染、草稿、文件下载、差异面板与重连 | [public/app.js](../public/app.js)、[插件版本](../public/plugin-versions.js) |
| Web | 浏览器登录、账号路由、HTTP 转发和 WebSocket 桥接 | [WebServer](../src/web/server.ts)、[Identity](../src/web/identity.ts) |
| Host | 会话注册、指令分发、工作区、同步、授权和恢复 | [HostServer](../src/host/server.ts)、[Workspaces](../src/host/workspaces.ts) |
| Agent 适配器 | 把统一操作转换成 Pi 或 Codex 的原生命令，将事件交回 Host | [内置清单](../plugin/agents/builtins.ts)、[运行时](../plugin/runtime/) |
| Pi 扩展 | Harness、LSP、上下文交接、GoalPlus | [npm 工作区](../plugin/agents/pi/extensions/) |
| 工具注册表 | 根据任务、账号、目标和轮次暴露能力，校验句柄与授权 | [CoffeeTools](../src/host/tool-registry/service.ts) |
| Runner | 测试机、临时远程协助、授权、命令和文件通道 | [RunnerManager](../src/host/runners.ts) |
| 桌面接入 | Provider 装载、资源校验、权限、未决输入对账 | [制品约束](../src/host/desktop-artifacts.ts)、[回执](../src/host/desktop-journal.ts) |
| Relay | 可选上游转发。仅在配置后参与流量 | [RelayServer](../src/relay/server.ts) |
| 维护 | 备份、恢复、启动、版本核对和打包 | [启动入口](../src/main.ts)、[scripts](../scripts/) |

## 一条消息如何执行

```mermaid
sequenceDiagram
    participant B as 浏览器
    participant W as Web
    participant H as Host
    participant A as Agent 适配器
    B->>W: 发送指令与请求标识
    W->>W: 验证登录及账号路由
    W->>H: 转发到对应作用域
    H->>H: 解析任务、检查队列及原生绑定
    H->>A: 启动或继续指定会话
    A-->>H: 接收状态、工具事件和模型输出
    H-->>W: 任务状态与增量事件
    W-->>B: 流式显示
    B->>W: 重连后请求历史及缺失事件
    W->>H: 使用同一作用域同步
    H-->>B: 经网关恢复可见状态
```

网关接收、Host 持久化、原生引擎接受、工具生效、模型完成是不同时间点。连接断开后先检查原请求的回执。涉及文件、桌面或远端写入时，未知结果不能直接当作失败重发。

## Chat、Work 与 Git

Chat 适合普通对话。Work 为任务解析项目与工作目录，Git 操作由 Host 所在环境执行。GitHub 上的远端是代码来源，Agent 编辑时仍需工作检出。仅克隆这份服务源码不会自动把其他私有仓库授权给工作台。

项目授权、模型登录和浏览器登录各自独立。用户可为工作台绑定自己的 GitHub 或 Gitea 账号。仓库写权限由远端决定。保留工作目录及隐藏的工作台索引，否则有可能只剩原生历史而无法还原项目关联。

差异面板中的「最近一次改动」指最后一次有可显示差异的轮次。纯问答不会主动覆盖它。当前轮次产生改动时可查看实时差异。多仓库任务应检查选择的仓库与范围，分支差异另行计算。实现见 [turn-review](../src/host/turn-review.ts) 和 [turn-repositories](../src/host/turn-repositories.ts)。

## 远程能力与边界

1. 测试机由用户绑定。临时远程协助另有目标和轮次范围。命令通道可用不代表存在可交互桌面。
2. Agent 通过小型工具入口发现所需能力。Host 校验当前账号、工作区、目标版本、会话和授权。默认桌面策略限制在已注册的 Runner 通道内。发现入口不等于获得授权。
3. 图形操作先观察并解析目标，编辑前申请控制。任务中断、目标改变或撤权后重新观察。Host 将操作标识和未决状态持久化，恢复时按原操作核对，避免重复编辑。
4. Windows 助手包只有在通过清单检查后才会登记。网页展示的是 Host 可交付版本。按事件号查报告时，只返回当前账号已打开 Work 范围内允许显示的字段。

## 怎样扩展

新增引擎时先定义能力和配置，再实现适配器的启动、恢复、取消、失败与结束处理，最后接入发布清单。浏览器消费通用事件，Web 只处理身份与传输。加入新的 Pi 扩展时同步更新工作区清单、根锁文件和 Host 扩展选择，避免同一扩展被两种发现机制同时加载。

共享一个 Linux 账号的多用户部署只提供应用层作用域。具备执行命令权限的进程可能访问同一系统账号下的其他资源。面向互不信任的用户时，为不同主体分配独立的系统账号或虚拟机、Host 令牌和原生配置目录。
