// Limit evaluation, the ten minute trend store and the event log of the Systems tab. Pure TypeScript, no DOM, no clock of its own:
// the ground server calls it with the time, the unit tests call it with made-up times. The console only draws what comes back (View.sys).
import type { LimitState, SysEvent, SysRowView, SysView } from '../api';

/** Limits of one row. Any threshold may be missing (one-sided limit). min/max are only the span of the range bar. */
export interface Limits { redLow?: number | null; yellowLow?: number | null; yellowHigh?: number | null; redHigh?: number | null; min?: number | null; max?: number | null }

export const TREND_STEP_MS = 10_000;
export const TREND_SLOTS = 60;
export const TREND_SPAN_MS = TREND_STEP_MS * TREND_SLOTS;

const has = (x: number | null | undefined): x is number => typeof x === 'number' && Number.isFinite(x);

/** nominal, caution (yellow) or warning (red); null when the row has no thresholds, so it gets no colour. */
/** Rows whose limits only apply while the craft is in contact. */
const CONTACT_ONLY = new Set(['PKT_AGE', 'FRM_AGE']);

export function limitState(v: number | null, l: Limits | null | undefined): LimitState | null {
  if (!l || v === null || !Number.isFinite(v)) return null;
  if (!has(l.redLow) && !has(l.yellowLow) && !has(l.yellowHigh) && !has(l.redHigh)) return null;
  if ((has(l.redLow) && v < l.redLow) || (has(l.redHigh) && v > l.redHigh)) return 'warning';
  if ((has(l.yellowLow) && v < l.yellowLow) || (has(l.yellowHigh) && v > l.yellowHigh)) return 'caution';
  return 'nominal';
}

export function hasThresholds(l: Limits | null | undefined): boolean {
  return !!l && (has(l.redLow) || has(l.yellowLow) || has(l.yellowHigh) || has(l.redHigh));
}

const fmtNum = (v: number, d: number) => v.toFixed(d);

/** "41.2 degC above yellow high 40.0 degC": which threshold was crossed, for the caution card and the event log. */
export function violationText(v: number, l: Limits, state: LimitState, unit: string, decimals: number): string {
  const u = unit ? ` ${unit}` : '';
  const sides: [string, number | null | undefined, boolean][] = state === 'warning'
    ? [['red high', l.redHigh, true], ['red low', l.redLow, false]]
    : [['yellow high', l.yellowHigh, true], ['yellow low', l.yellowLow, false]];
  for (const [name, th, above] of sides) {
    if (has(th) && (above ? v > th : v < th)) return `${fmtNum(v, decimals)}${u} ${above ? 'above' : 'below'} ${name} ${fmtNum(th, decimals)}${u}`;
  }
  return `${fmtNum(v, decimals)}${u} outside limits`;
}

export interface RowSpec { mnemonic: string; blockId: string; blockLabel: string; label: string; unit: string; decimals: number; limits: Limits | null; /** Highest layer that set a threshold (craft, device, override). */ from?: 'craft' | 'device' | 'override' | null }
export interface RowSample { value: number | null; stale: boolean }

interface RowState {
  state: LimitState | null; stale: boolean; staleLogged: boolean; since: number; value: number | null;
  samples: { t: number; v: number }[]; lastSampleAt: number;
}

const RANK: Record<LimitState, number> = { nominal: 0, caution: 1, warning: 2 };
const q = (v: number): number => Number(v.toPrecision(5));

export class SysMonitor {
  private st = new Map<string, RowState>();
  private specs: RowSpec[];
  constructor(specs: RowSpec[]) { this.specs = specs; for (const s of specs) this.st.set(s.mnemonic, { state: null, stale: false, staleLogged: false, since: 0, value: null, samples: [], lastSampleAt: -Infinity }); }

  rowSpecs(): RowSpec[] { return this.specs; }

