# 从源码部署 PI Coffee V2

[首页](../README.md) · [架构](architecture.md) · [排障与升级](operations.md)

## 选择拓扑

| 使用者 | 建议方案 | 入口 |
|---|---|---|
| 一个人试用 | 独占账号、仅回环、SSH 本地端口转发 | 首页快速启动 |
| 小团队 | 同机分离 Host 与 Web，HTTPS 反代，Gitea OAuth 允许名单 | 本页第 1 至 6 节 |
| 不同信任域 | 每个用户一个隔离 Host，Web 根据 Gitea 用户 ID 路由 | 第 7 节 |

参考环境为 Linux x86-64、Node 22.23.2、npm 10。Windows 指桌面助手的目标平台。完整服务端还使用 Linux 系统接口和命令，勿将 Windows 上的 TypeScript 构建成功视为完整部署验证。

## 1. 准备一台干净的服务器

让专用的普通 Linux 用户负责安装依赖和运行进程。下面用 `coffee` 作示例。管理员预先为它准备可写的 `/srv/pi-coffee`，只授予所需目录。不要让工作台以 root 身份运行。使用自己的虚拟机或容器作为外层隔离，不把不可信代码与个人账号、密钥或生产数据库放在同一权限域。

Debian / Ubuntu 可以由管理员安装基础工具。

```bash
sudo apt-get update
sudo apt-get install git ca-certificates curl build-essential python3 openssl coreutils
```

另装 Node.js 22.x（至少 22.19）和 npm 10。推荐使用带配套开发头文件的 Node 发行包。构建原生组件会从运行时二进制的上两级目录查找头文件。以服务账号确认以下命令都能执行。

```bash
node --version
npm --version
git --version
python3 --version
cc --version
id -u
node -e "const p=require('node:path');require('node:fs').accessSync(p.resolve(p.dirname(process.execPath),'../include/node/node_api.h'))"
```

## 2. 获取远端代码并构建

以下以**首次部署**为例，假定 `current` 和目标发布目录还不存在。先切到服务账号。应用目录、可写数据和私密配置分别存放。

```bash
umask 077
cd /srv/pi-coffee
mkdir -p releases state/work state/sessions
git clone --branch main --depth 1 https://github.com/awangs1986/pi-coffee-v2.git releases/2.1.1
cd releases/2.1.1
test "$(cat VERSION)" = "2.1.1"
git rev-parse HEAD
npm ci
npm run build
node scripts/probe-v2-startup.mjs
node scripts/probe-v2-plugins.mjs
```

两个探针只在隔离的构建环境运行。先确认使用的账号没有生产数据。启动探针采用临时主目录与模拟引擎，不能证明实际模型已登录。生产机器复用在同系统、同架构、同 Node 版本下验证过的制品。

- `npm ci` 会从 npm 公共源和 GitHub Raw 取包。Provider 0.13.2 的下载地址锁定到本仓库的公开提交 `31b81f1ea358f942921bb2a2900168a22bc8fb22`。R16 Provider 0.16.0-rc.1 固定到同仓库的公开提交 `4ba46a998586b34c2704e3e05d344789871dd529`。构建脚本还会核对随仓库分发的归档、安装目录和文件清单。禁止为解决下载问题而关闭摘要校验或执行任意替代代码。
- 根锁文件管理四个 Pi 工作区。保留整个构建目录以及工作区链接、`node_modules`、`plugin` 和 `dist`。只复制 `dist` 会丢失运行时依赖。
- 首次安装完成后，在 `/srv/pi-coffee` 执行 `ln -s releases/2.1.1 current`。升级时使用新目录，避免覆盖在线目录。
- 从源码构建会生成网页版本清单。独立服务版本标记还依赖正式打包产生的角色清单。开发目录出现未标记时以检出提交和构建结果为准，不要手写一份生产验收记录。

## 3. 配置模型账号

先用运行服务的同一个系统账号配置模型。在 shell 里可用但服务中不可用，优先检查 HOME、PATH、引擎配置目录和工作区权限。项目不会自动复用你的浏览器登录。

### Pi

根依赖已包含 Pi 运行库。需要交互登录时，使用版本匹配的 Pi CLI 配置提供商，或按提供商要求设置自己的认证环境。默认用户目录通常为 `~/.pi/agent`。若指定 `PI_COFFEE_AGENT_DIR`，确保登录和 Host 使用同一目录。按已登录账号的实际能力填写 `PI_COFFEE_PROVIDER`、`PI_COFFEE_MODEL`。不要照抄其他用户的模型名称或额度配置。

### Codex

另行安装带 app-server 的 Codex CLI。运行 `command -v codex`、`codex --version` 和 `codex login status`。需要时用自己的账号执行 `codex login`。将实际可执行文件的绝对路径写入 Host 配置的 `PI_COFFEE_CODEX_COMMAND`。使用独立配置时，登录时的 `CODEX_HOME` 要与 Host 的 `PI_COFFEE_CODEX_HOME` 指向同一位置。

明确设置 `PI_COFFEE_CODEX_SANDBOX=workspace-write` 和 `PI_COFFEE_CODEX_APPROVAL=on-request`。源码为兼容旧运行环境保留了更宽松的默认值，部署时请保留示例中的显式限制。这些选项仅约束对应的 Codex 客户端。试用时可先选一种引擎，使用 `PI_COFFEE_AGENT=pi` 与 `PI_COFFEE_DISABLED_AGENTS=codex`，或反过来。

