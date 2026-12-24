import { CODES, type FindingCode } from './codes';
import { evaluate, uplinkLeftOut } from './quality';
import type { Evaluation, LeftOut } from './quality';
import { arcDeg, bandAround, bandOf, centerOf, channelSlot, conflict, DIRECTIONS, fits, isOpposite, itemsOf, ROUNDING_HZ, sceneOf, shared } from './scene';
import type { Band, Direction, Item, Placed, Scene } from './scene';
import type { Finding, Fix, Satellite, SpectrumPlan, SpectrumPlanInput } from './types';

/** A smaller loss of quality from an uncoordinated satellite is not reported, dB. */
const LEAST_DAMAGE_DB = 0.1;
/** How far a suggested fix looks: more power in dB, and another position in degrees. */
const MOST_POWER_DB = 20, MOST_ARC_DEG = 10;

const isShort = (p: Item, e: Evaluation): boolean => {
  const q = e.quality.get(p.id), need = p.carrier?.requiredCniDb ?? null;
  return q !== undefined && need !== null && q.cniDb < need;
};
const shortIds = (placed: readonly Placed[], e: Evaluation): Set<string> => new Set(placed.filter((p) => isShort(p, e)).map((p) => p.id));

/**
 * The places to try, lowest first: both ends of the slot, and right above and below each carrier that is there. A place
 * that overlaps a distant neighbor in part can be good enough, and these leave the least of such an overlap.
 */
function starts(item: Item, placed: readonly Placed[]): number[] {
  const { slot, bandwidthHz } = item, half = bandwidthHz / 2, end = slot.widthHz / 2;
  // Whole hertz, on the side away from the neighbor.
  const above = (edge: number): number => Math.ceil(edge + half - ROUNDING_HZ), below = (edge: number): number => Math.floor(edge - half + ROUNDING_HZ);
  const places = [above(-end), below(end)];
  for (const p of placed) {
    for (const d of DIRECTIONS) {
      const band = shared(bandOf(p, d), bandAround(slot.center[d], slot.widthHz));
      if (!band) continue;
      const edges = [band.lowHz - slot.center[d]!, band.highHz - slot.center[d]!].map((e) => (d === 'down' ? e * slot.sign : e));
      places.push(above(Math.max(...edges)), below(Math.min(...edges)));
    }
  }
  return [...new Set(places)].sort((a, b) => a - b).filter((o) => fits(item, o));
}

/**
 * The first free place where the carrier has the quality it needs and takes it from no other one. `any` is the first
 * place without a conflict if there is no such place.
 */
function findPlace(scene: Scene, item: Item, placed: readonly Placed[]): { good: Placed | null; any: Placed | null } {
  const before = shortIds(placed, evaluate(scene, placed));
  let any: Placed | null = null;
  for (const offsetHz of starts(item, placed)) {
    const there: Placed = { ...item, offsetHz }, all = [...placed, there];
    if (placed.some((p) => !p.satellite.uncoordinated && conflict(scene, there, p))) continue;
    any ??= there;
    if ([...shortIds(all, evaluate(scene, all))].every((id) => before.has(id))) return { good: there, any };
  }
  return { good: null, any };
}

const moveTo = (p: Placed): Fix => ({ kind: 'move', id: p.id, channel: p.slot.channel?.id ?? null, uplinkHz: centerOf(p, 'up'), downlinkHz: centerOf(p, 'down') });

/** Another place in the slot of a carrier, or in another channel between the same sides. */
function tryMove(scene: Scene, item: Item, placed: readonly Placed[]): Fix | null {
  const others = placed.filter((p) => p.id !== item.id), from = item.slot.channel;
  const channels = from ? item.satellite.repeater!.channels.filter((c) => c !== from && c.from === from.from && c.to === from.to && c.amplifier !== null === (from.amplifier !== null)) : [];
  for (const slot of [item.slot, ...channels.map(channelSlot)]) {
    const { good } = findPlace(scene, { ...item, slot }, others);
    if (good) return moveTo(good);
  }
  return null;
}

