# Web 界面语言 / Web language packs

在左上角 **PI Coffee → 工作台设置与快捷键 → 界面语言** 选择简体中文、English、Français、日本語、한국어 或 Español。选择立即生效，不刷新页面；同一浏览器、同一站点会记住选择。新用户及未设置语言的旧用户仍是简体中文。此设置只影响 Web 界面，不影响模型的回复语言、系统提示词、请求或账号。

**To switch:** open the **PI Coffee** menu → **Workbench settings and shortcuts** → **Interface language**. Choose **简体中文**, **English**, **Français**, **日本語**, **한국어**, or **Español**. No server configuration, account write or restart is required.

## 导入与制作自己的 XML / Import your own XML

复制 [English XML](../languages/en.xml) 或 [简体中文 XML](../languages/zh-CN.xml)，保留 `message id`，翻译内容，修改根节点上的 `locale`（标准 BCP 47 规范形式，例如 `de` 或 `fr-CA`）及 `name`（语言自称）。保存为 UTF-8 XML，然后在同一设置页 **导入 XML 语言包**。不会上传文件；同一站点最多保留六个自定义语言包。再次导入同一语言会更新它，内置语言不允许被覆盖；已导入的同名地区代码如果升级后变成内置语言（如 `fr`），将优先显示内置版本。清理站点数据会删除偏好与自定义语言包。

```xml
<?xml version="1.0" encoding="UTF-8"?>
<language version="1" locale="fr-CA" name="Français (Canada)">
  <message id="ui.workbench-settings">Paramètres de l’atelier</message>
  <message id="language.title">Langue de l’interface</message>
  <message id="greeting.named">{greeting}, {name}</message>
</language>
```

A partial pack is valid: missing keys fall back to the original Chinese interface. Keep named placeholders exactly as written (order may change). XML escaping applies: use `&amp;` for `&` and `&lt;` for `<`. Translations are text, not HTML, URLs or executable templates. DTDs/entities declarations, nested markup, duplicate IDs, invalid locale codes, oversized files (>512 KiB), overridden built-ins and malformed entries are rejected. Invalid imports leave the working language and pack intact. Import only translations you trust to label controls accurately.

## 维护与范围 / Maintenance and scope

- `languages/*.xml` 是唯一手工维护的内置译文。运行 `node scripts/build-web-languages.mjs` 生成 `public/i18n-catalog.js`；`node scripts/build-web-languages.mjs --check` 检查一致性。Web 的现有静态资源白名单接受平级 JS 而不接受 XML；这个文件仅封装原始 XML 字符串，不要求改监听器、发布机制或 Host。导入外部 XML 不需要运行生成脚本。
- 所有静态中文版工作台文字、标题、占位符和无障碍标签均使用显式键。初始化时只绑定原始 DOM；新增动态文案在绘制处使用 `t(key, fallback, variables)`。常用路径包括设置、菜单、欢迎区、会话筛选与搜索、输入框和连接状态。语言切换不重载页面、清空草稿或重译已有会话。
- 这是 Web 界面插件，不是内容翻译器。聊天、历史回复、命令、文件、日志、差异、自定义项目/会话名、示例提示词发给 Agent 的正文以及服务端返回的诊断文本保持原样。Gitea/OAuth 登录和网关生成的独立登录错误页不属于浏览器工作台。少量专用面板（例如备份作业、发布管理、远程机诊断）运行时生成的说明仍可能显示中文；新增显示文案应使用同一接口逐步补充。
- 运行 `npx vitest run test/browser-i18n-catalog.test.ts test/browser-i18n-runtime.test.ts` 测试词条与运行时。前端依赖资源准备好后，运行 `node scripts/probe-web-language.mjs` 做真实 Chromium 回归，可用 `CHROMIUM_PATH` 指定本机浏览器。测试仅启动临时回环静态站点，使用模拟 API，不操作生产、Host 或 Agent。
