import { describe, expect, it } from 'vitest';
import { ALERT_TEXT, Fop1 } from '../src';
import type { AlertCode, FopClcw, FopDirective, FopEvent, FopNotification, FopSnapshot, FopState, FopTrace, FopTransmit } from '../src';

// Table 5-1 as read from the rendered pages 5-16 to 5-22 of the book. A row has the cells S1 to S6: actions, then the next state.
// "na" is "Not Applicable". A cell that repeats the one before it is written as a quote mark.
const TABLE: Record<FopEvent, string> = {
  E1: 'ignore >1 | alert synch >6 | " | confirm, cancel-timer >1 | confirm, release-bc, cancel-timer >1 | ignore >6',
  E2: 'remove, cancel-timer, look-fdu >1 | " | " | na | na | ignore >6',
  E3: 'alert CLCW >6 | " | " | " | " | ignore >6',
  E4: 'alert synch >6 | " | " | " | ignore >5 | ignore >6',
  E5: 'ignore >1 | alert synch >6 | " | na | na | ignore >6',
  E6: 'remove, look-fdu >1 | " | " | na | na | ignore >6',
  E7: 'alert CLCW >6 | " | " | na | na | ignore >6',
  E101: 'remove, alert limit >6 | " | " | na | na | ignore >6',
  E102: 'alert limit >6 | " | " | na | na | ignore >6',
  E8: 'remove, retransmit, look-fdu >2 | " | " | na | na | ignore >6',
  E9: 'remove >3 | " | " | na | na | ignore >6',
  E10: 'retransmit, look-fdu >2 | ignore >2 | retransmit, look-fdu >2 | na | na | ignore >6',
  E11: 'ignore >3 | " | " | na | na | ignore >6',
  E12: 'ignore >2 | " | " | na | na | ignore >6',
  E103: 'ignore >3 | " | " | na | na | ignore >6',
  E13: 'alert NN(R) >6 | " | " | " | ignore >5 | ignore >6',
  E14: 'alert lockout >6 | " | " | " | ignore >5 | ignore >6',
  E15: 'alert CLCW >6 | " | " | " | " | ignore >6',
  E16: 'retransmit, look-fdu >1 | retransmit, look-fdu >2 | ignore >3 | alert T1 >6 | retransmit, look-directive >5 | na',
  E104: 'retransmit, look-fdu >1 | retransmit, look-fdu >2 | ignore >3 | suspend 4 >6 | retransmit, look-directive >5 | na',
  E17: 'alert T1 >6 | " | " | " | " | na',
  E18: 'suspend 1 >6 | suspend 2 >6 | suspend 3 >6 | suspend 4 >6 | alert T1 >6 | na',
  E19: 'add-wait, look-fdu >1 | add-wait, look-fdu >2 | add-wait >3 | reject >4 | reject >5 | reject >6',
  E20: 'reject >1 | reject >2 | reject >3 | reject >4 | reject >5 | reject >6',
  E21: 'accept, transmit-bd >1 | accept, transmit-bd >2 | accept, transmit-bd >3 | accept, transmit-bd >4 | accept, transmit-bd >5 | accept, transmit-bd >6',
  E22: 'reject >1 | reject >2 | reject >3 | reject >4 | reject >5 | reject >6',
  E23: 'reject >1 | reject >2 | reject >3 | reject >4 | reject >5 | accept, initialize, confirm >1',
  E24: 'reject >1 | reject >2 | reject >3 | reject >4 | reject >5 | accept, initialize, start-timer >4',
  E25: 'reject >1 | reject >2 | reject >3 | reject >4 | reject >5 | accept, initialize, transmit-unlock >5',
  E26: 'reject >1 | reject >2 | reject >3 | reject >4 | reject >5 | reject >6',
  E27: 'reject >1 | reject >2 | reject >3 | reject >4 | reject >5 | accept, initialize, set-sequence, transmit-set-vr >5',
  E28: 'reject >1 | reject >2 | reject >3 | reject >4 | reject >5 | reject >6',
  E29: 'accept, alert term, confirm >6 | " | " | " | " | accept, confirm >6',
  E30: 'reject >1 | reject >2 | reject >3 | reject >4 | reject >5 | reject >6',
  E31: 'na | na | na | na | na | accept, resume, confirm >1',
  E32: 'na | na | na | na | na | accept, resume, confirm >2',
  E33: 'na | na | na | na | na | accept, resume, confirm >3',
  E34: 'na | na | na | na | na | accept, resume, confirm >4',
  E35: 'reject >1 | reject >2 | reject >3 | reject >4 | reject >5 | accept, set-sequence, confirm >6',
  E36: 'accept, set window, confirm >1 | accept, set window, confirm >2 | accept, set window, confirm >3 | accept, set window, confirm >4 | accept, set window, confirm >5 | accept, set window, confirm >6',
  E37: 'accept, set t1Ms, confirm >1 | accept, set t1Ms, confirm >2 | accept, set t1Ms, confirm >3 | accept, set t1Ms, confirm >4 | accept, set t1Ms, confirm >5 | accept, set t1Ms, confirm >6',
  E38: 'accept, set limit, confirm >1 | accept, set limit, confirm >2 | accept, set limit, confirm >3 | accept, set limit, confirm >4 | accept, set limit, confirm >5 | accept, set limit, confirm >6',
  E39: 'accept, set timeoutType, confirm >1 | accept, set timeoutType, confirm >2 | accept, set timeoutType, confirm >3 | accept, set timeoutType, confirm >4 | accept, set timeoutType, confirm >5 | accept, set timeoutType, confirm >6',
  E40: 'reject >1 | reject >2 | reject >3 | reject >4 | reject >5 | reject >6',
  E41: 'ad-ready, look-fdu >1 | ad-ready, look-fdu >2 | ad-ready >3 | ad-ready >4 | ad-ready >5 | ad-ready >6',
  E42: 'alert LLIF >6 | " | " | " | " | "',
  E43: 'bc-ready >1 | bc-ready >2 | bc-ready >3 | bc-ready >4 | bc-ready, look-directive >5 | bc-ready >6',
  E44: 'alert LLIF >6 | " | " | " | " | "',
  E45: 'bd-ready, accept >1 | bd-ready, accept >2 | bd-ready, accept >3 | bd-ready, accept >4 | bd-ready, accept >5 | bd-ready, accept >6',
  E46: 'alert LLIF >6 | " | " | " | " | "',
};