## 4. 配置 Gitea 登录与 Host 授权

1. 准备可从浏览器访问的 HTTPS 域名与受信证书。在自己的 Gitea 注册 OAuth 应用，回调路径使用 `https://coffee.example.org/auth/callback`。按实际公网地址替换域名和端口。
2. 在代码根目录，以服务账号复制模板。已有配置先备份并按差异修改。

   ```bash
   umask 077
   mkdir -p "$HOME/.config/pi-coffee"
   cp -n deploy/examples/host.env.example "$HOME/.config/pi-coffee/host.env"
   cp -n deploy/examples/web.env.example "$HOME/.config/pi-coffee/web.env"
   chmod 600 "$HOME/.config/pi-coffee/"*.env
   ```

3. 用密码管理器生成两份不同的随机值，每份至少 32 个随机字节。也可在自己可信的终端中分别执行 `openssl rand -hex 32`。将其中一份作为 Host 与 Web 共用的 `PI_COFFEE_HOST_TOKEN`，另一份只用于 Web 的 `PI_COFFEE_COOKIE_SECRET`。不要提交真实配置。
4. 替换 Web 模板中的 Gitea 域名、应用 ID、应用密钥、外部地址和允许登录的账号。多个账号以逗号分隔。不要设置 `PI_COFFEE_ALLOW_UNAUTHENTICATED=1`。保留两端回环监听。
5. `PI_COFFEE_REQUIRE_USER=1` 要求 Web 传递已认证的用户。模板默认设置该值。它与首页无登录的单机体验模式属于两种不同配置，不能混用。
6. 如果需要访问私有代码，单独授权仓库账号。Web OAuth 登录只解决身份。Host 侧 Gitea 配置可使用 `PI_COFFEE_GITEA_URL`、`PI_COFFEE_GITEA_OWNER` 和 `PI_COFFEE_GITEA_TOKEN`，按所需仓库限定权限。多账号场景使用分账号授权，避免共享单个高权限令牌。

## 5. 启动和反向代理

在已配置 `/srv/pi-coffee/current` 的服务账号下执行。示例用 systemd 用户服务。若 Node 安装在版本管理器目录，先将模板的 `/usr/bin/env node` 改为该版本的绝对路径，并确保工具子进程也能从服务 PATH 找到 Git 和 Node。示例环境文件使用绝对路径，不依赖 shell 变量展开。

```bash
cd /srv/pi-coffee/current
mkdir -p "$HOME/.config/systemd/user"
cp -n deploy/examples/pi-coffee@.service "$HOME/.config/systemd/user/"
systemctl --user daemon-reload
systemctl --user enable --now pi-coffee@host.service
curl -fsS http://127.0.0.1:8788/healthz
systemctl --user enable --now pi-coffee@web.service
curl -fsS http://127.0.0.1:3000/healthz
```

启动期间可能需稍候再查健康。需要退出 SSH 后持续运行或随开机启动时，让管理员按系统策略为服务账号配置用户服务常驻。也可用其他进程管理器，工作目录和两条命令分别为源码根目录、`node dist/src/main.js host` 和 `node dist/src/main.js web`。

参考 [Nginx 示例](../deploy/examples/nginx.conf.example)，替换域名与证书。先用 `nginx -t` 检查，再由管理员加载。只对外提供 HTTPS 入口，向回环 Web 转发请求并保留 WebSocket 升级头。Host、Relay、文件传输和设备控制端口不要直接发布到公网。

## 6. 首次验收

- 两个健康接口都应返回 `ok: true`，且角色分别是 host 与 web。匿名打开首页应跳转到登录页。若跳过登录，先下线外部入口检查认证配置。
- 用允许名单内的账号登录，确认能看到自己的工作区。再验证未获授权的账号不能读取该工作区。
- 新建 Chat，使用已登录的引擎问一个无敏感信息的问题。再用临时仓库创建 Work，编辑一个文件，确认能查看差异和重新打开对话。
- 刷新时检查开发者工具的 `/ws` 连接恢复。需要传输、备份、远程设备时分别验收。未经相应验证，不应把单纯的健康响应视为整套部署成功。

## 7. 可选的多 Host 路由

使用 `PI_COFFEE_ROUTES_FILE` 选择按 Gitea 数字用户 ID 路由的身份模式。该模式使用路由表决定允许访问的账户，替代普通允许名单。保留 Gitea URL、应用凭据及外部 URL。文件只允许网关账号读取。以下为结构示意，示例令牌必须替换。

```json
{
  "101": {"hostUrl": "wss://worker-a.example.org/host", "hostToken": "REPLACE_A"},
  "102": {"hostUrl": "wss://worker-b.example.org/host", "hostToken": "REPLACE_B"}
}
```

每个独立 Host 对应唯一地址和令牌。若 Host 要求显式用户，给每条路由设置与实际作用域匹配的 `user`。跨主机链路需使用受信的 TLS 或受保护隧道。只有明确接受共享进程和模型账号边界时才设置 `PI_COFFEE_SHARED_HOST=1`，并使用系统生成的用户作用域。