  /** Swap in rebuilt specs (a device became known or changed). Values, trends and stale flags stay; the state is re-judged against the new limits without logging events. */
  setSpecs(specs: RowSpec[]) {
    this.specs = specs;
    for (const s of specs) {
      let r = this.st.get(s.mnemonic);
      if (!r) { r = { state: null, stale: false, staleLogged: false, since: 0, value: null, samples: [], lastSampleAt: -Infinity }; this.st.set(s.mnemonic, r); }
      if (r.value !== null && !r.stale) { const n = limitState(r.value, s.limits); if (n !== r.state) { r.state = n; } }
    }
  }

  /**
   * Feed one sample per row at time [now]. [linkStale] means the whole link is quiet (loss of signal, sleep, sim stopped): rows go stale
   * without a per-row event, because the link-level event already says so. Returns the events this step produced (limit crossings, stale, recovered).
   */
  update(now: number, samples: Record<string, RowSample | undefined>, linkStale: boolean, outsideContact = false): SysEvent[] {
    const out: SysEvent[] = [];
    for (const spec of this.specs) {
      const r = this.st.get(spec.mnemonic)!;
      let s = samples[spec.mnemonic];
      // Packet and frame age grow by design outside contact (loss of signal, power save sleep): shown stale, never a limit violation.
      const expectedGap = outsideContact && CONTACT_ONLY.has(spec.mnemonic);
      if (s && expectedGap) s = { ...s, stale: true };
      if (!s || s.value === null || !Number.isFinite(s.value)) { r.value = null; continue; }
      if (s.stale) {
        if (!r.stale) {
          r.stale = true; r.staleLogged = false;
          if (!linkStale && !expectedGap) { r.staleLogged = true; out.push({ t: now, kind: 'STALE', level: 'stale', text: `${spec.blockLabel}: ${spec.mnemonic} no update` }); }
        }
        continue;
      }
      if (r.stale) {
        r.stale = false;
        if (r.staleLogged) out.push({ t: now, kind: 'STALE', level: 'clear', text: `${spec.blockLabel}: ${spec.mnemonic} recovered` });
        r.staleLogged = false;
      }
      r.value = s.value;
      const next = limitState(s.value, spec.limits);
      if (next !== r.state) {
        const prev = r.state;
        if (next === 'caution' || next === 'warning') {
          out.push({ t: now, kind: 'LIMIT', level: next, tag: spec.mnemonic, text: `${spec.mnemonic} ${violationText(s.value, spec.limits!, next, spec.unit, spec.decimals)}` });
        } else if (next === 'nominal' && prev && prev !== 'nominal') {
          out.push({ t: now, kind: 'LIMIT', level: 'clear', tag: spec.mnemonic, text: `${spec.mnemonic} back within limits at ${fmtNum(s.value, spec.decimals)}${spec.unit ? ' ' + spec.unit : ''}` });
        }
        r.state = next; r.since = now;
      }
      if (now - r.lastSampleAt >= TREND_STEP_MS) {
        r.samples.push({ t: now, v: s.value }); r.lastSampleAt = now;
        const cut = now - TREND_SPAN_MS - TREND_STEP_MS;
        while (r.samples.length && r.samples[0].t < cut) r.samples.shift();
      }
    }
    return out;
  }