interface Cell { actions: string[]; next: number }
function cell(event: FopEvent, state: FopState): Cell | null {
  const parts = TABLE[event].split(' | ');
  expect(parts).toHaveLength(6);
  let at = state - 1;
  while (parts[at] === '"') at--;
  const text = parts[at] as string;
  if (text === 'na') return null;
  const [actions, next] = text.split(' >') as [string, string];
  return { actions: actions.split(', '), next: Number(next) };
}

type Snap = FopSnapshot<string>;
type Ad = { type: 'AD'; id: string; fdu: string; ns: number; again: boolean };
const NOW = 1000;
const T1 = 700;
const ad = (ns: number, again = false): Ad => ({ type: 'AD', id: `u${ns}`, fdu: `data ${ns}`, ns, again });

/** A normal situation for each state. S1 to S3: 254, 255 and 0 are sent, one unit waits, and the window of 3 is full. */
function start(state: FopState): Snap {
  const active = state <= 3;
  return {
    state, vs: 1, nnr: active ? 254 : 1,
    wait: active ? { id: 'w', fdu: 'data w' } : null,
    sent: active ? [ad(254), ad(255), ad(0)] : state === 5 ? [{ type: 'BC', control: { type: 'unlock' }, again: false }] : [],
    adReady: true, bcReady: true, bdReady: true, bdId: null, transmissions: active ? 2 : 1, suspended: 0,
    timerAt: state === 6 ? null : NOW + 300,
    parameters: { window: 3, t1Ms: T1, limit: 3, timeoutType: 0 },
    initiating: state === 4 ? { type: 'init-ad-clcw' } : state === 5 ? { type: 'init-ad-unlock' } : null, lastAlert: null,
  };
}

