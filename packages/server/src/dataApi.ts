import type http from 'node:http';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { channelCatalog } from './history';
import {
  SESSION_ID, channelAvailability, listSessionSummaries, sessionSummary, writeCommandsCsv, writeCsv, writeLabel, writeLimitsCsv,
} from './sessionData';

/**
 * HTTP endpoints of the Data tab (all under /api/data/, localhost only like the rest of the server):
 *   GET  sessions                       past and current sessions with label, start, duration, source, packets, size
 *   GET  channels?session=&target=      the channel catalog and how many points each channel has in that session
 *   GET  export.csv?session=&target=&channels=a,b&from=&to=&resample=   streamed CSV (from / to: ISO time or epoch ms; resample in seconds)
 *   GET  commands.csv?session=          command timeline of the session
 *   GET  limits.csv?session=            limit and stale events of the session
 *   POST label?session=&role=instructor body {"label": "..."}   label in the session folder
 * Returns true when it handled the request.
 */
export function handleDataRequest(
  req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: { sessionsDir: string; missionId: string },
): boolean {
  const p = url.pathname;
  if (!p.startsWith('/api/data/')) return false;
  const route = p.slice('/api/data/'.length);
  void run(route, req, res, url, ctx).catch((e) => {
    if (!res.headersSent) { res.writeHead(500, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: String(e?.message ?? e) })); }
    else res.destroy();
  });
  return true;
}

const json = (res: http.ServerResponse, code: number, body: unknown) => { res.writeHead(code, { 'content-type': 'application/json', 'cache-control': 'no-store' }); res.end(JSON.stringify(body)); };
const timeParam = (v: string | null): number | undefined => {
  if (v === null || v === '') return undefined;
  if (/^-?\d+(\.\d+)?$/.test(v)) return Number(v);
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : NaN;
};

async function run(route: string, req: http.IncomingMessage, res: http.ServerResponse, url: URL, ctx: { sessionsDir: string; missionId: string }) {
  const q = url.searchParams;
  if (route === 'label') {
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
    if (q.get('role') !== 'instructor') return json(res, 403, { error: 'only the instructor labels a session' });
    const id = q.get('session') ?? '';
    let body = '';
    for await (const c of req) { body += c; if (body.length > 4096) return json(res, 413, { error: 'too large' }); }
    let label = '';
    try { label = String(JSON.parse(body).label ?? ''); } catch { return json(res, 400, { error: 'body must be {"label": "..."}' }); }
    try { writeLabel(ctx.sessionsDir, id, label.trim()); } catch (e) { return json(res, 404, { error: (e as Error).message }); }
    return json(res, 200, { ok: true, session: id, label: label.trim().slice(0, 120) });
  }
  if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
  if (route === 'sessions') return json(res, 200, { current: ctx.missionId, sessions: await listSessionSummaries(ctx.sessionsDir, ctx.missionId) });
  const id = q.get('session') || ctx.missionId;
  if (!SESSION_ID.test(id) || !existsSync(join(ctx.sessionsDir, id))) return json(res, 404, { error: `unknown session ${id}` });
  const sum = await sessionSummary(ctx.sessionsDir, id, ctx.missionId);
  const target = q.get('target') || sum.source || 'phone';
  if (target !== 'bench' && target !== 'hackrf' && target !== 'phone' && target !== 'sim') return json(res, 400, { error: 'unknown telemetry target' });
  if (route === 'channels') {
    return json(res, 200, { session: id, target, summary: sum, catalog: channelCatalog(), available: await channelAvailability(ctx.sessionsDir, id, target) });
  }
  const csvName = (what: string) => `${id}-${what}.csv`;
  const start = (name: string) => {
    res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': `attachment; filename="${name}"`, 'cache-control': 'no-store' });
  };
  const write = (chunk: string): Promise<void> | void => {
    if (res.destroyed) throw new Error('client gone');
    if (!res.write(chunk)) return new Promise<void>((ok) => res.once('drain', ok));
  };
  if (route === 'commands.csv') { start(csvName('commands')); await writeCommandsCsv(ctx.sessionsDir, id, write); res.end(); return; }
  if (route === 'limits.csv') { start(csvName('limit-events')); await writeLimitsCsv(ctx.sessionsDir, id, write); res.end(); return; }
  if (route === 'export.csv') {
    const channels = (q.get('channels') ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (!channels.length) return json(res, 400, { error: 'channels is required (comma separated ids)' });
    const known = new Set(channelCatalog().map((c) => c.id));
    const bad = channels.filter((c) => !known.has(c));
    if (bad.length) return json(res, 400, { error: `unknown channel ${bad.join(', ')}` });
    const fromMs = timeParam(q.get('from')), toMs = timeParam(q.get('to'));
    if ((fromMs !== undefined && Number.isNaN(fromMs)) || (toMs !== undefined && Number.isNaN(toMs))) return json(res, 400, { error: 'from and to must be ISO times or epoch milliseconds' });
    const resampleS = q.get('resample') ? Number(q.get('resample')) : 0;
    if (!Number.isFinite(resampleS) || resampleS < 0) return json(res, 400, { error: 'resample must be a number of seconds' });
    start(csvName(`${target}-data`));
    await writeCsv(ctx.sessionsDir, id, { target, channels, fromMs, toMs, resampleS }, write);
    res.end();
    return;
  }
  json(res, 404, { error: 'unknown data route' });
}
