// Shared by managed CLI adapters. Never grant GUI based on an environment
// variable, a tool's display name, a persisted session or a model instruction.
export function nativeGui(name: unknown): boolean {
  if (typeof name !== 'string') return false;
  const key = name.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase().replace(/[^a-z0-9]+/g, '_');
  return /(^|_)(computer(_use)?|computeruse|remote_control|desktop|playwright|puppeteer|chrome_devtools|browser|cua|skydive)(_|$)/.test(key);
}

type Row = Record<string, unknown>;
const object = (v: unknown): v is Row => v !== null && typeof v === 'object' && !Array.isArray(v);
// Pi's providers have several wire formats. Only inspect tool declarations,
// never user content or schema properties such as an input named "browser".
export function restrictProviderTools(payload: unknown,unavailable:readonly string[]=[]): unknown {
  if (!object(payload)) return payload;
  const denied=(name:unknown)=>nativeGui(name)||typeof name==='string'&&unavailable.includes(name);
  const blocked=(tool:unknown):boolean=>{
    if(!object(tool))return denied(tool);
    return denied(tool.type)||denied(tool.name)||denied(tool.server_label)||
      [tool.function,tool.toolSpec,tool.tool_spec].some(spec=>object(spec)&&denied(spec.name))||
      'computerUse' in tool || 'computer_use' in tool;
  };
  const clean=(source:Row)=>{
    const result = {...source};
    for (const field of ['tools','functions']) {
      const entries = result[field];
      if (!Array.isArray(entries)) continue;
      result[field] = entries.filter(tool=>!blocked(tool)).flatMap(tool=>{
        if (!object(tool)) return [tool];
        const group = {...tool};
        for (const key of ['functionDeclarations','function_declarations','tools']) {
          const items = group[key];
          if (!Array.isArray(items)) continue;
          const safe = items.filter(item=>!blocked(item));
          if (!safe.length) return [];
          group[key] = safe;
        }
        return [group];
      });
    }
    if (blocked(result.tool_choice)) delete result.tool_choice;
    return result;
  };
  const result=clean(payload);
  for(const key of ['config','toolConfig','tool_config']){
    const nested=result[key];
    if(object(nested))result[key]=clean(nested);
  }
  return result;
}