interface Stimulus { change?(s: Snap): void; now?: number; fire(f: Fop1<string>, now: number): void; service?: 'AD' | 'BD'; id?: string; directive?: FopDirective }
const clcw = (reportValue: number, flags: Partial<FopClcw> = {}, change?: (s: Snap) => void): Stimulus =>
  ({ change, fire: (f, now) => f.clcw({ lockout: false, wait: false, retransmit: false, reportValue, ...flags }, now) });
const directive = (d: FopDirective, change?: (s: Snap) => void): Stimulus => ({ change, directive: d, fire: (f, now) => f.directive(d, now) });
const expiry = (timeoutType: 0 | 1, transmissions: number): Stimulus => ({
  now: NOW + 300, fire: (f, now) => f.tick(now),
  // The limit is 3 in every start situation.
  change: (s) => { s.parameters.timeoutType = timeoutType; s.transmissions = transmissions; },
});
const allAcknowledged = (s: Snap): void => { s.sent = s.sent.filter((f) => f.type === 'BC'); s.nnr = s.vs; };
const once = (s: Snap): void => { s.parameters.limit = 1; };
const atLimit = (s: Snap): void => { s.transmissions = 3; };
/** S4 to S6 with NN(R) left behind by a purge, so that the events with N(R) < V(S) can come there at all. */
const stale = (change?: (s: Snap) => void) => (s: Snap): void => { s.nnr = 254; change?.(s); };
const suspendedIn = (n: 1 | 2 | 3 | 4) => (s: Snap): void => {
  const home = start(n);
  Object.assign(s, { suspended: n, vs: home.vs, nnr: home.nnr, sent: home.sent, wait: home.wait, initiating: home.initiating });
};

const STIMULI: Record<FopEvent, Stimulus> = {
  E1: clcw(1, {}, allAcknowledged),
  E2: clcw(1, {}, stale()),
  E3: clcw(1, { wait: true }),
  E4: clcw(1, { retransmit: true }),
  E5: clcw(254, {}, stale()),
  E6: clcw(0, {}, stale()),
  E7: clcw(0, { wait: true }, stale()),
  E101: clcw(0, { retransmit: true }, stale(once)),
  E102: clcw(254, { retransmit: true }, stale(once)),
  E8: clcw(0, { retransmit: true }, stale()),
  E9: clcw(0, { retransmit: true, wait: true }, stale()),
  E10: clcw(254, { retransmit: true }, stale()),
  E11: clcw(254, { retransmit: true, wait: true }, stale()),
  E12: clcw(254, { retransmit: true }, stale(atLimit)),
  E103: clcw(254, { retransmit: true, wait: true }, stale(atLimit)),
  E13: clcw(2),
  E14: clcw(1, { lockout: true, wait: true, retransmit: true }),
  E15: { fire: (f, now) => f.clcw(null, now) },
  E16: expiry(0, 2),
  E104: expiry(1, 2),
  E17: expiry(0, 3),
  E18: expiry(1, 3),
  E19: { service: 'AD', id: 'x', change: (s) => { s.wait = null; }, fire: (f, now) => f.requestAd('x', 'data x', now) },
  E20: { service: 'AD', id: 'x', change: (s) => { if (s.state === 6) suspendedIn(1)(s); }, fire: (f, now) => f.requestAd('x', 'data x', now) },
  E21: { service: 'BD', id: 'x', fire: (f, now) => f.requestBd('x', 'data x', now) },
  E22: { service: 'BD', id: 'x', change: (s) => { s.bdReady = false; s.bdId = 'b'; }, fire: (f, now) => f.requestBd('x', 'data x', now) },
  E23: directive({ type: 'init-ad' }),
  E24: directive({ type: 'init-ad-clcw' }),
  E25: directive({ type: 'init-ad-unlock' }),
  E26: directive({ type: 'init-ad-unlock' }, (s) => { s.bcReady = false; }),
  E27: directive({ type: 'init-ad-set-vr', value: 77 }),
  E28: directive({ type: 'init-ad-set-vr', value: 77 }, (s) => { s.bcReady = false; }),
  E29: directive({ type: 'terminate' }),
  E30: directive({ type: 'resume' }),
  E31: directive({ type: 'resume' }, suspendedIn(1)),
  E32: directive({ type: 'resume' }, suspendedIn(2)),
  E33: directive({ type: 'resume' }, suspendedIn(3)),
  E34: directive({ type: 'resume' }, suspendedIn(4)),
  E35: directive({ type: 'set-vs', value: 77 }),
  E36: directive({ type: 'set-window', value: 200 }),
  E37: directive({ type: 'set-t1', value: 200 }),
  E38: directive({ type: 'set-limit', value: 200 }),
  E39: directive({ type: 'set-timeout-type', value: 1 }),
  E40: directive({ type: 'set-window', value: 0 }),
  E41: { change: (s) => { s.adReady = false; }, fire: (f, now) => f.lowerAccept('AD', now) },
  E42: { change: (s) => { s.adReady = false; }, fire: (f, now) => f.lowerReject('AD', now) },
  E43: { change: (s) => { s.bcReady = false; for (const f of s.sent) f.again = true; }, fire: (f, now) => f.lowerAccept('BC', now) },
  E44: { change: (s) => { s.bcReady = false; }, fire: (f, now) => f.lowerReject('BC', now) },
  E45: { service: 'BD', id: 'b', change: (s) => { s.bdReady = false; s.bdId = 'b'; }, fire: (f, now) => f.lowerAccept('BD', now) },
  E46: { service: 'BD', id: 'b', change: (s) => { s.bdReady = false; s.bdId = 'b'; }, fire: (f, now) => f.lowerReject('BD', now) },
};

