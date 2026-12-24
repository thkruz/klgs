import { Cop1Error, isControlCommand, isSequence, isWhole, mod256 } from './types';
import type { ClcwReport, ControlCommand } from './types';

/** S1 Active, S2 Retransmit without Wait, S3 Retransmit with Wait, S4 Initializing without BC, S5 Initializing with BC, S6 Initial. */
export type FopState = 1 | 2 | 3 | 4 | 5 | 6;
export const FOP_STATE_NAMES: Readonly<Record<FopState, string>> = {
  1: 'Active',
  2: 'Retransmit without Wait',
  3: 'Retransmit with Wait',
  4: 'Initializing without BC Frame',
  5: 'Initializing with BC Frame',
  6: 'Initial',
};

/** The event numbers of table 5-1. E101 to E104 are in the table between E7 and E17. */
export type FopEvent =
  | 'E1' | 'E2' | 'E3' | 'E4' | 'E5' | 'E6' | 'E7' | 'E101' | 'E102' | 'E8' | 'E9' | 'E10' | 'E11' | 'E12' | 'E103' | 'E13' | 'E14' | 'E15'
  | 'E16' | 'E104' | 'E17' | 'E18' | 'E19' | 'E20' | 'E21' | 'E22' | 'E23' | 'E24' | 'E25' | 'E26' | 'E27' | 'E28' | 'E29' | 'E30'
  | 'E31' | 'E32' | 'E33' | 'E34' | 'E35' | 'E36' | 'E37' | 'E38' | 'E39' | 'E40' | 'E41' | 'E42' | 'E43' | 'E44' | 'E45' | 'E46';

/** The reason codes of table 4-4. */
export type AlertCode = 'limit' | 'T1' | 'lockout' | 'synch' | 'NN(R)' | 'CLCW' | 'LLIF' | 'term';
export const ALERT_TEXT: Readonly<Record<AlertCode, string>> = {
  limit: 'A frame was reported missing and may not be sent again (transmission limit 1).',
  T1: 'No acknowledgement after the allowed number of transmissions.',
  lockout: 'The receiver is in lockout.',
  synch: 'The CLCW does not fit what was sent. Sender and receiver are out of step.',
  'NN(R)': 'The CLCW reports a sequence number that was not sent or is already acknowledged.',
  CLCW: 'The CLCW has a combination of flags that is not allowed.',
  LLIF: 'The lower layer refused a frame.',
  term: 'The service was terminated by a directive.',
};

export type FduId = string | number;
export type FopService = 'AD' | 'BD';
export interface FopUnit<T> { id: FduId; fdu: T }

/** The CLCW fields that FOP-1 reads. The caller has already checked "COP in effect" and the virtual channel (section 5.3.2.1). */
export type FopClcw = Pick<ClcwReport, 'lockout' | 'wait' | 'retransmit' | 'reportValue'>;

export interface FopParameters {
  /** K, from 1 to 255 and not more than the PW of the receiver (section 5.1.12). */
  window: number;
  /** T1_Initial in milliseconds. */
  t1Ms: number;
  /** Transmission_Limit: how often the first frame of the Sent_Queue may be sent, the first time included. */
  limit: number;
  /** At the limit: 0 gives an alert, 1 suspends the service. */
  timeoutType: 0 | 1;
}

/** The directives of table 4-1. */
export type FopDirective =
  | { type: 'init-ad' }
  | { type: 'init-ad-clcw' }
  | { type: 'init-ad-unlock' }
  | { type: 'init-ad-set-vr'; value: number }
  | { type: 'terminate' }
  | { type: 'resume' }
  | { type: 'set-vs'; value: number }
  | { type: 'set-window'; value: number }
  | { type: 'set-t1'; value: number }
  | { type: 'set-limit'; value: number }
  | { type: 'set-timeout-type'; value: 0 | 1 };

export type FopTransmit<T> =
  | { type: 'AD'; id: FduId; ns: number; fdu: T; retransmission: boolean }
  | { type: 'BC'; control: ControlCommand; retransmission: boolean }
  | { type: 'BD'; id: FduId; fdu: T; retransmission: false };

/**
 * The lower procedures (section 3.2.3). Every `transmit` needs exactly one answer through `lowerAccept` or `lowerReject`,
 * also after `abort`: until then FOP-1 gives no other frame of that type. The answer may come from inside `transmit`.
 */
