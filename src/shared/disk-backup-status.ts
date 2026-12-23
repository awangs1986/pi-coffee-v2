const states = ['healthy', 'running', 'retrying', 'waiting', 'warning', 'stale', 'unavailable', 'not_configured'] as const;
export type DiskBackupState = typeof states[number];

export interface BackupObservation {
  state: DiskBackupState;
  lastBackupAt: string | null;
}

export interface DiskBackupStatus extends BackupObservation {
  gitea?: BackupObservation;
}

export function backupTimestamp(value: unknown): string | null {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,9})?(Z|[+-]\d{2}:\d{2})$/.test(value)) return null;
  const timestamp = Date.parse(value);
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : null;
}

function publicObservation(value: unknown): BackupObservation | undefined {
  if (!value || typeof value !== 'object') return;
  const backup = value as Partial<DiskBackupStatus>;
  const state = states.find(candidate => candidate === backup.state);
  if (state) return {state, lastBackupAt: backupTimestamp(backup.lastBackupAt)};
}

export function publicDiskBackupStatus(value: unknown): DiskBackupStatus | undefined {
  const observation = publicObservation(value);
  if (!observation) return;
  const gitea = publicObservation((value as Partial<DiskBackupStatus>).gitea);
  return {...observation, ...(gitea ? {gitea} : {})};
}
