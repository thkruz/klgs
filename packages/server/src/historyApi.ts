import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { channelCatalog, listSessions, rebuildFromFile } from './history';
import type { Appended, HistoryStore } from './history';

/** What the history API needs from the running ground station. */
export interface HistorySource {
  missionId: string;
  sessionsDir: string;
  history: HistoryStore;
}

export const DEFAULT_MAX_POINTS = 1000;
export const LIMIT_MAX_POINTS = 20000;
export const LIMIT_CHANNELS = 64;
/** A live subscription may name every channel in the catalog: a console keeps all its values current with one request. */
export const LIMIT_SUBSCRIBED = channelCatalog().length;
const TARGET = /^(sim|phone|bench|hackrf|replay)$/;
const SESSION = /^m-[\w-]+$/;
const MAX_CACHED_SESSIONS = 3;

type Msg = Record<string, any>;

/**
 * Browser WebSocket history messages (all JSON text, both roles, read-only):
 *  history_channels | history_query | history_subscribe | history_unsubscribe | sessions_list
 * replies carry the request's `reqId` when it sent one. See protocol docs in sensors.md / ground/README.md.
 */
export class HistoryApi {
  private cache = new Map<string, Promise<HistoryStore>>();
  private subs = new Map<object, Map<string, Set<string>>>(); // client -> target -> channel ids
  constructor(private src: HistorySource) {}

  /** Past sessions are loaded once from packets.jsonl and kept (the 3 most recent opened). The current session is the live store. */
  private async store(session: string | undefined): Promise<HistoryStore | string> {
    if (session === undefined || session === this.src.missionId) return this.src.history;
    if (!SESSION.test(session) || !existsSync(join(this.src.sessionsDir, session))) return `unknown session ${session}`;
    let p = this.cache.get(session);
    if (p) { this.cache.delete(session); this.cache.set(session, p); }
    else {
      p = rebuildFromFile(join(this.src.sessionsDir, session, 'packets.jsonl'));
      this.cache.set(session, p);
      while (this.cache.size > MAX_CACHED_SESSIONS) this.cache.delete(this.cache.keys().next().value as string);
    }
    return p;
  }

  isHistoryMessage(m: Msg): boolean {
    return typeof m?.type === 'string' && ['history_channels', 'history_query', 'history_subscribe', 'history_unsubscribe', 'sessions_list'].includes(m.type);
  }

  forget(client: object) { this.subs.delete(client); }

  /** Handle one request from [client]; returns the reply to send back (or null for none). */
  async handle(client: object, m: Msg): Promise<Msg | null> {
    const reqId = m.reqId;
    const err = (error: string): Msg => ({ type: 'history_error', reqId, request: m.type, error });
    switch (m.type) {
      case 'sessions_list':
        return { type: 'sessions', reqId, current: this.src.missionId, sessions: listSessions(this.src.sessionsDir, this.src.missionId) };
      case 'history_channels': {
        const st = await this.store(m.session);
        if (typeof st === 'string') return err(st);
        const available: Record<string, unknown> = {};
        for (const t of ['sim', 'phone', 'bench', 'hackrf', 'replay']) available[t] = st.channels(t);
        return { type: 'history_channels', reqId, session: m.session ?? this.src.missionId, channels: channelCatalog(), available };
      }
      case 'history_query': {
        if (!TARGET.test(m.target)) return err('unknown telemetry target');
        if (!Array.isArray(m.channels) || m.channels.length === 0 || m.channels.some((c: unknown) => typeof c !== 'string')) return err('channels must be a non-empty list of ids');
        if (m.channels.length > LIMIT_CHANNELS) return err(`at most ${LIMIT_CHANNELS} channels per query`);
        const st = await this.store(m.session);
        if (typeof st === 'string') return err(st);
        const bad = st.unknown(m.channels);
        if (bad.length) return err(`unknown channel ${bad.join(', ')}`);
        const from = typeof m.from === 'number' ? m.from : -Infinity;
        const to = typeof m.to === 'number' ? m.to : Infinity;
        const maxPoints = Math.min(LIMIT_MAX_POINTS, Math.max(2, typeof m.maxPoints === 'number' ? Math.floor(m.maxPoints) : DEFAULT_MAX_POINTS));
        const channels: Record<string, unknown> = {};
        for (const r of st.query(m.target, m.channels, from, to, maxPoints)) {
          channels[r.id] = { unit: r.unit, count: r.count, downsampled: r.downsampled, t: r.t, v: r.v, pb: r.pb };
        }
        return {
          type: 'history_result', reqId, target: m.target, session: m.session ?? this.src.missionId,
          from: typeof m.from === 'number' ? m.from : null, to: typeof m.to === 'number' ? m.to : null, maxPoints, channels,
        };
      }
      case 'history_subscribe': {
        if (!TARGET.test(m.target)) return err('unknown telemetry target');
        if (!Array.isArray(m.channels) || m.channels.length > LIMIT_SUBSCRIBED || m.channels.some((c: unknown) => typeof c !== 'string')) return err('channels must be a list of ids');
        const bad = this.src.history.unknown(m.channels);
        if (bad.length) return err(`unknown channel ${bad.join(', ')}`);
        let byTarget = this.subs.get(client);
        if (!byTarget) { byTarget = new Map(); this.subs.set(client, byTarget); }
        byTarget.set(m.target, new Set(m.channels));
        return { type: 'history_subscribed', reqId, target: m.target, channels: m.channels };
      }
      case 'history_unsubscribe':
        this.subs.delete(client);
        return { type: 'history_unsubscribed', reqId };
    }
    return null;
  }

  /** For each subscribed client, the append message for [points] it asked for (empty ones are skipped). */
  appendsFor(target: string, points: Appended[]): { client: object; message: Msg }[] {
    const out: { client: object; message: Msg }[] = [];
    for (const [client, byTarget] of this.subs) {
      const want = byTarget.get(target);
      if (!want) continue;
      const mine: Record<string, [number, number, number][]> = {};
      for (const p of points) if (want.has(p.id)) (mine[p.id] ??= []).push([p.t, p.v, p.pb ? 1 : 0]);
      if (Object.keys(mine).length) out.push({ client, message: { type: 'history_append', target, points: mine } });
    }
    return out;
  }
}