function tryPower(scene: Scene, p: Placed, placed: readonly Placed[], short: ReadonlySet<string>): Fix | null {
  for (let byDb = 1; byDb <= MOST_POWER_DB; byDb++) {
    const louder = placed.map((x) => (x.id === p.id ? { ...x, carrier: { ...x.carrier!, uplinkEirpDbw: x.carrier!.uplinkEirpDbw + byDb } } : x));
    const now = shortIds(louder, evaluate(scene, louder));
    if (!now.has(p.id) && [...now].every((id) => short.has(id))) return { kind: 'raise-power', id: p.id, byDb };
  }
  return null;
}

/** Another position in the arc, in whole degrees, where `isSolved` and no carrier gets worse than it needs. */
function tryArc(scene: Scene, satellite: string, placed: readonly Placed[], short: ReadonlySet<string>, isSolved: (s: Scene, now: ReadonlySet<string>) => boolean): Fix | null {
  const lon = scene.lonDeg.get(satellite) ?? null;
  if (lon === null) return null;
  const mine = placed.filter((p) => p.satellite.id === satellite);
  for (let by = 1; by <= MOST_ARC_DEG; by++) {
    for (const sign of [1, -1]) {
      const toLonDeg = ((lon + sign * by + 540) % 360) - 180;
      const moved: Scene = { ...scene, lonDeg: new Map(scene.lonDeg).set(satellite, toLonDeg) };
      if (placed.some((p) => p.satellite.id !== satellite && mine.some((m) => conflict(moved, p, m)))) continue;
      const e = evaluate(moved, placed), now = shortIds(placed, e);
      if (![...e.without.values()].some((w) => w.reason === 'below-horizon') && [...now].every((id) => short.has(id)) && isSolved(moved, now)) return { kind: 'move-satellite', satellite, toLonDeg };
    }
  }
  return null;
}

/** All bands that a satellite is built or licensed for: its channels, and its own carriers where they are now. */
function bandsOf(s: Satellite, placed: readonly Placed[]): { direction: Direction; band: Band }[] {
  const out: { direction: Direction; band: Band }[] = [];
  const add = (direction: Direction, band: Band | null): void => { if (band) out.push({ direction, band }); };
  for (const c of s.repeater?.channels ?? []) {
    if (s.repeater!.sides.get(c.from)!.toward === 'ground') add('up', bandAround(c.receiveHz, c.bandwidthHz));
    if (s.repeater!.sides.get(c.to)!.toward === 'ground') add('down', bandAround(c.sendHz, c.bandwidthHz));
  }
  for (const p of placed) if (p.own && p.satellite.id === s.id) add(p.own.direction, bandOf(p, p.own.direction));
  return out;
}

/**
 * Gives every carrier without a frequency the first free place in its channel, and checks the result. Fixed frequencies are
 * taken first and never moved; the others follow satellite by satellite, in the order of the input. The same input always
 * gives the same plan. A plan with faults comes back as findings. It throws `SpectrumPlanError` only for a dish that its named pattern
 * does not cover.
 */
