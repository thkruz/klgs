import http from 'node:http';
import { networkInterfaces } from 'node:os';
import { existsSync, readFileSync, statSync, createReadStream } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { WebSocketServer, WebSocket } from 'ws';
import type { RawData } from 'ws';
import type { ClientMessage, ConsolePosition, Role, TargetId } from '@klgs/mission/api';
import { parsePosition } from './positions';
import { seesSecurity } from '@klgs/mission/security';
import dictionary from '@klgs/mission-klsat/protocol/dictionary.json';
import type { NetworkExtras } from './commandNetwork';
import { Ground } from './ground';
import type { FlightLink } from './ground';
import { namedKeys } from './linkKeys';
import type { LinkKeySets } from './linkKeys';
import { takeLock } from './runLock';
import { HistoryApi } from './historyApi';
import { handleDataRequest } from './dataApi';

import { klsatRoot, ootkPackage } from './paths';
const groundRoot = fileURLToPath(new URL('../', import.meta.url));

/**
 * Requests that the host program answers itself, for example a page of its own. It returns true when it took the request. It gets requests
 * from this computer only, before every route of the server except /api/data/, and it checks the role in the address itself. An error that it
 * throws becomes the answer 500, or a broken answer when that had begun. It must catch the errors of its own promises: the server cannot.
 */
export type HostRoutes = (req: http.IncomingMessage, res: http.ServerResponse, url: URL, ground: Ground) => boolean;

export interface ServerOptions {
  station?: import('./station').StationPort;
  port?: number;
  devToken?: string;
  sessionsDir?: string;
  schedulesDir?: string;
  repoRoot?: string;
  webDir?: string;
  frameStaleMs?: number;
  /** minimum gap between automatic LIST_IMAGES commands (default 10000; tests shorten it) */
  autoListMinMs?: number;
  liveSchedule?: boolean;
  broadcastMs?: number;
  hosts?: string[];
  quiet?: boolean;
  /** start a fresh session even when current-run.json has an open schedule */
  listenS?: number;
  newSession?: boolean;
  /** adopt a session that predates current-run.json */
  resumeSession?: string;
  /** send commands through a simulated ground network (default false) */
  network?: boolean;
  /** programs and a listener that the host program adds to that network */
  networkExtras?: NetworkExtras;
  routes?: HostRoutes;
}

export interface RunningServer {
  ground: Ground;
  port: number;
  close(): Promise<void>;
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.json': 'application/json', '.svg': 'image/svg+xml', '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.obj': 'text/plain', '.mtl': 'text/plain', '.glb': 'model/gltf-binary', '.gltf': 'model/gltf+json', '.woff2': 'font/woff2',
  '.map': 'application/json', '.txt': 'text/plain',
};

export function isLoopback(addr: string | undefined): boolean {
  return addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';
}
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i;

function hostAddresses(): string[] {
  const out: string[] = [];
  for (const list of Object.values(networkInterfaces())) {
    for (const a of list ?? []) if (a.family === 'IPv4' && !a.internal) out.push(a.address);
  }
  return out;
}

const INTERNAL_ERROR = 'the ground server could not do this because of an internal error; the log of the server has the place';
/** One message that nobody thought of must not end the server for all consoles and craft. */
function guarded(failed: (e: unknown) => void, handle: (data: RawData, isBinary: boolean) => void): (data: RawData, isBinary: boolean) => void {
  return (data, isBinary) => { try { handle(data, isBinary); } catch (e) { failed(e); } };
}