  /** The view sent to consoles: per row value, state, 10 minute min and max and a 60 slot trend; the master caution. */
  view(now: number, events: SysEvent[]): SysView {
    const rows: Record<string, SysRowView> = {};
    const bad: { spec: RowSpec; r: RowState; order: number }[] = [];
    this.specs.forEach((spec, order) => {
      const r = this.st.get(spec.mnemonic)!;
      const live = r.value !== null && !r.stale;
      const from = now - TREND_SPAN_MS;
      const inWin = r.samples.filter((p) => p.t >= from);
      const vals = inWin.map((p) => p.v); if (live) vals.push(r.value as number);
      const trend: (number | null)[] = Array.from({ length: TREND_SLOTS }, () => null);
      for (const p of inWin) { const k = Math.min(TREND_SLOTS - 1, Math.floor((p.t - from) / TREND_STEP_MS)); trend[k] = q(p.v); }
      const state = live ? r.state : null;
      rows[spec.mnemonic] = { v: r.value === null ? null : q(r.value), state, stale: r.stale, lim: spec.limits, limFrom: spec.from ?? null, min: vals.length ? q(Math.min(...vals)) : null, max: vals.length ? q(Math.max(...vals)) : null, trend, since: state && state !== 'nominal' ? r.since : null };
      if (state === 'caution' || state === 'warning') bad.push({ spec, r, order });
    });
    bad.sort((a, b) => RANK[b.r.state!] - RANK[a.r.state!] || a.order - b.order);
    const items = bad.map(({ spec, r }) => ({ mnemonic: spec.mnemonic, blockId: spec.blockId, blockLabel: spec.blockLabel, level: r.state as 'caution' | 'warning', since: r.since, text: violationText(r.value as number, spec.limits!, r.state!, spec.unit, spec.decimals) }));
    return { rows, master: { count: items.length, unacked: items.length, ackedBy: null, ackedAt: null, ackedAtMs: null, items: items.map((i) => ({ ...i, acked: false })) }, events };
  }
}

export interface RawEvent { t: number; kind: string; target?: string; detail?: any }

const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * The newest [max] events a console shows, newest first, built from the server's session events (mode changes, commands and their
 * verification stages, AOS and LOS, link up and down) plus the limit and stale events the monitor logged as 'sys_event'.
 * Events about the commands that [aside] names are cut to [max] on their own, so that they never push another event out of the list.
 * The same goes for the commands of the instructor, which carry `by`; [sentBy] gives the sender of a command that an answer belongs to.
 */