export interface FopLower<T> {
  transmit(request: FopTransmit<T>): void;
  /** Drop the Type-AD and Type-BC frames of this channel that did not go out yet: they come again. */
  abort(): void;
}

/** `not-active`: S4 to S6. `queue-full`: the last unit still waits. `busy`: the last BD frame has no answer yet. `purged`: was waiting, never sent. */
export type FopFduReject = 'not-active' | 'queue-full' | 'busy' | 'purged' | 'lower-layer';
export type FopDirectiveReject = 'service-active' | 'bc-busy' | 'suspended' | 'not-suspended' | 'invalid';

/** What FOP-1 tells the layer above (sections 4.2 to 4.4). */
export type FopNotification =
  /** AD: the unit left the Wait_Queue and was sent. BD: once at the request (`by: 'fop'`), once when the lower layer took it. */
  | { type: 'fdu-accept'; id: FduId; service: FopService; by: 'fop' | 'lower' }
  | { type: 'fdu-reject'; id: FduId; service: FopService; reason: FopFduReject }
  /** The receiver has accepted the unit. */
  | { type: 'fdu-confirm'; id: FduId }
  /** Purged after it was sent: it may or may not have arrived. */
  | { type: 'fdu-negative-confirm'; id: FduId }
  | { type: 'directive-accept'; directive: FopDirective }
  | { type: 'directive-reject'; directive: FopDirective; reason: FopDirectiveReject }
  | { type: 'directive-confirm'; directive: FopDirective }
  | { type: 'directive-negative-confirm'; directive: FopDirective }
  /** `sent` and `waiting` repeat the ids of the units that this alert purged, oldest first. */
  | { type: 'alert'; code: AlertCode; text: string; event: FopEvent; state: FopState; atMs: number; sent: FduId[]; waiting: FduId[] }
  | { type: 'suspend'; state: FopState };

export interface FopTrace { event: FopEvent; state: FopState; next: FopState; atMs: number }

export interface FopOptions<T> {
  /** Time that an answer needs on the present path beyond what T1 allows for, such as over a relay satellite. Each start of the timer adds it. Default 0. */
  extraDelayMs?: () => number;
  parameters: FopParameters;
  lower: FopLower<T>;
  /** Called when an event is complete, in the order of the actions. It may call FOP-1 again: that is a new event. */
  notify(notification: FopNotification): void;
  /** Every event with its number, for logs and tests. */
  trace?(entry: FopTrace): void;
}

/** The `fop` part of the space link view, without `autoStart`, which is a choice of the caller. */
export interface FopView {
  state: FopState;
  stateName: string;
  vs: number;
  nnr: number;
  waiting: number;
  sent: number;
  window: number;
  t1Ms: number;
  limit: number;
  transmissions: number;
  timeoutType: 0 | 1;
  suspended: number;
  lastAlert: { code: AlertCode; text: string; atMs: number } | null;
}

export type FopSentUnit<T> =
  | { type: 'AD'; id: FduId; fdu: T; ns: number; again: boolean }
  | { type: 'BC'; control: ControlCommand; again: boolean };

export interface FopSnapshot<T> {
  state: FopState;
  vs: number;
  nnr: number;
  wait: FopUnit<T> | null;
  sent: FopSentUnit<T>[];
  /** The "Out" flags: true is Ready. */
  adReady: boolean;
  bcReady: boolean;
  bdReady: boolean;
  /** The BD unit that waits for the answer of the lower layer. */
  bdId: FduId | null;
  transmissions: number;
  suspended: 0 | 1 | 2 | 3 | 4;
  /** The time at which T1 expires, or null when it does not run. */
  timerAt: number | null;
  parameters: FopParameters;
  /** An accepted "Initiate AD service" that is not confirmed yet. */
  initiating: FopDirective | null;
  lastAlert: { code: AlertCode; text: string; atMs: number } | null;
}

/** FOP-1 of one virtual channel (CCSDS 232.1-B-2 section 5, table 5-1). It has no clock: every call brings the time in milliseconds. */
export class Fop1<T> {
  private s: FopSnapshot<T>;
  private readonly options: FopOptions<T>;
  private readonly steps: (() => void)[] = [];
  private readonly outbox: FopNotification[] = [];
  private busy = false;

