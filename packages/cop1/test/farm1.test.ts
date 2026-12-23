import { describe, expect, it } from 'vitest';
import { Farm1 } from '../src';
import type { FarmSnapshot, FarmState } from '../src';

// Table 6-1 as read from the rendered pages 6-9 and 6-10 of the book: [cell S1, cell S2, cell S3], null for "Not applicable".
// Each cell lists what changes, and `do` when the frame is not discarded.
type Cell = (Partial<FarmSnapshot> & { do?: 'accept' | 'execute' }) | null;
const VR = 254;
const B = { farmB: 0 }; // the counter starts at 3 in these tests, so one more gives 0
const TABLE: Record<string, [Cell, Cell, Cell]> = {
  E1: [{ do: 'accept', vr: 255, retransmit: false }, null, {}],
  E2: [{ retransmit: true, wait: true, state: 2 }, {}, {}],
  E3: [{ retransmit: true }, {}, {}],
  E4: [{}, {}, {}],
  E5: [{ lockout: true, state: 3 }, { lockout: true, state: 3 }, {}],
  E6: [{ do: 'accept', ...B }, { do: 'accept', ...B }, { do: 'accept', ...B }],
  E7: [
    { do: 'execute', ...B, retransmit: false },
    { do: 'execute', ...B, retransmit: false, wait: false, state: 1 },
    { do: 'execute', ...B, retransmit: false, wait: false, lockout: false, state: 1 },
  ],
  E8: [{ do: 'execute', ...B, retransmit: false, vr: 40 }, { do: 'execute', ...B, retransmit: false, wait: false, vr: 40, state: 1 }, B],
  E9: [{}, {}, {}],
  E10: [{}, { wait: false, state: 1 }, { wait: false }],
  E11: [{}, {}, {}],
};

const start = (state: FarmState, change: Partial<FarmSnapshot> = {}): FarmSnapshot =>
  ({ state, vr: VR, lockout: state === 3, wait: state >= 2, retransmit: true, farmB: 3, pw: 10, nw: 10, ...change });

function fire(farm: Farm1, event: string): ReturnType<Farm1['receive']>[] {
  switch (event) {
    case 'E1': return [farm.receive({ type: 'AD', ns: VR }, true)];
    case 'E2': return [farm.receive({ type: 'AD', ns: VR }, false)];
    case 'E3': return [farm.receive({ type: 'AD', ns: 7 }, true)]; // V(R) + PW - 1
    case 'E4': return [farm.receive({ type: 'AD', ns: 244 }, true)]; // V(R) - NW
    case 'E5': return [farm.receive({ type: 'AD', ns: 8 }, true)];
    case 'E6': return [farm.receive({ type: 'BD' }, false)];
    case 'E7': return [farm.receive({ type: 'BC', control: { type: 'unlock' } }, false)];
    case 'E8': return [farm.receive({ type: 'BC', control: { type: 'set-vr', vr: 40 } }, false)];
    case 'E9': return [farm.invalidFrame()];
    case 'E10': farm.bufferReleased(); return [];
    default: return [];
  }
}

describe('FARM-1 state table (232.1-B-2 table 6-1)', () => {
  for (const [event, cells] of Object.entries(TABLE)) {
    for (const state of [1, 2, 3] as const) {
      const cell = cells[state - 1] as Cell;
      it(`S${state} ${event}${cell ? '' : ' not applicable: discarded, nothing changes'}`, () => {
        for (const retransmit of [true, false]) {
          const before = start(state, { retransmit });
          const farm = Farm1.restore(before);
          const [result] = fire(farm, event);
          const { do: action = 'discard', ...changes } = cell ?? {};
          expect(farm.snapshot()).toEqual({ ...before, ...changes });
          if (event === 'E10' || event === 'E11') expect(result).toBeUndefined();
          else expect(result).toMatchObject({ action, event });
          const s = farm.snapshot();
          expect(farm.report()).toEqual({ lockout: s.lockout, wait: s.wait, retransmit: s.retransmit, farmB: s.farmB, reportValue: s.vr });
        }
      });
    }
  }
});

describe('FARM-1 window', () => {
  it('puts all 256 numbers in the right part, for every V(R)', () => {
    for (const [pw, nw] of [[10, 10], [1, 1], [127, 127], [30, 0], [256, 0]] as const) {
      for (let vr = 0; vr < 256; vr++) {
        const count: Record<string, number> = { E1: 0, E3: 0, E4: 0, E5: 0 };
        for (let ns = 0; ns < 256; ns++) {
          const event = Farm1.restore(start(1, { vr, pw, nw })).receive({ type: 'AD', ns }, true).event;
          count[event] = (count[event] ?? 0) + 1;
        }
        expect(count).toEqual({ E1: 1, E3: pw - 1, E4: nw, E5: 256 - pw - nw });
      }
    }
  });

  it('refuses window widths outside table 7-2', () => {
    for (const [pw, nw] of [[0, 0], [257, 0], [1, 2], [128, 128], [130, 127], [10.5, 10], [10, -1], [Number.NaN, 0]] as const) {
      expect(() => new Farm1({ pw, nw })).toThrow(expect.objectContaining({ code: 'bad-parameter' }));
    }
  });
});

describe('FARM-1 input and snapshot', () => {
  it('refuses a sequence number that is not 8 bits', () => {
    const farm = new Farm1({ pw: 10, nw: 10 });
    for (const ns of [-1, 256, 1.5, Number.NaN]) expect(() => farm.receive({ type: 'AD', ns }, true)).toThrow(expect.objectContaining({ code: 'bad-argument' }));
  });

  it('treats an unknown control command as an invalid frame and does not count it', () => {
    const farm = new Farm1({ pw: 10, nw: 10 });
    expect(farm.receive({ type: 'BC', control: null }, true)).toEqual({ action: 'discard', event: 'E9', reason: 'invalid' });
    expect(farm.receive({ type: 'BC', control: { type: 'set-vr', vr: 256 } }, true).event).toBe('E9');
    expect(farm.report().farmB).toBe(0);
  });

  it('continues from a snapshot and does not share it', () => {
    const farm = new Farm1({ pw: 10, nw: 10 });
    farm.receive({ type: 'AD', ns: 0 }, true);
    farm.receive({ type: 'AD', ns: 100 }, true);
    const copy = Farm1.restore(JSON.parse(JSON.stringify(farm.snapshot())) as FarmSnapshot);
    farm.receive({ type: 'BC', control: { type: 'unlock' } }, true);
    expect(copy.report()).toEqual({ lockout: true, wait: false, retransmit: false, farmB: 0, reportValue: 1 });
    expect(farm.state).toBe(1);
  });

  it('refuses a snapshot that is not a FARM-1 state', () => {
    for (const bad of [{ state: 4 }, { vr: 256 }, { farmB: 4 }, { lockout: true }, { wait: true }, { retransmit: 1 }, { pw: 0 }]) {
      const s = { ...start(1), wait: false, ...bad } as unknown as FarmSnapshot;
      expect(() => Farm1.restore(s)).toThrow(expect.objectContaining({ code: 'bad-snapshot' }));
    }
  });
});
