# 日常使用、验收与升级

[首页](../README.md) · [架构](architecture.md) · [部署步骤](deployment.md)

## 先跑通一条最小链路

1. 启动后确认 Host 与 Web 的健康状态。浏览器进入工作台，选择 Pi 或 Codex。若引擎不可用，在运行 Host 的系统用户下检查 CLI、登录、模型权限和配置目录。
2. 新建 Chat，用一个简单问题验证模型有回复。关闭标签页再打开，确认会话和标题还在。
3. 为自己的代码仓库授权。打开一个不含机密的临时项目，新建 Work，要求 Agent 只修改一个可回退的小文件。查看实际工作目录、差异和原始文件。再问一句不修改文件的问题，验证「最近一次改动」仍能展示上一笔有效变更。
4. 只有明确授权后再推送修改或发布。工作区内的修改不会自动变成远程仓库的提交。浏览器上传、仓库写入、桌面输入和模型使用分别依赖各自的权限。

## 常用配置

| 配置 | 含义 |
|---|---|
| `PI_COFFEE_WORKDIR` | Host 工作台状态和项目数据的根目录。必须可写且稳定，不能放在下一次要被替换的发布目录内 |
| `PI_COFFEE_SESSION_DIR` | 运行会话与 Runner 状态。与项目目录、原生模型登录一起纳入受控备份 |
| `PI_COFFEE_AGENT_DIR`、`PI_COFFEE_CODEX_HOME` | Pi 与 Codex 的原生目录。配置之后不要假定仍使用命令行的默认账号 |
| `PI_COFFEE_DEFAULT_USER` | 独占本地环境用于指定默认用户作用域。不要用它替代身份认证 |
| `PI_COFFEE_CODEX_COMMAND` | Codex 可执行文件路径。需能在服务账号下启动 app-server |
| `PI_COFFEE_DISABLED_AGENTS` | 启动时排除不使用的引擎，例如 `codex` |
| `PI_COFFEE_GOALPLUS` | 配置为 `off` 可停用 Pi 的目标扩展 |
| `PI_COFFEE_BACKUP_ADMIN` | 显式指定获授权的备份管理员登录名。公开版不预置个人管理员。该身份也能发起单任务 Host 隔离测试。请在 Host 与受信运维客户端统一配置小写登录名 |
| `PI_COFFEE_TRANSFER_BIND` | 示例默认关闭。启用时显式选择受保护地址。端口由 `PI_COFFEE_TRANSFER_PORT` 指定，缺省 53317 |
| `PI_COFFEE_UPSTREAM_URL` | 可选 Relay 的上游地址。公开版不预置可用的私人上游，使用前显式配置 |

## 可选能力

### 文件传输

Host 实现 LocalSend v2 文件传输。首次部署可先关闭。需要上传下载时检查浏览器可达性、反向代理上传上限、传输地址和 HTTPS 混合内容限制。使用同机代理时优先验证回环绑定，直连设备要单独配置 TLS、地址和网络访问策略。Web 的 TLS 变量为 `PI_COFFEE_WEB_TLS_CERT`、`PI_COFFEE_WEB_TLS_KEY`，传输侧对应 `PI_COFFEE_TRANSFER_TLS_CERT`、`PI_COFFEE_TRANSFER_TLS_KEY`。使用 `all` 模式在应用内启用 TLS 时应同时配置两组。

### 测试机与 Windows 桌面

在「配置测试服务器」中仅填写专用测试机。保存后，Work 可以在这台机器上执行测试、操作桌面和清理测试数据。升级后旧的桌面确认开关不再生效。若要停止使用，请清除测试机配置。个人协助 `/sshme` 与专用测试机独立。命令和文件操作可以先独立验证。SSH 能登录并不保证 GUI 会话已解锁。手动指定测试机时核对机器身份，避免把请求发向上一台设备。

需要图形访问时，另行取得由设备端项目授权分发的匹配包。在 Host 私有目录放置原始 `coffee-094.zip`，保持压缩包原样。该文件应匹配下方的 SHA-256。

```text
9d999d8c72c02d8a35262553ac15664e9fcb36b4bdfee5dabe914c41a86e1d16
```

