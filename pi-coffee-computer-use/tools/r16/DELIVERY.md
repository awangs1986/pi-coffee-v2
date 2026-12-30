# R16 独立候选交付与回退

本目录以 [方案 r1](PLAN.md) 为交付依据。版本 0.16.0-rc.1，协议 1，Windows x64，Cua 0.84.1。read、business、full 各有自己的 buildId。交付目录的 release.json 指明源码分支、提交、组件、兼容要求和两份实物摘要。full 表示功能范围，不表示签收。构建及接入方法见 [BUILD](BUILD.md)、[接口差异](COMPATIBILITY.md)。未通过现场验收之前只能隔离使用。

## 复用与改动

| 来源 | 本次使用 | 仍需核对 |
|---|---|---|
| R14.1 730398a 的 Windows worker、desktop、executor、work、launcher、guard、processes、relay | 保留原生身份和登录复核、Cua 控件与局部图、文档和进程证据、互斥及停止。将原来由 JS 判断的标题和应用匹配优先级、Cua 动作方法选择及单次调度交给 Rust。受权交互进程持有唯一 Cua 实例 | 通过实际候选 hello.scheduler、观察 selection、写入 scheduler 和独立事件核实，不能只看进程存在 |
| R14.1 session、history、resources，R13.2 传输和 PNG，R12 显示、进程与报告 | 保留历史回执键和恢复逻辑。只通过回调取得授权连接。SSH、RDP 认证及应用策略来自调用方，不加载 V2 | 连接和显示生命周期、个人关系隔离以及收尾实证 |
| R14 RC2 coffee-092.zip 的 Node 26.14.0 和 Cua 二进制 | 原样使用经摘要核对的文件和声明。构建不抽取其旧应用逻辑。Rust 依赖见 rust/Cargo.lock 与 rust/THIRD_PARTY_NOTICES.txt | 包清单与真实握手须一致 |
| R13 Linux、macOS 与旧版 Windows | 旧目录、接入包和还原方法保留。新版是 Windows 独立包。宿主按平台路由，其他平台仍用原组合 | 不得把 Windows 独立包注册为全平台替代品 |

新增进程 cu-scheduler.exe 由交互 worker 创建，随它退出，复用逐行 JSON 和私有标准流，没有新网络监听。它只接收规范化候选和最小动作元数据，替代选窗优先级与动作调度判断，缺失时拒绝观察和派发。窗口、原生焦点和应用效果仍由现有 JS 适配器复核。原有 Node 进程保留用作协议适配和凭据以外的本机证据处理。没有第二套输入引擎或状态库。未把 R14.1 已验证的全部逻辑翻译到 Rust。

## 交接前后

1. 从可信发布记录取得两个包与 release.json 的三份摘要、提交与批次。用同一提交的 node check-pair.mjs <目录> <批次> <提交> <Provider摘要> <设备摘要> <release.json 摘要> 离线核对。不能信任下载目录自己宣称的摘要。工具检查外部锁定的两份包和随包元数据，实际启动还会核实内置清单和握手。
2. 独立锁定包和连接。首次观察前不开远端。核对握手版本、驱动、buildId、实际目标和工作目录。首次安装和故障夹具只在批准环境执行。不把 examples 的合成结果作为实机证据。
3. 切换前停止接单，逐实例 await provider.retire()。检查未决操作及停止、资源和显示归还证明。检查失败就停止切换，按原域、原任务和操作号查询，不换机、不补发。保留原有账号、设备配置和回执。
4. 回退时由接入方恢复先前核实的适配器、依赖锁、Provider 和设备 ZIP 整套组合，重新建立可信连接，先只读重观再另行取权。恢复失败不影响普通 SSH 任务。

## 历史制品边界

R14.1 的独立归档 PI-Coffee-R14.1-P0-P6.zip 仍保留。复核 coffee-093.zip 的 SHA-256 为 de5337f11c24efd5e4e081e752d2f6029fcd51d051f38e0dbb921c12bfcbb1fa，Provider 0.13.1 为 304e87a2da4c8baae0d3a332f5aa1041ea93f0d1a5564af7b10262bede2105af。这一组合针对当时的旧版接入。

线上 V2 指向 R14.2 的 4c9cdb8 和 0.9.4。当前 origin 无该独立引用，缺少相应旧 ZIP 实物。禁止把上述已核的 R14.1 当作线上回退包。真实等价和线上回退结论保留到双方核对完毕。旧 151 未决关闭不作验证材料，不重放。