export function planSpectrum(plan: SpectrumPlanInput): SpectrumPlan {
  const scene = sceneOf(plan), items = itemsOf(plan), findings: Finding[] = [];
  const report = (code: FindingCode, satellites: string[], carriers: string[], values: Finding['values'], fix: Fix | null = null): void => {
    findings.push({ code, severity: CODES[code][0], satellites: [...new Set(satellites)], carriers, values, fix });
  };

  const isOurs = (i: Item): boolean => !i.satellite.uncoordinated;
  const ours: Placed[] = [], intruders: Placed[] = [], unplaced: Item[] = [];
  for (const i of items) if (i.fixedHz !== null) (isOurs(i) ? ours : intruders).push({ ...i, offsetHz: i.fixedHz });
  for (const i of items) {
    if (i.fixedHz !== null) continue;
    const { good, any } = findPlace(scene, i, ours), at = good ?? any;
    if (at) ours.push(at); else unplaced.push(i);
  }
  // Back in the order of the input.
  const rank = new Map(items.map((i, n) => [i.id, n]));
  ours.sort((a, b) => rank.get(a.id)! - rank.get(b.id)!);
  const now = evaluate(scene, ours), short = shortIds(ours, now);

  for (const s of plan.satellites) {
    if (s.uncoordinated || !s.repeater) continue;
    s.repeater.channels.forEach((a, n) => {
      for (const b of s.repeater!.channels.slice(n + 1)) {
        const x = channelSlot(a), y = channelSlot(b);
        for (const d of DIRECTIONS) {
          const band = x.side[d] === y.side[d] && !isOpposite(x.polarization[d], y.polarization[d]) ? shared(bandAround(x.center[d], x.widthHz), bandAround(y.center[d], y.widthHz)) : null;
          if (band) report('channel-overlap', [s.id], [], { channelA: a.id, channelB: b.id, direction: d, ...band });
        }
      }
    });
  }
  for (const p of ours) {
    if (!fits(p, p.offsetHz)) report('outside-channel', [p.satellite.id], [p.id], { channel: p.slot.channel!.id, uplinkHz: centerOf(p, 'up'), downlinkHz: centerOf(p, 'down') }, tryMove(scene, p, ours));
  }
  ours.forEach((a, n) => {
    for (const b of ours.slice(n + 1)) {
      const c = conflict(scene, a, b);
      if (!c) continue;
      const satellites = [a.satellite.id, b.satellite.id];
      const fix = tryMove(scene, b, ours) ?? tryMove(scene, a, ours) ?? (satellites[0] === satellites[1] ? null : tryArc(scene, satellites[1]!, ours, short, () => true));
      report('carrier-overlap', satellites, [a.id, b.id], { direction: c.direction, lowHz: c.lowHz, highHz: c.highHz }, fix);
    }
  });
  for (const i of unplaced) report('no-free-slot', [i.satellite.id], [i.id], { channel: i.slot.channel?.id ?? null, bandwidthHz: i.bandwidthHz }, tryMove(scene, i, ours));
  for (const p of ours) {
    const w = now.without.get(p.id);
    if (w?.reason === 'below-horizon') report('below-horizon', [p.satellite.id], [p.id], { dish: w.dish! });
  }
  for (const p of ours) {
    if (!short.has(p.id)) continue;
    const q = now.quality.get(p.id)!, need = p.carrier!.requiredCniDb!;
    const worst = [...q.noiseRise].sort((a, b) => b[1] - a[1])[0];
    const fix = tryMove(scene, p, ours) ?? tryPower(scene, p, ours, short) ?? tryArc(scene, p.satellite.id, ours, short, (_, still) => !still.has(p.id));
    report('quality-below-required', [p.satellite.id, ...(worst ? [worst[0]] : [])], [p.id], {
      uplinkHz: centerOf(p, 'up'), downlinkHz: centerOf(p, 'down'), cniDb: q.cniDb, cnDb: q.cnDb, requiredCniDb: need, shortfallDb: need - q.cniDb,
    }, fix);
  }

  const told = new Set<string>();
  const tellLeftOut = ({ isolation, dish, victim, from }: LeftOut): void => {
    const satellites = [victim.satellite.id, from.satellite.id], key = [isolation, dish ?? '', ...[...satellites].sort()].join(':');
    if (told.has(key)) return;
    told.add(key);
    report('isolation-not-known', satellites, [victim.id, from.id], { isolation, dish });
  };
  for (const l of now.leftOut.values()) tellLeftOut(l);

  for (const s of plan.satellites) {
    const from = intruders.filter((p) => p.satellite.id === s.id);
    if (!from.length) continue;
    const all = [...ours, ...from], hit = evaluate(scene, all);
    for (const p of ours) {
      const a = now.quality.get(p.id), b = hit.quality.get(p.id);
      if (!a || !b || a.cniDb - b.cniDb < LEAST_DAMAGE_DB) continue;
      const need = p.carrier!.requiredCniDb, stillWorks = need === null ? null : b.cniDb >= need;
      report('uncoordinated-interference', [s.id, p.satellite.id], [p.id], {
        uplinkHz: centerOf(p, 'up'), downlinkHz: centerOf(p, 'down'), cniBeforeDb: a.cniDb, cniDb: b.cniDb, requiredCniDb: need, stillWorks,
      }, stillWorks === false && a.cniDb >= need! ? tryMove(scene, p, all) : null);
    }
    for (const l of hit.leftOut.values()) if (isOurs(l.victim) && l.from.satellite.id === s.id) tellLeftOut(l);
    for (const i of from) {
      const skip = (p: Placed, reason: string): void => report('uncoordinated-not-calculated', [s.id, p.satellite.id], [i.id, p.id], { reason });
      for (const p of ours) {
        if (!conflict(scene, i, p)) continue;
        if (!now.quality.has(p.id)) skip(p, 'carrier-without-quality'); else if (s.lonDeg === null) skip(p, 'satellite-moves');
      }
      const reason = s.lonDeg === null ? null : uplinkLeftOut(scene, i), near = reason && ours.find((p) => now.quality.has(p.id) && shared(bandOf(i, 'up'), bandOf(p, 'up')));
      if (near) skip(near, reason);
    }
  }

  coordination(plan, ours, now, report);

  for (const p of ours) {
    const w = now.without.get(p.id);
    const reason = w ? w.reason : p.carrier && p.carrier.requiredCniDb === null ? 'required-quality-not-given' : null;
    // These two have a finding of their own.
    if (reason && reason !== 'below-horizon' && reason !== 'outside-channel') report('quality-not-calculated', [p.satellite.id], [p.id], { reason });
  }

  const order = Object.keys(CODES);
  return {
    assignments: [...ours, ...intruders].sort((a, b) => rank.get(a.id)! - rank.get(b.id)!).map((p) => ({
      id: p.id, satellite: p.satellite.id, channel: p.slot.channel?.id ?? null, uplinkHz: centerOf(p, 'up'), downlinkHz: centerOf(p, 'down'),
      bandwidthHz: p.bandwidthHz, fixed: p.fixedHz !== null, cniDb: now.quality.get(p.id)?.cniDb ?? null,
    })),
    findings: findings.sort((a, b) => order.indexOf(a.code) - order.indexOf(b.code)),
  };
}