/** What happened: requests to the lower layer and notifications, each as one line. */
function line(n: FopNotification): string {
  switch (n.type) {
    case 'fdu-accept': return `accept ${n.service} ${n.id}`;
    case 'fdu-reject': return `reject ${n.service} ${n.id}`;
    case 'fdu-confirm': return `confirm ${n.id}`;
    case 'fdu-negative-confirm': return `negative ${n.id}`;
    case 'alert': return `alert ${n.code} S${n.state} ${n.event} sent ${n.sent.join()} waiting ${n.waiting.join()}`;
    case 'suspend': return `suspend ${n.state}`;
    default: return `${n.type} ${n.directive.type}`;
  }
}
const sentLine = (t: FopTransmit<string>): string =>
  t.type === 'BC' ? `BC ${JSON.stringify(t.control)} ${t.retransmission}` : `${t.type} ${t.id} ${t.type === 'AD' ? t.ns : '-'} ${t.fdu} ${t.retransmission}`;

/** The actions of section 5.2, written down a second time on the plain data of a snapshot. */
function act(action: string, s: Snap, stim: Stimulus, event: FopEvent, now: number, notes: string[], lower: string[]): void {
  const [verb, arg] = action.split(' ') as [string, string | undefined];
  const d = stim.directive;
  const nr = event === 'E2' ? 1 : 0;
  const purge = (): string => {
    const sent = s.sent.flatMap((f) => (f.type === 'AD' ? [String(f.id)] : []));
    const waiting = s.wait ? [String(s.wait.id)] : [];
    notes.push(...sent.map((id) => `negative ${id}`), ...waiting.map((id) => `reject AD ${id}`));
    s.sent = [];
    s.wait = null;
    return `sent ${sent.join()} waiting ${waiting.join()}`;
  };
  const bc = (control: { type: 'unlock' } | { type: 'set-vr'; vr: number }): void => {
    s.sent = [{ type: 'BC', control, again: false }];
    Object.assign(s, { transmissions: 1, timerAt: now + T1, bcReady: false, initiating: d });
    lower.push(`BC ${JSON.stringify(control)} false`);
  };
  switch (verb) {
    case 'ignore': return;
    case 'confirm':
      notes.push(`directive-confirm ${(d ?? s.initiating)?.type}`);
      if (!d) s.initiating = null;
      return;
    case 'cancel-timer': s.timerAt = null; return;
    case 'start-timer': s.timerAt = now + T1; s.initiating = d ?? null; return;
    case 'release-bc': s.sent = []; return;
    case 'remove': {
      const keep = s.sent.findIndex((f) => f.type === 'AD' && f.ns === nr);
      const gone = keep < 0 ? s.sent.splice(0) : s.sent.splice(0, keep);
      for (const f of gone) if (f.type === 'AD') notes.push(`confirm ${f.id}`);
      s.nnr = nr;
      s.transmissions = 1;
      return;
    }
    case 'retransmit':
      lower.push('abort');
      s.transmissions += 1;
      s.timerAt = now + T1;
      for (const f of s.sent) f.again = true;
      return;
    case 'look-directive': {
      const f = s.sent[0];
      if (!s.bcReady || f?.type !== 'BC' || !f.again) return;
      f.again = false;
      s.bcReady = false;
      lower.push(`BC ${JSON.stringify(f.control)} true`);
      return;
    }
    case 'look-fdu': {
      if (!s.adReady) return;
      const f = s.sent.find((x) => x.again);
      if (f?.type === 'AD') {
        f.again = false;
        s.adReady = false;
        lower.push(`AD ${f.id} ${f.ns} ${f.fdu} true`);
      } else if (s.wait && (s.vs - s.nnr + 256) % 256 < s.parameters.window) {
        notes.push(`accept AD ${s.wait.id}`);
        lower.push(`AD ${s.wait.id} ${s.vs} ${s.wait.fdu} false`);
        if (!s.sent.length) s.transmissions = 1;
        s.sent.push({ type: 'AD', ...s.wait, ns: s.vs, again: false });
        Object.assign(s, { wait: null, vs: (s.vs + 1) % 256, timerAt: now + T1, adReady: false });
      }
      return;
    }
    case 'alert': {
      const state = s.state;
      s.timerAt = null;
      // Own code: the refused type is ready again, and a refused BD unit is named.
      if (event === 'E42') s.adReady = true;
      if (event === 'E44') s.bcReady = true;
      if (event === 'E46') { s.bdReady = true; s.bdId = null; notes.push('reject BD b'); }
      const purged = purge();
      if (s.initiating) notes.push(`directive-negative-confirm ${s.initiating.type}`);
      s.initiating = null;
      notes.push(`alert ${arg} S${state} ${event} ${purged}`);
      s.lastAlert = { code: arg as AlertCode, text: ALERT_TEXT[arg as AlertCode], atMs: now };
      return;
    }
    case 'suspend': s.suspended = Number(arg) as Snap['suspended']; notes.push(`suspend ${arg}`); return;
    case 'add-wait': s.wait = { id: 'x', fdu: 'data x' }; return;
    case 'accept': notes.push(d ? `directive-accept ${d.type}` : `accept ${stim.service} ${stim.id}`); return;
    case 'reject': notes.push(d ? `directive-reject ${d.type}` : `reject ${stim.service} ${stim.id}`); return;
    case 'transmit-bd': lower.push('BD x - data x false'); s.bdReady = false; s.bdId = 'x'; return;
    case 'initialize': purge(); s.transmissions = 1; s.suspended = 0; return;
    case 'set-sequence': s.vs = s.nnr = 77; return;
    case 'transmit-unlock': return bc({ type: 'unlock' });
    case 'transmit-set-vr': return bc({ type: 'set-vr', vr: 77 });
    case 'resume': s.timerAt = now + T1; s.suspended = 0; return;
    case 'set': Object.assign(s.parameters, { [arg as string]: event === 'E39' ? 1 : 200 }); return;
    case 'ad-ready': s.adReady = true; return;
    case 'bc-ready': s.bcReady = true; return;
    case 'bd-ready': s.bdReady = true; s.bdId = null; return;
    default: throw new Error(`no action ${action}`);
  }
}

