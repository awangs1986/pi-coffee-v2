# R16 独立候选与只读交接

## 隔离构建

在获准构建机的 tools/r16 中使用 Node 22.19 或以上、Rust、x86_64-pc-windows-gnu 目标与 MinGW。Linux 需要 unzip。Windows 可以使用系统 tar.exe。R14 的 coffee-092.zip 只提供既有运行时与许可。构建不需要旧 Provider、V2 代码、补丁或任何设备凭据。下例假定离线源已备好。

```sh
cargo build --manifest-path rust/Cargo.toml --locked --offline --release --target x86_64-pc-windows-gnu
export CU_WINDOWS_SCHEDULER="$PWD/rust/target/x86_64-pc-windows-gnu/release/cu-scheduler.exe"
export CU_BASE_ZIP="/absolute/path/coffee-092.zip"
node build.mjs "$CU_BASE_ZIP" "$CU_WINDOWS_SCHEDULER" ../out-read read
```

输出目录必须尚不存在。使用源码快照构建时可设置 R16_SOURCE_COMMIT 和 R16_SOURCE_BRANCH 记录已核实的来源。否则从源码 Git 目录读取，缺少来源会写入 null，此时不能签收。每批单独保存整套文件。read、business、full 分别是只读、业务、完整交付的构建标识。每个组合有独立的 buildId、设备清单和 SHA-256，不能仅凭版本号混用。business 和 full 的实际可用能力以获准会话和运行时握手为准，构建标识不代表验收通过。

- release.json 给出来源、组件、包摘要和构建标识。SHA256SUMS 覆盖两个包和交付清单。files.json 是设备 ZIP 内文件的独立清单，pins.json 同时装入 Provider。核对 Provider 内的 FILES.sha256 后再加载。
- Windows 包只从固定摘要的 R14 压缩包复用 Node 和 Cua Driver 0.84.1 文件。保留 LICENSE.node、LICENSE.cua、cua/LICENSE、cua/THIRD_PARTY_NOTICES.md。现有驱动由适配层调用，未修改第三方二进制。自行编译的 cu-scheduler.exe 在设备端承接选窗和调度。Rust 源码见 rust/src，锁文件与所用依赖的许可和来源见 Cargo.lock 和 LICENSE.scheduler.txt。
- 旧设备脚本、旧完整执行器和 V2 补丁不进入新包。保留当前已知可用的旧组合。切换或回退时先停止写入，核实停止和归还，保留未决回执，用匹配组合重新只读观察。不能改名覆盖旧版或同时开启两个写入者。

## 接入与最小取证

在独立项目安装 computer-use-provider-0.16.0-rc.1.tgz。用 session.status() 查本地状态。要自动准备设备包，创建 Provider 时传入 assets 绝对目录和 execute(command, input, request)，按[传包接口](TRANSFER.md)提供 transfer。execute 经已授权的 SSH 执行固定命令，原样发送可选的二进制 stdin，随后关闭输入并返回 {code, stdout}。request 含 context 和 signal，必须响应取消，保留同一目标的停止能力。默认通过 launch(command, request) 打开 SSH 双向标准流。也可以通过 channel(request) 连接已备好的同版助手，此时部署与流恢复由宿主负责。

支持 [Agent 命令行入口](CLI.md)。设备只提供 SSH 单次命令时省略 launch。已有 launch 能明确确认尚未启动远端进程且无法建立双向流时，抛出 `Error('rpc_unavailable')` 即可切到设备端 CLI。首次握手丢失且无法证明未启动时停止，权限与业务错误不自动切换。运行中连接丢失后只读重观，核对原登录、前任写入者的停止证明和原操作号。连接后的 status 可查看 transport、deployment、displayStarted 和握手版本。

在获准的隔离验收机执行 `node --test test/release.test.mjs`，需保留两个 CU 环境变量并提供 tar。它只确认包结构、两包绑定、只读限制和错版握手。examples/standalone.mjs 只产生合成回执。不能用这些结果替代以下现场证据。

