// The staff app's screen (src/pages/staff.astro), in the browser.
//
// It shows one of four views (loading, sign in, waiting for approval, main)
// and talks to /api/staff. Opened as /staff?demo it runs against made-up data
// held in the page, so the look and flow can be tried without signing in and
// without anything being saved.

import type { Clocking, Shift, StaffState } from './clock';
import { addDays, dayLabel, hoursBetween, hoursLabel, ukParts, ukToUtc, weekStart } from './time';

type Reply = { ok: boolean; status: number; data: any };
type Api = (action: string, body?: Record<string, unknown>) => Promise<Reply>;

const REMIND_AGAIN_MINUTES = 30;
const byId = <T extends HTMLElement = HTMLElement>(id: string) => document.getElementById(id) as T;
const clock = (iso: string | Date) => ukParts(iso).time;

function element(tag: string, text = '', className = ''): HTMLElement {
  const node = document.createElement(tag);
  if (text) node.textContent = text;
  if (className) node.className = className;
  return node;
}

// ---- Talking to the server (or, in the demo, to nothing) ----

const liveApi: Api = async (action, body = {}) => {
  try {
    const response = await fetch('/api/staff', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'same-origin',
      body: JSON.stringify({ action, ...body }),
    });
    const data = await response.json().catch(() => ({}));
    return { ok: response.ok, status: response.status, data };
  } catch {
    return { ok: false, status: 0, data: { error: 'No connection. Check your signal and try again.' } };
  }
};

function demoApi(): Api {
  const start = Date.now();
  const today = ukParts(new Date()).date;
  const monday = weekStart(today);
  let nextId = 1;
  const shift = (date: string, from: string, to: string): Shift =>
    ({ id: nextId++, starts_at: ukToUtc(date, from).toISOString(), ends_at: ukToUtc(date, to).toISOString(), kind: 'shift', note: null });
  // Today's shift ends half a minute after the page opens, so the end-of-shift reminder can be seen
  const todays: Shift = {
    id: nextId++, kind: 'shift', note: null,
    starts_at: new Date(start - 4 * 3_600_000).toISOString(), ends_at: new Date(start + 30_000).toISOString(),
  };
  const shifts = [
    todays,
    ...[1, 3].map(d => shift(addDays(today, d), '09:45', '16:00')),
    ...[0, 2, 5].map(d => shift(addDays(monday, 7 + d), d === 2 ? '16:00' : '11:00', d === 2 ? '21:00' : '17:00')),
  ].sort((a, b) => a.starts_at.localeCompare(b.starts_at));
  let open: (Clocking & { shift: Shift | null }) | null = null;
  const recent: Clocking[] = [];
  let signedIn = false;

  const state = (): StaffState => ({
    now: new Date().toISOString(), firstName: 'Jess', open, shifts, recent,
    hoursThisWeek: recent.reduce((sum, c) => sum + hoursBetween(c.clock_in_at, c.clock_out_at!), 0),
    calendarToken: 'demo',
  });
  const signedInReply = (): Reply => ({ ok: true, status: 200, data: { status: 'signed-in', state: state() } });
  const refuse = (error: string): Reply => ({ ok: false, status: 409, data: { error } });

  return async (action, body = {}) => {
    await new Promise(resolve => setTimeout(resolve, 250));
    switch (action) {
      case 'state': return signedIn ? signedInReply() : { ok: true, status: 200, data: { status: 'signed-out' } };
      case 'request-code': return { ok: true, status: 200, data: { success: true } };
      case 'verify-code': signedIn = true; return { ok: true, status: 200, data: { success: true, status: 'signed-in' } };
      case 'sign-out': signedIn = false; return { ok: true, status: 200, data: { success: true } };
      case 'clock-in':
        if (open) return refuse('You are already clocked in.');
        open = {
          id: nextId++, shift_id: todays.id, shift: todays, clock_in_at: new Date().toISOString(), clock_out_at: null,
          in_location: body.position ? 'ok' : 'no-location', out_location: null, out_method: null, staying_later_at: null,
        };
        return signedInReply();
      case 'clock-out': {
        if (!open) return refuse('You are not clocked in.');
        const at = body.at ? new Date(String(body.at)) : new Date();
        if (at.getTime() <= new Date(open.clock_in_at).getTime()) return refuse('You cannot clock out before you clocked in.');
        if (at.getTime() > Date.now() + 60_000) return refuse('You cannot clock out at a time that has not come yet.');
        const { shift: _shift, ...finished } = open;
        recent.unshift({ ...finished, clock_out_at: at.toISOString(), out_method: (body.method as any) || 'now', out_location: body.position ? 'ok' : 'no-location' });
        open = null;
        return signedInReply();
      }
      case 'staying-later':
        if (open) open.staying_later_at = new Date().toISOString();
        return signedInReply();
    }
    return { ok: false, status: 400, data: { error: 'Unknown action' } };
  };
}

