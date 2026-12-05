// Starts the nightly database backup in the CRM. All the logic lives in the
// CRM (src/pages/api/backup.ts and src/lib/backup); this only makes the call.
// The CRM records every run and emails an admin if a scheduled one fails.

interface Env {
  TARGET_URL: string;
  BACKUP_SECRET: string;
}

async function run(env: Env): Promise<Response> {
  const res = await fetch(env.TARGET_URL, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${env.BACKUP_SECRET}`,
      'Content-Type': 'application/json',
      'User-Agent': 'avgc-nightly-backup-cron',
    },
    body: '{}',
  });
  const text = await res.text();
  console.log(`nightly backup → ${res.status}: ${text.slice(0, 2000)}`);
  return new Response(text, { status: res.status, headers: { 'Content-Type': 'application/json' } });
}

export default {
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(run(env));
  },

  // Manual trigger for testing: GET /run with the same bearer.
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== '/run') return new Response('avgc-nightly-backup-cron', { status: 200 });
    if (request.headers.get('authorization') !== `Bearer ${env.BACKUP_SECRET}`) {
      return new Response('Unauthorized', { status: 401 });
    }
    return run(env);
  },
};
