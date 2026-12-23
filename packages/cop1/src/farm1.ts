import { Cop1Error, isControlCommand, isSequence, isWhole, mod256 } from './types';
import type { ClcwReport, ControlCommand } from './types';

/** S1 Open, S2 Wait, S3 Lockout. */
export type FarmState = 1 | 2 | 3;
export const FARM_STATE_NAMES: Readonly<Record<FarmState, string>> = { 1: 'Open', 2: 'Wait', 3: 'Lockout' };

export type FarmEvent = 'E1' | 'E2' | 'E3' | 'E4' | 'E5' | 'E6' | 'E7' | 'E8' | 'E9' | 'E10' | 'E11';

/** A frame that already passed the frame validation check. A Type-BC frame with an unknown control command has `control: null`. */
export type FarmFrame =
  | { type: 'AD'; ns: number }
  | { type: 'BD' }
  | { type: 'BC'; control: ControlCommand | null };

/** Section 6.1.8.3: PW = NW = W/2 when frames may be repeated. PW > NW only when every AD frame is sent once. */
export interface FarmParameters { pw: number; nw: number }

/**
 * Why a frame was not accepted or not executed:
 * `no-buffer` E2, `gap` E3 (an earlier frame is missing), `repeated` E4 (already accepted), `outside-window` E5, `invalid` E9,
 * `lockout` anything but Type-BD and Unlock in S3, `wait` the expected frame came in S2 before `bufferReleased()`.
 */
export type FarmDiscardReason = 'no-buffer' | 'gap' | 'repeated' | 'outside-window' | 'lockout' | 'wait' | 'invalid';

export type FarmResult =
  /** Deliver the frame data unit. */
  | { action: 'accept'; event: FarmEvent; reason: null }
  /** A control command was executed. There is nothing to deliver. */
  | { action: 'execute'; event: FarmEvent; reason: null }
  | { action: 'discard'; event: FarmEvent; reason: FarmDiscardReason };

export interface FarmSnapshot {
  state: FarmState;
  vr: number;
  lockout: boolean;
  wait: boolean;
  retransmit: boolean;
  farmB: number;
  pw: number;
  nw: number;
}

/** FARM-1 of one virtual channel (CCSDS 232.1-B-2 section 6, table 6-1). */
export class Farm1 {
  private s: FarmSnapshot;

  constructor(parameters: FarmParameters) {
    const { pw, nw } = parameters;
    checkWindow(pw, nw, 'bad-parameter');
    this.s = { state: 1, vr: 0, lockout: false, wait: false, retransmit: false, farmB: 0, pw, nw };
  }

  get state(): FarmState { return this.s.state; }
  /** V(R), the sequence number of the next Type-AD frame. */
  get vr(): number { return this.s.vr; }

  /** A valid frame arrives (E1 to E8, or E9 for an unknown control command). `bufferFree` counts for Type-AD only (section 3.3.2). */
  receive(frame: FarmFrame, bufferFree: boolean): FarmResult {
    switch (frame.type) {
      case 'AD':
        if (!isSequence(frame.ns)) throw new Cop1Error('bad-argument', `N(S) ${frame.ns} is not from 0 to 255`);
        return this.receiveAd(frame.ns, bufferFree);
      case 'BD':
        this.countB();
        return { action: 'accept', event: 'E6', reason: null };
      case 'BC':
        // This check comes before the state table (section 6.3.2.1).
        if (!isControlCommand(frame.control)) return this.invalidFrame();
        return frame.control.type === 'unlock' ? this.unlock() : this.setVr(frame.control.vr);
    }
  }

  /** E9: an invalid frame arrives. */
  invalidFrame(): FarmResult {
    return { action: 'discard', event: 'E9', reason: 'invalid' };
  }

  /** E10: there is space again for at least one frame of the largest size. Without this signal FARM-1 stays in S2. */
  bufferReleased(): void {
    if (this.s.state === 1) return;
    this.s.wait = false;
    if (this.s.state === 2) this.s.state = 1;
  }

