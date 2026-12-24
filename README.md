<div align="center">

<img src="https://raw.githubusercontent.com/awangs1986/catskills/main/docs/engineering/poster/cats/cat_teacher.png" alt="A ginger-and-white cat welcomes your development team to PI Coffee" width="210">

# ☕ PI Coffee V2

### A cozy home for your team's AI coding agents.

**A self-hosted, multi-user, multi-agent development platform for software companies, indie game studios, startups and small engineering teams.**<br>
**One workspace. Multiple agent engines. Choose the right agent for each task.**

[English](#english) · [简体中文](#简体中文) · [Meet the cats](#meet-the-coffee-cats) · [Quick Start](#quick-start) · [Team Deployment](docs/deployment.md)

![Version](https://img.shields.io/badge/snapshot-v2.0.2-795548?style=flat-square)
![Pi](https://img.shields.io/badge/Agent-Pi-4668b0?style=flat-square)
![Codex](https://img.shields.io/badge/Agent-Codex-217a64?style=flat-square)
![Agent adapters](https://img.shields.io/badge/Architecture-Extensible_Agent_Adapters-795548?style=flat-square)
![Linux Host](https://img.shields.io/badge/Host-Linux-333333?style=flat-square)
![Self-hosted](https://img.shields.io/badge/Self--hosted-Team_Workspace-795548?style=flat-square)
![Single-account sharing](https://img.shields.io/badge/Sharing-Single_Account_Multi_User-b8860b?style=flat-square)

</div>

> [!IMPORTANT]
> **🔑 Single-account, multi-user safe sharing — one deployment, a whole team**
> Deploy once on a single Linux account and share it safely with your team: every member signs in with their own Gitea identity and works inside an isolated user scope (`PI_COFFEE_SHARED_HOST=1`). This is application-level isolation — use separate system accounts or VMs for mutually untrusted users.
>
> **🔑 单个账号，多人安全分享使用**
> 只需在一个 Linux 账号上部署一次，即可安全分享给整个团队：每位成员使用自己的 Gitea 身份登录，在各自隔离的用户作用域内工作（`PI_COFFEE_SHARED_HOST=1`）。这是应用层隔离；面对互不信任的用户，请使用独立系统账号或虚拟机。

<a name="english"></a>

## One development workspace. Multiple people and AI agents.

PI Coffee V2 integrates multiple AI coding agent engines into a browser-accessible development platform. **Pi Coding Agent and OpenAI Codex are supported in the current public snapshot.** Instead of every developer having to manage a separate terminal, the team can access its project workspaces, run agent tasks, inspect code changes and resume sessions from a common web entry point.

Built for small companies that want AI-assisted software engineering without having to build and maintain their own agent infrastructure. Run it on your Linux server, connect your existing repositories and model credentials, and choose an appropriate deployment topology for your team.

## Bring your own agent engine

Work with multiple AI coding agents through a unified browser experience instead of tying your whole team to a single agent or model provider.

| Agent engine | Public v2.0.2 support |
| --- | --- |
| **Pi Coding Agent** | Included; configurable Pi providers, native sessions and extension ecosystem. |
| **OpenAI Codex** | Included adapter; install and authenticate a compatible Codex CLI with app-server. |
| **Claude Code, Cursor, Grok Build, Antigravity** | Named engine identities exist in the source architecture, but these engines are not enabled in the public v2.0.2 snapshot. Additional adapters, packaging and verification are required for actual use. |

**Extensible by design:** the [agent adapter architecture](docs/architecture.md) separates browser UI, task execution and engine-specific commands/events. New engine integrations can be implemented without rewriting the entire workbench. Each engine retains its own native history; context handoff helps users move between supported engines. Model access still depends on the configured provider and authorized credentials.

### Who is it for?

| Team | Example workflow |
| --- | --- |
| **Game studios & indie game developers** | Work on gameplay systems, tools, UI and asset pipelines; run builds and tests on authorized machines. Use an optional desktop integration for GUI-dependent verification. |
| **Software companies & product teams** | Work on features and bug fixes through repository-bound tasks, inspect diffs and coordinate changes through GitHub or Gitea. |
| **Small businesses & startups** | Provide a common browser entry point to server-side coding agents without installing every CLI on every workstation. |
| **QA, technical designers & remote collaborators** | Review task output, inspect files and diffs, or use an authorized runner for project-specific verification. |

Example: a small game studio can have a programmer work on combat logic, a tools developer work on an asset importer, and a QA colleague verify a build on a dedicated test machine. Coordinate changes using separate branches or workspaces and your normal Git review process. PI Coffee provides the agent workbench; it does not replace your game engine, version control or review policy.

## What you can do

| Capability | How it works |
| --- | --- |
| **Multi-user AI workspace** | Gitea OAuth, an account allowlist and user-scoped workspaces; optional routing to a dedicated Host per user. |
| **Multi-agent / multi-engine development** | Pi and Codex adapters provide a common interface while keeping their native sessions. Switch engines with context handoff; model availability depends on your credentials. |
| **Browser-based coding** | Chat for everyday questions and Work for repository-bound development. No agent CLI is required in the browser. |
| **Long-running agent tasks** | The Host owns tasks, queues and native session bindings. Close a browser tab without actively stopping the job; reconnect and synchronize when you return. Host restart may interrupt execution. |
| **Git collaboration** | Connect authorized GitHub or Gitea repositories, inspect files, recent changes and branch diffs. Commit/push permissions depend on your repository authorization. |
| **Remote build and testing** | Bind authorized machines for command execution and file operations. Optional Windows Desktop Runner requires a separately obtained device package. |
| **Agent extensions** | Pi workspaces include harness, LSP, context handoff and GoalPlus integrations. |
| **Self-hosted deployment** | Separate Web and Host services, Linux runtime, optional Relay, configurable model providers and dedicated per-user Hosts for separate trust domains. |
| **Operational visibility** | Inspect Host plugin versions, task-scoped runner receipts, logs and recovery information; use the documented backup and upgrade paths. |

## Meet the Coffee Cats

A little cat café for the people who build software together. Every cat represents a part of the team's development workflow, from planning to verification and maintenance.

给一起开发软件和游戏的人开一间猫咖。每只猫代表团队研发中的一种工作角色，从需求对齐、编程、调试到测试与维护。

<table width="100%">
  <tr>
    <td align="center" width="33%"><img src="https://raw.githubusercontent.com/awangs1986/catskills/main/docs/engineering/poster/cats/cat_storyteller.png" width="135" alt="The planner · 策划猫"><br><strong>The planner · 策划猫</strong><br><sub>Product ideas, tasks and project context<br>需求、任务与项目上下文</sub></td>
    <td align="center" width="33%"><img src="https://raw.githubusercontent.com/awangs1986/catskills/main/docs/engineering/poster/cats/cat_clipboard.png" width="135" alt="The tester · 测试猫"><br><strong>The tester · 测试猫</strong><br><sub>Builds, test machines and verification<br>构建、测试机与验收</sub></td>
    <td align="center" width="33%"><img src="https://raw.githubusercontent.com/awangs1986/catskills/main/docs/engineering/poster/cats/cat_detective.png" width="135" alt="The debugger · 侦探猫"><br><strong>The debugger · 侦探猫</strong><br><sub>Follow logs, diffs and failures<br>追踪日志、差异与故障</sub></td>
  </tr>
</table>

<table width="100%">
  <tr>
    <td align="center" width="33%"><img src="https://raw.githubusercontent.com/awangs1986/catskills/main/docs/engineering/poster/cats/cat_shield.png" width="135" alt="The guardian · 守护猫"><br><strong>The guardian · 守护猫</strong><br><sub>Review changes and respect permissions<br>审查改动、尊重授权</sub></td>
    <td align="center" width="33%"><img src="https://raw.githubusercontent.com/awangs1986/catskills/main/docs/engineering/poster/cats/cat_broom.png" width="135" alt="The maintainer · 清洁猫"><br><strong>The maintainer · 清洁猫</strong><br><sub>Keep workspaces and code organized<br>整理工作区与持续维护</sub></td>
    <td align="center" width="33%"><img src="https://raw.githubusercontent.com/awangs1986/catskills/main/docs/engineering/poster/cats/cat_dizzy.png" width="135" alt="The wanderer · 迷路猫"><br><strong>The wanderer · 迷路猫</strong><br><sub>Find the session and resume the work<br>找回会话、继续工作</sub></td>
  </tr>
</table>

<p align="center"><sub>Illustrations from our sibling project <a href="https://github.com/awangs1986/catskills">Cat Skills</a>. These mascots illustrate team workflows, not separate built-in agent products.</sub></p>

## Architecture


```mermaid
flowchart LR
    subgraph Team["Small development team"]
        Lead["Tech lead"]
        Dev["Developers"]
        QA["QA / designers"]
    end
    Team <-->|"Browser · HTTPS / WebSocket"| Web["Web gateway · Gitea OAuth"]
    Web <-->|"User scope + host token"| Host["Linux Host · workspace & task sessions"]
    Host --> Pi["Pi Coding Agent"]
    Host --> Codex["Codex app-server"]
    Host -.-> Other["Additional engine adapters · extension path"]
    Host <--> Git["GitHub / Gitea"]
    Host --> Tools["Authorized tool registry"]
    Tools --> Runner["Remote test machines"]
    Tools -.-> Desktop["Optional Windows Desktop Runner"]
```

Web and Host can run together or separately. Browser login, repository authorization, model credentials and remote-device permissions are independent. Shared Host deployment provides application-level account scopes; it is **not an operating-system sandbox for mutually untrusted users**. Use dedicated system accounts or VMs, separate Host tokens and native configuration directories for different trust domains.

## Quick Start

Current source snapshot: **2.0.2**. Start with a private single-user Linux development machine or VM.

Requirements: non-root Linux account, Node.js 22.x (at least 22.19) with matching development headers, npm 10, Git, Python 3 and a C compiler. Install and authenticate a compatible Codex CLI separately if you plan to use Codex. Configure your own model provider or API credentials.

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

Open [http://127.0.0.1:3000](http://127.0.0.1:3000). For a remote server, use an SSH local port forward:

```bash
ssh -N -L 3300:127.0.0.1:3000 user@server.example.org
```

Then open [http://127.0.0.1:3300](http://127.0.0.1:3300). Replace the example user and hostname.

> [!WARNING]
> This quick start has **no Web login protection** and is for a private single-user environment only. Do not expose it to the internet or put the unauthenticated service behind a public reverse proxy. For team use, follow the authenticated deployment guide.

## Team deployment

- **Solo trial:** private loopback service and SSH tunnel.
- **Small trusted team:** separate Web and Host processes, HTTPS reverse proxy, Gitea OAuth and an account allowlist.
- **Separate trust domains:** route users to dedicated isolated Hosts with individual credentials and tokens.

[Deployment and authentication](docs/deployment.md) · [Architecture and source map](docs/architecture.md) · [Operations and troubleshooting](docs/operations.md) · [Configuration examples](deploy/examples/) · [Backup & recovery](docs/deployment/personal-backup.md)

The detailed technical guides are currently in Chinese. Follow the deployment guide for model login, permissions and first-run verification.

## Release scope

- Version 2.0.2 is a source snapshot for Linux Hosts and modern browsers, with Pi and Codex enabled. Bring your own authorized model accounts; credentials and subscriptions are not included.
- All Pi npm workspace sources needed by this repository are included. The separate Desktop Provider dependency is pinned to an HTTPS tag URL with a lockfile integrity digest. Installation requires npm and GitHub Raw access.
- Host includes R14.1 interfaces and Desktop Provider 0.13.1. The independently distributed Windows package `coffee-093.zip` is **not** included. Chat and Work can start without it. Obtain only an authorized matching package.
- MISHU remains disabled. Additional OAuth extensions, external backup services, live configuration and running data are not distributed. Web restart may require reauthentication; drain tasks before Host upgrades.
- The repository starts with a clean history. Upstream component license notices are retained. **There is no unified open-source license at the project root.** Confirm the applicable permissions before use or redistribution.

---

<a name="简体中文"></a>

## PI Coffee V2：面向小团队的 AI 协作开发平台

<p align="center"><img src="https://raw.githubusercontent.com/awangs1986/catskills/main/docs/engineering/poster/cats/cat_storyteller.png" alt="花猫带着故事书和你一起开始新项目" width="150"></p>

**一个平台，多种 AI Agent 接入。让小团队在统一的 Web 工作台上自由选择适合任务的 Agent，协作开发软件与游戏。**

PI Coffee V2 不是单纯的 AI 聊天界面，而是采用可扩展 Agent 适配器架构，将多种运行在服务器上的编程 Agent 接入同一套项目开发工作台。当前公开版已接入 Pi Coding Agent 与 OpenAI Codex。特别面向独立游戏工作室、小型游戏公司、软件开发团队、初创企业及中小型企业的内部研发部门。

在自己的 Linux 服务器上集中部署 Agent。团队成员通过浏览器进入各自有权访问的工作区，创建开发任务、查看代码差异、核对交付物、继续长任务，并结合既有 Git 工作流协作。不需要每台工作电脑都安装 Agent CLI。

### 🐾 多 Agent 接入，统一研发体验

- **Pi Coding Agent：** 已接入，支持配置 Pi 的模型供应商、原生会话及扩展生态。
- **OpenAI Codex：** 已接入，需要安装和登录兼容 app-server 的 Codex CLI。
- **Claude Code、Cursor、Grok Build、Antigravity：** 源码中已有对应引擎身份定义；当前 v2.0.2 公开快照尚未启用这些引擎，实际接入仍需要对应适配器、打包和验收。

不把团队锁定在某一个 Agent 上。统一管理任务、工作区和事件，同时保留各引擎自身的原生会话及能力。新增引擎可沿用现有[适配器架构](docs/architecture.md)，不必重新开发整套 Web 工作台。

### 适合哪些团队？

| 场景 | 可以怎样使用 |
| --- | --- |
| **游戏公司、独立游戏工作室** | 分工开发玩法、战斗系统、编辑器、UI 与资源管线，在授权测试机上执行构建与验证；图形界面验证需可选桌面组件。 |
| **软件公司、产品研发团队** | 在绑定仓库的 Work 中开发功能、修复 Bug、查看代码变化，通过 GitHub 或 Gitea 协作。 |
| **小企业、创业团队** | 在自有服务器上集中部署 AI 开发工具，提供团队统一入口，分别管理正常授权的身份与模型配置。 |
| **远程开发、QA 与技术设计师** | 查看任务、输出与差异，按授权使用远程测试机，在自己的设备上继续工作。 |

例如，一个小型游戏工作室中的程序员负责战斗系统，工具开发人员负责素材导入器，QA 在授权测试机上核验构建。各自通过工作区和 Git 分支推进，最后按照团队自己的代码审查规则合入。PI Coffee 提供 Agent 工作台，不替代游戏引擎或版本控制系统。

## 🐾 核心能力

- **多人使用与身份管理：** Gitea OAuth 登录、允许名单、用户作用域；支持按用户路由至独立 Host。
- **多 Agent / 多引擎：** Pi 与 Codex 统一接入，原生会话独立，切换时进行上下文交接。
- **项目工作台：** Chat 用于问答，Work 绑定仓库和任务；查看实时回复、文件、代码差异和交付物，上传需启用传输服务。
- **长程开发任务：** 服务端保留任务、队列和会话绑定，浏览器关闭不主动终止执行，重新进入后可同步状态。
- **Git 协作：** 支持授权的 GitHub / Gitea 仓库，检查任务改动与分支差异，遵循实际仓库权限。
- **远程构建与测试：** 连接获授权的测试机，使用命令与文件通道；Windows GUI 操作需另行配置匹配的 Desktop Runner。
- **Pi 扩展生态：** Harness、LSP、上下文交接、GoalPlus 等集成。
- **私有部署：** Linux Host、独立 Web 网关、可选 Relay、自带模型账号和 API 凭据；支持不同信任域的多 Host 路由。
- **运维与恢复：** 查看插件版本、任务回执、日志以及备份、升级和恢复指南。

### 如何部署？

[单机快速启动（命令）](#quick-start) · [小团队部署及认证](docs/deployment.md) · [架构与源码导览](docs/architecture.md) · [使用与排障](docs/operations.md) · [配置样例](deploy/examples/) · [个人备份与恢复](docs/deployment/personal-backup.md)

建议先用独占 Linux 账号和回环地址体验。**多人使用时**，采用独立 Host / Web 进程、HTTPS 反向代理、Gitea OAuth 和允许名单；互不信任的用户采用独立系统账号或虚拟机、独立 Host 令牌及原生配置目录。共享系统账号只提供应用层作用域，不能当作操作系统级隔离。

快速启动模式没有 Web 登录保护，不能直接暴露公网。浏览器、仓库、模型和远程设备分别授权。Web 重启可能需要重新登录，Host 重启可能中断执行；升级前请先排空任务。

### 当前版本与发布边界

- 本仓库提供 **2.0.2** 源码快照，主要支持 Linux 服务端和现代浏览器，当前启用 Pi、Codex 两种引擎。模型账号或 API 凭据由使用者自行准备。
- 根目录包含 Pi 扩展 npm workspaces，无需另外检出作者的代码仓库。Desktop Provider 固定到本仓库 HTTPS 标签地址，锁文件记录完整性摘要。首次安装需要访问 npm 公共源和 GitHub Raw。
- Host 侧包含 R14.1 接口和 Provider 0.13.1。Windows 设备包 `coffee-093.zip` 由设备端项目单独交付，**未包含**在该仓库中。没有设备包也能启动聊天与开发工作台。不要下载来历不明的替代包。
- MISHU 保持禁用。额外 OAuth 扩展、外部备份服务和模型凭据均不随仓库分发。示例域名与测试身份不可用于实际登录。
- 本仓库独立初始化，不携带原开发仓库的历史、账号配置、部署记录或运行数据。保留上游组件许可证及必要出处。**项目根目录未授予统一的开源许可证**，请在使用和再分发之前确认授权范围。

---

## 🐾 Discover / 项目关键词

AI coding agent · multi-agent · multi-engine · agent adapters · pluggable AI agents · bring your own agent · agent orchestration · multi-user workspace · team collaboration · collaborative software development · self-hosted AI · browser IDE · remote development · agentic engineering · AI-assisted software engineering · Vibe Coding · game development · indie game studio · software development · DevTools · Pi Coding Agent · Codex · GitHub · Gitea · LSP · remote testing · computer use (optional Desktop Runner)

AI 编程 · 多人协作 · 多 Agent 接入 · 多引擎 · Agent 适配器 · 游戏开发 · 软件研发 · 独立游戏工作室 · 中小企业 · 私有部署 · 远程开发 · 自动化测试 · 长程任务 · 代码审查与差异查看 · Agent 工作台

If PI Coffee fits your team, consider starring the repository. Feedback and deployment experiences are welcome in [Issues](https://github.com/awangs1986/pi-coffee-v2/issues).

如果 PI Coffee 符合你团队的需求，欢迎给猫咖点一颗 Star，或者在 [Issues](https://github.com/awangs1986/pi-coffee-v2/issues) 分享使用体验与反馈。