function run(event: FopEvent, state: FopState, tweak?: (s: Snap) => void): void {
  const stim = STIMULI[event];
  const before = start(state);
  stim.change?.(before);
  tweak?.(before);
  const now = stim.now ?? NOW;
  const notes: string[] = [];
  const lower: string[] = [];
  const traces: FopTrace[] = [];
  const fop = Fop1.restore<string>(before, {
    lower: { transmit: (t) => lower.push(sentLine(t)), abort: () => lower.push('abort') },
    notify: (n) => notes.push(line(n)), trace: (t) => traces.push(t),
  });
  const want = structuredClone(before);
  const wantNotes: string[] = [];
  const wantLower: string[] = [];
  const book = cell(event, state);
  // An expired timer does not run any more.
  if (stim.now) want.timerAt = null;
  stim.fire(fop, now);
  if (book) {
    for (const action of book.actions) act(action, want, stim, event, now, wantNotes, wantLower);
    want.state = book.next as FopState;
  }
  expect(traces).toEqual([{ event, state, next: want.state, atMs: now }]);
  expect(lower).toEqual(wantLower);
  expect(notes).toEqual(wantNotes);
  expect(fop.snapshot()).toEqual(want);
}

const unreachable = (event: FopEvent, state: FopState): boolean =>
  (state === 6 && ['E16', 'E104', 'E17', 'E18'].includes(event)) || (state < 6 && ['E31', 'E32', 'E33', 'E34'].includes(event));

