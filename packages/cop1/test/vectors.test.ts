import { describe, expect, it } from 'vitest';
import farmVectors from '../vectors/farm1.json';
import fopVectors from '../vectors/fop1.json';
import { Farm1, Fop1 } from '../src';
import type { ClcwReport, ControlCommand, FarmFrame, FarmResult, FopClcw, FopDirective, FopNotification, FopParameters, FopTransmit } from '../src';

// The expected values in the JSON files were written by hand from the state tables.
type FarmInput = { op: 'invalid-frame' | 'buffer-released' | 'report' } | (FarmFrame & { op: 'frame'; bufferFree?: boolean });
interface FarmStep { in: FarmInput; cell: string; action: string | null; reason: string | null; after: Omit<ClcwReport, 'reportValue'> & { state: number; vr: number } }

describe('vectors/farm1.json', () => {
  const seen = new Set<string>();
  for (const c of farmVectors.cases) {
    it(c.name, () => {
      expect(c.source).toBeTruthy();
      const farm = new Farm1({ pw: c.pw, nw: c.nw });
      for (const step of c.steps as FarmStep[]) {
        const [state, event] = step.cell.split(' ');
        seen.add(step.cell);
        expect(`S${farm.state}`).toBe(state);
        let result: FarmResult | null = null;
        if (step.in.op === 'frame') result = farm.receive(step.in, step.in.bufferFree ?? false);
        else if (step.in.op === 'invalid-frame') result = farm.invalidFrame();
        else if (step.in.op === 'buffer-released') farm.bufferReleased();
        if (result) expect(result).toEqual({ action: step.action, event, reason: step.reason });
        else expect([step.action, step.reason]).toEqual([null, null]);
        const { reportValue, ...flags } = farm.report();
        expect({ state: farm.state, vr: reportValue, ...flags }).toEqual(step.after);
      }
    });
  }
  it('has every cell of table 6-1', () => {
    const all = [1, 2, 3].flatMap((s) => Array.from({ length: 11 }, (_, e) => `S${s} E${e + 1}`));
    expect(all.filter((cell) => !seen.has(cell))).toEqual([]);
  });
});

type FopInput =
  | { op: 'request-ad' | 'request-bd'; id: string }
  | ({ op: 'clcw' } & FopClcw)
  | { op: 'directive'; directive: FopDirective }
  | { op: 'lower-accept' | 'lower-reject'; type: 'AD' | 'BC' | 'BD' }
  | { op: 'tick' };
interface FopStep { at: number; in: FopInput; event: string | null; lower: string[]; notify: string[]; after: { state: number; vs: number; nnr: number } }

const command = (c: ControlCommand): string => (c.type === 'unlock' ? 'unlock' : `set-vr ${c.vr}`);
const request = (t: FopTransmit<string>): string =>
  (t.type === 'BC' ? `BC ${command(t.control)}` : t.type === 'AD' ? `AD ${t.id} ${t.ns}` : `BD ${t.id}`) + (t.retransmission ? ' again' : '');
function said(n: FopNotification): string {
  if (n.type === 'alert') return `alert ${n.code}`;
  if (n.type === 'suspend') return 'suspend';
  return 'id' in n ? `${n.type} ${n.id}` : `${n.type} ${n.directive.type}`;
}

describe('vectors/fop1.json', () => {
  for (const c of fopVectors.cases) {
    it(c.name, () => {
      expect(c.source).toBeTruthy();
      let lower: string[] = [];
      let notes: string[] = [];
      let event: string | null = null;
      const fop = new Fop1<string>({
        parameters: c.parameters as FopParameters,
        lower: { transmit: (t) => lower.push(request(t)), abort: () => lower.push('abort') },
        notify: (n) => notes.push(said(n)), trace: (t) => { event = t.event; },
      });
      for (const step of c.steps as FopStep[]) {
        [lower, notes, event] = [[], [], null];
        const { in: input, at } = step;
        switch (input.op) {
          case 'request-ad': fop.requestAd(input.id, input.id, at); break;
          case 'request-bd': fop.requestBd(input.id, input.id, at); break;
          case 'clcw': fop.clcw(input, at); break;
          case 'directive': fop.directive(input.directive, at); break;
          case 'lower-accept': fop.lowerAccept(input.type, at); break;
          case 'lower-reject': fop.lowerReject(input.type, at); break;
          case 'tick': fop.tick(at); break;
        }
        const { state, vs, nnr } = fop.view();
        expect({ event, lower, notify: notes, after: { state, vs, nnr } }).toEqual({ event: step.event, lower: step.lower, notify: step.notify, after: step.after });
      }
    });
  }
});
