# Browser 单部件组合演练

适用于 ADR-0027 和 [上线 READY 规则](release-ready.md) 下独立 Web 的小补丁。由固定发布入口在验收包已到达、推送主线之前调用 `prepareCombination(plan, prepared, frozen)`。不提供单独签发、修改现场配置或切换生产版本的命令。

## 可用范围

- 受信操作端从当前作业的冻结记录核对承诺的提交、树和版本。按原规则重算变更，限已启用的 `online` 配色或 `local` 展示文字。未能限定为 Browser 小补丁时中止此路径，保留原完整发布流程。
- `active` 是原站点的实际组合视图，含 `commit`、`version`、`parts`。仅支持一个 `browser` 和一个 `web-handler`，无数据格式变化。原部件名称沿用当前站点。`selection` 只给出当前视图中这两个部件的真实来源。Browser 选择整包，Web 只选择原包的 `dist/src/web/business.js`。
- 冻结的 `running.roles.frontend` 必须对应实际浏览器版本，`webBusiness` 必须对应保留处理器，两者的热更代次必须一致。当前演练要求常驻 Web 和保留处理器来自同一提交、树和版本。浏览器可来自更晚的提交，第二次小修仍沿用原处理器。跨来源的常驻 Web 与处理器、联合发布和维护升级不使用此入口。
- `combination` 为发布用户独占的空目录，使用无重定向的绝对路径。操作端先根据新包的实际 Browser 清单生成新摘要，仅更新 Browser 的来源和对应版本。`selection.json` 落盘后，`qualifyCombination` 的 `scope` 模式重开原验收、旧包与 READY，结果仍为 PENDING。不能靠手填的 SHA 或模拟记录继续。

## 隔离执行与读回

1. 沿用同一验收 Runner 的受控共享目录和 SSH 配置。操作端准备 `runner.root/<operationId>/compatibility/`，只摘取已签发旧 Web 所需的程序与 ws 依赖。传入上一代 Browser 的原清单及差异文件。相同文件由 Runner 从当次 `stage/packages` 按摘要复用。候选浏览器代码一直作为静态字节处理。
2. `runCompatibility` 校验隔离机身份及固定脚本摘要。探针再次核对已固定的输入和旧 Web 程序文件。旧 Web 的 `prepareBrowser` 用隔离身份检查受保护入口和逐文件响应。监听仅绑定环回地址和临时端口，不连接生产 Host 或模型。
3. 同一 `BrowserRouter` 先读旧版，再切到新版，最后回到旧版。实际 HTTP 读回入口、应用脚本、样式与状态文字，同时验证带旧代次和新代次的链接均仍可读。原 Web 处理器在同一进程逐次检查 workspace、WebSocket 和拒绝写入 runtime 的决定。演练中的切换与退回只发生在隔离路由内。
4. 操作端核对作业号、完整组合摘要、两侧实际来源、处理器进程及三次读回。确认新旧内容有变化而退回前后一致后，以独占创建方式写 `probe.log` 和 `probe.json`。原始日志只含身份、摘要和结果，未出现登录材料与请求正文。后续 verify、seal、status 由原签发器复核同一范围和日志。生产现场仍须另行核对 Supervisor、授权、代次及退路。

任何一步失败都保留当前作业号和已经生成的原件。若 SSH 响应丢失，先按原号核对隔离目录和作业记录，不覆盖已有探针、不推断成功、不重新派发。仅有演练通过不能证明已完成真实上线或回退。
