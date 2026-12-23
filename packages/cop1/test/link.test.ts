import { describe, expect, it } from 'vitest';
import { Farm1, Fop1 } from '../src';
import type { ClcwReport, FarmFrame, FopDirective, FopNotification, FopParameters, FopTransmit } from '../src';

/** A small seeded generator (mulberry32), so that a failure can be repeated. */
function random(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface LinkOptions { seed?: number; upLoss?: number; downLoss?: number; delay?: number; buffers?: number; parameters?: Partial<FopParameters>; pw?: number }

/** Ground and craft with a delay and losses both ways. One step is 1 ms. */
class Link {
  now = 0;
  upLoss: number;
  downLoss: number;
  farm: Farm1;
  fop: Fop1<string>;
  delivered: string[] = [];
  notes: FopNotification[] = [];
  transmitted: FopTransmit<string>[] = [];
  /** Units that the craft has not read yet, when it has a limited number of buffers. */
  held = 0;
  private up: { at: number; frame: FarmFrame; fdu: string }[] = [];
  private down: { at: number; clcw: ClcwReport }[] = [];
  private outbox: FopTransmit<string>[] = [];
  private readonly rand: () => number;
  private readonly delay: number;
  private readonly buffers: number;

  constructor(o: LinkOptions = {}) {
    this.rand = random(o.seed ?? 1);
    this.upLoss = o.upLoss ?? 0;
    this.downLoss = o.downLoss ?? 0;
    this.delay = o.delay ?? 5;
    this.buffers = o.buffers ?? Infinity;
    this.farm = new Farm1({ pw: o.pw ?? 10, nw: o.pw ?? 10 });
    this.fop = new Fop1<string>({
      parameters: { window: 10, t1Ms: 40, limit: 3, timeoutType: 0, ...o.parameters },
      lower: { transmit: (t) => { this.outbox.push(t); }, abort: () => {} },
      notify: (n) => { this.notes.push(n); this.onNote?.(n); },
    });
  }
  onNote?: (n: FopNotification) => void;

  directive(d: FopDirective): void { this.fop.directive(d, this.now); }
  ids(type: FopNotification['type']): string[] {
    return this.notes.flatMap((n) => (n.type === type && 'id' in n ? [String(n.id)] : []));
  }
  alerts(): string[] { return this.notes.flatMap((n) => (n.type === 'alert' ? [n.code] : [])); }

  step(): void {
    this.now++;
    // The transmitter takes one frame per step and then answers.
    const t = this.outbox.shift();
    if (t) {
      this.transmitted.push(t);
      const frame: FarmFrame = t.type === 'AD' ? { type: 'AD', ns: t.ns } : t.type === 'BD' ? { type: 'BD' } : { type: 'BC', control: t.control };
      if (this.rand() >= this.upLoss) this.up.push({ at: this.now + this.delay, frame, fdu: t.type === 'BC' ? '' : t.fdu });
      this.fop.lowerAccept(t.type, this.now);
    }
    while (this.up[0] && this.up[0].at <= this.now) {
      const { frame, fdu } = this.up.shift()!;
      const free = this.held < this.buffers;
      if (this.farm.receive(frame, free).action === 'accept') {
        this.delivered.push(fdu);
        if (this.buffers !== Infinity) this.held++;
      }
    }
    if (this.held > 0 && this.rand() < 0.1) {
      this.held--;
      this.farm.bufferReleased();
    }
    if (this.now % 3 === 0 && this.rand() >= this.downLoss) this.down.push({ at: this.now + this.delay, clcw: this.farm.report() });
    while (this.down[0] && this.down[0].at <= this.now) this.fop.clcw(this.down.shift()!.clcw, this.now);
    this.fop.tick(this.now);
  }
  run(ms: number): void { for (let i = 0; i < ms; i++) this.step(); }

  /** Offers the units one after the other: the next one when the last one was accepted. */
  send(units: string[]): void {
    let next = 0;
    const offer = (): void => { const u = units[next++]; if (u !== undefined) this.fop.requestAd(u, u, this.now); };
    this.onNote = (n) => { if (n.type === 'fdu-accept') offer(); };
    offer();
  }
}

const units = (n: number, name = 'u'): string[] => Array.from({ length: n }, (_, i) => `${name}${i}`);

describe('FOP-1 and FARM-1 over a lossy link', () => {
  for (const [upLoss, downLoss, buffers] of [[0, 0, Infinity], [0.3, 0, Infinity], [0, 0.5, Infinity], [0.3, 0.3, Infinity], [0.2, 0.2, 2]] as const) {
    for (const seed of [1, 2, 3, 4]) {
      it(`600 units arrive in order and once: up ${upLoss}, down ${downLoss}, buffers ${buffers}, seed ${seed}`, () => {
        const link = new Link({ seed, upLoss, downLoss, buffers, parameters: { limit: 1000 } });
        link.directive({ type: 'init-ad' });
        const all = units(600);
        link.send(all);
        for (let i = 0; i < 100000 && link.ids('fdu-confirm').length < all.length; i++) link.step();
        expect(link.alerts()).toEqual([]);
        expect(link.delivered).toEqual(all);
        expect(link.ids('fdu-accept')).toEqual(all);
        expect(link.ids('fdu-confirm')).toEqual(all);
        expect(link.fop.view()).toMatchObject({ state: 1, vs: 600 % 256, nnr: 600 % 256, waiting: 0, sent: 0 });
      });
    }
  }

  it('the largest window, K = 127 = PW, also keeps the order over the wrap', () => {
    const link = new Link({ seed: 9, upLoss: 0.1, downLoss: 0.1, delay: 60, pw: 127, parameters: { window: 127, limit: 1000, t1Ms: 300 } });
    link.directive({ type: 'init-ad' });
    const all = units(700);
    link.send(all);
    for (let i = 0; i < 100000 && link.delivered.length < all.length; i++) link.step();
    expect(link.alerts()).toEqual([]);
    expect(link.delivered).toEqual(all);
  });

  it('a dead uplink ends in an alert after the allowed number of transmissions, and names every unit', () => {
    const link = new Link({ upLoss: 1 });
    link.directive({ type: 'init-ad' });
    link.send(units(12));
    link.run(500);
    expect(link.alerts()).toEqual(['T1']);
    expect(link.transmitted.filter((t) => t.type === 'AD' && t.ns === 0)).toHaveLength(3);
    expect(link.ids('fdu-negative-confirm')).toEqual(units(10));
    expect(link.ids('fdu-reject')).toEqual(['u10']);
    expect(link.delivered).toEqual([]);
  });
});

describe('lockout and recovery', () => {
  /** FOP-1 starts 100 numbers ahead of FARM-1: the first frame is outside the window. */
  function locked(): Link {
    const link = new Link();
    link.directive({ type: 'set-vs', value: 100 });
    link.directive({ type: 'init-ad' });
    // No CLCW before the first frame arrives, or FOP-1 would see the wrong N(R) first.
    link.downLoss = 1;
    link.send(['lost']);
    link.run(10);
    link.downLoss = 0;
    link.run(20);
    expect(link.farm.report()).toMatchObject({ lockout: true, reportValue: 0 });
    expect(link.alerts()).toEqual(['lockout']);
    expect(link.ids('fdu-negative-confirm')).toEqual(['lost']);
    return link;
  }

  it('Unlock, with V(S) set to the reported N(R) before', () => {
    const link = locked();
    link.directive({ type: 'set-vs', value: link.farm.report().reportValue });
    link.directive({ type: 'init-ad-unlock' });
    link.run(30);
    expect(link.notes.at(-1)).toEqual({ type: 'directive-confirm', directive: { type: 'init-ad-unlock' } });
    link.send(units(20));
    link.run(200);
    expect(link.delivered).toEqual(units(20));
  });

  it('Set V(R) alone does not end a lockout; after an Unlock it sets both ends', () => {
    const link = locked();
    link.directive({ type: 'init-ad-set-vr', value: 250 });
    link.run(200);
    expect(link.farm.report()).toMatchObject({ lockout: true, reportValue: 0, farmB: 3 });
    expect(link.alerts()).toEqual(['lockout', 'T1']);
    link.directive({ type: 'set-vs', value: 0 });
    link.directive({ type: 'init-ad-unlock' });
    link.run(30);
    link.directive({ type: 'terminate' });
    link.directive({ type: 'init-ad-set-vr', value: 250 });
    link.run(30);
    expect(link.notes.at(-1)).toEqual({ type: 'directive-confirm', directive: { type: 'init-ad-set-vr', value: 250 } });
    link.send(units(20));
    link.run(200);
    expect(link.delivered).toEqual(units(20));
    expect(link.farm.vr).toBe((250 + 20) % 256);
  });

  it('a lost Unlock is sent again; after the limit there is an alert and a negative confirm', () => {
    const link = locked();
    link.directive({ type: 'set-vs', value: 0 });
    link.upLoss = 1;
    link.directive({ type: 'init-ad-unlock' });
    link.run(200);
    expect(link.transmitted.filter((t) => t.type === 'BC').map((t) => t.retransmission)).toEqual([false, true, true]);
    expect(link.notes.slice(-2).map((n) => n.type)).toEqual(['directive-negative-confirm', 'alert']);
    expect(link.alerts()).toEqual(['lockout', 'T1']);
  });

  it('expedited units pass while the receiver is in lockout', () => {
    const link = locked();
    link.fop.requestBd('safe', 'safe', link.now);
    link.run(20);
    expect(link.delivered).toEqual(['safe']);
    expect(link.farm.report()).toMatchObject({ lockout: true, farmB: 1 });
  });
});

describe('terminate', () => {
  /** Ten units sent, one waits, nothing arrives. */
  function full(parameters: Partial<FopParameters> = {}): Link {
    const link = new Link({ upLoss: 1, parameters });
    link.directive({ type: 'init-ad' });
    link.send(units(15));
    link.run(20);
    expect(link.fop.view()).toMatchObject({ sent: 10, waiting: 1 });
    link.onNote = undefined;
    link.notes = [];
    return link;
  }
  const purgeNotes = [
    ...units(10).map((id) => ({ type: 'fdu-negative-confirm', id })),
    { type: 'fdu-reject', id: 'u10', service: 'AD', reason: 'purged' },
  ];

  /** Starts again from the N(R) of the craft, and checks that new units arrive and old ones do not. */
  function startAgain(link: Link, initiate: FopDirective): void {
    link.upLoss = 0;
    if (initiate.type !== 'init-ad-set-vr') link.directive({ type: 'set-vs', value: link.farm.report().reportValue });
    link.directive(initiate);
    link.run(40);
    expect(link.fop.state).toBe(1);
    link.send(units(30, 'new'));
    link.run(300);
    expect(link.delivered).toEqual(units(30, 'new'));
    expect(link.ids('fdu-confirm')).toEqual(units(30, 'new'));
  }

  it('reports every unit of both queues by id, sent and waiting apart, and a later initiate works', () => {
    for (const initiate of [{ type: 'init-ad' }, { type: 'init-ad-clcw' }, { type: 'init-ad-unlock' }, { type: 'init-ad-set-vr', value: 200 }] as const) {
      const link = full();
      link.directive({ type: 'terminate' });
      expect(link.notes).toMatchObject([
        { type: 'directive-accept' }, ...purgeNotes,
        { type: 'alert', code: 'term', event: 'E29', state: 1, sent: units(10), waiting: ['u10'] }, { type: 'directive-confirm' },
      ]);
      expect(link.fop.view()).toMatchObject({ state: 6, sent: 0, waiting: 0, lastAlert: { code: 'term' } });
      startAgain(link, initiate);
    }
  });

  const suspended = (): Link => {
    const link = full({ timeoutType: 1 });
    link.run(200);
    expect(link.notes).toEqual([{ type: 'suspend', state: 1 }]);
    expect(link.fop.view()).toMatchObject({ state: 6, suspended: 1, sent: 10, waiting: 1 });
    link.notes = [];
    return link;
  };

  it('while suspended: accepted and confirmed, but nothing is purged (section 4.1 note 1)', () => {
    const link = suspended();
    link.directive({ type: 'terminate' });
    expect(link.notes.map((n) => n.type)).toEqual(['directive-accept', 'directive-confirm']);
    expect(link.fop.view()).toMatchObject({ state: 6, suspended: 1, sent: 10, waiting: 1 });
  });

  it('while suspended: resume and then terminate reports every unit and sends nothing', () => {
    const link = suspended();
    const before = link.transmitted.length;
    link.directive({ type: 'resume' });
    link.directive({ type: 'terminate' });
    expect(link.notes.slice(3)).toMatchObject([...purgeNotes, { type: 'alert', code: 'term', sent: units(10), waiting: ['u10'] }, { type: 'directive-confirm' }]);
    link.run(100);
    expect(link.transmitted).toHaveLength(before);
    expect(link.fop.view()).toMatchObject({ state: 6, suspended: 0, sent: 0, waiting: 0 });
    startAgain(link, { type: 'init-ad-clcw' });
  });

  it('while suspended: an initiate purges and reports the units of the suspended service', () => {
    const link = suspended();
    link.directive({ type: 'terminate' });
    link.notes = [];
    link.directive({ type: 'init-ad-set-vr', value: 0 });
    expect(link.notes).toMatchObject([{ type: 'directive-accept' }, ...purgeNotes]);
    startAgain(new Link(), { type: 'init-ad-set-vr', value: 0 });
    link.upLoss = 0;
    link.run(60);
    expect(link.fop.view()).toMatchObject({ state: 1, suspended: 0, sent: 0 });
  });
});

describe('suspend and resume', () => {
  it('a suspended service keeps its units and goes on after the resume', () => {
    const link = new Link({ upLoss: 1, parameters: { timeoutType: 1, limit: 2 } });
    link.directive({ type: 'init-ad' });
    link.send(units(30));
    link.run(150);
    expect(link.fop.view()).toMatchObject({ state: 6, stateName: 'Initial', suspended: 1, transmissions: 2 });
    expect(link.alerts()).toEqual([]);
    link.upLoss = 0;
    link.directive({ type: 'set-limit', value: 5 });
    link.directive({ type: 'resume' });
    link.run(500);
    expect(link.delivered).toEqual(units(30));
    expect(link.ids('fdu-confirm')).toEqual(units(30));
  });

  it('a start with CLCW check that hears nothing is suspended in S4 and can be resumed', () => {
    const link = new Link({ downLoss: 1, parameters: { timeoutType: 1 } });
    link.directive({ type: 'init-ad-clcw' });
    link.run(50);
    expect(link.fop.view()).toMatchObject({ state: 6, suspended: 4 });
    link.directive({ type: 'resume' });
    link.downLoss = 0;
    link.run(20);
    expect(link.notes.at(-1)).toEqual({ type: 'directive-confirm', directive: { type: 'init-ad-clcw' } });
    expect(link.fop.state).toBe(1);
  });

  it('a new initiate gives the suspended one its negative confirm', () => {
    const link = new Link({ downLoss: 1, parameters: { timeoutType: 1 } });
    link.directive({ type: 'init-ad-clcw' });
    link.run(50);
    link.notes = [];
    link.directive({ type: 'init-ad' });
    expect(link.notes).toEqual([
      { type: 'directive-accept', directive: { type: 'init-ad' } },
      { type: 'directive-negative-confirm', directive: { type: 'init-ad-clcw' } },
      { type: 'directive-confirm', directive: { type: 'init-ad' } },
    ]);
  });
});
