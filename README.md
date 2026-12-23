# PI Coffee V2

**把运行在服务器上的 Pi 和 Codex，变成可以从浏览器继续使用的开发工作台。** 在电脑上打开一个仓库，让 Agent 修改代码。离开后可从另一台设备查看进度、核对差异、继续会话。服务器负责执行，浏览器无需安装 CLI。

本仓库提供 **2.0.2** 源码快照。主要支持 Linux 服务端和现代浏览器，当前启用 Pi、Codex 两种引擎。你需要自己的模型账号或 API 凭据。首次使用建议从单用户、仅回环访问开始。

[安装与部署](docs/deployment.md) · [架构与源码导览](docs/architecture.md) · [使用与排障](docs/operations.md) · [配置样例](deploy/examples/) · [个人备份与恢复](docs/deployment/personal-backup.md)

## 可以做什么

| 场景 | 工作方式 |
|---|---|
| 日常问答 | 在 Chat 中选择引擎和模型，上传材料，查看流式回复。上传需要开启传输服务 |
| 开发项目 | 在 Work 中绑定项目、创建任务、查看文件和差异、核对生成的交付物。GitHub 或 Gitea 的读写取决于自己的授权 |
| 长任务 | Host 持有任务、队列和原生会话绑定。刷新页面可以重新同步，关闭标签页不会主动终止执行 |
| 多引擎 | 通过适配器统一接收事件和处理指令。切换引擎时通过交接机制传递上下文，各引擎仍保留自己的原生历史 |
| 远程验证 | 授权测试机处理命令和文件。需要图形界面时，经工具注册表按需调用可选 Desktop Runner |
| 诊断 | 展开左上角的「Host 插件」核对实际加载版本。用事件号在「远程计算机 · 测试服务器」查询当前账号已打开任务的报告 |

## 先看全貌

```mermaid
flowchart LR
    User["浏览器"] <-->|"HTTP + WebSocket"| Web["Web 网关"]
    Web <-->|"账号作用域 + Host 令牌"| Host["Host 工作台"]
    Host --> Pi["Pi 适配器与扩展"]
    Host --> Codex["Codex app-server"]
    Host --> Store["工作区、任务、会话与回执"]
    Host --> Git["GitHub / Gitea"]
    Host --> Tools["工具注册表"]
    Tools --> Runner["远程命令与文件"]
    Tools --> Desktop["可选 Windows 桌面助手"]
    Pi -.-> Relay["可选 Relay"]
    Relay -.-> API["自行配置的上游"]
```

Web 与 Host 可运行在同一个进程中，也可以拆开。Web 重启可能需要重新登录，Host 重启可能中断执行。正式升级前请先排空任务。

## 单机快速启动

使用专门的非 root Linux 账号。准备 **Node.js 22.19 或更高版本的 22.x**、匹配的 Node 头文件、npm 10、Git、Python 3、C 编译器与常见 Linux 命令行工具。以下指令适合独占的开发机或虚拟机。

```bash
git clone https://github.com/awangs1986/pi-coffee-v2.git
cd pi-coffee-v2
git switch --detach v2.0.2
npm ci
npm run build

umask 077
export PI_COFFEE_WORKDIR="$HOME/.local/share/pi-coffee/work"
export PI_COFFEE_SESSION_DIR="$HOME/.local/share/pi-coffee/sessions"
mkdir -p "$PI_COFFEE_WORKDIR" "$PI_COFFEE_SESSION_DIR"
export PI_COFFEE_HOST_BIND=127.0.0.1 PI_COFFEE_WEB_BIND=127.0.0.1
export PI_COFFEE_HOST_TOKEN="$(node -p "require('node:crypto').randomBytes(32).toString('hex')")"
export PI_COFFEE_TRANSFER_BIND=off PI_COFFEE_DESKTOP_SSH=off
export PI_COFFEE_MISHU=off PI_COFFEE_XAI_OAUTH=off
export PI_COFFEE_CODEX_SANDBOX=workspace-write PI_COFFEE_CODEX_APPROVAL=on-request
node dist/src/main.js all
```

在同一台电脑访问 [http://127.0.0.1:3000](http://127.0.0.1:3000)。如果服务运行在远端，在自己的电脑执行 `ssh -N -L 3300:127.0.0.1:3000 user@server.example.org`，再访问 [http://127.0.0.1:3300](http://127.0.0.1:3300)。替换示例用户名和域名。

**这套快速启动没有 Web 登录保护。** 仅适合独占环境。不要将端口映射至公网或把未鉴权的回环服务直接接入反向代理。服务可以打开时，模型仍可能需要登录。下一步请按[部署指南](docs/deployment.md)配置引擎和身份。

## 发布范围

- 根目录包含 Pi 扩展的 npm workspaces。所有工作区源码随本仓库提供，不需要另外检出作者的代码仓库。独立的 Desktop Provider 固定到本仓库的 HTTPS 标签地址，锁文件记录完整性摘要。首次安装需要访问 npm 公共源和 GitHub Raw。
- Host 侧包含 R14.1 接口和 Provider 0.13.1。独立的 Windows 设备包 `coffee-093.zip` 由设备端项目单独交付，未包含在本仓库。没有设备包也能启动聊天与开发工作台。不要下载来历不明的替代包。
- MISHU 保持禁用。额外 OAuth 扩展、外部备份服务和模型凭据均不随仓库分发。示例域名与测试身份不能用于实际登录。
- 本仓库独立初始化，不携带原开发仓库的历史、账号配置、部署记录或运行数据。保留上游组件的许可证及必要出处。项目根目录未授予统一的开源许可证，使用和再分发前请确认授权范围。
