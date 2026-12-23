import { nameClient, nameServer, statusCollector, statusReporter, timeClient, timeServer } from '../src/index';
import type { App, NetworkSpec, SiteFrame } from '../src/index';

export const START = Date.UTC(2030, 0, 1);

/** A control center and a station. `extra` adds programs to `ops` and `modem`. */
export const twoSites = (extra: { ops?: Record<string, App>; modem?: Record<string, App>; loss?: number } = {}): NetworkSpec => ({
  sites: [{ id: 'center', router: '192.0.2.1' }, { id: 'station', router: '198.51.100.1' }],
  links: [{ between: ['center', 'station'], latencyMs: 20, jitterMs: 5, loss: extra.loss }],
  machines: [
    { id: 'ops', site: 'center', ip: '192.0.2.10', name: 'ops.example', node: 10, apps: extra.ops ?? {} },
    {
      id: 'services', site: 'center', ip: '192.0.2.53', apps: {
        time: timeServer({ referenceIp: '192.0.2.1' }), names: nameServer({ addresses: { 'ops.example': '192.0.2.10', 'modem.example': '198.51.100.20' } }), status: statusCollector({ port: 8080 }),
      },
    },
    {
      id: 'modem', site: 'station', ip: '198.51.100.20', name: 'modem.example', node: 20, apps: {
        time: timeClient({ server: 'services', everyMs: 16_000 }), names: nameClient({ server: 'services', names: ['ops.example', 'modem.example'], everyMs: 20_000 }),
        status: statusReporter({ collector: 'services', port: 8080, everyMs: 10_000 }), ...extra.modem,
      },
    },
  ],
});

export const quiet = (spec: NetworkSpec): NetworkSpec => ({
  ...spec, machines: spec.machines.map((m) => ({ ...m, apps: Object.fromEntries(Object.entries(m.apps ?? {}).filter(([k]) => k === 'test')) })),
});

export const asText = (frames: SiteFrame[]): string[] => frames.map((f) => `${f.site} ${f.timeNs} ${Buffer.from(f.data).toString('hex')}`);