  constructor(options: FopOptions<T>) {
    if (!validParameters(options.parameters)) throw new Cop1Error('bad-parameter', 'a FOP-1 parameter is out of range');
    this.options = options;
    this.s = {
      state: 6, vs: 0, nnr: 0, wait: null, sent: [], adReady: true, bcReady: true, bdReady: true, bdId: null,
      transmissions: 1, suspended: 0, timerAt: null, parameters: { ...options.parameters }, initiating: null, lastAlert: null,
    };
  }

  get state(): FopState { return this.s.state; }
  /** When `tick` has something to do, or null. */
  get timerAt(): number | null { return this.s.timerAt; }

  /** Request to transfer a unit with the sequence-controlled service (E19, E20). One unit can wait: the next one goes after its accept. */
  requestAd(id: FduId, fdu: T, now: number): void {
    this.event(now, () => {
      const { s } = this;
      const event: FopEvent = s.wait ? 'E20' : 'E19';
      if (s.state >= 4) this.rejectFdu(id, 'AD', 'not-active');
      else if (s.wait) this.rejectFdu(id, 'AD', 'queue-full');
      else {
        s.wait = { id, fdu };
        if (s.state !== 3) this.lookForFdu(now);
      }
      return event;
    });
  }

  /** Request to transfer a unit with the expedited service (E21, E22), possible in every state. */
  requestBd(id: FduId, fdu: T, now: number): void {
    this.event(now, () => {
      if (!this.s.bdReady) {
        this.rejectFdu(id, 'BD', 'busy');
        return 'E22';
      }
      this.say({ type: 'fdu-accept', id, service: 'BD', by: 'fop' });
      this.s.bdReady = false;
      this.s.bdId = id;
      this.options.lower.transmit({ type: 'BD', id, fdu, retransmission: false });
      return 'E21';
    });
  }

  /** A CLCW of this virtual channel arrives (E1 to E14). `null` is a CLCW with a bit pattern that COP-1 does not allow (E15). */
  clcw(clcw: FopClcw | null, now: number): void {
    if (clcw && !isSequence(clcw.reportValue)) throw new Cop1Error('bad-argument', `N(R) ${clcw.reportValue} is not from 0 to 255`);
    const c = clcw && { ...clcw };
    this.event(now, () => {
      const event = c ? this.classify(c) : 'E15';
      this.applyClcw(event, c ? c.reportValue : 0, now);
      return event;
    });
  }

  /** Let time pass. T1 expires at most once per call (E16 to E18, E104). */
  tick(now: number): void {
    this.event(now, () => {
      const { s } = this;
      if (s.timerAt === null || now < s.timerAt) return null;
      s.timerAt = null;
      const { limit, timeoutType } = s.parameters;
      const more = s.transmissions < limit;
      const event: FopEvent = more ? (timeoutType ? 'E104' : 'E16') : (timeoutType ? 'E18' : 'E17');
      this.applyTimeout(event, more, now);
      return event;
    });
  }

  /** A directive (E23 to E40). The answer comes as notifications. */
  directive(directive: FopDirective, now: number): void {
    this.event(now, () => this.applyDirective(directive, now));
  }

  /** The lower layer took a frame (E41, E43, E45). */
  lowerAccept(type: 'AD' | 'BC' | 'BD', now: number): void {
    this.event(now, () => {
      const { s } = this;
      if (type === 'AD') {
        s.adReady = true;
        if (s.state <= 2) this.lookForFdu(now);
        return 'E41';
      }
      if (type === 'BC') {
        s.bcReady = true;
        if (s.state === 5) this.lookForDirective();
        return 'E43';
      }
      s.bdReady = true;
      if (s.bdId !== null) this.say({ type: 'fdu-accept', id: s.bdId, service: 'BD', by: 'lower' });
      s.bdId = null;
      return 'E45';
    });
  }

  /**
   * The lower layer refused a frame (E42, E44, E46). The table gives only the alert. The "Out" flag becomes Ready here too:
   * the lower layer has answered, and without this no frame of that type could go out ever again.
   */
  lowerReject(type: 'AD' | 'BC' | 'BD', now: number): void {
    this.event(now, () => {
      const { s } = this;
      const event: FopEvent = type === 'AD' ? 'E42' : type === 'BC' ? 'E44' : 'E46';
      if (type === 'AD') s.adReady = true;
      else if (type === 'BC') s.bcReady = true;
      else {
        s.bdReady = true;
        if (s.bdId !== null) this.rejectFdu(s.bdId, 'BD', 'lower-layer');
        s.bdId = null;
      }
      this.alert('LLIF', event, now);
      return event;
    });
  }

