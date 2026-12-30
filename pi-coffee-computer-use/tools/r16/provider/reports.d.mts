export interface ReportBinding {
  readonly scope:string;
  readonly task:string;
}
export interface ReportFields {
  readonly expected?:string;
  readonly actual?:string;
  readonly cause?:string;
  readonly evidence?:string;
  readonly outcome?:string;
  readonly confidence?:'suspected'|'verified'|'unknown';
  readonly resolutionOperationId?:string;
}
export type ReportInput=ReportFields & (
  | {readonly eventId:string;readonly operationId?:never}
  | {readonly operationId:string;readonly eventId?:never}
);
export interface ReportFilters {
  readonly eventId?:string;
  readonly operationId?:string;
  readonly code?:string;
}
export interface ReportEvent {
  readonly eventId:string;
  readonly kind:'failure'|'business'|'permission'|'stop';
  readonly system:{
    readonly at:string;
    readonly version:string;
    readonly tool:string;
    readonly phase?:string;
    readonly code?:string;
    readonly status:string;
    readonly dispatch?:string;
    readonly operationId?:string;
    readonly deviceOperationId?:string;
  };
  readonly notes:ReadonlyArray<ReportFields & {readonly at:string}>;
}
export interface ReportStore {
  record(binding:ReportBinding,request:{readonly name:string;readonly operationId?:string},
    reply:{readonly status:string;readonly phase?:string;readonly reason?:string;readonly result?:Readonly<Record<string,unknown>>}
  ):Promise<{eventId:string}|undefined>;
  report(binding:ReportBinding,input:ReportInput):Promise<{eventId:string}>;
  list(binding:ReportBinding,filters?:ReportFilters):Promise<ReportEvent[]>;
}
export declare function createReports(root:string):ReportStore;
