/** MISHU product policy. Pure data/formatting only; Host retains authorization and execution. */
/**
 * Tier-1 MISHU watch rules. Rules are declarative data: fixed matchers, fixed
 * actions and whitelisted template fields. Nothing here evaluates expressions,
 * calls a model or reads conversation content.
 */
export declare const WATCH_KINDS: readonly ["run.started", "run.completed", "run.errored", "run.interrupted", "run.stuck", "approval.opened", "approval.closed", "queue.depth", "task.truncated", "task.settled", "tracking.error"];
export type WatchKind = typeof WATCH_KINDS[number];
export declare const PANEL_KINDS: readonly ["approval", "error", "stuck", "completed", "truncated", "backlog", "verify", "tracking_error", "config_invalid"];
export type PanelKind = typeof PANEL_KINDS[number];
export declare const CONV_STATES: readonly ["idle", "running", "waiting", "errored", "stuck", "unknown"];
export type ConvState = typeof CONV_STATES[number];
export declare const NOTICE_CHANNELS: readonly ["web", "wechat"];
export type NoticeChannel = typeof NOTICE_CHANNELS[number];
export declare const TEMPLATE_FIELDS: readonly ["title", "approvalTitle", "error", "minutes", "link", "count", "state"];
export interface RuleWhen {
    state?: ConvState[];
    engine?: string[];
    noProgressMin?: number;
    queuedAtLeast?: number;
    conv?: string[];
}
export interface Rule {
    id: string;
    enabled?: boolean;
    on: WatchKind[];
    when?: RuleWhen;
    panel?: {
        kind: PanelKind;
        priority: number;
        autoExpireMin?: number;
    };
    notify?: {
        channels: NoticeChannel[];
        template: string;
        cooldownMin?: number;
        batchSec?: number;
    };
    /** Only a hint shown on the panel item; a rule never wakes a model by itself. */
    escalate?: {
        mode: 'report';
    };
}
export interface WatchConfig {
    version: 1;
    scope: {
        watch: 'all' | 'selected';
        exclude: string[];
    };
    quietHours?: {
        from: string;
        to: string;
        allow: WatchKind[];
    };
    rules: Rule[];
    quick: {
        enabled: boolean;
        maxLength: number;
    };
    limits: {
        webPerHour: number;
        wechatPerHour: number;
    };
}
export declare const DEFAULT_RULES: Rule[];
export declare const DEFAULT_WATCH_CONFIG: WatchConfig;
/** Single-line, clipped, control-free template value. */
export declare function templateValue(value: unknown, max: number): string;
/**
 * Tier-1 keyword responder. Pure classification and templating over Watch
 * state; channel adapters (Web secretary Chat today, WeChat later) supply the
 * text, a channel key and execute confirmed actions themselves.
 */
export interface QuickRow {
    id: string;
    title: string;
    engine: string;
    state: string;
    lastActivityAt?: number;
    queued: number;
    approvals: number;
    contactable: boolean;
    link: string;
}
export interface QuickPanelItem {
    text: string;
    link: string;
    priority: number;
}
export interface QuickSnapshot {
    rows: QuickRow[];
    panel: QuickPanelItem[];
    now: number;
}
export type QuickIntent = {
    intent: 'overview';
} | {
    intent: 'running';
} | {
    intent: 'todo';
} | {
    intent: 'help';
} | {
    intent: 'detail';
    n: number;
} | {
    intent: 'stop';
    n?: number;
} | {
    intent: 'cancel';
    n?: number;
} | {
    intent: 'confirm';
    code: string;
};
export interface QuickAction {
    op: 'stop' | 'cancel';
    conv: string;
    title: string;
    epoch?: number;
    sourceBinding?: string;
    targetBinding?: string;
    requestId?: string;
    rows?: {
        id: string;
        revision: number;
    }[];
}
export type QuickResult = {
    kind: 'reply';
    text: string;
    list?: string[];
} | {
    kind: 'confirm';
    text: string;
    action: QuickAction;
} | {
    kind: 'detail';
    conv: string;
    title: string;
    state: string;
} | {
    kind: 'execute';
    code: string;
} | {
    kind: 'escalate';
    reason: 'no-match' | 'too-long' | 'disabled';
};
/** Exact-match classification after trimming politeness and punctuation. */
export declare function classifyQuick(text: string, maxLength?: number): QuickIntent | 'too-long' | undefined;
/**
 * Decide a quick reply. `lastList` maps the numbers of the previous list reply
 * on this channel (valid 10 minutes) to conversation IDs.
 */
export declare function quickReply(text: string, snap: QuickSnapshot, ctx: {
    maxLength: number;
    enabled: boolean;
    lastList?: {
        ids: string[];
        at: number;
    };
}): QuickResult;
export declare function secretaryInstructions(status: {
    enabled: boolean;
    allowInstructions: boolean;
    targets: {
        id: string;
        binding: string;
        title: string;
        engine: string;
    }[];
}): string;
export declare function managerInstructions(manager: {
    digest?: string;
    todo?: string;
}): string;
export declare function mishuToolDefinition(instructions: string): {
    name: string;
    description: string;
    inputSchema: {
        type: string;
        properties: {
            action: {
                type: string;
                enum: string[];
            };
            operation: {
                type: string;
            };
            version: {
                type: string;
            };
            targetId: {
                type: string;
            };
            binding: {
                type: string;
            };
            messageId: {
                type: string;
            };
            kind: {
                type: string;
                enum: string[];
            };
            text: {
                type: string;
            };
            authorizationQuote: {
                type: string;
                maxLength: number;
            };
            op: {
                type: string;
            };
            id: {
                type: string;
            };
            revision: {
                type: string;
            };
            to: {
                type: string;
            };
            n: {
                type: string;
            };
            after: {
                type: string;
            };
            taskId: {
                type: string;
            };
            operationId: {
                type: string;
            };
            expectedRevision: {
                type: string;
            };
            purpose: {
                type: string;
            };
            scope: {
                type: string;
            };
            summary: {
                type: string;
            };
            nextStep: {
                type: string;
            };
            offset: {
                type: string;
            };
            limit: {
                type: string;
            };
            runId: {
                type: string;
            };
            retryOf: {
                type: string;
            };
        };
        required: string[];
        additionalProperties: boolean;
    };
};
export interface ReportFacts {
    purpose: string;
    scope: string;
    state: string;
    fact?: string;
    latestReply?: string;
    truncated: boolean | null;
    latestReplyTruncated: boolean | null;
    events?: {
        latestReply?: string;
        truncated: boolean | null;
        latestReplyTruncated: boolean | null;
        revision: number;
        state: string;
        text: string;
    }[];
    nextStep: string;
}
export declare function formatReportFacts(facts: ReportFacts): string;
export const memoryExtractionInstructions:string;
export function memoryExtractionPrompt(input:{entries:unknown[];memory:unknown[]}):string;
export {COLLABORATION_STATE_LABELS,formatFollowupContact,collaborationPresentation,formatClarificationAnswer,formatClarificationDispatch} from './coordination-policy.mjs';
export declare function memoryUserIntent(quote:string,operation:string):boolean;
