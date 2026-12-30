// Host-side extension boundary. The external project owns all device I/O.
// The optional Windows provider is selected by the Host. A version string is not a grant.
export type DesktopTool = 'desktop.status' | 'desktop.inspect' | 'desktop.run';
type Args = Readonly<Record<string, unknown>>;

export type DesktopCapability = {
  readonly description: string;
  readonly inputSchema: Args;
  readonly resultSchema?: Args;
} & (
  | { readonly name: 'desktop.status';  readonly effect: 'read' }
  | { readonly name: 'desktop.inspect'; readonly effect: 'observe' }
  | { readonly name: 'desktop.run';     readonly effect: 'write' }
);

/** 由 Host 在用户作用域内解析。目标和调用身份不得从模型的 arguments 读取。 */
export interface DesktopBinding {
  readonly scope: string;
  readonly task: string;
  readonly generation: string;
  readonly engine: 'pi'|'codex';
  readonly images?: boolean;
  readonly runtimeId: string;
  readonly turn: string;
  readonly target: {
    readonly purpose: 'testing' | 'sshme' | 'saved';
    readonly alias: string;
    readonly revision: string;
  };
  /** 目标、会话、轮次、授权发生变化或停止时，Host 使该绑定失效。 */
  readonly signal: AbortSignal;
  current(): Promise<boolean>;
}

export interface DesktopInvocation {
  readonly name: DesktopTool;
  readonly arguments: Args;
  readonly operationId: string;
  readonly signal: AbortSignal;
}

export interface DesktopReply {
  readonly status: 'ok' | 'refused' | 'error' | 'stopped' | 'needs_decision' | 'effect_unknown';
  readonly reason?: string;
  readonly phase?: string;
  /** 保留插件原始结果字段。接口不限定窗口选择器或动作格式。 */
  readonly result: Args;
  readonly image?: { readonly mimeType: 'image/png' | 'image/jpeg'; readonly data: string };
}

export interface DesktopSession {
  /** 控制动作先核验当前绑定和窗口授权。操作结果未知时禁止自动重放。 */
  invoke(request: DesktopInvocation): Promise<DesktopReply>;
  /** 释放当前绑定的资源。重复关闭应安全。 */
  close(): Promise<void>;
}

export interface DesktopProvider {
  readonly id: 'desktop-runner';
  readonly version: string;
  /** 只提供本地能力描述。搜索工具时不建立远端连接。 */
  readonly capabilities: readonly DesktopCapability[];
  /** Host 按需打开绑定，跨账号、跨任务、跨轮次不得复用旧授权。 */
  open(binding: DesktopBinding): Promise<DesktopSession>;
}


export function desktopDirectory(provider?:DesktopProvider) {
  const policy = 'runner-only';
  if (!provider || provider.id!=='desktop-runner' || typeof provider.open!=='function'
      || !(provider.version==='0.16.0-rc.1'||/^\d+\.\d+\.\d+$/.test(provider.version)))
    return {policy,availability:'unavailable',reason:'desktop_provider_unavailable'};
  return {policy,availability:'registered',version:provider.version};
}
