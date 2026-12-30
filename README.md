<div align="center">

<img src="https://raw.githubusercontent.com/awangs1986/catskills/main/docs/engineering/poster/cats/cat_teacher.png" alt="PI Coffee's ginger-and-white cat" width="210">

# ☕ PI Coffee V2

### Your whole team. One AI development workspace.

**Run Pi and Codex on your own server. Build software and games together, from a modern browser.**

一间属于小团队的 AI 猫咖。部署一次，团队成员各自登录，选择适合任务的 Agent。

**🔑 支持单个账号，多人安全分享使用 — 绝对不采用任何反代技术**<br>
**Share one account safely across your whole team — absolutely no reverse-proxy technology**

[Quick Start](#quick-start) · [Team Deployment](docs/deployment.md) · [English](#english) · [简体中文](#简体中文) · [Coffee Cats](#meet-the-coffee-cats)

![Version](https://img.shields.io/badge/snapshot-v2.1.1-795548?style=flat-square)
![Pi](https://img.shields.io/badge/Agent-Pi-4668b0?style=flat-square)
![Codex](https://img.shields.io/badge/Agent-Codex-217a64?style=flat-square)
![Self-hosted](https://img.shields.io/badge/Self--hosted-Linux-795548?style=flat-square)
![Team](https://img.shields.io/badge/Workspace-Multi--user-b8860b?style=flat-square)
![Adapters](https://img.shields.io/badge/Architecture-Extensible_Agent_Adapters-795548?style=flat-square)
![Single-account sharing](https://img.shields.io/badge/Sharing-Single_Account_Multi_User-b8860b?style=flat-square)

</div>

> [!IMPORTANT]
> **🔑 单个账号，多人安全分享使用 · 绝对不采用任何反代技术 · Share one account safely with multiple people — absolutely no reverse-proxy technology**
>
> Deploy once on a single Linux account and share it safely with your whole team: every member signs in with their own Gitea identity and works inside an isolated user scope (`PI_COFFEE_SHARED_HOST=1`). This is application-level isolation — use separate system accounts or VMs for mutually untrusted users. **No reverse-proxy technology is used, ever.**
>
> 只需在一个 Linux 账号上部署一次，即可安全分享给整个团队：每位成员使用自己的 Gitea 身份登录，在各自隔离的用户作用域内工作（`PI_COFFEE_SHARED_HOST=1`）。这是应用层隔离；面对互不信任的用户，请使用独立系统账号或虚拟机。**绝对不采用任何反代技术。**

<a name="english"></a>

PI Coffee V2 is a self-hosted, browser-based AI coding agent platform for software companies, indie game studios and small engineering teams. It brings multiple coding agents, project workspaces, Git workflows and remote execution into one place.

Your agents run on a Linux Host. Your team works from the browser. Each member of an authenticated team deployment signs in with their own identity; there is no need to install an agent CLI on every workstation.

## Everything your team needs to work with coding agents

<img align="right" src="https://raw.githubusercontent.com/awangs1986/catskills/main/docs/engineering/poster/cats/cat_storyteller.png" width="120" alt="The planner cat">

### Choose the agent for the job

Pi Coding Agent and OpenAI Codex are integrated in v2.1.1. Work with their native sessions through a common interface, switch engines with context handoff and bring your own authorized model configuration.

### Leave a task running. Come back to it later.

The Host manages development tasks, queues and native session bindings. Closing your browser does not actively stop the job. Return to the workspace and synchronize its state while the Host remains available.

### From idea to code review

Use Chat for questions and Work for repository-bound development. Inspect files, changes and branch diffs, then coordinate delivery through your existing GitHub or Gitea review process.

### Let your test machines do the testing

Run authorized commands and file operations on connected machines. An optional, separately distributed Windows Desktop Runner supports GUI-dependent workflows. Build and test on the machines that suit your project.

### Your server, your team

Deploy on a Linux machine you control. **One Linux account can be safely shared across a trusted team:** each member signs in with their own Gitea identity and works in an isolated user scope (`PI_COFFEE_SHARED_HOST=1`). For different trust domains, use dedicated Hosts and isolated system accounts or VMs.

## A day in a small game studio

| Who | What they do in PI Coffee |
| --- | --- |
| 🎮 Gameplay programmer | Develop combat or gameplay systems with Codex in a project workspace. |
| 🛠️ Tools developer | Use Pi for an asset importer, editor extension or build tool in a separate branch or workspace. |
| 🐞 QA / technical designer | Inspect results and verify builds on an authorized test machine. |
| ☕ Technical lead | Review changes and coordinate the team's normal Git workflow. |

The same pattern works for software products, startups and internal engineering teams. PI Coffee is the shared agent workbench, not a replacement for your game engine, CI or code review process.

## Bring your own coding agents

| Agent | Public v2.1.1 availability |
| --- | --- |
| **Pi Coding Agent** | Integrated. Configurable providers, native sessions and Pi extensions, including Harness, LSP, context handoff and GoalPlus. |
| **OpenAI Codex** | Integrated adapter. Install and authenticate a compatible Codex CLI with app-server. |
| Claude Code · Cursor · Grok Build · Antigravity | Extension path only. Engine identities exist in the architecture, but these engines are not enabled in the public snapshot. They need adapters, packaging and verification before use. |

The [agent adapter architecture](docs/architecture.md) separates the browser UI, task execution and engine-specific commands and events. New agent integrations need not replace the whole platform. Each engine keeps its own native session history; switching engines uses context handoff, not a claim of identical contexts or model access.

[See the architecture](#architecture) · [Deploy your own workspace](docs/deployment.md)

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

## Before upgrading to 2.1.1

A saved dedicated Windows test machine allows Work to run tests, interact with its desktop and clean test data when the corresponding tools are available. The previous desktop checkbox no longer applies. Remove the configuration to withdraw access. Personal assistance via `/sshme` remains separate.

升级前请核对已保存的专用测试机。保存配置即允许 Work 使用已接入的工具执行测试、操作桌面及清理测试数据。旧的桌面勾选不再生效。清除配置可停止使用。个人协助 `/sshme` 独立管理。

## Quick Start

Current source snapshot: **2.1.1**. Start with a private single-user Linux development machine or VM.

Requirements: non-root Linux account, Node.js 22.x (at least 22.19) with matching development headers, npm 10, Git, Python 3 and a C compiler. Install and authenticate a compatible Codex CLI separately if you plan to use Codex. Configure your own model provider or API credentials.

```bash
git clone https://github.com/awangs1986/pi-coffee-v2.git
cd pi-coffee-v2
git rev-parse HEAD
test "$(cat VERSION)" = "2.1.1"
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

- Version 2.1.1 is a source snapshot for Linux Hosts and modern browsers, with Pi and Codex enabled. Bring your own authorized model accounts; credentials and subscriptions are not included.
- All Pi npm workspace sources needed by this repository are included. The R14.2 and R16 Host packages use immutable HTTPS commit URLs and lockfile integrity digests. Installation requires npm and GitHub Raw access.
- Host supports R14.2 and an opt-in R16 integration. See [remote access](docs/adr/0026-remote-access.md) and [SSHME](docs/spec/sshme.md). R16 requires its matching external Windows bundle. The independently distributed Windows package `coffee-094.zip` is **not** included. Chat and Work can start without it. Obtain only an authorized matching package.
- MISHU remains disabled. Additional OAuth extensions, external backup services, live configuration and running data are not distributed. Web restart may require reauthentication; drain tasks before Host upgrades.
- The repository starts with a clean history. Upstream component license notices are retained. **There is no unified open-source license at the project root.** Confirm the applicable permissions before use or redistribution.

---

<a name="简体中文"></a>

## PI Coffee V2：让整个团队在一间 AI 猫咖里开发软件和游戏

**一个服务器，一套 Web 工作台，多名开发者，多种 Agent。**

PI Coffee V2 面向游戏公司、独立游戏工作室、软件公司、创业团队和中小企业研发部门。在自己的 Linux 服务器上部署，团队成员通过浏览器进入各自授权的项目工作区，不需要每台电脑安装一套 Agent CLI。

### 🐾 你可以用它做什么？

- **选对 Agent，再开始工作。** 当前公开版已接入 Pi Coding Agent 和 OpenAI Codex，原生会话独立，支持上下文交接。未来可通过适配器扩展其他 Agent。
- **关掉网页，工作继续。** Host 管理任务、执行队列和原生会话。只要服务端正常运行，关闭网页不会主动停止任务；回来即可同步状态。
- **问答、开发、审查在同一个入口完成。** Chat 用于问答，Work 绑定项目仓库；浏览文件、实时输出、代码差异和交付物；上传需启用传输服务。
- **让合适的机器负责构建和测试。** Agent 可使用授权的远程命令及文件通道。Windows GUI 操作需另行配置匹配的 Desktop Runner。
- **使用自己的服务器和账号。** 团队成员各自通过 Gitea OAuth 登录，可按用户配置独立 Host；自行配置获授权的模型账号、API 凭据和仓库权限。
- **单个账号，多人安全分享使用，绝对不采用任何反代技术。** 只在一个 Linux 账号上部署一次，即可安全分享给整个团队：每位成员使用自己的 Gitea 身份登录，在各自隔离的用户作用域内工作（`PI_COFFEE_SHARED_HOST=1`）。应用层隔离；互不信任的用户请使用独立系统账号或虚拟机。

### 🎮 一个小型游戏工作室的日常

程序员使用 Codex 开发战斗系统，工具开发人员用 Pi 编写资源导入器，QA 在授权测试机上完成游戏构建验证，技术负责人查看改动和交付结果。

大家从同一个平台进入各自有权访问的工作区，通过 Git 分支和既有审查流程协作。软件公司、创业团队也可以采用相同方式。

### 多 Agent 接入，不锁定单一引擎

| Agent | 当前公开版支持情况 |
| --- | --- |
| **Pi Coding Agent** | 已接入，支持原生会话、模型供应商以及 Harness、LSP、上下文交接、GoalPlus 等扩展。 |
| **OpenAI Codex** | 已接入适配器，需安装并登录兼容 app-server 的 Codex CLI。 |
| Claude Code、Cursor、Grok Build、Antigravity | 源码已有引擎身份定义，但 v2.1.1 尚未启用；需要补充适配器、打包和验收。 |

### 如何部署？

[快速启动（命令）](#quick-start) · [小团队部署及认证](docs/deployment.md) · [架构与源码导览](docs/architecture.md) · [使用与排障](docs/operations.md) · [配置样例](deploy/examples/) · [个人备份与恢复](docs/deployment/personal-backup.md)

先使用独占 Linux 账号和回环地址体验。团队部署请配置独立 Web / Host 进程、HTTPS、Gitea OAuth 和允许名单。

> [!IMPORTANT]
> 共享 Linux Host 提供应用层用户作用域，并非操作系统级安全隔离。互不信任的用户应使用独立系统账号或虚拟机、独立 Host 令牌与原生配置目录。快速启动模式没有 Web 登录保护，不可直接暴露公网。模型、仓库及远程设备分别授权，不包含任何模型订阅。Host 重启可能中断任务，Web 重启可能要求重新登录。

### 当前版本与发布边界

- 本仓库提供 **2.1.1** 源码快照，主要支持 Linux 服务端和现代浏览器，当前启用 Pi、Codex 两种引擎。模型账号或 API 凭据由使用者自行准备。
- 根目录包含 Pi 扩展 npm workspaces，无需另外检出作者的代码仓库。R14.2 和 R16 的 Host 包通过 HTTPS 固定到本仓库的不可变提交，锁文件记录完整性摘要。首次安装需要访问 npm 公共源和 GitHub Raw。
- Host 支持 R14.2 和可选的 R16 接入。详见[测试机选择](docs/adr/0025-test-targets.md)、[远程访问](docs/adr/0026-remote-access.md)和 [SSHME](docs/spec/sshme.md)。R16 需要独立交付的配套 Windows 设备包。Windows 设备包 `coffee-094.zip` 由设备端项目单独交付，**未包含**在该仓库中。没有设备包也能启动聊天与开发工作台。不要下载来历不明的替代包。
- MISHU 保持禁用。额外 OAuth 扩展、外部备份服务和模型凭据均不随仓库分发。示例域名与测试身份不可用于实际登录。
- 本仓库独立初始化，不携带原开发仓库的历史、账号配置、部署记录或运行数据。保留上游组件许可证及必要出处。**项目根目录未授予统一的开源许可证**，请在使用和再分发之前确认授权范围。

---

## 🐾 Discover / 项目关键词

AI coding agent · multi-agent · multi-engine · agent adapters · pluggable AI agents · bring your own agent · agent orchestration · multi-user workspace · team collaboration · collaborative software development · self-hosted AI · browser IDE · remote development · agentic engineering · AI-assisted software engineering · Vibe Coding · game development · indie game studio · software development · DevTools · Pi Coding Agent · Codex · GitHub · Gitea · LSP · remote testing · computer use (optional Desktop Runner)

AI 编程 · 多人协作 · 多 Agent 接入 · 多引擎 · Agent 适配器 · 游戏开发 · 软件研发 · 独立游戏工作室 · 中小企业 · 私有部署 · 远程开发 · 自动化测试 · 长程任务 · 代码审查与差异查看 · Agent 工作台

If PI Coffee fits your team, consider starring the repository. Feedback and deployment experiences are welcome in [Issues](https://github.com/awangs1986/pi-coffee-v2/issues).

如果 PI Coffee 符合你团队的需求，欢迎给猫咖点一颗 Star，或者在 [Issues](https://github.com/awangs1986/pi-coffee-v2/issues) 分享使用体验与反馈。