// ---- Location ----

interface Position { lat: number; lng: number; accuracy: number }

function currentPosition(): Promise<Position | null> {
  return new Promise(resolve => {
    if (!('geolocation' in navigator)) return resolve(null);
    navigator.geolocation.getCurrentPosition(
      p => resolve({ lat: p.coords.latitude, lng: p.coords.longitude, accuracy: p.coords.accuracy }),
      () => resolve(null),
      { enableHighAccuracy: true, timeout: 10_000, maximumAge: 30_000 }
    );
  });
}

function locationMessage(verdict: string | null | undefined, what: string): string {
  if (verdict === 'ok') return `${what}. Location confirmed: at the club.`;
  if (verdict === 'out-of-range') return `${what}. Your phone shows you away from the club, so this is flagged for the manager.`;
  if (verdict === 'no-location') return `${what}. This phone gave no location, so this is flagged for the manager. Check that location is allowed for this app.`;
  return `${what}.`;
}

// ---- The app ----

export function startStaffApp(options: { demo: boolean }) {
  const api = options.demo ? demoApi() : liveApi;
  let state: StaffState | null = null;
  let pendingEmail = '';
  let busy = false;
  let sheetOpen = false;
  let remindedFor: number | null = null;   // clocking id the "Not now" button was pressed for
  let remindAfter = 0;

  if (options.demo) byId('demo-banner').hidden = false;

  function show(view: 'loading' | 'signin' | 'pending' | 'main') {
    for (const name of ['loading', 'signin', 'pending', 'main']) byId('view-' + name).hidden = name !== view;
  }

  function notice(text: string, kind: 'info' | 'warn' = 'info') {
    const box = byId('notice');
    box.textContent = text;
    box.className = 'notice ' + kind;
    box.hidden = !text;
  }

  function fail(reply: Reply) {
    notice(reply.data?.error || 'Something went wrong. Please try again.', 'warn');
  }

  // ---- Sign in ----
  function signInError(text: string) {
    const box = byId('signin-error');
    box.textContent = text;
    box.hidden = !text;
  }

  byId<HTMLFormElement>('email-form').addEventListener('submit', async event => {
    event.preventDefault();
    const email = byId<HTMLInputElement>('email').value.trim();
    if (!email) return;
    signInError('');
    const button = byId<HTMLButtonElement>('email-button');
    button.disabled = true;
    // Signing in only works at the club, so the phone's location goes with it
    button.textContent = 'Checking you are at the club…';
    const position = await currentPosition();
    button.textContent = 'Next';
    const reply = await api('request-code', { email, position });
    button.disabled = false;
    if (!reply.ok || !reply.data.success) return signInError(reply.data?.error || 'Could not send a code. Please try again.');
    pendingEmail = email;
    byId('code-sent').textContent = options.demo
      ? 'Demonstration: no code is sent. Type any six digits.'
      : reply.data.channel === 'manager'
        ? 'Type the six-digit code the manager sent you on WhatsApp. If you have not had one, ask the manager to send it.'
        : `We have emailed a six-digit code to ${email}. Type it in here.`;
    byId('email-form').hidden = true;
    byId('code-form').hidden = false;
    byId<HTMLInputElement>('code').value = '';
    byId<HTMLInputElement>('code').focus();
  });

  byId<HTMLFormElement>('code-form').addEventListener('submit', async event => {
    event.preventDefault();
    signInError('');
    const button = byId<HTMLButtonElement>('code-button');
    button.disabled = true;
    button.textContent = 'Checking you are at the club…';
    const position = await currentPosition();
    button.textContent = 'Sign in';
    const reply = await api('verify-code', { email: pendingEmail, code: byId<HTMLInputElement>('code').value, position });
    button.disabled = false;
    if (!reply.ok || !reply.data.success) return signInError(reply.data?.error || 'That code did not work.');
    await refresh();
  });

  byId('code-back').addEventListener('click', () => {
    byId('code-form').hidden = true;
    byId('email-form').hidden = false;
    signInError('');
  });
  byId('pending-check').addEventListener('click', () => refresh());
  byId('pending-signout').addEventListener('click', signOut);
  byId('signout').addEventListener('click', () => {
    if (window.confirm('Sign out of this phone? You will need a new code to sign in again.')) signOut();
  });
  async function signOut() {
    await api('sign-out');
    state = null;
    byId('code-form').hidden = true;
    byId('email-form').hidden = false;
    show('signin');
  }

  // ---- Loading and showing the state ----
  async function refresh(quiet = false) {
    const reply = await api('state');
    if (reply.status === 0) {
      if (!quiet && !state) { show('signin'); signInError(reply.data.error); }
      return;
    }
    if (reply.data.status === 'signed-in') {
      state = reply.data.state as StaffState;
      show('main');
      render();
    } else if (reply.data.status === 'pending') {
      byId('pending-name').textContent = reply.data.firstName ? `${reply.data.firstName}, this` : 'This';
      show('pending');
    } else {
      state = null;
      show('signin');
    }
  }

  function accept(reply: Reply): boolean {
    if (reply.ok && reply.data.status === 'signed-in') {
      state = reply.data.state as StaffState;
      render();
      return true;
    }
    if (reply.status === 401 || reply.status === 403) { refresh(); return false; }
    fail(reply);
    return false;
  }

  function weekName(monday: string, thisMonday: string): string {
    if (monday === thisMonday) return 'This week';
    if (monday === addDays(thisMonday, 7)) return 'Next week';
    return 'Week of ' + dayLabel(monday).replace(/^\w+ /, '');
  }

  function render() {
    if (!state) return;
    const open = state.open;
    byId('who').textContent = `Hi ${state.firstName}`;

    const button = byId<HTMLButtonElement>('clock-button');
    button.textContent = open ? 'Clock out' : 'Clock in';
    button.className = 'big ' + (open ? 'out' : 'in');
    byId('earlier-button').hidden = !open;

    // Shifts, a week at a time, each week with its own calendar link
    const thisMonday = weekStart(ukParts(new Date()).date);
    const weeks = new Map<string, Shift[]>();
    for (const shift of state.shifts) {
      const monday = weekStart(ukParts(shift.starts_at).date);
      if (!weeks.has(monday)) weeks.set(monday, []);
      weeks.get(monday)!.push(shift);
    }
    const list = byId('shifts');
    list.replaceChildren();
    if (weeks.size === 0) list.append(element('p', 'No shifts on the rota yet.', 'muted'));
    for (const [monday, shifts] of weeks) {
      const head = element('div', '', 'week-head');
      head.append(element('h3', weekName(monday, thisMonday)));
      if (shifts.some(s => s.kind === 'shift')) {
        const link = element('a', 'Add to calendar', 'chip') as HTMLAnchorElement;
        link.href = options.demo ? '#' : `/api/staff/calendar/${state.calendarToken}?week=${monday}`;
        if (options.demo) link.addEventListener('click', e => { e.preventDefault(); notice('In the real app this adds the week\'s shifts to your phone\'s calendar.'); });
        head.append(link);
      }
      list.append(head);
      for (const shift of shifts) {
        const row = element('div', '', 'row');
        row.append(
          element('span', dayLabel(ukParts(shift.starts_at).date)),
          element('span', shift.kind === 'holiday' ? 'Holiday' : `${clock(shift.starts_at)} to ${clock(shift.ends_at)}`)
        );
        list.append(row);
      }
    }
    const subscribe = byId<HTMLAnchorElement>('subscribe');
    subscribe.hidden = options.demo || weeks.size === 0;
    subscribe.href = `webcal://${location.host}/api/staff/calendar/${state.calendarToken}.ics`;

    // Time worked this week
    const worked = byId('worked');
    worked.replaceChildren();
    if (state.recent.length === 0) worked.append(element('p', 'Nothing clocked yet this week.', 'muted'));
    for (const c of state.recent) {
      const row = element('div', '', 'row');
      row.append(
        element('span', `${dayLabel(ukParts(c.clock_in_at).date)}, ${clock(c.clock_in_at)} to ${clock(c.clock_out_at!)}`),
        element('span', hoursLabel(hoursBetween(c.clock_in_at, c.clock_out_at!)))
      );
      worked.append(row);
    }
    if (state.recent.length) {
      const total = element('div', '', 'row total');
      total.append(element('span', 'Total'), element('span', hoursLabel(state.hoursThisWeek)));
      worked.append(total);
    }
    tick();
  }

  // ---- The clock face, the status lines and the end-of-shift reminder: once a second ----
  function tick() {
    const now = new Date();
    const { time } = ukParts(now);
    const [hour, minute] = time.split(':').map(Number);
    const second = now.getSeconds();
    byId('hand-hour').setAttribute('transform', `rotate(${(hour % 12) * 30 + minute * 0.5} 100 100)`);
    byId('hand-minute').setAttribute('transform', `rotate(${minute * 6 + second * 0.1} 100 100)`);
    byId('hand-second').setAttribute('transform', `rotate(${second * 6} 100 100)`);
    byId('digital').textContent = time;
    if (!state) return;

    const open = state.open;
    const arc = byId('worked-arc');
    if (open) {
      // A green band round the face from clock-in to now (one lap is twelve hours)
      const started = new Date(open.clock_in_at);
      const startParts = ukParts(started).time.split(':').map(Number);
      const startAngle = (startParts[0] % 12) * 30 + startParts[1] * 0.5;
      const sweep = Math.min(359.9, (hoursBetween(started, now) / 12) * 360);
      const point = (angle: number) => {
        const r = (angle - 90) * Math.PI / 180;
        return `${(100 + 88 * Math.cos(r)).toFixed(2)} ${(100 + 88 * Math.sin(r)).toFixed(2)}`;
      };
      arc.setAttribute('d', `M ${point(startAngle)} A 88 88 0 ${sweep > 180 ? 1 : 0} 1 ${point(startAngle + sweep)}`);
      arc.style.display = '';
      byId('status').textContent = `Clocked in at ${clock(open.clock_in_at)}`;
      const ends = open.shift ? `, shift ends ${clock(open.shift.ends_at)}` : '';
      byId('status-sub').textContent = `${hoursLabel(hoursBetween(started, now))} so far${ends}`;
    } else {
      arc.style.display = 'none';
      byId('status').textContent = 'Not clocked in';
      const next = state.shifts.find(s => s.kind === 'shift' && new Date(s.ends_at) > now);
      const today = ukParts(now).date;
      byId('status-sub').textContent = next
        ? `${ukParts(next.starts_at).date === today ? 'Today' : dayLabel(ukParts(next.starts_at).date)}: ${clock(next.starts_at)} to ${clock(next.ends_at)}`
        : 'No shift on the rota';
    }

    // The shift has ended and they are still clocked in: ask
    if (open?.shift && !sheetOpen && !busy && now >= new Date(open.shift.ends_at)) {
      const snoozedUntil = open.staying_later_at ? new Date(open.staying_later_at).getTime() + REMIND_AGAIN_MINUTES * 60_000 : 0;
      const dismissedUntil = remindedFor === open.id ? remindAfter : 0;
      if (now.getTime() >= Math.max(snoozedUntil, dismissedUntil)) endOfShiftSheet();
    }
  }

  // ---- Sheets (the panels that slide up to ask a question) ----
  function openSheet(title: string, ...content: HTMLElement[]) {
    sheetOpen = true;
    const body = byId('sheet-body');
    body.replaceChildren(element('h2', title), ...content);
    byId('sheet').hidden = false;
  }
  function closeSheet() {
    sheetOpen = false;
    byId('sheet').hidden = true;
  }
  function sheetButton(label: string, className: string, onClick: () => void): HTMLButtonElement {
    const button = element('button', label, className) as HTMLButtonElement;
    button.type = 'button';
    button.addEventListener('click', onClick);
    return button;
  }

  /** The instant a typed clock time means: the latest such time that is after clock-in and not in the future. */
  function instantFor(hhmm: string, clockedIn: Date): { at?: Date; error?: string } {
    if (!/^\d{2}:\d{2}$/.test(hhmm)) return { error: 'Choose a time.' };
    const now = new Date();
    const today = ukParts(now).date;
    for (const date of [today, addDays(today, -1)]) {
      const candidate = ukToUtc(date, hhmm);
      if (candidate.getTime() > now.getTime() + 60_000) continue;
      if (candidate.getTime() <= clockedIn.getTime()) return { error: `That is before you clocked in at ${clock(clockedIn)}.` };
      return { at: candidate };
    }
    return { error: 'That time has not come yet.' };
  }

  function timeQuestion(prompt: string, hint: string, method: (at: Date) => string): HTMLElement[] {
    const input = element('input') as HTMLInputElement;
    input.type = 'time';
    input.value = clock(new Date());
    input.className = 'time-input';
    const error = element('p', '', 'error');
    error.hidden = true;
    const save = sheetButton('Clock out at this time', 'big out', async () => {
      const chosen = instantFor(input.value, new Date(state!.open!.clock_in_at));
      if (!chosen.at) { error.textContent = chosen.error!; error.hidden = false; return; }
      await clockOut({ at: chosen.at.toISOString(), method: method(chosen.at) }, `Clocked out at ${clock(chosen.at)}`);
    });
    return [element('p', prompt), input, element('p', hint, 'muted'), error, save, sheetButton('Cancel', 'link', closeSheet)];
  }

  function endOfShiftSheet() {
    const open = state!.open!;
    const shiftEnd = new Date(open.shift!.ends_at);
    const onTimePossible = shiftEnd.getTime() > new Date(open.clock_in_at).getTime();
    openSheet(
      `Your shift ended at ${clock(shiftEnd)}`,
      element('p', 'You are still clocked in. When did you finish?'),
      ...(onTimePossible ? [sheetButton(`I finished at ${clock(shiftEnd)}`, 'big in', () =>
        clockOut({ at: shiftEnd.toISOString(), method: 'on-time' }, `Clocked out at ${clock(shiftEnd)}`))] : []),
      sheetButton('Worked later', 'big later', workedLaterSheet),
      sheetButton('Not now', 'link', () => {
        remindedFor = open.id;
        remindAfter = Date.now() + 5 * 60_000;
        closeSheet();
      })
    );
  }

  function workedLaterSheet() {
    const open = state!.open!;
    const shiftEnd = open.shift ? new Date(open.shift.ends_at) : null;
    openSheet(
      'Worked later',
      sheetButton('I am still working', 'big later', async () => {
        closeSheet();
        busy = true;
        const reply = await api('staying-later');
        busy = false;
        if (accept(reply)) notice(`Thanks. You are still clocked in; we will ask again in ${REMIND_AGAIN_MINUTES} minutes.`);
      }),
      element('p', 'or', 'or'),
      ...timeQuestion('I have finished. I stopped at:', `Any time after you clocked in at ${clock(open.clock_in_at)}.`,
        at => (shiftEnd && at > shiftEnd ? 'later' : 'earlier'))
    );
  }

  async function clockOut(extra: Record<string, unknown>, done: string) {
    closeSheet();
    busy = true;
    notice('Clocking out…');
    const position = await currentPosition();
    const reply = await api('clock-out', { ...extra, position });
    busy = false;
    if (accept(reply)) notice(locationMessage(state!.recent[0]?.out_location, done), state!.recent[0]?.out_location === 'ok' ? 'info' : 'warn');
  }

  byId('clock-button').addEventListener('click', async () => {
    if (busy || !state) return;
    if (state.open) {
      const now = new Date();
      return openSheet(
        `Clock out now, at ${clock(now)}?`,
        sheetButton('Clock out', 'big out', () => clockOut({}, `Clocked out at ${clock(new Date())}`)),
        sheetButton('Cancel', 'link', closeSheet)
      );
    }
    busy = true;
    byId<HTMLButtonElement>('clock-button').disabled = true;
    notice('Checking your location…');
    const position = await currentPosition();
    const reply = await api('clock-in', { position });
    busy = false;
    byId<HTMLButtonElement>('clock-button').disabled = false;
    if (accept(reply)) {
      const verdict = state!.open?.in_location;
      notice(locationMessage(verdict, `Clocked in at ${clock(state!.open!.clock_in_at)}`), verdict === 'ok' || verdict === 'unchecked' ? 'info' : 'warn');
    }
  });

  byId('earlier-button').addEventListener('click', () => {
    if (!state?.open) return;
    openSheet('Finished earlier', ...timeQuestion('What time did you finish?',
      `Any time after you clocked in at ${clock(state.open.clock_in_at)}.`,
      at => (state!.open!.shift && at > new Date(state!.open!.shift.ends_at) ? 'later' : 'earlier')));
  });
  byId('sheet').addEventListener('click', event => { if (event.target === byId('sheet')) closeSheet(); });

  // ---- Adding the app to the home screen ----
  const standalone = window.matchMedia('(display-mode: standalone)').matches || (navigator as any).standalone === true;
  let dismissed = false;
  try { dismissed = localStorage.getItem('avgc-staff-install-dismissed') === '1'; } catch { /* private window */ }
  if (!standalone && !dismissed) {
    const card = byId('install-card');
    const isIos = /iPhone|iPad|iPod/.test(navigator.userAgent);
    if (isIos) {
      byId('install-text').textContent = 'Put this app on your home screen: tap the Share button at the bottom of Safari, then "Add to Home Screen".';
      byId('install-button').hidden = true;
      card.hidden = false;
    }
    window.addEventListener('beforeinstallprompt', (event: any) => {
      event.preventDefault();
      byId('install-text').textContent = 'Put this app on your home screen so it opens like any other app.';
      byId('install-button').hidden = false;
      byId('install-button').onclick = async () => { await event.prompt(); card.hidden = true; };
      card.hidden = false;
    });
    byId('install-dismiss').addEventListener('click', () => {
      card.hidden = true;
      try { localStorage.setItem('avgc-staff-install-dismissed', '1'); } catch { /* private window */ }
    });
    window.addEventListener('appinstalled', () => { card.hidden = true; });
  }
  if ('serviceWorker' in navigator && !options.demo) {
    navigator.serviceWorker.register('/staff-sw.js', { scope: '/staff' }).catch(() => { /* the app works without it */ });
  }

  // ---- Go ----
  setInterval(tick, 1000);
  setInterval(() => { if (state && !document.hidden && !sheetOpen && !busy) refresh(true); }, 60_000);
  document.addEventListener('visibilitychange', () => { if (!document.hidden && state && !sheetOpen && !busy) refresh(true); });
  tick();
  refresh();
}
