import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { WHITE_SANDS_STATION } from '@klgs/passes';
import { parseRelay } from '@klgs/space-link';
import type { Relay } from '@klgs/space-link';
import { startServer } from './app';
import type { HostRoutes } from './app';
import type { NetworkExtras } from './commandNetwork';
import type { GroundSite } from './ground';
import { StartError } from './startError';
import { Station } from './station';

export interface RunOptions {
  /** Folder of an optional desktop receiver; KLGS_STATION_DIR overrides it. Without one the station reports unavailable. */
  stationDir?: string;
  /** Built web console to serve; KLSAT_WEB_DIR overrides it. Without one only the API and the flight link answer. */
  webDir?: string;
  /** Folder that holds the console's assets/ and profiles/. Defaults to the KLSAT mission package. */
  repoRoot?: string;
  /** Session folders and the image cache; KLSAT_SESSIONS overrides it. */
  sessionsDir?: string;
  /** Requests that the host program answers itself. */
  routes?: HostRoutes;
  /** Programs and a listener for the simulated ground network. They matter only when KLSAT_NETWORK=1. */
  networkExtras?: NetworkExtras;
  /** Relay spacecraft. A file named by KLGS_RELAYS comes first. */
  relays?: Relay[];
}

/** Ground sites that KLGS_SITES can add to the first one. */
const SITES: GroundSite[] = [{ id: 'white-sands', station: WHITE_SANDS_STATION }];
function siteList(names = ''): GroundSite[] {
  return names.split(',').map((n) => n.trim()).filter(Boolean).map((name) => {
    const site = SITES.find((s) => s.id === name);
    if (!site) { console.error(`KLGS_SITES: there is no site "${name}". Known: ${SITES.map((s) => s.id).join(', ')}.`); process.exit(1); }
    return site;
  });
}

/** The relay spacecraft of a file: one description or a list of them. */
export function relaysOf(file: string): Relay[] {
  const read: unknown = JSON.parse(readFileSync(file, 'utf8')), all = (Array.isArray(read) ? read : [read]).map(parseRelay);
  const bad = all.findIndex((r) => !r);
  if (bad >= 0) throw new Error(`relay ${bad + 1} is not a complete description`);
  if (new Set(all.map((r) => r!.id)).size < all.length) throw new Error('two relays have the same id');
  return all as Relay[];
}
function relayList(file: string | undefined): Relay[] | undefined {
  if (!file) return undefined;
  try { return relaysOf(file); } catch (e) { console.error(`KLGS_RELAYS: ${(e as Error).message}`); process.exit(1); }
}

/** Starts the ground server from the environment and stops it on SIGINT or SIGTERM. */
export async function run(opts: RunOptions = {}) {
  const env = process.env;
  const dir = env.KLGS_STATION_DIR ?? opts.stationDir;
  const stationDir = dir ? resolve(dir) : null;
  // Match Electron's Linux userData location so a separate checkout can own the receiver.
  const station = stationDir
    ? new Station(stationDir, existsSync(join(stationDir, 'gpsdo-10mhz.local')), join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'SignalBench'))
    : undefined;
  const srv = await startServer({
    station, port: Number(env.PORT ?? 8787), repoRoot: opts.repoRoot,
    sessionsDir: env.KLSAT_SESSIONS || opts.sessionsDir, webDir: env.KLSAT_WEB_DIR || opts.webDir,
    // KLSAT_NEW_SESSION=1 never resumes; KLSAT_RESUME_SESSION=<id> adopts a session that predates current-run.json
    // (also needs KLSAT_SCHEDULE_FILE when its mission.json lacks the schedule)
    newSession: env.KLSAT_NEW_SESSION === '1', listenS: env.KLSAT_LISTEN_S ? Number(env.KLSAT_LISTEN_S) : undefined,
    resumeSession: env.KLSAT_RESUME_SESSION || undefined, network: env.KLSAT_NETWORK === '1', routes: opts.routes, networkExtras: opts.networkExtras,
    furtherSites: siteList(env.KLGS_SITES), relays: relayList(env.KLGS_RELAYS) ?? opts.relays,
  }).catch((e: unknown) => {
    // The text says what to do; a stack would hide it.
    if (!(e instanceof StartError)) throw e;
    console.error(e.message);
    process.exit(1);
  });
  const g = srv.ground;
  console.log(`KLSAT-1 ground station, mission ${g.missionId}${g.resumed ? ' (resumed)' : ''}`);
  if (env.KLSAT_WEB_DIR || opts.webDir) {
    console.log(`  console (this computer only): http://localhost:${srv.port}/`);
    console.log(`  instructor view (this computer only): http://localhost:${srv.port}/?view=instructor`);
  } else console.log(`  state (this computer only): http://localhost:${srv.port}/api/state?role=operator`);
  console.log(`  flight endpoint: ws://<host>:${srv.port}/flight?token=<pairing token>`);
  if (env.KLSAT_DEV_TOKEN) console.log('  KLSAT_DEV_TOKEN is set: a fixed reusable token is accepted');
  for (const text of g.linkCautions) console.log(`  CAUTION: ${text}`);
  const stop = async () => { station?.close(); await srv.close(); process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return srv;
}
