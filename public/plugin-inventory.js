const labels={
  'pi-coffee-harness':'Harness','pi-coffee-lsp':'LSP','context-handoff':'Handoff',
  'pi-coffee-mishu':'MISHU','runner.inspect':'runner.inspect','desktop-runner':'桌面助手',
  'pi-subagents':'Pi 子代理','pi-web-access':'Pi Web Access','pi-goalplus':'GoalPlus',
  'pi-antigravity':'Pi Antigravity 提供方','pi-xai-oauth':'Pi xAI OAuth',
};
const states={selected:'Host 已选用',disabled:'未启用',conditional:'符合条件时启用',missing:'未安装',
  emergency:'降级停用',override:'本地覆盖',incompatible:'不兼容',unavailable:'不可用',unknown:'状态未知'};
const sources={workspace:'工作区包',external:'外置包',builtin:'内置',override:'本地覆盖',unknown:'来源未知'};
const dependencies={pi:'Pi','coffee-tools':'Coffee Tools','mishu-api-1':'MISHU Host API 1',
  'secretary-selection':'账号选择秘书并授权目标','work-target':'已授权的 Work 或 SSHME 目标','desktop-authority':'专用测试机配置或 SSHME 桌面授权'};
const management={controller:'由发布控制器管理',maintenance:'切换需维护',unknown:'管理能力未知'};
export function renderPluginInventory(target,inventory){
  const doc=target.ownerDocument;
  target.replaceChildren();
  for(const plugin of inventory.plugins){
    if(!Object.hasOwn(labels,plugin.id))continue;
    const row=doc.createElement('article'),head=doc.createElement('div');
    row.dataset.pluginId=plugin.id;row.className='plugin';head.className='plugin-head';
    function add(parent,kind,text){
      const item=doc.createElement('span');item.className=kind;item.textContent=text;parent.append(item);
    }
    add(head,'plugin-name',labels[plugin.id]);
    add(head,'plugin-badge',states[plugin.state]||states.unknown);
    add(head,'plugin-scope','Host 全局 · '+(sources[plugin.source]||sources.unknown));
    row.append(head);
    const info=doc.createElement('div');info.className='plugin-cmds';
    add(info,'plugin-cmd-desc','安装 '+(plugin.installedVersion||'未知'));
    add(info,'plugin-cmd-desc','选用 '+(plugin.effectiveVersion||'未知'));
    add(info,'plugin-cmd-desc',management[plugin.management]||management.unknown);
    if(plugin.draining)add(info,'plugin-cmd-desc','待退役 '+plugin.draining+' 个版本');
    row.append(info);
    add(row,'plugin-cmd-desc','依赖 '+plugin.dependencies.map(name=>dependencies[name]||'未知').join('、'));
    target.append(row);
  }
  if(!target.childElementCount)target.textContent='尚无可核实的 Host 插件信息。';
}