/** Which geostationary networks share frequencies closely enough that their operators have to coordinate. */
function coordination(plan: SpectrumPlanInput, placed: readonly Placed[], now: Evaluation, report: (code: FindingCode, satellites: string[], carriers: string[], values: Finding['values']) => void): void {
  const { coordinationArcs, noiseRisePercent } = plan.limits;
  const networks = plan.satellites.filter((s) => s.lonDeg !== null && !s.uncoordinated).map((s) => ({ s, bands: bandsOf(s, placed) }));
  networks.forEach(({ s: a, bands }, n) => {
    for (const { s: b, bands: others } of networks.slice(n + 1)) {
      const overlaps = bands.flatMap((x) => others.flatMap((y) => { const band = x.direction === y.direction ? shared(x.band, y.band) : null; return band ? [{ direction: x.direction, ...band }] : []; }));
      if (!overlaps.length) continue;
      const separation = arcDeg(a.lonDeg!, b.lonDeg!);
      const rises = placed.flatMap((p) => {
        const from = p.satellite.id === a.id ? b.id : p.satellite.id === b.id ? a.id : null, q = now.quality.get(p.id);
        return from && q ? [{ id: p.id, percent: 100 * (q.noiseRise.get(from) ?? 0) }] : [];
      }).sort((x, y) => y.percent - x.percent);
      const rise = rises[0]?.percent ?? null;
      const say = (code: FindingCode, o: (typeof overlaps)[number], more: Finding['values'] = {}): void =>
        report(code, [a.id, b.id], rise ? [rises[0]!.id] : [], { ...o, separationDeg: separation, noiseRisePercent: rise, ...more });

      const arcsFor = (o: Band) => coordinationArcs.filter((r) => shared(o, r));
      const close = overlaps.flatMap((o) => arcsFor(o).filter((r) => separation <= r.arcDeg).map((r) => ({ o, r })))[0];
      const open = overlaps.find((o) => !arcsFor(o).length);
      if (close) say('within-coordination-arc', close.o, { arcDeg: close.r.arcDeg });
      else if (noiseRisePercent !== null && rise !== null && rise > noiseRisePercent) say('noise-rise-above-limit', overlaps[0]!, { limitPercent: noiseRisePercent });
      // The noise rise is a second check outside the arc, and the only one in a band without an arc.
      else if (noiseRisePercent === null ? open : rise === null) say('coordination-not-checked', open ?? overlaps[0]!);
    }
  });
}
