<div align="center">

<img src="https://raw.githubusercontent.com/awangs1986/catskills/main/docs/engineering/poster/cats/cat_teacher.png" alt="PI Coffee's ginger-and-white cat" width="210">

# ☕ PI Coffee V2

### Your whole team. One AI development workspace.

**Run Pi and Codex on your own server. Build software and games together, from a modern browser.**

一间属于小团队的 AI 猫咖。部署一次，团队成员各自登录，选择适合任务的 Agent。

**🔑 支持单个账号，多人安全分享使用 — 绝对不采用任何反代技术**<br>
**Share one account safely across your whole team — absolutely no reverse-proxy technology**

<a name="languages"></a>

**[English](#english) · [简体中文](#简体中文) · [Français](#francais) · [日本語](#nihongo) · [한국어](#hangugeo) · [Español](#espanol)**

<sub>Language sections on this page · 首页内切换 · Lire dans la même page · このページ内の言語案内 · 이 페이지에서 언어 선택 · Idiomas en esta misma página</sub>

[Quick Start](#quick-start) · [Web language packs / 界面语言包](docs/web-language-packs.md) · [Team Deployment](docs/deployment.md) · [Coffee Cats](#meet-the-coffee-cats)

![Version](https://img.shields.io/badge/snapshot-v2.1.3-795548?style=flat-square)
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

Pi Coding Agent and OpenAI Codex are integrated in v2.1.3. Work with their native sessions through a common interface, switch engines with context handoff and bring your own authorized model configuration.

### Leave a task running. Come back to it later.

The Host manages development tasks, queues and native session bindings. Closing your browser does not actively stop the job. Return to the workspace and synchronize its state while the Host remains available.

### From idea to code review

Use Chat for questions and Work for repository-bound development. Inspect files, changes and branch diffs, then coordinate delivery through your existing GitHub or Gitea review process.

### Let your test machines do the testing

Run authorized commands and file operations on connected machines. An optional, separately distributed Windows Desktop Runner supports GUI-dependent workflows. Build and test on the machines that suit your project.

### Work in your own language

The Web interface supports Chinese (Simplified), English, French, Japanese, Korean and Spanish through editable XML language packs. Import your own pack and switch without changing Host or Agent settings. See [Web language packs](docs/web-language-packs.md).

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

| Agent | Public v2.1.3 availability |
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

## Before upgrading to 2.1.3

The Web UI and CLI share a [release job](docs/deployment/release-pipeline.md). Use the original operation ID to check an interrupted job. Set `PI_COFFEE_BACKUP_ADMIN` to the authorized login on the Host and trusted backup clients. This role also controls [single-task Host testing](docs/adr/0026-remote-access.md). Optional plugins require separate installation and activation.

Web 与 CLI 共用[发布作业](docs/deployment/release-pipeline.md)。中断后按原操作号查询进度。Host 和受信备份客户端需通过 `PI_COFFEE_BACKUP_ADMIN` 指定同一个管理员登录名，该角色也可授权[单次 Host 测试](docs/adr/0026-remote-access.md)。可选插件需单独安装和启用。

A saved dedicated Windows test machine allows Work to run tests, interact with its desktop and clean test data when the corresponding tools are available. The previous desktop checkbox no longer applies. Remove the configuration to withdraw access. Personal assistance via `/sshme` remains separate.

升级前请核对已保存的专用测试机。保存配置即允许 Work 使用已接入的工具执行测试、操作桌面及清理测试数据。旧的桌面勾选不再生效。清除配置可停止使用。个人协助 `/sshme` 独立管理。

## Quick Start

Current source snapshot: **2.1.3**. Start with a private single-user Linux development machine or VM.

Requirements: non-root Linux account, Node.js 22.x (at least 22.19) with matching development headers, npm 10, Git, Python 3 and a C compiler. Install and authenticate a compatible Codex CLI separately if you plan to use Codex. Configure your own model provider or API credentials.

```bash
git clone https://github.com/awangs1986/pi-coffee-v2.git
cd pi-coffee-v2
git rev-parse HEAD
test "$(cat VERSION)" = "2.1.3"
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

- Version 2.1.3 is a source snapshot for Linux Hosts and modern browsers, with Pi and Codex enabled. Bring your own authorized model accounts; credentials and subscriptions are not included.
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
- **同一套 Web 工作台，六种语言。** 内置简体中文、英语、法语、日语、韩语和西班牙语 XML 语言包，支持导入自定义 XML，语言选择在浏览器保存，不影响 Host 或 Agent。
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
| Claude Code、Cursor、Grok Build、Antigravity | 源码已有引擎身份定义，但 v2.1.3 尚未启用；需要补充适配器、打包和验收。 |

### 如何部署？

[快速启动（命令）](#quick-start) · [小团队部署及认证](docs/deployment.md) · [架构与源码导览](docs/architecture.md) · [使用与排障](docs/operations.md) · [配置样例](deploy/examples/) · [个人备份与恢复](docs/deployment/personal-backup.md)

先使用独占 Linux 账号和回环地址体验。团队部署请配置独立 Web / Host 进程、HTTPS、Gitea OAuth 和允许名单。

> [!IMPORTANT]
> 共享 Linux Host 提供应用层用户作用域，并非操作系统级安全隔离。互不信任的用户应使用独立系统账号或虚拟机、独立 Host 令牌与原生配置目录。快速启动模式没有 Web 登录保护，不可直接暴露公网。模型、仓库及远程设备分别授权，不包含任何模型订阅。Host 重启可能中断任务，Web 重启可能要求重新登录。

### 当前版本与发布边界

- 本仓库提供 **2.1.3** 源码快照，主要支持 Linux 服务端和现代浏览器，当前启用 Pi、Codex 两种引擎。模型账号或 API 凭据由使用者自行准备。
- 根目录包含 Pi 扩展 npm workspaces，无需另外检出作者的代码仓库。R14.2 和 R16 的 Host 包通过 HTTPS 固定到本仓库的不可变提交，锁文件记录完整性摘要。首次安装需要访问 npm 公共源和 GitHub Raw。
- Host 支持 R14.2 和可选的 R16 接入。详见[测试机选择](docs/adr/0025-test-targets.md)、[远程访问](docs/adr/0026-remote-access.md)和 [SSHME](docs/spec/sshme.md)。R16 需要独立交付的配套 Windows 设备包。Windows 设备包 `coffee-094.zip` 由设备端项目单独交付，**未包含**在该仓库中。没有设备包也能启动聊天与开发工作台。不要下载来历不明的替代包。
- MISHU 保持禁用。额外 OAuth 扩展、外部备份服务和模型凭据均不随仓库分发。示例域名与测试身份不可用于实际登录。
- 本仓库独立初始化，不携带原开发仓库的历史、账号配置、部署记录或运行数据。保留上游组件许可证及必要出处。**项目根目录未授予统一的开源许可证**，请在使用和再分发之前确认授权范围。


---

<a name="francais"></a>

## 🇫🇷 Français — PI Coffee V2

**Un serveur, un espace de développement Web, toute votre équipe et plusieurs agents IA.**

PI Coffee V2 est une plateforme de développement assisté par l’IA, auto-hébergée sous Linux, destinée aux petites équipes logicielles, aux studios de jeux indépendants et aux entreprises. Les membres accèdent à leurs espaces de travail autorisés depuis un navigateur, sans installer le client de chaque agent sur chaque ordinateur.

### Ce que vous pouvez faire

- **Choisir le bon agent.** Pi Coding Agent et OpenAI Codex sont intégrés au snapshot public 2.0.9. Les sessions natives restent distinctes ; un transfert de contexte permet de changer de moteur.
- **Reprendre le travail plus tard.** Le Host gère les tâches, les files d’exécution et les sessions. Fermer le navigateur n’arrête pas activement une tâche tant que le Host fonctionne.
- **Passer de l’idée à la revue de code.** Chat sert aux échanges ; Work est lié à un dépôt. Consultez les fichiers, les modifications et les diffs, puis utilisez votre processus GitHub ou Gitea.
- **Tester sur les machines adaptées.** Les commandes et transferts distants sont soumis aux autorisations. L’interface graphique Windows nécessite le Desktop Runner indépendant et compatible.
- **Partager un compte Linux entre les membres d’une équipe de confiance.** Chaque personne se connecte avec sa propre identité Gitea et travaille dans un périmètre utilisateur isolé (`PI_COFFEE_SHARED_HOST=1`). Le partage des agents ne repose pas sur un proxy inverse des comptes modèles.
- **Changer la langue de l’interface Web.** Le système de packs XML propose le chinois simplifié, l’anglais, le français, le japonais, le coréen et l’espagnol. Le choix est local au navigateur ; il ne modifie ni le Host ni les messages des agents. Des packs XML personnalisés peuvent être importés.

### Un studio de jeu au quotidien

Un programmeur de gameplay utilise Codex pour le combat ; un développeur d’outils utilise Pi pour un importateur de ressources ; la QA vérifie les builds sur une machine autorisée ; le responsable technique examine les modifications dans Git. PI Coffee rassemble ces activités sans remplacer votre moteur, votre CI ni la revue de code.

| Agent | Disponibilité dans le snapshot 2.0.9 |
| --- | --- |
| **Pi Coding Agent** | Intégré : sessions natives, fournisseurs configurables, Harness, LSP, transfert de contexte et GoalPlus. |
| **OpenAI Codex** | Adaptateur intégré ; installez et authentifiez séparément un CLI compatible app-server. |
| Claude Code, Cursor, Grok Build, Antigravity | Points d’extension uniquement ; adaptateurs, packaging et vérification restent nécessaires. |

### Installation et limites

Préparez un compte Linux non-root, Node.js 22.x (≥ 22.19) avec en-têtes de développement, npm 10, Git, Python 3 et un compilateur C. Utilisez les [commandes de démarrage communes](#quick-start), puis ouvrez l’adresse locale depuis votre navigateur. Pour un serveur distant, utilisez le tunnel SSH indiqué. Pour une équipe, suivez le [guide de déploiement et d’authentification](docs/deployment.md) ; utilisez des processus Web/Host séparés, HTTPS, Gitea OAuth et une liste d’accès.

> **Important :** le démarrage rapide ne protège pas la connexion Web et doit rester privé. L’isolation sur un Host partagé est applicative, pas un bac à sable du système d’exploitation. Pour des utilisateurs qui ne se font pas confiance, utilisez des comptes système ou des VM séparés, avec jetons et configurations distincts. Les accès au modèle, au dépôt et aux machines distantes sont autorisés séparément.

Le dépôt contient les sources des extensions Pi nécessaires. Le Desktop Provider est épinglé avec une empreinte d’intégrité ; le package Windows `coffee-094.zip` reste distribué séparément et n’est pas nécessaire pour démarrer Chat et Work. MISHU reste désactivé ; aucun compte, abonnement, secret ni donnée d’exploitation n’est fourni. Vérifiez les licences applicables avant utilisation ou redistribution : il n’existe pas de licence open source unifiée à la racine.

[Architecture](docs/architecture.md) · [Packs de langue XML](docs/web-language-packs.md) · [Exploitation et dépannage](docs/operations.md) · [Issues GitHub](https://github.com/awangs1986/pi-coffee-v2/issues) · [↑ Langues](#languages)

---

<a name="nihongo"></a>

## 🇯🇵 日本語 — PI Coffee V2

**1台のサーバー、1つのWebワークスペース、チーム全員と複数のAIエージェント。**

PI Coffee V2 は、ソフトウェア企業、インディーゲームスタジオ、小規模な開発チーム向けのセルフホスト型AI開発プラットフォームです。Linuxサーバーに配置し、各メンバーはブラウザから権限のある作業領域にアクセスできます。各PCにすべてのエージェントCLIを導入する必要はありません。

### できること

- **作業に合ったエージェントを選択。** 公開スナップショット2.0.9では Pi Coding Agent と OpenAI Codex を利用できます。ネイティブセッションは個別に管理し、コンテキストの引き継ぎによりエンジンを切り替えます。
- **ブラウザを閉じても後で再開。** Hostがタスク、実行キュー、セッションを管理します。Hostが稼働している限り、ブラウザを閉じてもタスクを積極的に停止しません。
- **アイデアからコードレビューまで。** Chatは質問や相談、Workはリポジトリに紐づく開発に使用します。ファイル、変更内容、差分を確認し、既存のGitHub/Giteaの手順でレビューできます。
- **適切なマシンでビルド・テスト。** 許可されたリモートマシン上でコマンド実行とファイル操作が可能です。WindowsのGUI操作には、別途配布される互換Desktop Runnerが必要です。
- **信頼できるチームで1つのLinuxアカウントを共有。** 各メンバーは自身のGitea IDでログインし、独立したユーザースコープで作業します（`PI_COFFEE_SHARED_HOST=1`）。モデルアカウントの共有にリバースプロキシ方式を採用しません。
- **Web UIの多言語化。** XML言語パックで簡体中文・英語・フランス語・日本語・韓国語・スペイン語に切り替えられます。独自のXMLパックもインポート可能です。言語設定はブラウザ内に保存され、Hostやエージェントのメッセージは変更しません。

### 小規模ゲームスタジオでの活用例

ゲームプログラマーはCodexで戦闘システムを開発し、ツール担当者はPiでアセットインポーターを実装します。QAは許可されたテスト機でビルドを確認し、技術責任者はGitで変更をレビューします。PI Coffeeは既存のゲームエンジン、CI、レビュー手順を置き換えるものではありません。

| エージェント | 公開スナップショット 2.0.9 |
| --- | --- |
| **Pi Coding Agent** | 統合済み。ネイティブセッション、プロバイダー設定、Harness、LSP、コンテキスト引き継ぎ、GoalPlus。 |
| **OpenAI Codex** | アダプター統合済み。app-server対応のCLIを別途導入し、認証してください。 |
| Claude Code、Cursor、Grok Build、Antigravity | 拡張経路のみ。アダプター、パッケージ化、検証が必要で、公開版では未有効化。 |

### インストールと注意事項

非rootのLinuxアカウント、Node.js 22.x（22.19以上）と開発ヘッダー、npm 10、Git、Python 3、Cコンパイラーを用意してください。[共通クイックスタート](#quick-start)のコマンドで起動し、ローカルアドレスをブラウザで開きます。リモート接続は記載のSSHポート転送を利用します。チーム運用では[導入・認証ガイド](docs/deployment.md)に従い、独立したWeb/Hostプロセス、HTTPS、Gitea OAuth、許可リストを設定してください。

> **重要：** クイックスタートにはWebログイン保護がないため、公開ネットワークに直接公開しないでください。共有Hostの分離はアプリケーションレベルであり、OSのサンドボックスではありません。相互に信頼しないユーザーには別々のシステムアカウントまたはVMと、独立したトークン・設定を使用してください。モデル、リポジトリ、リモートデバイスの権限は個別に管理されます。

Piの必要な拡張ソースは同梱されています。Desktop Providerは完全性ダイジェスト付きで固定され、Windowsデバイス用`coffee-094.zip`は別配布です。パッケージなしでもChat/Workは起動できます。MISHUは無効のままで、モデルアカウントやサブスクリプション、秘密情報、稼働データは付属しません。ルートに統一されたオープンソースライセンスはないため、利用・再配布前に該当する許諾条件をご確認ください。

[アーキテクチャ](docs/architecture.md) · [XML言語パック](docs/web-language-packs.md) · [運用・トラブルシューティング](docs/operations.md) · [Issues](https://github.com/awangs1986/pi-coffee-v2/issues) · [↑ 言語選択](#languages)

---

<a name="hangugeo"></a>

## 🇰🇷 한국어 — PI Coffee V2

**하나의 서버, 하나의 웹 개발 작업 공간, 팀 전체와 여러 AI 에이전트.**

PI Coffee V2는 소프트웨어 기업, 인디 게임 스튜디오, 소규모 개발팀을 위한 자체 호스팅 AI 개발 플랫폼입니다. Linux 서버에 배포하면 팀원은 각자의 권한이 적용된 작업 공간에 웹 브라우저로 접속할 수 있습니다. 모든 PC에 각 에이전트 CLI를 설치할 필요가 없습니다.

### 주요 기능

- **업무에 적합한 에이전트를 선택합니다.** 공개 스냅샷 2.0.9는 Pi Coding Agent와 OpenAI Codex를 통합합니다. 각 엔진의 네이티브 세션은 별도로 유지하고 컨텍스트 인계로 엔진을 전환합니다.
- **브라우저를 닫고 나중에 이어서 작업합니다.** Host가 작업, 실행 큐, 세션을 관리하며 Host가 실행되는 동안 브라우저를 닫아도 작업을 능동적으로 중단하지 않습니다.
- **아이디어에서 코드 리뷰까지.** Chat은 질의응답에, Work는 리포지토리에 연결된 개발에 사용합니다. 파일, 변경 사항, 브랜치 차이를 확인하고 기존 GitHub 또는 Gitea 검토 절차를 유지합니다.
- **적절한 장비에서 빌드와 테스트를 수행합니다.** 승인된 원격 명령 및 파일 작업을 지원합니다. Windows GUI 작업에는 별도로 배포되는 호환 Desktop Runner가 필요합니다.
- **신뢰할 수 있는 팀이 하나의 Linux 계정을 공유합니다.** 구성원마다 자신의 Gitea ID로 로그인하고 격리된 사용자 범위에서 작업합니다(`PI_COFFEE_SHARED_HOST=1`). 모델 계정 공유에 역방향 프록시 방식을 사용하지 않습니다.
- **웹 인터페이스 언어를 변경합니다.** 중국어(간체), 영어, 프랑스어, 일본어, 한국어, 스페인어 XML 언어 팩을 지원하며 사용자 정의 XML도 가져올 수 있습니다. 선택은 브라우저에만 저장되며 Host와 에이전트의 메시지는 변경되지 않습니다.

### 소규모 게임 스튜디오 활용 예

게임 프로그래머는 Codex로 전투 시스템을 개발하고, 도구 개발자는 Pi로 에셋 임포터를 작성합니다. QA는 승인된 테스트 장비에서 빌드를 검증하고, 기술 책임자는 Git의 변경 내용을 검토합니다. PI Coffee는 게임 엔진, CI, 기존 코드 리뷰 프로세스를 대체하지 않습니다.

| 에이전트 | 공개 스냅샷 2.0.9 지원 범위 |
| --- | --- |
| **Pi Coding Agent** | 통합됨. 네이티브 세션, 공급자 설정, Harness, LSP, 컨텍스트 인계 및 GoalPlus. |
| **OpenAI Codex** | 어댑터 통합됨. app-server 호환 CLI를 별도로 설치하고 인증합니다. |
| Claude Code, Cursor, Grok Build, Antigravity | 확장 경로만 제공. 어댑터, 패키징, 검증이 필요하며 공개 스냅샷에서는 사용 불가. |

### 설치 및 주의 사항

root가 아닌 Linux 계정, 개발 헤더가 포함된 Node.js 22.x(22.19 이상), npm 10, Git, Python 3, C 컴파일러를 준비합니다. [공통 빠른 시작](#quick-start)의 명령으로 실행하고 브라우저에서 로컬 주소를 엽니다. 원격 서버에는 안내된 SSH 포트 포워딩을 사용합니다. 팀 운영에서는 [배포 및 인증 가이드](docs/deployment.md)에 따라 독립 Web/Host 프로세스, HTTPS, Gitea OAuth, 허용 목록을 구성합니다.

> **중요:** 빠른 시작은 웹 로그인 보호가 없으므로 인터넷에 직접 노출하지 마십시오. 공유 Host는 애플리케이션 수준의 격리이며 운영체제 샌드박스는 아닙니다. 상호 신뢰하지 않는 사용자에는 별도 시스템 계정 또는 VM, 독립 토큰 및 설정을 사용하십시오. 모델, 리포지토리, 원격 기기 권한은 서로 독립적입니다.

Pi 확장에 필요한 소스가 포함되어 있습니다. Desktop Provider 의존성은 무결성 해시와 함께 고정되어 있으며 Windows 장비 패키지 `coffee-094.zip`은 별도 배포됩니다. 이 패키지 없이도 Chat과 Work를 시작할 수 있습니다. MISHU는 비활성 상태로 유지되며 모델 계정, 구독, 비밀 정보 및 운영 데이터는 포함되지 않습니다. 프로젝트 루트에는 통합 오픈소스 라이선스가 없으므로 사용 및 재배포 전에 적용되는 라이선스를 확인하십시오.

[아키텍처](docs/architecture.md) · [XML 언어 팩](docs/web-language-packs.md) · [운영 및 문제 해결](docs/operations.md) · [Issues](https://github.com/awangs1986/pi-coffee-v2/issues) · [↑ 언어 선택](#languages)

---

<a name="espanol"></a>

## 🇪🇸 Español — PI Coffee V2

**Un servidor, un espacio de desarrollo Web, todo tu equipo y varios agentes de IA.**

PI Coffee V2 es una plataforma de programación asistida por IA, autoalojada en Linux, para empresas de software, estudios de videojuegos independientes y pequeños equipos de ingeniería. Cada integrante accede desde el navegador a los espacios de trabajo autorizados, sin instalar los clientes de todos los agentes en cada equipo.

### Qué puedes hacer

- **Elige el agente adecuado.** Pi Coding Agent y OpenAI Codex están integrados en la versión de código público 2.0.9. Las sesiones nativas se mantienen independientes; puedes cambiar de motor mediante la transferencia de contexto.
- **Cierra el navegador y retoma después.** El Host gestiona las tareas, las colas de ejecución y las sesiones. Mientras el Host siga activo, cerrar el navegador no detiene activamente el trabajo.
- **De una idea a la revisión de código.** Chat sirve para consultas y Work para desarrollar en un repositorio. Revisa archivos, cambios y diferencias de ramas; usa tus procesos de GitHub o Gitea.
- **Prueba en el equipo adecuado.** Ejecuta comandos y operaciones de archivos en máquinas remotas autorizadas. Las tareas con interfaz gráfica de Windows requieren el Desktop Runner compatible, distribuido por separado.
- **Comparte una cuenta Linux con un equipo de confianza.** Cada persona inicia sesión con su identidad de Gitea y trabaja en un ámbito de usuario aislado (`PI_COFFEE_SHARED_HOST=1`). El uso compartido de cuentas de modelos no emplea tecnología de proxy inverso.
- **Cambia el idioma de la interfaz Web.** El sistema XML ofrece chino simplificado, inglés, francés, japonés, coreano y español, además de permitir importar paquetes personalizados. La preferencia se guarda en el navegador y no modifica el Host ni los mensajes del agente.

### Un día en un pequeño estudio de videojuegos

El programador de jugabilidad desarrolla el combate con Codex; el desarrollador de herramientas utiliza Pi para crear un importador de recursos; QA verifica las compilaciones en una máquina autorizada y la persona responsable de tecnología revisa los cambios mediante Git. PI Coffee no sustituye vuestro motor de juego, CI ni proceso de revisión.

| Agente | Disponibilidad en el snapshot público 2.0.9 |
| --- | --- |
| **Pi Coding Agent** | Integrado: sesiones nativas, proveedores configurables, Harness, LSP, transferencia de contexto y GoalPlus. |
| **OpenAI Codex** | Adaptador integrado; instala y autentica por separado un CLI compatible con app-server. |
| Claude Code, Cursor, Grok Build, Antigravity | Vías de extensión; hacen falta adaptadores, empaquetado y verificación. No están habilitados en la versión pública. |

### Instalación y límites

Necesitas una cuenta Linux sin privilegios de root, Node.js 22.x (22.19 o posterior) con cabeceras de desarrollo, npm 10, Git, Python 3 y un compilador C. Usa los [comandos de inicio rápido comunes](#quick-start), abre la dirección local en tu navegador y, para un servidor remoto, emplea el túnel SSH indicado. Para un equipo, sigue la [guía de despliegue y autenticación](docs/deployment.md): procesos Web/Host separados, HTTPS, Gitea OAuth y lista de acceso.

> **Importante:** el inicio rápido no protege el acceso Web y debe permanecer en un entorno privado. El Host compartido aísla usuarios a nivel de aplicación, no del sistema operativo. Si no existe confianza mutua, utiliza cuentas de sistema o máquinas virtuales independientes, con tokens y configuraciones distintos. Los permisos de modelos, repositorios y dispositivos remotos son independientes.

El repositorio incluye las fuentes necesarias para las extensiones de Pi. Desktop Provider está fijado con un resumen de integridad; el paquete de Windows `coffee-094.zip` se distribuye por separado y no es necesario para iniciar Chat y Work. MISHU permanece desactivado y no se incluyen cuentas, suscripciones, credenciales ni datos de ejecución. No hay una licencia de código abierto unificada en la raíz: revisa los permisos aplicables antes de usar o redistribuir.

[Arquitectura](docs/architecture.md) · [Paquetes de idioma XML](docs/web-language-packs.md) · [Operación y resolución de problemas](docs/operations.md) · [Issues de GitHub](https://github.com/awangs1986/pi-coffee-v2/issues) · [↑ Idiomas](#languages)


---

## 🐾 Discover / 项目关键词

AI coding agent · multi-agent · multi-engine · agent adapters · pluggable AI agents · bring your own agent · agent orchestration · multi-user workspace · team collaboration · collaborative software development · self-hosted AI · browser IDE · remote development · agentic engineering · AI-assisted software engineering · Vibe Coding · game development · indie game studio · software development · DevTools · Pi Coding Agent · Codex · GitHub · Gitea · LSP · remote testing · computer use (optional Desktop Runner)

AI 编程 · 多人协作 · 多 Agent 接入 · 多引擎 · Agent 适配器 · 游戏开发 · 软件研发 · 独立游戏工作室 · 中小企业 · 私有部署 · 远程开发 · 自动化测试 · 长程任务 · 代码审查与差异查看 · Agent 工作台

If PI Coffee fits your team, consider starring the repository. Feedback and deployment experiences are welcome in [Issues](https://github.com/awangs1986/pi-coffee-v2/issues).

如果 PI Coffee 符合你团队的需求，欢迎给猫咖点一颗 Star，或者在 [Issues](https://github.com/awangs1986/pi-coffee-v2/issues) 分享使用体验与反馈。