1. 通过本轮获准的专机入口核实真实接收者、目标和两包摘要。先用只读观察获取目标窗口，再查 status 记录实际握手中的 profile、buildId、assistantVersion、driverVersion 和 scheduler。核对 release.json。
2. 保存该窗口脱敏后的只读摘要，核对没有默认整屏图。只在需要时观察指定局部区域。再查两个同名窗口，保存歧义结果和候选 ID 数量。按返回的某个 ID 单独观察，核实没有混淆身份。不要将画面、窗口私人内容、连接信息写入交付包。
3. 对首次准备和下一次新连接复用分别记时，核对二进制传输次数和版本。单列仅 pwsh 的现场条件，最后核实 close 结果。缺少真实握手、单窗或歧义任一样本时，保留未测标记。

## P1 业务包和可移植调用方

在同一份已核实的隔离构建输入上，以新目录分别生成 business 或 full 组合。每批只用该目录自己的 Provider 和设备包。发布清单中的 buildId 必须与会话运行握手一致。

```sh
node build.mjs "$CU_BASE_ZIP" "$CU_WINDOWS_SCHEDULER" ../out-business business
node --test test/business.test.mjs test/release.test.mjs
```

发布用例在空项目中离线安装本次构建的 tarball，运行随包的独立调用方。使用 Node 22.19+、npm、tar 和上述两个构建输入。自定义 npm 安装可设置 CU_NPM_CLI 为 npm-cli.js 的绝对路径。没有构建输入时两个制品用例会跳过，不能计作通过。若已有同一批次制品，可直接在获准测试机的新项目执行下列步骤。

```sh
npm install --offline --ignore-scripts --no-audit --no-fund /absolute/path/computer-use-provider-0.16.0-rc.1.tgz
node node_modules/@computer-use/provider/examples/business.mjs success
node node_modules/@computer-use/provider/examples/business.mjs loss
node node_modules/@computer-use/provider/examples/business.mjs unknown
node node_modules/@computer-use/provider/examples/business.mjs stop
```

四个场景都使用带有 synthetic 标记的内存端点和本次临时回执目录，不连接远端。调用方先只读观察，核对会话版本和握手，再按所选窗口 ID 申请控制。接入方可以复用 examples/business.mjs 的 businessFixture(scenario) 和自己创建的独立临时 root 检查错误映射。真实任务的回执目录必须保留。

| 情景 | 触发方式 | 预期线上协议行为 |
|---|---|---|
| success | 后台写入一次并读回 | application 回读值为 Reviewed ✓，原号查回 verified，close 确认 |
| loss | 受控端已处理动作，在发回写结果前断开标准输出 | 先报 effect_unknown。只读重接同一登录，按原号完成两阶段确认，写次数仍为 1 |
| unknown | 受控端无法提供写入证明 | 即使文本相同仍为 effect_unknown，resume 为 verify_only，禁止补写 |
| stop | 取得控制后先关闭，再提交原请求 | 关闭可重复确认，后续写被拒绝，写次数为 0 |

**独立验收尚需真实设备。** 上表的握手字段是合成样本。正式记录必须来自指定候选实际进程、运行版本、Rust 调度事件和应用回读，不能由此表补填。使用 Windows 专机 153 的隔离通道，先核实目标和制品。仅 pwsh 的 C1 要在本来就只有 pwsh.exe 可用的交互环境取证，不卸载、重命名系统组件。核对两次解释器探测及中继实际选择，首次观察自动准备，再用已授权的测试应用启动票取得控制、启动单个实例，重新选窗读取并正常归还，记录启动器和身份探针是否也用了 pwsh。没有该环境时只记录缺口。

C2、C3 共用 R14 双窗，C5 见仓库的 tools/r16/fixture/C5.md。C6、C7 记录受控故障和争用的实际边界。开发期保存重开可用 test/document.test.mjs 对照。正式 C4 与 J1 仅用一次联合任务。真实业务回函在核实本批制品、调度和业务证据后发出。

## Independent consumer build

The TypeScript consumer in examples/consumer.mts imports the same package as a third-party integration. Compile with NodeNext, target ES2022, strict mode, TypeScript 5.9 and Node 22 declarations. For the isolated suite, set CU_SCHEDULER to the absolute native executable built from rust/Cargo.lock for the machine executing the tests. CU_WINDOWS_SCHEDULER is always the Windows x64 release executable. Run node --test test/*.test.mjs in tools/r16 on the authorized test runner only. The packaging tests require the two private inputs above. None of these tests substitutes for actual Windows observations.
