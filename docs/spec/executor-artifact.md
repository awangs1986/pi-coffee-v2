# 交接前核验 Pi 和 Codex 执行制品

适用于单任务交接和兼容回退。常驻管理器先用受保护的发布计划调用 `qualifyCombination` 的 `status` 模式，取得当前 READY，再调用 `scripts/lib/executor-artifact.mjs` 的 `qualifiedExecutor(receipt, options, spec)`。只允许管理器从私有目录的受保护文件读取选择。浏览器、Agent 和任务目录都不得提供收据、命令、可执行路径或验收结论。

## 准备资料

1. 先完成[发布 READY 核验](../deployment/release-ready.md)，保留组合收据、原始清单和归档。检查组合中实际引用的来源提交及其发布版本。旧来源还须有独立 READY 记录。
2. 取组合的 `combinationSha256`、所选来源的完整 `commit` 和该来源的 `version` 填写选择。即使只换一个引擎，也不能把其他组合的收据挪用到当前组合。示例中的尖括号均需替换，SHA-256 使用 64 位小写十六进制，提交使用 40 位小写十六进制。
3. 管理目录设为 0700，选择文件设为 0600，由管理器账号持有。使用规范绝对路径，避免符号链接、硬链接和可被其他账号改写的文件。保留候选与退路的独立原包，直至相关任务和恢复验证结束。
4. 分别核验候选和回退对象。输出仅包含引擎、产品版本、CLI 路径及文件摘要，Pi 还包括扩展根、目录摘要和需检查的命令。操作记录应保存来源提交及摘要关联，不向浏览器暴露文件路径。

## Pi

选择使用 npm 包名，按列出的顺序装入。必须包含 `pi-coffee-harness`，其余可按该组合已验证的配置选用，不接受重复项、其他包或自定义路径。

```json
{
  "engine": "pi",
  "combinationSha256": "<组合摘要>",
  "commit": "<来源提交>",
  "version": "2.0.5",
  "extensions": [
    "pi-subagents",
    "pi-web-access",
    "pi-coffee-harness",
    "pi-coffee-lsp",
    "context-handoff",
    "pi-goalplus"
  ]
}
```

若来源是本次候选，Host 包根为 `<options.packages>/<commit>-host`。若来源已归档，使用 `<options.archive>/<commit>/packages/<commit>-host`。两者均按各自的 `release.json` 原始字节摘要、角色、提交、源码树和发布版本检查，不能格式化后重写清单。CLI 固定为包内 `node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js`，摘要来自对应 Host 的依赖清单。包中所有依赖及工作区链接按发布阶段的规则重新核对。

| 选择名 | 相对 Host 根的扩展目录 |
|---|---|
| `pi-coffee-harness` | `plugin/agents/pi/extensions/harness` |
| `pi-coffee-lsp` | `plugin/agents/pi/extensions/lsp` |
| `context-handoff` | `plugin/agents/pi/extensions/context-handoff` |
| `pi-goalplus` | `plugin/agents/pi/extensions/goalplus` |
| `pi-subagents` | `node_modules/pi-subagents` |
| `pi-web-access` | `node_modules/pi-web-access` |

工作区链接须符合 `scripts/lib/pi-release-workspaces.mjs`。实际传给执行者的是表中的真实目录。扩展目录按 `src/host/restore-files.ts` 的 `treeDigest` 计算，Harness 还要求运行时能发现 `coffee-workspace-jobs`。资格核验本身不运行 CLI 或加载扩展代码。

## Codex

Codex 独立安装。先对指定的可执行文件分别验收 Chat 和 Work，保留独立验收依据。使用验收时观察到的真实 CLI 版本及文件摘要，在受保护的管理目录内存放验收记录。只在两个场景均通过后签发 `passed`。该记录由有权确认验收结果的管理者提供，脚本不会从文件存在推断测试已通过，也不会重跑验收。

```json
{
  "formatVersion": 1,
  "status": "passed",
  "engine": "codex",
  "combinationSha256": "<组合摘要>",
  "commit": "<来源提交>",
  "version": "2.0.5",
  "actualCliVersion": "0.177.3",
  "cli": {
    "path": "<已验收可执行文件的规范绝对路径>",
    "sha256": "<可执行文件原始字节摘要>"
  },
  "probes": ["chat", "work"]
}
```

`version` 表示 PI Coffee 产品发布标记，`actualCliVersion` 表示验收时的 Codex 三段数字版本。不同来源即使 CLI 版本文字相同，也必须分别核对提交和实际文件摘要。执行文件必须是管理器账号或 root 持有、管理器可执行、禁止组及其他用户写入的普通文件，不接受 setuid、setgid 或 `.bin/codex` 等符号链接。验收记录必须是管理器账号持有的 0600 普通文件，最多 64 KiB。

用 `sha256sum -- <文件路径>` 分别读取 CLI 与验收记录的原始摘要，保留末尾换行等全部字节。Codex 选择文件只指向已保存的验收记录，固定该记录的完整摘要。

```json
{
  "engine": "codex",
  "combinationSha256": "<组合摘要>",
  "commit": "<来源提交>",
  "version": "2.0.5",
  "acceptance": {
    "path": "<验收记录的规范绝对路径>",
    "sha256": "<验收记录原始字节摘要>"
  }
}
```

## 核验失败时

保留当前执行者和原始证据。先核对组合与来源，再检查文件、权限、清单和验收记录。若字节或来源已变，按变化范围重新取得有效证据，不能直接修改原收据或将摘要替换为现场值。即使资格核验通过，任务交接仍需单独确认原生绑定、原写入者已停止和候选可恢复性。结果未知的写操作不得重放。
