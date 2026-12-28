import { describe, expect, it } from 'vitest';
import { Fop1 } from '../src';
import type { FopDirective, FopNotification, FopOptions, FopParameters, FopSnapshot, FopTransmit } from '../src';

const PARAMETERS: FopParameters = { window: 3, t1Ms: 100, limit: 2, timeoutType: 0 };

function setup(over: Partial<FopParameters> = {}) {
  const sent: FopTransmit<string>[] = [];
  const notes: FopNotification[] = [];
  const options: FopOptions<string> = {
    parameters: { ...PARAMETERS, ...over },
    lower: { transmit: (t) => { sent.push(t); }, abort() {} },
    notify: (n) => { notes.push(n); },
  };
  return { fop: new Fop1<string>(options), options, sent, notes };
}

describe('Fop1 parameters and directives', () => {
  it('refuses parameters outside table 7-1', () => {
    for (const bad of [{ window: 0 }, { window: 256 }, { window: 2.5 }, { t1Ms: 0 }, { t1Ms: Number.NaN }, { limit: 0 }, { timeoutType: 2 as 0 }]) {
      expect(() => setup(bad)).toThrow(expect.objectContaining({ code: 'bad-parameter' }));
    }
  });

  it('rejects a directive with a value out of range or an unknown type, and changes nothing', () => {
    const { fop, notes } = setup();
    const before = fop.snapshot();
    const bad = [
      { type: 'set-window', value: 0 }, { type: 'set-window', value: 256 }, { type: 'set-t1', value: 0 }, { type: 'set-limit', value: 0 },
      { type: 'set-timeout-type', value: 2 }, { type: 'set-vs', value: 256 }, { type: 'init-ad-set-vr', value: -1 }, { type: 'reboot' },
    ] as unknown as FopDirective[];
    for (const directive of bad) fop.directive(directive, 0);
    expect(notes).toEqual(bad.map((directive) => ({ type: 'directive-reject', directive, reason: 'invalid' })));
    expect(fop.snapshot()).toEqual(before);
  });

  it('a new T1 counts from the next start of the timer, a new window and limit at once', () => {
    const { fop } = setup({ window: 1 });
    fop.directive({ type: 'init-ad' }, 0);
    fop.requestAd('a', 'a', 0);
    expect(fop.timerAt).toBe(100);
    fop.directive({ type: 'set-t1', value: 500 }, 10);
    expect(fop.timerAt).toBe(100);
    fop.lowerAccept('AD', 10);
    fop.requestAd('b', 'b', 20);
    expect(fop.view().waiting).toBe(1);
    fop.directive({ type: 'set-window', value: 2 }, 20);
    fop.clcw({ lockout: false, wait: false, retransmit: false, reportValue: 0 }, 21);
    expect(fop.view().waiting).toBe(1); // E5 does not look for a unit
    fop.lowerAccept('AD', 22);
    expect(fop.view()).toMatchObject({ waiting: 0, sent: 2, window: 2, t1Ms: 500 });
    expect(fop.timerAt).toBe(522);
  });

  it('transmission limit 1: a missing frame gives the alert "limit", and what arrived is confirmed first', () => {
    const { fop, notes } = setup({ limit: 1 });
    fop.directive({ type: 'init-ad' }, 0);
    for (const id of ['a', 'b']) { fop.requestAd(id, id, 0); fop.lowerAccept('AD', 0); }
    notes.length = 0;
    fop.clcw({ lockout: false, wait: false, retransmit: true, reportValue: 1 }, 1);
    expect(notes).toMatchObject([
      { type: 'fdu-confirm', id: 'a' }, { type: 'fdu-negative-confirm', id: 'b' }, { type: 'alert', code: 'limit', sent: ['b'], waiting: [] },
    ]);
  });
});