  /** E11: the values for the next CLCW. */
  report(): ClcwReport {
    const { lockout, wait, retransmit, farmB, vr } = this.s;
    return { lockout, wait, retransmit, farmB, reportValue: vr };
  }

  snapshot(): FarmSnapshot { return { ...this.s }; }

  static restore(snapshot: FarmSnapshot): Farm1 {
    const { state, vr, lockout, wait, retransmit, farmB, pw, nw } = snapshot;
    checkWindow(pw, nw, 'bad-snapshot');
    const flags = [lockout, wait, retransmit].every((f) => typeof f === 'boolean');
    // The wait flag can stay on in S3: the cell S2 E5 does not clear it.
    if (!isWhole(state, 1, 3) || !isSequence(vr) || !isWhole(farmB, 0, 3) || !flags
      || lockout !== (state === 3) || (state !== 3 && wait !== (state === 2))) {
      throw new Cop1Error('bad-snapshot', 'the FARM-1 snapshot is not a state that FARM-1 can be in');
    }
    const farm = new Farm1({ pw, nw });
    farm.s = { state, vr, lockout, wait, retransmit, farmB, pw, nw };
    return farm;
  }

  private receiveAd(ns: number, bufferFree: boolean): FarmResult {
    const s = this.s;
    const event = this.classifyAd(ns, bufferFree);
    const discard = (reason: FarmDiscardReason): FarmResult => ({ action: 'discard', event, reason });
    if (s.state === 3) return discard('lockout');
    if (event === 'E5') {
      s.lockout = true;
      s.state = 3;
      return discard('outside-window');
    }
    if (event === 'E4') return discard('repeated');
    if (event === 'E3') {
      if (s.state === 1) s.retransmit = true;
      return discard('gap');
    }
    if (event === 'E2') {
      if (s.state === 1) {
        s.retransmit = true;
        s.wait = true;
        s.state = 2;
      }
      return discard('no-buffer');
    }
    // S2 E1 is "not applicable" in the table: the buffer release signal comes first. Discarding is safe, FOP-1 repeats the frame.
    if (s.state === 2) return discard('wait');
    s.vr = mod256(s.vr + 1);
    s.retransmit = false;
    return { action: 'accept', event, reason: null };
  }

  private classifyAd(ns: number, bufferFree: boolean): FarmEvent {
    const ahead = mod256(ns - this.s.vr);
    if (ahead === 0) return bufferFree ? 'E1' : 'E2';
    if (ahead < this.s.pw) return 'E3';
    return ahead >= 256 - this.s.nw ? 'E4' : 'E5';
  }

  private unlock(): FarmResult {
    this.countB();
    this.s.retransmit = false;
    this.s.wait = false;
    this.s.lockout = false;
    this.s.state = 1;
    return { action: 'execute', event: 'E7', reason: null };
  }

  private setVr(vr: number): FarmResult {
    this.countB();
    // Counted but not executed in lockout: Unlock comes first (section 6.3.2.2).
    if (this.s.state === 3) return { action: 'discard', event: 'E8', reason: 'lockout' };
    this.s.retransmit = false;
    this.s.wait = false;
    this.s.vr = vr;
    this.s.state = 1;
    return { action: 'execute', event: 'E8', reason: null };
  }

  private countB(): void { this.s.farmB = (this.s.farmB + 1) & 3; }
}

/** Table 7-2 and section 6.1.8.3. W is PW + NW. */
function checkWindow(pw: number, nw: number, code: 'bad-parameter' | 'bad-snapshot'): void {
  if (!isWhole(pw, 1, 256) || !isWhole(nw, 0, 127) || nw > pw || pw + nw > 256) {
    throw new Cop1Error(code, `FARM-1 window: PW ${pw} and NW ${nw} are not allowed`);
  }
}