  view(): FopView {
    const { state, vs, nnr, wait, sent, parameters, transmissions, suspended, lastAlert } = this.s;
    return {
      state, stateName: FOP_STATE_NAMES[state], vs, nnr, waiting: wait ? 1 : 0, sent: sent.length, ...parameters,
      transmissions, suspended, lastAlert: lastAlert && { ...lastAlert },
    };
  }

  /** A copy of everything that FOP-1 remembers. The units themselves are not copied. Not possible from inside a callback. */
  snapshot(): FopSnapshot<T> {
    if (this.busy) throw new Cop1Error('busy', 'FOP-1 is in the middle of an event');
    return copySnapshot(this.s);
  }

  static restore<T>(snapshot: FopSnapshot<T>, options: Omit<FopOptions<T>, 'parameters'>): Fop1<T> {
    checkSnapshot(snapshot);
    const fop = new Fop1<T>({ ...options, parameters: snapshot.parameters });
    fop.s = copySnapshot(snapshot);
    return fop;
  }

  // One event runs to its end before the next one starts, also when a callback calls FOP-1.
  private event(now: number, step: () => FopEvent | null): void {
    if (!Number.isFinite(now)) throw new Cop1Error('bad-argument', 'the time is not a number');
    this.steps.push(() => {
      const state = this.s.state;
      const event = step();
      if (event) this.options.trace?.({ event, state, next: this.s.state, atMs: now });
    });
    if (this.busy) return;
    this.busy = true;
    try {
      for (let next = this.steps.shift(); next; next = this.steps.shift()) {
        next();
        for (let n = this.outbox.shift(); n; n = this.outbox.shift()) this.options.notify(n);
      }
    } finally {
      this.busy = false;
    }
  }

  private classify(c: FopClcw): FopEvent {
    if (c.lockout) return 'E14';
    const { vs, nnr, transmissions, parameters } = this.s;
    const acknowledged = mod256(c.reportValue - nnr);
    const outstanding = mod256(vs - nnr);
    if (acknowledged > outstanding) return 'E13';
    if (acknowledged === outstanding) {
      if (c.retransmit) return 'E4';
      if (c.wait) return 'E3';
      return acknowledged === 0 ? 'E1' : 'E2';
    }
    if (!c.retransmit) {
      if (c.wait) return 'E7';
      return acknowledged === 0 ? 'E5' : 'E6';
    }
    if (parameters.limit === 1) return acknowledged > 0 ? 'E101' : 'E102';
    if (acknowledged > 0) return c.wait ? 'E9' : 'E8';
    if (transmissions < parameters.limit) return c.wait ? 'E11' : 'E10';
    return c.wait ? 'E103' : 'E12';
  }

  private applyClcw(event: FopEvent, nr: number, now: number): void {
    const { s } = this;
    if (s.state === 6) return;
    const initializing = s.state >= 4;
    switch (event) {
      case 'E1':
        if (s.state === 2 || s.state === 3) return this.alert('synch', event, now);
        if (!initializing) return;
        // S5 also releases its copy of the BC frame, the only thing on the queue.
        s.sent = [];
        s.timerAt = null;
        s.state = 1;
        return this.finishInitiate('directive-confirm');
      case 'E3':
      case 'E15':
        return this.alert('CLCW', event, now);
      case 'E4':
        return s.state === 5 ? undefined : this.alert('synch', event, now);
      case 'E13':
        return s.state === 5 ? undefined : this.alert('NN(R)', event, now);
      case 'E14':
        return s.state === 5 ? undefined : this.alert('lockout', event, now);
      default:
        break;
    }
    // "Not applicable" in S4 and S5. It happens when NN(R) was left behind by a purge: nothing is done, and T1 ends the attempt.
    if (initializing) return;
    switch (event) {
      case 'E2':
        this.removeAcknowledged(nr);
        s.timerAt = null;
        s.state = 1;
        return this.lookForFdu(now);
      case 'E5':
        return s.state === 1 ? undefined : this.alert('synch', event, now);
      case 'E6':
        this.removeAcknowledged(nr);
        s.state = 1;
        return this.lookForFdu(now);
      case 'E7':
        return this.alert('CLCW', event, now);
      case 'E101':
        this.removeAcknowledged(nr);
        return this.alert('limit', event, now);
      case 'E102':
        return this.alert('limit', event, now);
      case 'E8':
        this.removeAcknowledged(nr);
        this.initiateRetransmission(now);
        s.state = 2;
        return this.lookForFdu(now);
      case 'E9':
        this.removeAcknowledged(nr);
        s.state = 3;
        return;
      case 'E10': {
        const running = s.state === 2;
        s.state = 2;
        if (running) return;
        this.initiateRetransmission(now);
        return this.lookForFdu(now);
      }
      case 'E11':
      case 'E103':
        s.state = 3;
        return;
      case 'E12':
        s.state = 2;
        return;
      default:
        return;
    }
  }