describe('Fop1 calls', () => {
  it('works with a lower layer that answers from inside transmit', () => {
    const notes: FopNotification[] = [];
    const ns: number[] = [];
    const fop: Fop1<string> = new Fop1<string>({
      parameters: { ...PARAMETERS, window: 255 },
      lower: { transmit: (t) => { if (t.type === 'AD') ns.push(t.ns); fop.lowerAccept(t.type, 0); }, abort() {} },
      notify: (n) => {
        notes.push(n);
        if (n.type === 'fdu-accept' && n.service === 'AD' && Number(n.id) < 299) fop.requestAd(Number(n.id) + 1, 'x', 0);
      },
    });
    fop.directive({ type: 'init-ad' }, 0);
    fop.requestAd(0, 'x', 0);
    // 255 outstanding at the most: the number of an unacknowledged frame is never used twice.
    expect(ns).toEqual(Array.from({ length: 255 }, (_, i) => i));
    expect(fop.view()).toMatchObject({ sent: 255, waiting: 1, vs: 255 });
    fop.clcw({ lockout: false, wait: false, retransmit: false, reportValue: 255 }, 1);
    expect(notes.filter((n) => n.type === 'fdu-confirm')).toHaveLength(255);
    expect(ns).toHaveLength(300);
    expect(fop.view()).toMatchObject({ sent: 45, waiting: 0, vs: 300 - 256, nnr: 255 });
    fop.requestBd('s', 'x', 2);
    expect(notes.slice(-2)).toEqual([{ type: 'fdu-accept', id: 's', service: 'BD', by: 'fop' }, { type: 'fdu-accept', id: 's', service: 'BD', by: 'lower' }]);
  });

  it('T1 expires at its time and not before, once per tick', () => {
    const { fop, sent } = setup({ limit: 5 });
    fop.directive({ type: 'init-ad' }, 0);
    fop.requestAd('a', 'a', 0);
    fop.lowerAccept('AD', 1);
    fop.tick(99);
    expect(sent).toHaveLength(1);
    fop.tick(1000);
    expect(sent).toHaveLength(2);
    expect(sent[1]).toEqual({ type: 'AD', id: 'a', ns: 0, fdu: 'a', retransmission: true });
    expect(fop.timerAt).toBe(1100);
  });

  it('after a refused frame of each type the service can start again', () => {
    for (const type of ['AD', 'BC', 'BD'] as const) {
      const { fop, sent, notes } = setup();
      if (type === 'AD') { fop.directive({ type: 'init-ad' }, 0); fop.requestAd('a', 'a', 0); }
      if (type === 'BC') fop.directive({ type: 'init-ad-unlock' }, 0);
      if (type === 'BD') fop.requestBd('a', 'a', 0);
      fop.lowerReject(type, 1);
      expect(notes.at(-1)).toMatchObject({ type: 'alert', code: 'LLIF' });
      sent.length = 0;
      fop.directive({ type: 'init-ad-set-vr', value: 5 }, 2);
      fop.clcw({ lockout: false, wait: false, retransmit: false, reportValue: 5 }, 3);
      fop.requestAd('n', 'n', 4);
      fop.requestBd('m', 'm', 4);
      expect(sent.map((t) => t.type)).toEqual(['BC', 'AD', 'BD']);
    }
  });

  it('refuses a wrong time and a wrong N(R)', () => {
    const { fop } = setup();
    expect(() => fop.tick(Number.NaN)).toThrow(expect.objectContaining({ code: 'bad-argument' }));
    expect(() => fop.clcw({ lockout: false, wait: false, retransmit: false, reportValue: 256 }, 0)).toThrow(expect.objectContaining({ code: 'bad-argument' }));
  });

  it('gives the values for the link view', () => {
    const { fop } = setup();
    fop.directive({ type: 'init-ad' }, 0);
    fop.requestAd('a', 'a', 0);
    fop.directive({ type: 'terminate' }, 7);
    expect(fop.view()).toEqual({
      state: 6, stateName: 'Initial', vs: 1, nnr: 0, waiting: 0, sent: 0, window: 3, t1Ms: 100, limit: 2, transmissions: 1, timeoutType: 0,
      suspended: 0, lastAlert: { code: 'term', text: expect.any(String) as string, atMs: 7 },
    });
  });
});

