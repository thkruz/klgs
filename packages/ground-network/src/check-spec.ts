import type { LinkQuality, NetworkSpec } from './types';

const IP = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?!$)|$)){4}$/;
export const isIp = (text: string): boolean => IP.test(text);
/** The first three numbers of an address. */
export const network = (ip: string): string => ip.slice(0, ip.lastIndexOf('.'));

export const isLinkQuality = ({ latencyMs, jitterMs = 0, loss = 0 }: LinkQuality): boolean =>
  [latencyMs, jitterMs].every((x) => Number.isFinite(x) && x >= 0) && loss >= 0 && loss <= 1;

/** Throws a RangeError for a network that cannot work. */
export function checkSpec(spec: NetworkSpec): void {
  const fail = (text: string): never => { throw new RangeError(text); };
  const unique = (what: string, values: (string | number)[]): void => {
    const again = values.find((v, i) => values.indexOf(v) !== i);
    if (again !== undefined) fail(`${what} is used twice: ${again}`);
  };
  unique('site', spec.sites.map((s) => s.id));
  unique('machine', spec.machines.map((m) => m.id));
  unique('address', [...spec.sites.map((s) => s.router), ...spec.machines.map((m) => m.ip)]);
  unique('network', spec.sites.map((s) => network(s.router)));
  unique('node number', spec.machines.flatMap((m) => (m.node === undefined ? [] : [m.node])));
  unique('host name', spec.machines.flatMap((m) => (m.name === undefined ? [] : [m.name])));
  const sites = new Map(spec.sites.map((s) => [s.id, s]));
  for (const s of spec.sites) if (!isIp(s.router)) fail(`not an IPv4 address: ${s.router}`);
  for (const m of spec.machines) {
    const site = sites.get(m.site) ?? fail(`${m.id} is at an unknown site: ${m.site}`);
    if (!isIp(m.ip)) fail(`not an IPv4 address: ${m.ip}`);
    if (network(m.ip) !== network(site.router)) fail(`${m.id} has an address outside the network of ${site.id}: ${m.ip}`);
    for (const kind of ['udp', 'tcp'] as const) unique(`${kind} port on ${m.id}`, Object.values(m.apps ?? {}).flatMap((a) => a[kind] ?? []));
  }
  unique('link', (spec.links ?? []).map((l) => [...l.between].sort().join(' - ')));
  for (const l of spec.links ?? []) {
    for (const id of l.between) if (!sites.has(id)) fail(`link to an unknown site: ${id}`);
    if (l.between[0] === l.between[1]) fail(`link from ${l.between[0]} to itself`);
    if (!isLinkQuality(l)) fail(`bad delay or loss on link ${l.between.join(' - ')}`);
  }
}