设置 `COFFEE_DESKTOP_ASSETS` 为该目录的绝对路径，设置 `PI_COFFEE_DESKTOP_SSH=on`，在维护窗口重启 Host 并核实设备和任务授权。检查左上角「Host 插件」是否显示 R14.2、Host 插件 0.13.2 和 Windows 助手包 0.9.4。未注册时检查安装包摘要、权限和 [Provider 清单](../src/host/desktop-artifacts.ts)。不要绕过校验。独立设备包没有随本快照公开。

操作断线后先观察，核对事件号、原始回执及文件状态。首次请求的结果仍未知时，避免重复点击、发送、保存或覆盖。报告查询不会启动真实桌面。

### Relay

仅在需要集中转发时启动。配置自己的 `PI_COFFEE_UPSTREAM_URL`、`PI_COFFEE_UPSTREAM_KEY` 和 `PI_COFFEE_RELAY_TOKENS`，使用 `npm run start:relay` 并限制监听范围。默认回环端口 8789。客户端需自行配置对应的服务地址与客户端令牌。Relay 不会替你登录 Codex。外部请求可能会发送项目上下文，请先确认提供商与数据范围。

## 故障定位

| 现象 | 优先检查 |
|---|---|
| npm 安装失败 | 检查公共 npm 源、GitHub Raw 可达性和锁文件完整性。不要把 HTTPS 校验关掉。检查是否丢失根目录下的插件工作区 |
| 编译缺少 node_api.h | Node 二进制与头文件必须来自同一安装前缀。重新检查构建用户的 PATH、C 编译器和 Node 版本 |
| Windows 上出现 spawn id ENOENT | 服务探测使用 Linux 的 id 命令。把 Host 部署到 Linux，Windows 可作为浏览器或受控桌面 |
| 反复登录或 OAuth 回调失败 | 比较浏览器的完整外部地址、Gitea 回调、HTTPS、允许名单、Cookie 配置和用户路由。网关重启可能使已有会话失效 |
| 首页可开，任务为空 | 依次核实 Web 指向的 Host、令牌、登录账号作用域、工作目录和会话目录挂载。先备份，避免直接初始化覆盖旧数据 |
| 对话断开或刷新后状态不一致 | 确认反代允许 WebSocket、超时合理、上游进程和任务仍在。用原请求号查状态，避免重复发送 |
| Native executable unavailable | 对照服务用户的 Node、CLI 绝对路径、执行权限、配置目录和服务环境。确认登录后再查模型授权 |
| 桌面工具未注册 | 核对 Host 加载的 Provider 版本、外置包、开关与授权。查询报告时使用当前账号的已打开 Work |
| 网关停止超时 | 查看 Web 的连接和关闭日志，复核进程组、端口与最终状态。在确认服务仍有进程时不要切换目录 |

查看示例服务的状态和近期日志。对外分享前先删除令牌、Cookie、个人目录和用户内容。

```bash
systemctl --user status pi-coffee@host.service pi-coffee@web.service
journalctl --user -u pi-coffee@web.service -u pi-coffee@host.service -n 60 --no-pager
```

## 升级和回退

1. 确认目标版本、源码提交、锁文件和扩展清单。在干净构建环境安装并编译，记录能复用的包和检查结果。阅读 [个人备份与独立恢复](deployment/personal-backup.md)，备份工作区、会话、配置与原生数据。敏感材料独立保管。
2. 将新版本放入独立发布目录，保留现用目录。确认所有工作已结束、输入队列为空、没有悬而未决的桌面写入，且可恢复到旧版本。先告知用户维护窗口。
3. 停止接收新请求，确认网关退出，再停止需要升级的后台服务。遇到超时先核对 PID、进程组和监听端口，未知状态不得继续。将 `current` 链接切到已核验目录。
4. 先启动 Host，再启动 Web。检查新版本、登录、现有任务列表、原生引擎与受影响的功能。失败时按相反顺序停服，切回旧目录和匹配的外部资源。不要直接用旧快照覆盖新增数据。
5. 浏览器版本、Web 网关和 Host 版本可能不同。按实际运行角色逐一核对。只换网页不能启用需要新 Host 的功能。

## 可选的受管部署

仅安装源码不会启用独立运维服务或在线切换。迁移前请阅读[运行手册](deployment/coffee-supervisor.md)、[首次接管与退出](deployment/supervisor-handover.md)及[组合发布](deployment/rolling-service.md)。[发布验收](deployment/release-ready.md)面向拥有独立测试环境与私有 Gitea 的维护者。公开快照不含站点收据或生产配置。