describe('FOP-1 state table (232.1-B-2 table 5-1)', () => {
  for (const event of Object.keys(TABLE) as FopEvent[]) {
    for (const state of [1, 2, 3, 4, 5, 6] as const) {
      const book = cell(event, state);
      const name = `S${state} ${event}`;
      if (unreachable(event, state)) {
        it(`${name} not applicable: the condition can not exist`, () => {
          expect(book).toBeNull();
          const s = start(state);
          if (state === 6) s.timerAt = NOW + 300;
          else s.suspended = (Number(event.slice(1)) - 30) as 1 | 2 | 3 | 4;
          expect(() => Fop1.restore(s, { lower: { transmit() {}, abort() {} }, notify() {} })).toThrow(/snapshot/);
        });
        continue;
      }
      if (event === 'E20' && (state === 4 || state === 5)) {
        it(`${name} reject (S${state}): the Wait_Queue is always empty here, so the request is the same reject as E19`, () => {
          expect(book).toEqual({ actions: ['reject'], next: state });
          const s = { ...start(state), wait: { id: 'w', fdu: 'data w' } };
          expect(() => Fop1.restore(s, { lower: { transmit() {}, abort() {} }, notify() {} })).toThrow(/snapshot/);
          run('E19', state);
        });
        continue;
      }
      it(`${name} ${book ? `${book.actions.join(', ')} (S${book.next})` : 'not applicable: nothing changes'}`, () => {
        run(event, state);
        // The same cell with nothing in the Wait_Queue, and with the lower layer busy.
        if (state <= 3 && event !== 'E20') run(event, state, (s) => { s.wait = null; });
        if (event !== 'E41' && event !== 'E42') run(event, state, (s) => { s.adReady = false; });
        if (!['E25', 'E27', 'E43', 'E44'].includes(event)) run(event, state, (s) => { s.bcReady = false; });
      });
    }
  }

  it('S6 E35 while suspended: reject', () => {
    const s = start(6);
    suspendedIn(2)(s);
    const notes: FopNotification[] = [];
    const fop = Fop1.restore(s, { lower: { transmit() {}, abort() {} }, notify: (n) => notes.push(n) });
    fop.directive({ type: 'set-vs', value: 9 }, NOW);
    expect(notes).toEqual([{ type: 'directive-reject', directive: { type: 'set-vs', value: 9 }, reason: 'suspended' }]);
    expect(fop.snapshot()).toEqual(s);
  });
});