  private applyTimeout(event: FopEvent, more: boolean, now: number): void {
    const { s } = this;
    if (more && s.state !== 4) {
      if (s.state === 3) return;
      this.initiateRetransmission(now);
      return s.state === 5 ? this.lookForDirective() : this.lookForFdu(now);
    }
    // S5 never suspends (E18). S4 has nothing to send again, so it ends at the first expiry.
    if (s.parameters.timeoutType === 0 || s.state === 5 || s.state === 6) return this.alert('T1', event, now);
    s.suspended = s.state;
    this.say({ type: 'suspend', state: s.state });
    s.state = 6;
  }

  private applyDirective(directive: FopDirective, now: number): FopEvent {
    const { s } = this;
    const accept = (): void => this.say({ type: 'directive-accept', directive });
    const confirm = (): void => this.say({ type: 'directive-confirm', directive });
    const reject = (event: FopEvent, reason: FopDirectiveReject): FopEvent => {
      this.say({ type: 'directive-reject', directive, reason });
      return event;
    };
    if (!validDirective(directive)) return reject('E40', 'invalid');
    switch (directive.type) {
      case 'init-ad':
        if (s.state !== 6) return reject('E23', 'service-active');
        accept();
        this.initialize();
        s.state = 1;
        confirm();
        return 'E23';
      case 'init-ad-clcw':
        if (s.state !== 6) return reject('E24', 'service-active');
        accept();
        this.initialize();
        this.startTimer(now);
        s.initiating = directive;
        s.state = 4;
        return 'E24';
      case 'init-ad-unlock':
      case 'init-ad-set-vr': {
        const unlock = directive.type === 'init-ad-unlock';
        const event: FopEvent = unlock ? (s.bcReady ? 'E25' : 'E26') : (s.bcReady ? 'E27' : 'E28');
        if (s.state !== 6) return reject(event, 'service-active');
        if (!s.bcReady) return reject(event, 'bc-busy');
        accept();
        this.initialize();
        if (directive.type === 'init-ad-set-vr') s.vs = s.nnr = directive.value;
        s.initiating = directive;
        s.state = 5;
        this.transmitBc(directive.type === 'init-ad-set-vr' ? { type: 'set-vr', vr: directive.value } : { type: 'unlock' }, now);
        return event;
      }
      case 'terminate':
        accept();
        // In S6 nothing is purged, not even when the service is suspended (section 4.1, note 1).
        if (s.state !== 6) this.alert('term', 'E29', now);
        confirm();
        return 'E29';
      case 'resume': {
        if (s.suspended === 0) return reject('E30', 'not-suspended');
        const events: Record<1 | 2 | 3 | 4, FopEvent> = { 1: 'E31', 2: 'E32', 3: 'E33', 4: 'E34' };
        const event = events[s.suspended];
        accept();
        s.state = s.suspended;
        s.suspended = 0;
        this.startTimer(now);
        confirm();
        return event;
      }
      case 'set-vs':
        if (s.state !== 6) return reject('E35', 'service-active');
        if (s.suspended !== 0) return reject('E35', 'suspended');
        accept();
        s.vs = s.nnr = directive.value;
        confirm();
        return 'E35';
      case 'set-window':
        accept();
        s.parameters.window = directive.value;
        confirm();
        return 'E36';
      case 'set-t1':
        accept();
        s.parameters.t1Ms = directive.value;
        confirm();
        return 'E37';
      case 'set-limit':
        accept();
        s.parameters.limit = directive.value;
        confirm();
        return 'E38';
      case 'set-timeout-type':
        accept();
        s.parameters.timeoutType = directive.value;
        confirm();
        return 'E39';
    }
  }

