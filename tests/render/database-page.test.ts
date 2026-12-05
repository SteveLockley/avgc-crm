// The backup panel on the Database page, rendered for each state it can be in.
import { describe, it, expect, beforeEach } from 'vitest';
import { experimental_AstroContainer as AstroContainer } from 'astro/container';
import Database from 'better-sqlite3';
import * as fs from 'fs';
import * as path from 'path';
import Page from '../../src/pages/admin/database/index.astro';
import { fakeD1 } from '../helpers/fake-d1';

let raw: Database.Database;
beforeEach(() => {
  raw = new Database(':memory:');
  raw.exec(`CREATE TABLE members (id INTEGER PRIMARY KEY, surname TEXT); INSERT INTO members (surname) VALUES ('Archer');`);
  raw.exec(fs.readFileSync(path.join(__dirname, '..', '..', 'migrations', '070_backup_runs.sql'), 'utf8'));
});

async function render(email = 'steve.lockley@alnmouthvillage.golf') {
  const container = await AstroContainer.create();
  const response = await container.renderToResponse(Page, {
    request: new Request('http://localhost/admin/database'),
    locals: { runtime: { env: { DB: fakeD1(raw) } }, user: { email, name: 'T', role: 'admin' } },
  });
  return response.text();
}

const run = (startedAt: string, status: string, extra: Record<string, unknown> = {}) => {
  const row = { started_at: startedAt, finished_at: startedAt, source: 'scheduled', status, folder: 'avgc-backup-x', table_count: 78, row_count: 44561, byte_count: 22_000_000, part_count: 14, pruned_count: 1, error: null, ...extra };
  raw.prepare(`INSERT INTO backup_runs (${Object.keys(row).join(', ')}) VALUES (${Object.keys(row).map(() => '?').join(', ')})`).run(...Object.values(row));
};
const hoursAgo = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();

describe('Database page backup panel', () => {
  it('shows the last good backup and the recent runs', async () => {
    run(hoursAgo(30), 'success');
    run(hoursAgo(6), 'success', { source: 'manual', actor: 'steve.lockley@alnmouthvillage.golf' });
    const html = await render();
    expect(html).toContain('bk-status-ok');
    expect(html).toContain('Last good backup: ');
    expect(html).toContain('44,561 rows in 78 tables, 22.0 MB');
    expect(html).toContain('the last 30 daily and 12 monthly backups are kept');
    expect(html).toContain('Recent backups');
    expect(html).toContain('Nightly');
    expect(html).toContain('Manual');
    expect(html).toContain('id="restore-dialog"');
  });

  it('warns when the nightly backup has been failing', async () => {
    run(hoursAgo(80), 'success');
    run(hoursAgo(8), 'failed', { error: 'Microsoft sign-in failed (401)', row_count: null, byte_count: null });
    const html = await render();
    expect(html).toContain('bk-status-warn');
    expect(html).toContain('more than 36 hours ago');
    expect(html).toContain('failed: Microsoft sign-in failed (401)');
  });

  it('says so when nothing has been recorded, or the record table is missing', async () => {
    expect(await render()).toContain('No backup has been recorded');
    raw.exec('DROP TABLE backup_runs');
    const html = await render();
    expect(html).toContain('Backups are not being recorded yet');
    expect(html).toContain('070_backup_runs.sql');
  });

  it('hides backup and restore from other admins', async () => {
    run(hoursAgo(6), 'success');
    const html = await render('manager@alnmouthvillage.golf');
    expect(html).not.toContain('id="backup-status"');
    expect(html).not.toContain('id="restore-dialog"');
    expect(html).not.toContain('id="backup-btn"');
  });
});
