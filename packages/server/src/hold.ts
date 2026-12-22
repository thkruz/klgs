// The ground side of the contact handshake (protocol/PROTOCOL.md, "Contact handshake"): what to answer a craft that asks
// for instructions in POWER_SAVE, and when a running procedure holds the craft up. Pure; ground.ts does the sending.

export const MAX_HOLD_S = 1800;
/** With a console open the craft is held this long at each contact, so an operator has time to command it or press Hold. */
export const LISTEN_S = 60;
export const PROCEDURE_HOLD_S = 300;
/** A procedure hold is renewed when less than this is left of the current one. */
export const PROCEDURE_RENEW_S = 120;

export interface HoldState {
  /** "hold at next contact" with this duration; null = off (the default) */
  armedS: number | null;
  /** end of the hold last sent to the craft, or null */
  untilMs: number | null;
  /** true while that hold exists only because a procedure is running */
  procedure: boolean;
}

export type Instruction = { type: 'contact_instruction'; action: 'HOLD'; holdS: number } | { type: 'contact_instruction'; action: 'RELEASE' };
export interface HoldResult { state: HoldState; send: Instruction | null }

export const noHold = (): HoldState => ({ armedS: null, untilMs: null, procedure: false });
export const clampHoldS = (s: number) => Math.max(1, Math.min(MAX_HOLD_S, Math.round(s)));
const holdFor = (holdS: number): Instruction => ({ type: 'contact_instruction', action: 'HOLD', holdS });
const release: Instruction = { type: 'contact_instruction', action: 'RELEASE' };
const active = (h: HoldState, now: number) => h.untilMs !== null && h.untilMs > now;

/** Answer to a contact_request: an armed hold, else the rest of an active one, else a procedure hold, else the listen window, else release. */
export function answerContact(h: HoldState, procedureRunning: boolean, now: number, listenS = 0): HoldResult & { send: Instruction } {
  if (h.armedS !== null) return { state: { armedS: null, untilMs: now + h.armedS * 1000, procedure: false }, send: holdFor(h.armedS) };
  if (active(h, now)) return { state: h, send: holdFor(Math.ceil((h.untilMs! - now) / 1000)) };
  if (procedureRunning) return { state: { armedS: null, untilMs: now + PROCEDURE_HOLD_S * 1000, procedure: true }, send: holdFor(PROCEDURE_HOLD_S) };
  if (listenS > 0) return { state: { armedS: null, untilMs: now + listenS * 1000, procedure: false }, send: holdFor(listenS) };
  return { state: { armedS: null, untilMs: null, procedure: false }, send: release };
}

/** The HOLD control. [craftAwake]: connected, in POWER_SAVE and not gone to sleep, so it can be told now. */
export function setHold(h: HoldState, durationS: number, craftAwake: boolean, now: number): HoldResult {
  const s = clampHoldS(durationS);
  return craftAwake ? { state: { armedS: null, untilMs: now + s * 1000, procedure: false }, send: holdFor(s) } : { state: { ...h, armedS: s }, send: null };
}

/** The RELEASE control: disarms, and ends an active hold. With only an armed hold nothing is sent. */
export function releaseHold(h: HoldState, craftAwake: boolean, now: number): HoldResult {
  const armedOnly = h.armedS !== null && !active(h, now);
  return { state: noHold(), send: craftAwake && !armedOnly ? release : null };
}

/** Periodic: start or renew the automatic hold while a procedure runs, and end it when the procedure does. */
export function procedureHold(h: HoldState, procedureRunning: boolean, craftAwake: boolean, now: number): HoldResult {
  if (procedureRunning) {
    if (craftAwake && (h.untilMs === null || h.untilMs - now < PROCEDURE_RENEW_S * 1000))
      return { state: { ...h, untilMs: now + PROCEDURE_HOLD_S * 1000, procedure: true }, send: holdFor(PROCEDURE_HOLD_S) };
    return { state: h, send: null };
  }
  if (!h.procedure) return { state: h, send: null };
  const held = active(h, now);
  return { state: { ...h, untilMs: null, procedure: false }, send: held && craftAwake ? release : null };
}
