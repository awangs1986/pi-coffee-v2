# 独立发布的远端构建与验收

适用于 ADR-0027 和 #29。使用受控安装路径下的发布程序。操作者在受保护的作业描述中指定已审查的完整提交及评审原件摘要，再以相同 SHA 批准运行。验收用远端独立、非 root 的 Linux 用户。接收端不导入候选程序，不安装依赖，不代签评审。准备成功只说明验收作业及交付结束，组合、READY、现场授权和真实运行身份另行核对。

## 站点准备

两边都必须能以各自的专用账号在同一绝对路径访问私有验收工作目录。仅共享该目录，生产源码、部署档案、账号和密钥留在操作端。构建依赖缓存与远端工作目录应在同一文件系统，可建立只读硬链接。验收机的工具、Node、缓存、外置包和权限按[隔离验收说明](../../scripts/acceptance/README.md)准备。双方使用同一 Node 二进制及兼容 GNU tar。限制写入者，保持时钟同步。运行中的命令需要 SSH 保持连接直到验收结束。

以下为描述文件中的数据字段。示例路径按站点替换，摘要必须来自可信渠道。

```json
{
  "archive": "/srv/release/archive",
  "inputs": "/srv/release/templates",
  "reviewFile": "/srv/release/approval/review.md",
  "reviewSha256": "<独立通过评审原件的 SHA-256>",
  "runner": {
    "host": "approved-ci",
    "machineIdSha256": "<验收机 /etc/machine-id 原始文件的 SHA-256>",
    "root": "/srv/acceptance/jobs",
    "toolsRoot": "/opt/coffee/acceptance-tools",
    "nodeRoot": "/opt/coffee/node",
    "npmCache": "/srv/acceptance/npm",
    "contentRoot": "/srv/acceptance/content"
  }
}
```

- `host` 使用已授权的 SSH 别名。账号和登录凭据由既有 SSH 配置提供。不传用户名、密码、私钥路径、SSH 选项、命令或回调。生产 Host 不能作为测试机。启用严格主机身份核实，另核对远端机器摘要且拒绝与操作机相同的身份。
- `runner.root`、`archive`、`inputs` 事先建立为归操作者所有的 0700 真实目录。共享路径与源码、档案、模板分别存放。远端路径使用规范绝对路径及 ASCII 字母、数字、点、斜杠、下划线、连字符。部署程序保管一次性的 `runner.root/<operationId>`，禁止复用作业号提交第二次。
- `reviewFile` 须包含完整 SHA。受限计划还须由独立审查者确认精确 `COFFEE_REVIEW_PLAN` 行和获准的规则提交。首次签发机制继续走原完整门禁。仅对已批准范围，可将上一主线的远端作业号放入 `runner.reuseOperationId`。仍由原复用规则和最终签发器独立核对旧证据。
- `inputs` 提供原始 `acceptance.md`、`assets/coffee-094.zip`、`r16/` 六个固定文件，以及[READY 规则](release-ready.md)要求的 `ops/` 和 `plan/`。如未提供 `ops/binding.json`，只生成 commit、tree、version 三项身份。不得缺少原运维演练、回退条件或独立评审。程序只向测试目录发送源码 bundle、三份原验收入口、评审、assets 和 r16。
- `files.configuration` 对应 `plan/candidate.env` 或整份 `plan.sha256`。实际站点配置独立于生成的单元文件时，另提供 `inputs/configuration` 作为受控原件。用同一口径测量现网配置。外置依赖 `files.external` 对应 `r16/SHA256SUMS` 或 `assets.sha256`。所有比对均检查文件内容摘要。

## 执行与恢复

操作者原检出用于冻结、推送前复核和推送。档案检出与验收机都从同一 bundle 按 `umask 077` 检出，保留既有源码指纹对执行位的核对。组合演练、签发和后续资格查询使用 `archive/<commit>/source`。档案的 `origin` 仅写入与冻结记录及原检出一致的无凭据仓库地址，不复制操作者配置。签发时仍通过现有凭据服务核对真实主线、树及必需检查。

程序从冻结的 HEAD 生成全历史 bundle 并在私有暂存目录创建干净的档案检出。远端启动前核实机器、目录、脚本摘要，运行固定的 `bash run.sh SHA TREE BUNDLE_SHA256 REVIEW_SHA256 all`，验收脚本另从相同 bundle 新建隔离克隆。成功后经 SSH 取得原件清单摘要，使用 #25 的按内容交付恢复五件原件、展开的角色包和恢复工具。按原顺序生成四份清单，核对真实评审、计划和角色收据，再将待签收材料移入 `archive/<commit>/{source,candidate,packages}`。既有归档保持不变。相邻兼容探针只在原验收机同一作业目录中运行受信程序并复核程序摘要。

查阅 `delivery.json` 和 `preparation.json`。传输量为接收端读取的交付文件字节，不含链路开销或额外的源码输入。依赖与打包时长取原始阶段记录，结束时间由对应记录的最后写入时间定位。构建取 npm 的实际顶层 build 计时，验收取原收据。阶段有包含关系。没有起止时间的重试仍保留 `verified-summary.json` 的 `application.attempts` 时长和原因，不虚构时间戳。

收到 `runner_failed` 时查看远端 `runner.log`、`attempts.log` 和分阶段原件。收到 `runner_unconfirmed`、`runner_job_exists` 或 `archive_exists` 时先通过原作业和原目录对账。不要重新派发、清锁、删除暂存目录或覆盖历史。原始失败和未知结果不得签发。
