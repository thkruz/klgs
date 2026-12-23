import type { CommandRecord, TimelineRow } from '../api';
import { equipmentKey, equipmentSettings } from '../equipment';

export const NO_RESPONSE_MS = 20000;

export function commandText(r: Pick<CommandRecord, 'name' | 'args'>): string {
  if (r.name === 'SET_POINTING') return `${r.name} ${['OFF', 'SUN', 'NADIR'][r.args.pointing] ?? r.args.pointing}`;
  if (r.name === 'SET_EQUIPMENT') return `${r.name} ${equipmentKey(r.args.item) ?? r.args.item} ${equipmentSettings(r.args.item)?.[r.args.setting] ?? r.args.setting}`;
  const a = Object.entries(r.args).map(([k, v]) => `${k}=${v}`).join(' ');
  return a ? `${r.name} ${a}` : r.name;
}

const CHIP: Record<string, TimelineRow['final']> = { sent: 'SENT', accepted: 'ACCEPTED', completed: 'COMPLETED', rejected: 'REJECTED', refused: 'REFUSED' };

/**
 * Newest first. Each record becomes a row with one chip per stage reached. A command still at SENT after [timeoutMs] gets a final
 * NO RESPONSE chip; a refused command shows SENT then REFUSED with the ground's reason.
 */
export function buildTimeline(records: CommandRecord[], now: number, max = 40, timeoutMs = NO_RESPONSE_MS): TimelineRow[] {
  const rows: TimelineRow[] = [];
  for (const r of records.slice(-max).reverse()) {
    const chips: TimelineRow['chips'] = [];
    for (const st of r.stages ?? []) {
      const stage = CHIP[st.stage]; if (!stage) continue;
      if (chips.length && chips[chips.length - 1].stage === stage) continue;
      chips.push({ stage, t: st.t, ...(st.reason && st.reason !== 'NONE' ? { reason: /^[A-Z0-9_]+$/.test(String(st.reason)) ? String(st.reason).toLowerCase().replace(/_/g, ' ') : String(st.reason) } : {}) });
    }
    if (chips.length === 0) chips.push({ stage: 'SENT', t: r.issuedAtMs });
    const last = chips[chips.length - 1];
    if (last.stage === 'SENT' && now - last.t > timeoutMs) chips.push({ stage: 'NO RESPONSE', t: last.t + timeoutMs });
    rows.push({ commandId: r.commandId, name: r.name, args: r.args, text: commandText(r), sentBy: r.sentBy ?? 'operator', sentAt: r.sentAt ?? 'FLIGHT', auto: !!r.auto, sentAtMs: r.issuedAtMs, ...(r.procedure ? { procedure: { id: r.procedure.id, step: r.procedure.step } } : {}), chips, final: chips[chips.length - 1].stage });
  }
  return rows;
}