  // The actions of section 5.2.

  private say(n: FopNotification): void { this.outbox.push(n); }

  private rejectFdu(id: FduId, service: FopService, reason: FopFduReject): void {
    this.say({ type: 'fdu-reject', id, service, reason });
  }

  private startTimer(now: number): void { this.s.timerAt = now + this.s.parameters.t1Ms + (this.options.extraDelayMs?.() ?? 0); }

  private finishInitiate(type: 'directive-confirm' | 'directive-negative-confirm'): void {
    if (this.s.initiating) this.say({ type, directive: this.s.initiating });
    this.s.initiating = null;
  }

  /** Sections 5.2.2 and 5.2.3. */
  private purge(): { sent: FduId[]; waiting: FduId[] } {
    const { s } = this;
    const sent = s.sent.flatMap((f) => (f.type === 'AD' ? [f.id] : []));
    const waiting = s.wait ? [s.wait.id] : [];
    s.sent = [];
    s.wait = null;
    for (const id of sent) this.say({ type: 'fdu-negative-confirm', id });
    for (const id of waiting) this.rejectFdu(id, 'AD', 'purged');
    return { sent, waiting };
  }

  /** Section 5.2.4. */
  private transmitAd({ id, fdu }: FopUnit<T>, now: number): void {
    const { s } = this;
    const ns = s.vs;
    s.vs = mod256(ns + 1);
    if (s.sent.length === 0) s.transmissions = 1;
    s.sent.push({ type: 'AD', id, fdu, ns, again: false });
    this.startTimer(now);
    s.adReady = false;
    this.options.lower.transmit({ type: 'AD', id, ns, fdu, retransmission: false });
  }

  /** Section 5.2.5. */
  private transmitBc(control: ControlCommand, now: number): void {
    const { s } = this;
    s.sent.push({ type: 'BC', control, again: false });
    s.transmissions = 1;
    this.startTimer(now);
    s.bcReady = false;
    this.options.lower.transmit({ type: 'BC', control: { ...control }, retransmission: false });
  }

  /** Section 5.2.7. */
  private initiateRetransmission(now: number): void {
    const { s } = this;
    this.options.lower.abort();
    s.transmissions += 1;
    this.startTimer(now);
    for (const frame of s.sent) frame.again = true;
  }

  /** Section 5.2.8. */
  private removeAcknowledged(nr: number): void {
    const { s } = this;
    const count = mod256(nr - s.nnr);
    const acknowledged = (f: FopSentUnit<T>): boolean => f.type === 'AD' && mod256(f.ns - s.nnr) < count;
    for (const frame of s.sent) if (frame.type === 'AD' && acknowledged(frame)) this.say({ type: 'fdu-confirm', id: frame.id });
    s.sent = s.sent.filter((f) => !acknowledged(f));
    s.nnr = nr;
    s.transmissions = 1;
  }

  /** Section 5.2.9. */
  private lookForDirective(): void {
    const { s } = this;
    const frame = s.sent[0];
    if (!s.bcReady || frame?.type !== 'BC' || !frame.again) return;
    frame.again = false;
    s.bcReady = false;
    this.options.lower.transmit({ type: 'BC', control: { ...frame.control }, retransmission: true });
  }

  /** Section 5.2.10. */
  private lookForFdu(now: number): void {
    const { s } = this;
    if (!s.adReady) return;
    for (const frame of s.sent) {
      if (frame.type !== 'AD' || !frame.again) continue;
      frame.again = false;
      s.adReady = false;
      this.options.lower.transmit({ type: 'AD', id: frame.id, ns: frame.ns, fdu: frame.fdu, retransmission: true });
      return;
    }
    if (!s.wait || mod256(s.vs - s.nnr) >= s.parameters.window) return;
    const unit = s.wait;
    s.wait = null;
    this.say({ type: 'fdu-accept', id: unit.id, service: 'AD', by: 'fop' });
    this.transmitAd(unit, now);
  }

