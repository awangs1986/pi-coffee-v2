/** Self-contained, replaceable Host admission and presentation policy. All task identifiers,
 * payloads, credentials, native execution and storage stay in the manager. */
export const hostProtocol = 1;
export const historyPageEntries = 40;
export interface HostOperation {
  kind: 'create' | 'prompt';
  engine: string;
  workspace: 'chat' | 'project';
  imageCount: number;
}

export class HostBusiness {
  decide(operation: HostOperation) {
    return {admit: ['pi', 'codex'].includes(operation.engine)
      && ['create', 'prompt'].includes(operation.kind)
      && ['chat', 'project'].includes(operation.workspace)
      && Number.isInteger(operation.imageCount) && operation.imageCount >= 0 && operation.imageCount <= 8};
  }
}
