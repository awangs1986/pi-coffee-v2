# Host 准入和历史展示策略换代

常驻 Host 继续持有账号解析、任务注册表、命令收据、原生适配器和事件流。可单独替换的 `business` 部件只包含 Host 制品内的 `dist/src/host/business.js`。准入实现处理 Chat 和 Work 创建与轮次投递前的许可判断。注册表、身份、适配器、存储或监督协议改动仍需单独判定。

## 接入与发布

1. 受信启动方在同一管理进程构造 `HostBusinessController` 并交给 `HostServer({business, ...})`。首个策略先通过组合核验，再从 `qualifiedBusinessArtifact(receipt,key,directory,'active')` 取得基线。等待 `prepare` 返回后用 `activate(null)` 初始化。未注入控制器的旧启动方式仍按内置逻辑服务，首次采用常驻管理入口需维护交接。
2. 单独换代时，运维控制器在已授权的发布锁内执行 `scripts/lib/business-activation.mjs` 的 `prepareBusinessActivation(controller, options)`。该接口核对影响、READY 范围、已加载摘要、制品身份和文件摘要。新子进程通过私有 IPC 握手并用合成任务验证，不创建真实任务。未通过时原入口保持服务。
3. 复核现场与回退条件后执行返回对象的 `assertReady()` 和 `activate()`。组合操作须在统一提交点激活。若放弃未激活的候选则调用 `discard()`。兼容回退也先从已核验的原制品重新预备，不能直接把已退役的进程或已用过的句柄再激活。
4. `controller.observe()` 报告活动摘要、提交、版本、进程身份和排空中的引用数。直接创建及新任务准备入口的 `x-pi-coffee-host-business`、提示词 ACK 的 `businessDigest` 及活动任务的 `execution` 查询可核实实际路径。旧轮次继续使用原管道和执行者，旧策略进程在最后引用释放后退出。停整个控制器应在 Host 收敛后进行。

子进程接收经核实的策略源码、操作类别、引擎、任务类别和图片数量，无法指定账号、目标任务、工作目录或原生绑定。它只在启动时提供页长，在准入时返回许可判断，不能替代 Host 的原有权限和生命周期检查。程序包仍必须来自受信任的发布流程，进程分离不构成同 UID 的安全隔离。

## 首个展示切片（#34）

历史列表展示页长由 `src/host/business.ts` 的可选常量 `historyPageEntries` 决定。首次接线涉及 worker、controller、HostServer、HostSession 和 RecentHistoryPager，需要升级相应 Host。之后只调整页长时，编译输入为该独立策略文件，替换清单只选 `dist/src/host/business.js`。核对组合摘要、代次和原号回执，沿用上述换代和回退路径。旧策略缺省为 40，超出 1 至 40 或非整数的候选在激活前拒绝。

HTTP recent-page 和 WebSocket recentHistory 共用 Session 的分页器。取得首屏时固定页长，合并并发读取时区分页长，旧游标跨原生续页也沿用原值。账号、任务、原生绑定、显示模式、字节上限、缓存和历史正文留在原所有者。CLI 没有独立的展示分页规则。更换业务件无需打断原生任务，维护场景仍由原控制方排空或在单次明确授权后中断并恢复。

这里只拆出一项展示策略。排序、内容折叠、缓存策略、存储和原生读取的变化仍需各自评估，无法据此签收整个 Host 解耦。