export async function startServer(opts: ServerOptions = {}): Promise<RunningServer> {
  const linkKeys = namedKeys(process.env.KLSAT_LINK_KEYS), release = takeLock(opts.sessionsDir ?? join(groundRoot, 'sessions'));
  try {
    const srv = await start(opts, linkKeys);
    return { ...srv, close: async () => { try { await srv.close(); } finally { release(); } } };
  } catch (e) { release(); throw e; }
}
async function start(opts: ServerOptions, linkKeys: LinkKeySets): Promise<RunningServer> {
  // /assets and /profiles: a console product passes its own root, otherwise only the mission profiles are served
  const repoRoot = opts.repoRoot ?? klsatRoot;
  const webDir = opts.webDir ?? join(groundRoot, 'dist', 'web');
  const ootkVersion = ootkPackage().version;
  const server = http.createServer();
  const wsFlight = new WebSocketServer({ noServer: true, maxPayload: 1 << 20 });
  const wsConsole = new WebSocketServer({ noServer: true, maxPayload: 1 << 16 });
  const consoles = new Map<WebSocket, { role: Role; position: ConsolePosition }>();
  let boundPort = 0;
  const ground = new Ground({
    linkKeys,
    station: opts.station,
    sessionsDir: opts.sessionsDir ?? join(groundRoot, 'sessions'),
    schedulesDir: opts.schedulesDir ?? join(groundRoot, 'schedules'),
    devToken: opts.devToken ?? process.env.KLSAT_DEV_TOKEN ?? undefined,
    port: opts.port ?? 8787, hosts: opts.hosts ?? ['localhost', ...hostAddresses()],
    frameStaleMs: opts.frameStaleMs, autoListMinMs: opts.autoListMinMs,  liveSchedule: opts.liveSchedule, ootkVersion, newSession: opts.newSession, listenS: opts.listenS, resumeSession: opts.resumeSession, network: opts.network, networkExtras: opts.networkExtras,
  });

  await ground.restoreHistory();
  const historyApi = new HistoryApi({ missionId: ground.missionId, sessionsDir: ground.sessionsDir, history: ground.history });
  ground.onHistoryAppend((target, points) => {
    for (const { client, message } of historyApi.appendsFor(target, points)) {
      const ws = client as WebSocket;
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(message));
    }
  });

  const localOnly = (req: http.IncomingMessage): boolean => {
    if (!isLoopback(req.socket.remoteAddress)) return false;
    if (!LOCAL_HOST.test(req.headers.host ?? '')) return false;
    const origin = req.headers.origin;
    if (origin) { try { if (!LOCAL_HOST.test(new URL(origin).host)) return false; } catch { return false; } }
    return true;
  };

  const serveFile = (root: string, rel: string, res: http.ServerResponse): boolean => {
    const base = resolve(root);
    const file = resolve(base, '.' + sep + normalize(decodeURIComponent(rel)).replace(/^([/\\])+/, ''));
    if (file !== base && !file.startsWith(base + sep)) return false;
    if (!existsSync(file) || !statSync(file).isFile()) return false;
    res.writeHead(200, { 'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream', 'cache-control': 'no-store' });
    createReadStream(file).pipe(res);
    return true;
  };

  /** An error of the host program must not stop the ground server, nor look like a missing page. */
  const hostRoute = (req: http.IncomingMessage, res: http.ServerResponse, url: URL): boolean => {
    try { return opts.routes?.(req, res, url, ground) ?? false; } catch (e) {
      console.error(`host route ${url.pathname}:`, e);
      if (res.headersSent) res.destroy(); else { res.writeHead(500, { 'content-type': 'text/plain' }); res.end('internal error'); }
      return true;
    }
  };
  const from = (req: http.IncomingMessage) => req.socket.remoteAddress ?? 'unknown address';
  const accessRefused = (req: http.IncomingMessage, text: string) => ground.security({ kind: 'access_refused', level: 'caution', target: null, source: from(req), text });

  server.on('request', (req, res) => {
    // Everything except the /flight WebSocket is for localhost only.
    if (!localOnly(req)) { accessRefused(req, 'Asked for console data from outside this computer'); res.writeHead(403, { 'content-type': 'text/plain' }); res.end('forbidden: localhost only'); return; }
    const url = new URL(req.url ?? '/', 'http://localhost');
    const p = url.pathname;
    try {
      if (handleDataRequest(req, res, url, { sessionsDir: ground.sessionsDir, missionId: ground.missionId })) return;
      if (hostRoute(req, res, url)) return;
      if (req.method !== 'GET' && req.method !== 'HEAD') { res.writeHead(405); res.end(); return; }
      const img = /^\/api\/image\/(sim|phone|replay)\/(\d+)(?:\/([0-9a-f]{8}))?$/.exec(p);
      if (img) {
        const f = ground.imageFile(img[1] as TargetId, Number(img[2]), img[3]);
        if (f && existsSync(f)) { res.writeHead(200, { 'content-type': 'image/jpeg', 'cache-control': 'no-store' }); createReadStream(f).pipe(res); return; }
        res.writeHead(404); res.end('no verified image'); return;
      }
      if (p === '/api/state') {
        const role: Role = url.searchParams.get('role') === 'instructor' ? 'instructor' : 'operator';
        const position = parsePosition(url.searchParams.get('pos'));
        if (!position) { res.writeHead(400, { 'content-type': 'text/plain' }); res.end('unknown position'); return; }
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(ground.snapshot(role, boundPort, position)));
        return;
      }
      if (p === '/api/tracking') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(ground.tracking.list()));
        return;
      }
      if (p === '/api/tracking.tdm') {
        const pass = url.searchParams.get('pass'), target = url.searchParams.get('target');
        const text = ground.tracking.tdm(ground.now(), { pass, target });
        if (text === null) { res.writeHead(404, { 'content-type': 'text/plain' }); res.end('no tracking data: it is recorded only during contact over a modeled radio link, not over a cable link'); return; }
        const name = [ground.missionId, 'tracking', ...(pass ? [pass] : target ? [target] : [])].join('-');
        res.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': `attachment; filename="${name}.tdm"`, 'cache-control': 'no-store' });
        res.end(text);
        return;
      }
      const viewer = parsePosition(url.searchParams.get('pos'));
      // An unknown position sees what the wall display sees.
      const pa = ground.procedureApi(p, url.searchParams.get('role') === 'instructor' ? 'instructor' : 'operator', viewer ?? 'WALL');
      if (pa && 'refused' in pa) { res.writeHead(403, { 'content-type': 'text/plain' }); res.end(pa.refused); return; }
      if (pa) {
        res.writeHead(200, { 'content-type': pa.type, 'cache-control': 'no-store' });
        if (typeof pa.body === 'string') res.end(pa.body); else createReadStream(pa.body.file).pipe(res);
        return;
      }
      if (p === '/api/packets') {
        const tq = url.searchParams.get('target'); const target: TargetId = tq === 'bench' || tq === 'hackrf' || tq === 'phone' || tq === 'replay' ? tq : 'sim';
        const a = url.searchParams.get('apid'); const apid = a !== null && /^\d+$/.test(a) ? Number(a) : null;
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(ground.packetStore.reply(target, apid, ground.now(), dictionary.limits.staleAfterMs)));
        return;
      }
      if (p === '/api/plan') {
        const target = url.searchParams.get('target') === 'phone' ? 'phone' : 'sim', plan = ground.commandPlan(target, url.searchParams.get('pass') ?? '');
        res.writeHead(plan ? 200 : 404, { 'content-type': 'application/json', 'cache-control': 'no-store' });
        res.end(JSON.stringify(plan));
        return;
      }
      if (p === '/api/network/capture' && ground.network) {
        const position = parsePosition(url.searchParams.get('pos')), site = url.searchParams.get('site') ?? undefined;
        const refuse = (code: number, text: string) => { res.writeHead(code, { 'content-type': 'text/plain' }); res.end(text); };
        if (!position) { refuse(400, 'unknown position'); return; }
        if (!seesSecurity(url.searchParams.get('role') === 'instructor' ? 'instructor' : 'operator', position)) { refuse(403, 'this position does not see the security log'); return; }
        if (site !== undefined && !ground.network.sites.includes(site)) { refuse(400, 'unknown site'); return; }
        const file = ground.network.capture({ site, withKeys: url.searchParams.get('keys') === '1', comment: `Simulated ground network, mission ${ground.missionId}` });
        res.writeHead(200, { 'content-type': 'application/x-pcapng', 'content-disposition': `attachment; filename="${ground.missionId}-${site ?? 'network'}.pcapng"`, 'cache-control': 'no-store' });
        res.end(file);
        return;
      }
      if (p === '/flight') { res.writeHead(426); res.end('WebSocket only'); return; }
      if (p.startsWith('/assets/')) { if (serveFile(join(repoRoot, 'assets'), p.slice('/assets/'.length), res)) return; }
      else if (p.startsWith('/profiles/')) { if (serveFile(join(repoRoot, 'profiles'), p.slice('/profiles/'.length), res)) return; }
      else if (p === '/' || p === '/index.html' || p === '/wall') { if (serveFile(webDir, 'index.html', res)) return; }
      else if (serveFile(webDir, p, res)) return;
    } catch { /* fall through to 404 */ }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('not found');
  });

  server.on('upgrade', (req, socket, head) => {
    const url = new URL(req.url ?? '/', 'http://localhost');
    if (url.pathname === '/flight') {
      const token = url.searchParams.get('token');
      wsFlight.handleUpgrade(req, socket, head, (ws) => onFlight(ws, ground.tokens.consume(token), req.socket.remoteAddress));
    } else if (url.pathname === '/console') {
      if (!localOnly(req)) { accessRefused(req, 'Tried to open a console from outside this computer'); socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); socket.destroy(); return; }
      const position = parsePosition(url.searchParams.get('pos'));
      if (!position) { accessRefused(req, 'Asked for a console position that does not exist'); socket.write('HTTP/1.1 400 Bad Request\r\n\r\n'); socket.destroy(); return; }
      // The wall display always connects as operator; it has no command authority.
      const role: Role = url.searchParams.get('role') === 'instructor' && position !== 'WALL' ? 'instructor' : 'operator';
      wsConsole.handleUpgrade(req, socket, head, (ws) => {
        const me = { role, position };
        consoles.set(ws, me); ground.consoleOpen(ws, position, role);
        const gone = () => { consoles.delete(ws); ground.consoleClosed(ws); historyApi.forget(ws); };
        ws.on('close', gone);
        ws.on('error', gone);
        const failed = (e: unknown) => { ground.fault('console message', e); if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'notice', level: 'error', text: INTERNAL_ERROR })); };
        ws.on('message', guarded(failed, (data) => {
          let m: ClientMessage;
          try { m = JSON.parse(data.toString()); } catch { return; }
          if (typeof m !== 'object' || m === null) return;
          if ((m?.type === 'station_open' || m?.type === 'station_mode') && req.headers.origin !== 'http://' + req.headers.host) {
            ws.send(JSON.stringify({ type: 'notice', level: 'error', text: 'Open SignalBench from this Ground console.' }));
            return;
          }
          if (historyApi.isHistoryMessage(m)) {
            historyApi.handle(ws, m as any).then((reply) => {
              if (reply && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(reply));
            }, (e) => { if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'history_error', reqId: (m as any).reqId, error: String(e?.message ?? e) })); });
            return;
          }
          if (m.type === 'set_position') {
            const np = parsePosition(m.position ?? '');
            if (!np) { ws.send(JSON.stringify({ type: 'notice', level: 'error', text: 'there is no such position; this console keeps the one it has' })); return; }
            if (me.position === 'WALL' || np === 'WALL') { ws.send(JSON.stringify({ type: 'notice', level: 'error', text: 'the wall display is read-only' })); return; }
            me.position = np; ground.consoleSetPosition(ws, np); push(ws); return;
          }
          if (typeof m.type === 'string' && m.type.startsWith('replay_')) {
            void ground.handleReplay(role, me.position, m, ws).then((e) => { if (e && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'notice', level: 'error', text: e })); push(ws); }).catch(failed);
            return;
          }
          const err = ground.handleMessage(role, m, me.position, ws);
          if (err) ws.send(JSON.stringify({ type: 'notice', level: 'error', text: err }));
          push(ws);
        }));
        push(ws);
      });
    } else {
      if (!isLoopback(req.socket.remoteAddress)) { socket.write('HTTP/1.1 403 Forbidden\r\n\r\n'); }
      socket.destroy();
    }
  });

  function onFlight(ws: WebSocket, tokenOk: boolean, remote?: string) {
    const refuse = (text: string) => ground.security({ kind: 'link_refused', level: 'caution', target: null, source: remote ?? 'unknown address', text });
    if (!tokenOk) { refuse('A connection with a wrong or expired pairing token'); ws.close(4001, 'bad or expired token'); return; }
    let target: TargetId | null = null;
    const remoteAddr = remote;
    const link: FlightLink = {
      send: (d) => { if (ws.readyState === WebSocket.OPEN) ws.send(d); },
      close: (code, reason) => ws.close(code, reason),
    };
    const failed = (e: unknown) => { ground.fault('spacecraft message', e); link.send(JSON.stringify({ type: 'error', text: INTERNAL_ERROR })); };
    ws.on('message', guarded(failed, (data, isBinary) => {
      if (!isBinary) {
        const text = data.toString();
        if (target === null) {
          let hello: any;
          try { hello = JSON.parse(text); } catch { return; }
          if (hello?.type !== 'hello') return;
          if (!dictionary.protocolsAccepted.includes(hello.protocol)) { refuse('A connection with a protocol this ground does not know'); ws.close(4002, 'protocol version mismatch'); return; }
          if (hello.target !== 'sim' && hello.target !== 'phone') { refuse('A connection from an unknown spacecraft'); ws.close(4002, 'unknown target'); return; }
          target = hello.target as TargetId;
          ground.flightConnected(target, link, remoteAddr);
        }
        if (ground.isCurrentLink(target, link)) ground.flightText(target, text);
      } else if (target !== null && ground.isCurrentLink(target, link)) {
        const buf = data as Buffer;
        ground.flightBinary(target, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength));
      }
    }));
    ws.on('close', (code) => { if (target) ground.flightClosed(target, link, code === 1000 || code === 1001 ? 'closed by craft' : code === 1006 ? 'connection lost' : `closed (code ${code})`); });
    ws.on('error', () => { /* close follows */ });
  }

  function push(ws: WebSocket) {
    if (ws.readyState !== WebSocket.OPEN) return;
    const me = consoles.get(ws);
    if (!me) return;
    ws.send(JSON.stringify(ground.snapshot(me.role, boundPort, me.position, ws)));
    for (const n of ground.takeNotices()) ws.send(JSON.stringify({ type: 'notice', level: 'info', text: n }));
  }
  await new Promise<void>((ok, fail) => {
    server.once('error', fail);
    server.listen(opts.port ?? 8787, '0.0.0.0', () => { ground.startLinks(); ok(); });
  });
  const timer = setInterval(() => { ground.holdTick(); ground.radioTick(); ground.queueTick(); ground.networkTick(); ground.timeTick(); for (const ws of consoles.keys()) push(ws); }, opts.broadcastMs ?? 250);
  boundPort = (server.address() as { port: number }).port;

  return {
    ground, port: boundPort,
    async close() {
      clearInterval(timer);
      for (const ws of [...wsFlight.clients, ...wsConsole.clients]) ws.terminate();
      await new Promise<void>((ok) => server.close(() => ok()));
      ground.close();
    },
  };
}
