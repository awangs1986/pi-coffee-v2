# 独立备份插件 · 接入

Host 从部署配置读取 PI_COFFEE_BACKUP_CLI（独立 Rust CLI 绝对路径）和 PI_COFFEE_BACKUP_PLUGIN_ROOT（私有配置及状态目录的绝对路径）。不要把目标盘配置到这个目录。从未选择独立模式的旧安装沿用原路径。选定外部模式但命令缺失或版本不兼容时，查询入口报告不可用，不转交内置仓库写者。主数据写者保护单独保留。

管理员可在原备份窗口按既有操作号只读查询。命令行使用同一个受信本地仓库、同一可执行文件和原操作号。

```sh
"$PI_COFFEE_BACKUP_CLI" describe
"$PI_COFFEE_BACKUP_CLI" status --root "$PI_COFFEE_BACKUP_PLUGIN_ROOT" --operation-id "$OP"
```

Web 经原授权 POST /api/backup，传入 action 为 plugin-status 和 operationId。插件按 v1 读取实际作业，Host 只传递公开回执。普通用户不能通过浏览器传入命令、路径或管理员身份。unknown 只允许查询核实，不派发第二次作业。插件未提供安全取消时不显示取消。插件与 Host 独立发布，沿用 P0 的原版本、制品和回退规则。

## 卸载与退回

Host 在取得原主数据所有权后，首次选用外部备份时将选择写入受信来源控制根下的 `backup-owner/decision.json`。个人和普通配置使用 `PI_COFFEE_BACKUP_ROOT`，受管部署使用 `sourceParent/backup`。这里与旧 CLI 的 `--root` 必须是同一个目录。该目录属于 Host，不能放在插件目录或备份介质中，卸载时必须保留。旧版 P1 已存在的 `exports-v1` 也按曾选用外部插件处理。没有外部选择记录的旧安装保持原行为。

删除插件、去掉两个环境变量、断开目的盘或损坏决策记录，都不授权旧调度。Host 保留普通任务和来源保护，备份显示不可用。旧版在线写命令使用同一来源根核对决定。命令及守护进程在执行期间持有共享锁，变更决定需要独占锁。未更新的旧程序不识别此锁，切换前仍须依[交接手册](deployment/backup-handover.md)停止竞争入口并排空。离线提取和原号核对仍可用。

退回由原有维护方核准同一仓、范围、操作号和方向。在冻结入口、停新、排空、核清未知写入及恢复引用后，由独立维护父进程按原站点设置启动 `node dist/src/main.js host --rollback-backup-fd=3`，不传入插件选择变量。父进程通过继承的私有双向 fd 3 调用 `scripts/lib/host-handoff.mjs` 中的 `confirmBackupRollback(child, verifyRollback)`。回调必须核验本次正式批准、目标和停写事实。普通 Host 交接、命令行字符串、环境变量或隔离演练不能替代本次确认。该入口只记下获准的决定，不启停服务。收到确认后须核对退出码、记录中的修订和实际唯一写者。未收到确认时先查原记录，不自动重做。
