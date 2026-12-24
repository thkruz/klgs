import { isCarrier, type Graph, type PortNode, type Report } from './graph';
import type { Json } from './types';

/** Settings against what the model offers. */
export function checkSettings(graph: Graph, report: Report): void {
  for (const { unit, model, nodes } of graph.units) {
    const wrong = (setting: string, values: Record<string, Json>) =>
      report.add('setting-out-of-range', 'error', [], [], { setting, value: unit.settings[setting]!, ...values }, [unit.id]);
    const unknown = (setting: string, missing: string) => report.add('value-unknown', 'info', [], [], { missing, setting }, [unit.id]);
    const { loMHz, gainDb, powerDbm, position } = unit.settings;

    if (typeof loMHz === 'number') {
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

    if (typeof powerDbm === 'number') checkPower(nodes, powerDbm);

    if (typeof position === 'string') {
      const options = [...new Set(model.paths.flatMap((p) => p.position ?? []))];
      if (!options.length) unknown('position', 'position');
      else if (!options.includes(position)) wrong('position', { options });
    }

    function checkPower(ports: PortNode[], power: number): void {
      const sources = ports.filter((n) => graph.flows.some((f) => f.from === n && isCarrier(f)) && !graph.pathsTo(n).length);
      const ranges = sources.map((n) => ({ n, min: n.port.levelDbm?.min ?? null, max: n.port.levelDbm?.max ?? null }));
      const fits = (r: { min: number | null; max: number | null }) => (r.min === null || power >= r.min) && (r.max === null || power <= r.max);
      if (ranges.length && !ranges.some(fits)) return wrong('powerDbm', { ranges: ranges.map(({ n, min, max }) => ({ port: n.key, min, max })) });
      for (const { n, min, max } of ranges) {
        if (min === null) report.unknown(n, 'levelDbm.min');
        if (max === null) report.unknown(n, 'levelDbm.max');
      }
    }
  }
}
