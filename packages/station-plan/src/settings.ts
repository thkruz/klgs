import { isReference, isSignal, sentField, type Graph, type PortNode, type Report } from './graph';
import { isKind } from './kinds';
import { isInside, outputLimit, sendsOwn } from './signals';
import type { Json, Settings } from './types';

/** Settings against what the model offers. */
export function checkSettings(graph: Graph, report: Report): void {
  for (const { unit, model, nodes } of graph.units) {
    const wrong = (setting: keyof Settings, values: Record<string, Json>) =>
      report.add('setting-out-of-range', 'error', [], [], { setting, value: unit.settings[setting] as Json, ...values }, [unit.id]);
    const unknown = (setting: keyof Settings, missing: string) => report.add('value-unknown', 'info', [], [], { missing, setting }, [unit.id]);
    const { loMHz, gainDb, powerDbm, position, frequencyMHz, tripDbm } = unit.settings;
    // The settings of a unit with a signal are not about a reference that it also gives.
    const mayBeSignal = (n: PortNode) => isSignal(n) || n.port.signalClass === null;
    const own = nodes.filter((n) => sendsOwn(graph, n) && (nodes.some(mayBeSignal) ? mayBeSignal(n) : isReference(n)));
    const sources = own.filter((n) => graph.flows.some((f) => f.from === n && graph.isCarrier(f)));
    const amplifies = isKind(model.kind, 'amplifier'), converts = isKind(model.kind, 'upconverter') || isKind(model.kind, 'downconverter');
    const acts = { outputLimitDbm: amplifies, tripDbm: amplifies, levelControl: amplifies, loMHz: converts, powerDbm: own.length > 0, frequencyMHz: own.length > 0 };
    for (const setting of Object.keys(acts) as (keyof typeof acts)[]) {
      const value = unit.settings[setting] ?? null;
      if (value !== null && !acts[setting]) report.add('setting-without-effect', 'warning', [], [], { setting, value: value as Json, kind: model.kind }, [unit.id]);
    }

    const limit = outputLimit(unit);
    if (amplifies && limit !== null && typeof tripDbm === 'number' && tripDbm < limit) report.add('trip-below-limit', 'warning', [], [], { tripDbm, outputLimitDbm: limit }, [unit.id]);

    if (frequencyMHz) {
      const ranges = sources.flatMap((n) => n.port.frequencyMHz ? [n.port.frequencyMHz] : []);
      if (ranges.length && !ranges.some((r) => isInside(frequencyMHz, r))) wrong('frequencyMHz', { ranges: ranges.map((r) => [...r]) });
    }

    if (typeof loMHz === 'number' && converts) {
      const options = model.loOptionsMHz ?? (model.loMHz === null ? null : [model.loMHz]);
      if (!options) unknown('loMHz', 'loOptionsMHz');
      else if (!options.includes(loMHz)) wrong('loMHz', { options });
    }

    if (typeof gainDb === 'number') {
      const gains = model.paths.flatMap((p) => p.gainDb && !p.carries ? [p.gainDb] : []);
      // A fixed path, such as a monitor output, is not what the setting adjusts.
      const adjustable = gains.filter((g) => g.min < g.max);
      const ranges = adjustable.length ? adjustable : gains;
      if (!ranges.length) unknown('gainDb', 'gainDb');
      else if (!ranges.some((g) => gainDb >= g.min && gainDb <= g.max)) wrong('gainDb', { min: Math.min(...ranges.map((g) => g.min)), max: Math.max(...ranges.map((g) => g.max)) });
    }

    if (typeof powerDbm === 'number') checkPower(powerDbm);

    if (typeof position === 'string') {
      const options = [...new Set(model.paths.flatMap((p) => p.position ?? []))];
      if (!options.length) unknown('position', 'position');
      else if (!options.includes(position)) wrong('position', { options });
    }

    function checkPower(power: number): void {
      const ranges = sources.map((n) => ({ n, min: n.port[sentField(n)]?.min ?? null, max: n.port[sentField(n)]?.max ?? null }));
      const fits = (r: { min: number | null; max: number | null }) => (r.min === null || power >= r.min) && (r.max === null || power <= r.max);
      if (ranges.length && !ranges.some(fits)) return wrong('powerDbm', { ranges: ranges.map(({ n, min, max }) => ({ port: n.key, min, max })) });
      for (const { n, min, max } of ranges) {
        if (min === null) report.unknown(n, `${sentField(n)}.min`);
        if (max === null) report.unknown(n, `${sentField(n)}.max`);
      }
    }
  }
}

/** Values of the models in use that no real part has. One finding for a path, with the port of every unit of the model. */
export function checkModels(graph: Graph, report: Report): void {
  const models = new Map(graph.units.map((u) => [u.unit.model, u.model]));
  for (const [id, model] of models) {
    for (const p of model.paths) {
      if (p.carries) continue;
      const wrong = (values: Record<string, Json>) => {
        const ports = graph.units.filter((u) => u.unit.model === id).flatMap((u): PortNode[] => u.nodes.filter((n) => n.port.id === p.to));
        report.add('impossible-value', 'error', ports, [], { model: id, from: p.from, to: p.to, ...values });
      };
      if (isKind(model.kind, 'passive') && p.gainDb && p.gainDb.max > 0) wrong({ value: 'gainDb', gainDb: p.gainDb.max, most: 0 });
      const least = Math.max(p.ratedOutputDbm ?? -Infinity, p.p1dbDbm ?? -Infinity);
      if (p.saturationDbm !== null && p.saturationDbm < least) wrong({ value: 'saturationDbm', saturationDbm: p.saturationDbm, ratedOutputDbm: p.ratedOutputDbm, p1dbDbm: p.p1dbDbm });
    }
  }
}