export function buildEventLog(events: RawEvent[], target: string, cmdName: (commandId: number) => string | undefined | null, max = 12, aside: (name: string) => boolean = () => false, sentBy: (commandId: number) => string | undefined = () => undefined): SysEvent[] {
  const by = (role: unknown): Pick<SysEvent, 'by'> => (role === 'instructor' ? { by: 'instructor' } : {});
  const out: SysEvent[] = [];
  for (const e of events) {
    if (e.target && e.target !== target) continue;
    const d = e.detail ?? {};
    // The operator has to find a fault from its effects; the instructor has a log of its own.
    if (d.name === 'SET_FAULT') continue;
    switch (e.kind) {
      case 'sys_event': out.push({ ...(d as SysEvent), t: e.t }); break;
      case 'command_sent': if (d.auto) break; out.push({ t: e.t, kind: 'CMD', tag: 'sent', level: d.holdOverride ? 'caution' : 'info', text: `${d.name} sent${d.sends > 1 ? ` (send ${d.sends})` : ''}${d.holdOverride ? ` through the command hold by ${d.position}: ${d.holdOverride}` : ''}`, ...by(d.role) }); break;
      case 'command_hold': out.push({ t: e.t, kind: 'CMD', tag: 'hold', level: d.action === 'place' ? 'caution' : 'info', text: `Command hold ${d.action === 'place' ? 'placed' : 'lifted'} by ${d.position}${d.reason ? `: ${d.reason}` : ''}` }); break;
      case 'command_queue': { const text = queueText(d); if (text) out.push({ t: e.t, kind: 'CMD', tag: 'queue', level: d.refused || d.action === 'expire' || (d.action === 'pause' && d.auto) ? 'caution' : 'info', text }); break; }
      case 'command_refused': out.push({ t: e.t, kind: 'CMD', tag: 'refused', level: 'caution', text: `${d.name} refused: ${d.reason}`, ...by(d.role) }); break;
      case 'verification': {
        const known = cmdName(d.commandId); if (known === null) break;
        const nm = known ?? `command ${d.commandId}`;
        const stage = String(d.stage);
        const why = d.reason && d.reason !== 'NONE' ? ` (${String(d.reason).toLowerCase().replace(/_/g, ' ')})` : '';
        out.push({ t: e.t, kind: 'CMD', tag: stage, level: stage === 'rejected' ? 'caution' : stage === 'completed' ? 'ok' : 'info', text: `${nm} ${stage}${why}`, ...by(sentBy(d.commandId)) });
        break;
      }
      case 'low_battery_safe': out.push({ t: e.t, kind: 'MODE', level: 'caution', text: 'Low battery: the craft went to SAFE by itself' }); break;
      case 'mode_changed': out.push({ t: e.t, kind: 'MODE', level: 'info', text: `Mode to ${d.mode}` }); break;
      case 'contact_changed': out.push({ t: e.t, kind: 'PASS', level: 'info', text: d.contact === 'YES' ? 'AOS: contact acquired' : 'LOS: contact lost' }); break;
      case 'target_connected': out.push({ t: e.t, kind: 'LINK', level: 'info', text: 'Craft link up' }); break;
      case 'target_disconnected': out.push({ t: e.t, kind: 'LINK', level: 'caution', text: 'Craft link down' }); break;
      case 'first_frame': out.push({ t: e.t, kind: 'LINK', level: 'info', text: `First frame, mode ${d.mode}` }); break;
      case 'cop1_alert': out.push({ t: e.t, kind: 'LINK', level: 'caution', text: `COP-1 alert: ${d.reason ?? d.text}${d.purged ? ` (${d.purged} ${d.purged === 1 ? 'command' : 'commands'} not confirmed)` : ''}` }); break;
      case 'cop1_lockout': out.push({ t: e.t, kind: 'LINK', level: d.active ? 'caution' : 'ok', text: String(d.text) }); break;
      case 'cop1_service': out.push({ t: e.t, kind: 'LINK', level: 'ok', text: 'Sequence-controlled command service active' }); break;
      case 'cop1_directive': out.push({ t: e.t, kind: 'LINK', level: d.result === 'failed' ? 'caution' : 'info', text: `COP-1 ${d.directive}${d.value === undefined ? '' : ` ${d.value === true ? 'on' : d.value === false ? 'off' : d.value}`} ${d.result === 'failed' ? 'failed' : d.auto ? 'by the automatic start' : `by ${d.position}`}` }); break;
      case 'uplink_outcome': {
        const nm = cmdName(d.commandId); if (nm === null) break;
        out.push({ t: e.t, kind: 'CMD', tag: d.outcome, level: 'caution', text: `${nm ?? `command ${d.commandId}`} ${d.outcome === 'unknown' ? '' : 'not sent: '}${d.reason}`, ...by(sentBy(d.commandId)) }); break;
      }
      case 'playback_start': out.push({ t: e.t, kind: 'LINK', level: 'info', text: 'Playback of recorded frames started' }); break;
      // Left out on purpose: `resource_status`. The station views show the present status.
      default: break;
    }
  }
  const left = [max, max];
  return out.map((e, i) => ({ e, i })).sort((a, b) => b.e.t - a.e.t || b.i - a.i)
    .filter(({ e }) => left[e.by || (e.kind === 'CMD' && aside(e.text.split(' ')[0])) ? 1 : 0]-- > 0).map(({ e }) => ({ ...e, text: cap(e.text) }));
}

/** One line for a queue action, or null when another line already says it: a command that goes out and its answer have their own. */
function queueText(d: any): string | null {
  const name = d.name ?? 'command';
  if (d.refused) return `Queue: ${d.action}${d.name ? ` ${d.name}` : ''} refused: ${d.refused}`;
  switch (d.action) {
    case 'add': return `${name} queued by ${d.position}`;
    case 'remove': return `${name} removed from the queue by ${d.position}`;
    case 'move': return `${name} moved in the queue by ${d.position}`;
    case 'skip': return `${name} skipped by ${d.position}`;
    case 'expire': return `${name} expired in the queue`;
    case 'pause': return d.auto ? `Queue paused: ${d.reason}` : `Queue paused by ${d.position}${d.reason ? `: ${d.reason}` : ''}`;
    case 'resume': return `Queue resumed by ${d.position}`;
    case 'clear': return `Queue cleared by ${d.position}`;
    default: return null;
  }
}
