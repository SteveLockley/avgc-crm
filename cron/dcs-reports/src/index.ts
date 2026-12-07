// Starts the daily fetch of the payroll bureau's reports in the CRM. All the
// logic lives in the CRM (src/pages/api/dcs-reports.ts and
// src/lib/staff/dcs-reports.ts); this only makes the call. The CRM records
// every check and emails the manager when it starts failing.

interface Env {
  TARGET_URL: string;
  DCS_SYNC_SECRET: string;
}

async function run(env: Env): Promise<Response> {
  const res = await fetch(env.TARGET_URL, {
    method: 'POST',
    headers: {
      'Authorization': `Bearer ${env.DCS_SYNC_SECRET}`,
      'Content-Type': 'application/json',
      'User-Agent': 'avgc-dcs-reports-cron',
    },
    body: '{}',
  });
  const text = await res.text();
  console.log(`DCS reports → ${res.status}: ${text.slice(0, 2000)}`);
  return new Response(text, { status: res.status, headers: { 'Content-Type': 'application/json' } });
}

export default {
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext) {
    ctx.waitUntil(run(env));
  },

  // Manual trigger for testing: GET /run with the same bearer.
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname !== '/run') return new Response('avgc-dcs-reports-cron', { status: 200 });
    if (request.headers.get('authorization') !== `Bearer ${env.DCS_SYNC_SECRET}`) {
      return new Response('Unauthorized', { status: 401 });
    }
    return run(env);
  },
};