  /** Section 5.2.14. */
  private initialize(): void {
    this.purge();
    // An initiate that was suspended in S4 ends here: each accepted directive gets its answer (section 4.2).
    this.finishInitiate('directive-negative-confirm');
    this.s.transmissions = 1;
    this.s.suspended = 0;
  }

  /** Section 5.2.15, and the change to S6 that follows in every cell. */
  private alert(code: AlertCode, event: FopEvent, now: number): void {
    const { s } = this;
    const state = s.state;
    s.timerAt = null;
    const purged = this.purge();
    this.finishInitiate('directive-negative-confirm');
    const text = ALERT_TEXT[code];
    s.lastAlert = { code, text, atMs: now };
    this.say({ type: 'alert', code, text, event, state, atMs: now, ...purged });
    s.state = 6;
  }
}

/** Table 7-1. Kept inside the range of a signed 32-bit number, which every implementation can hold. */
const WHOLE_MAX = 0x7fffffff;
const validWindow = (n: unknown): boolean => isWhole(n, 1, 255);
const validCount = (n: unknown): boolean => isWhole(n, 1, WHOLE_MAX);

function validParameters(p: FopParameters): boolean {
  return validWindow(p.window) && validCount(p.t1Ms) && validCount(p.limit) && isWhole(p.timeoutType, 0, 1);
}

/** Directives can come from an operator's message, so the type is checked here too. */
function validDirective(d: FopDirective): boolean {
  switch (d.type) {
    case 'init-ad': case 'init-ad-clcw': case 'init-ad-unlock': case 'terminate': case 'resume': return true;
    case 'init-ad-set-vr': case 'set-vs': return isSequence(d.value);
    case 'set-window': return validWindow(d.value);
    case 'set-t1': case 'set-limit': return validCount(d.value);
    case 'set-timeout-type': return isWhole(d.value, 0, 1);
    default: return false;
  }
}

function copySnapshot<T>(s: FopSnapshot<T>): FopSnapshot<T> {
  return {
    ...s,
    wait: s.wait && { ...s.wait },
    sent: s.sent.map((f) => (f.type === 'BC' ? { ...f, control: { ...f.control } } : { ...f })),
    parameters: { ...s.parameters },
    initiating: s.initiating && { ...s.initiating },
    lastAlert: s.lastAlert && { ...s.lastAlert },
  };
}

/** Refuses a snapshot that the state table can not lead to. */
function checkSnapshot<T>(s: FopSnapshot<T>): void {
  const fail = (what: string): never => { throw new Cop1Error('bad-snapshot', `FOP-1 snapshot: ${what}`); };
  if (!isWhole(s.state, 1, 6) || !isWhole(s.suspended, 0, 4)) fail('unknown state');
  if (!isSequence(s.vs) || !isSequence(s.nnr) || !validCount(s.transmissions)) fail('a counter is out of range');
  if (!validParameters(s.parameters)) fail('a parameter is out of range');
  if (![s.adReady, s.bcReady, s.bdReady].every((f) => typeof f === 'boolean') || (s.bdReady && s.bdId !== null)) fail('wrong output flags');
  if (s.timerAt !== null && !Number.isFinite(s.timerAt)) fail('the timer is not a number');
  if (s.suspended !== 0 && s.state !== 6) fail('suspended outside S6');
  if (s.state === 6 && s.timerAt !== null) fail('the timer runs in S6');
  // In S6 the queues belong to the state that was suspended.
  const home = s.state === 6 ? s.suspended : s.state;
  const active = home >= 1 && home <= 3;
  if (!active && s.wait) fail('a unit waits without an active service');
  if (home === 5) {
    const only = s.sent[0];
    if (s.sent.length !== 1 || only?.type !== 'BC' || !isControlCommand(only.control)) fail('S5 needs one BC frame');
  } else if (!active && s.sent.length > 0) fail('frames without an active service');
  else if (s.sent.some((f, i) => f.type !== 'AD' || f.ns !== mod256(s.vs - s.sent.length + i))) fail('sent frames are not in sequence');
  // S4 without a directive: the lower layer refused a frame while S4 was suspended, and that alert closed the directive.
  if (home === 5 ? !s.initiating : home !== 4 && s.initiating) fail('the initiate directive does not fit the state');
}
