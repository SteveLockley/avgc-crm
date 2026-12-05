// Which backups to keep. Without a rule the Backups folder grows by one copy of
// the database every night.

import { backupTime } from './format';

export interface RetentionPolicy {
  /** Keep the newest backup from each of this many most recent days that have one. */
  daily: number;
  /** Keep the newest backup from each of this many most recent months that have one. */
  monthly: number;
  /** Never remove anything younger than this, e.g. a backup taken just before a change. */
  graceHours: number;
}

export const RETENTION: RetentionPolicy = { daily: 30, monthly: 12, graceHours: 48 };

/**
 * Names of the backups that fall outside the policy, oldest first. Names that
 * are not backups written by this system are never returned.
 */
export function backupsToPrune(names: string[], now: Date, policy: RetentionPolicy = RETENTION): string[] {
  const backups = names
    .map(name => ({ name, time: backupTime(name) }))
    .filter((b): b is { name: string; time: Date } => b.time !== null)
    .sort((a, b) => b.time.getTime() - a.time.getTime() || b.name.localeCompare(a.name));

  const keep = new Set<string>();
  const days = new Set<string>();
  const months = new Set<string>();
  for (const backup of backups) {
    const iso = backup.time.toISOString();
    const day = iso.slice(0, 10);
    const month = iso.slice(0, 7);
    // Newest first, so the first backup seen for a day or month is its newest
    if (!days.has(day) && days.size < policy.daily) { days.add(day); keep.add(backup.name); }
    if (!months.has(month) && months.size < policy.monthly) { months.add(month); keep.add(backup.name); }
    if (now.getTime() - backup.time.getTime() < policy.graceHours * 3_600_000) keep.add(backup.name);
  }
  return backups.filter(b => !keep.has(b.name)).map(b => b.name).reverse();
}