describe('Fop1 snapshot', () => {
  it('continues exactly where it was, also after JSON', () => {
    const a = setup();
    a.fop.directive({ type: 'init-ad' }, 0);
    for (const id of ['a', 'b', 'c']) { a.fop.requestAd(id, id, 0); a.fop.lowerAccept('AD', 0); }
    a.fop.requestAd('d', 'd', 0);
    a.fop.tick(100);
    const b = setup();
    const copy = Fop1.restore(JSON.parse(JSON.stringify(a.fop.snapshot())) as FopSnapshot<string>, b.options);
    a.sent.length = a.notes.length = 0;
    for (const f of [a.fop, copy]) {
      f.lowerAccept('AD', 101);
      f.clcw({ lockout: false, wait: false, retransmit: false, reportValue: 2 }, 102);
      f.tick(200);
      f.tick(300);
    }
    expect(a.sent.length).toBeGreaterThan(0);
    expect(b.sent).toEqual(a.sent);
    expect(b.notes).toEqual(a.notes);
    expect(copy.snapshot()).toEqual(a.fop.snapshot());
  });

  it('is not possible in the middle of an event', () => {
    let code = '';
    const fop: Fop1<string> = new Fop1<string>({
      parameters: PARAMETERS, lower: { transmit() {}, abort() {} },
      notify: () => { try { fop.snapshot(); } catch (e) { code = (e as { code: string }).code; } },
    });
    fop.directive({ type: 'init-ad' }, 0);
    expect(code).toBe('busy');
    expect(fop.snapshot().state).toBe(1);
  });

  it('refuses states that can not exist', () => {
    const { fop, options } = setup();
    fop.directive({ type: 'init-ad' }, 0);
    fop.requestAd('a', 'a', 0);
    const good = fop.snapshot();
    for (const bad of [{ state: 0 }, { state: 5 }, { state: 6 }, { vs: 256 }, { vs: 9 }, { nnr: -1 }, { suspended: 1 }, { transmissions: 0 }, { timerAt: Number.NaN },
      { bdId: 'x' }, { initiating: { type: 'init-ad' } }, { parameters: { ...PARAMETERS, window: 0 } }]) {
      expect(() => Fop1.restore({ ...good, ...bad } as FopSnapshot<string>, options)).toThrow(expect.objectContaining({ code: 'bad-snapshot' }));
    }
  });
});

describe('FOP-1 restore boundaries', () => {
  it('requires one valid control frame and its initiating directive in S5', () => {
    const { fop, options } = setup();
    fop.directive({ type: 'init-ad-set-vr', value: 255 }, 0);
    const saved = fop.snapshot();
    expect(saved.state).toBe(5);
    const frame = saved.sent[0];
    const restored = Fop1.restore(saved, options);
    expect(restored.snapshot()).toEqual(saved);
    expect(restored.snapshot().sent[0]).not.toBe(frame);
    const badFrames = [
      [], [frame, frame], [{ ...frame, type: 'AD' }],
      ...[null, {}, { type: 'unknown', vr: 10 }, { type: 'set-vr' }, { type: 'set-vr', vr: 256 }]
        .map((control) => [{ ...frame, control }]),
    ];
    for (const sent of badFrames) {
      expect(() => Fop1.restore({ ...saved, sent } as FopSnapshot<string>, options)).toThrow(/S5 needs one BC frame/);
    }
    expect(() => Fop1.restore({ ...saved, initiating: null }, options)).toThrow(/initiate directive/);
  });

  it('rejects invalid suspension, output flags and pending work in an idle snapshot', () => {
    const { fop, options } = setup();
    const idle = fop.snapshot();
    for (const suspended of [-1, 5, 1.5]) {
      expect(() => Fop1.restore({ ...idle, suspended } as FopSnapshot<string>, options)).toThrow(/unknown state/);
    }
    for (const flag of ['adReady', 'bcReady', 'bdReady']) {
      expect(() => Fop1.restore({ ...idle, [flag]: 1 }, options)).toThrow(/output flags/);
    }
    fop.directive({ type: 'init-ad' }, 0);
    fop.requestAd('a', 'a', 0);
    fop.requestAd('b', 'b', 0);
    const { wait, sent } = fop.snapshot();
    expect(wait).not.toBeNull();
    expect(sent).toHaveLength(1);
    expect(() => Fop1.restore({ ...idle, wait }, options)).toThrow(/waits without an active service/);
    expect(() => Fop1.restore({ ...idle, sent }, options)).toThrow(/frames without an active service/);
  });
});
