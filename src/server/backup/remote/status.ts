// `foliwake data backup-status`: is there a good copy, and is it new enough? From the state file, or from the bucket,
// which knows better: a copy can be gone there. Asked are its presence and its size; its bytes are not read again, which
// only a fetch does.
import path from 'node:path';

import { DataBackupError } from '../data-files.js';
import { BackupBucket } from './backup-bucket.js';
import { type Patience, patience } from './patience.js';
import { type Copy, type CopyRecord, isInFuture } from './record.js';
import { readBackupSettings } from './settings.js';
import { STATE_FILE, readStateFile } from './state-file.js';

export const DEFAULT_MAX_AGE_HOURS = 30;
const HOUR = 60 * 60_000;

export interface StatusRequest {
  /** The folder of the state file. */
  stateDir?: string | null;
  /** With it the bucket is asked. */
  settingsFile?: string | null;
  maxAgeHours?: number;
  patience?: Partial<Patience>;
}

/** `none`: no copy was ever read back. `gone`: the bucket does not have it any more, or a file of another size. */
export type StatusVerdict = 'good' | 'none' | 'old' | 'future' | 'gone';

export interface BackupStatus {
  verdict: StatusVerdict;
  /** Where this is known from. */
  from: 'bucket' | 'state';
  instance: string | null;
  maxAgeHours: number;
  /** Of the archive in the last good copy. */
  ageHours: number | null;
  readBack: Copy | null;
  uploaded: Copy | null;
  rehearsed: Copy | null;
  monthly: Copy | null;
}

function verdictOf(good: Copy | null, now: Date, maxAgeHours: number): StatusVerdict {
  if (good === null) return 'none';
  if (isInFuture(good.madeAt, now)) return 'future';
  return now.getTime() - Date.parse(good.madeAt) > maxAgeHours * HOUR ? 'old' : 'good';
}

function statusOf(known: CopyRecord | null, from: BackupStatus['from'], now: Date, maxAgeHours: number): BackupStatus {
  const { instance = null, readBack = null, uploaded = null, rehearsed = null, monthly = null } = known ?? {};
  const age = readBack === null ? null : (now.getTime() - Date.parse(readBack.madeAt)) / HOUR;
  return {
    verdict: verdictOf(readBack, now, maxAgeHours),
    from,
    instance,
    maxAgeHours,
    ageHours: age === null ? null : Math.round(age * 10) / 10,
    readBack,
    uploaded,
    rehearsed,
    monthly,
  };
}

async function askBucket(settingsFile: string, options: Patience, maxAgeHours: number): Promise<BackupStatus> {
  const bucket = new BackupBucket(readBackupSettings(settingsFile), options);
  const status = statusOf(await bucket.record(), 'bucket', options.clock.now(), maxAgeHours);
  if (status.readBack === null) return status;
  const size = await bucket.sizeOf(status.readBack.object);
  return size === status.readBack.bytes ? status : { ...status, verdict: 'gone' };
}

export async function backupStatus(request: StatusRequest): Promise<BackupStatus> {
  const { stateDir = null, settingsFile = null, maxAgeHours = DEFAULT_MAX_AGE_HOURS } = request;
  const options = patience(request.patience);
  if (settingsFile !== null) return askBucket(settingsFile, options, maxAgeHours);
  if (stateDir === null) throw new DataBackupError(`Name the folder of ${STATE_FILE}, or the settings of the bucket.`);
  return statusOf(readStateFile(path.join(stateDir, STATE_FILE), null), 'state', options.clock.now(), maxAgeHours);
}
