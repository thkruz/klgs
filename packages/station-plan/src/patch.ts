import { checkFormat, id, list, object, readStationPlan, record, StationPlanError, text } from './read';
import type { StationPlan } from './types';

const fail = (field: string, reason: string): never => { throw new StationPlanError(field, reason); };

/** The fields of every operation. `setPathGain` also takes the values of a path. */
const FIELDS: Record<string, string[]> = {
  removeLink: ['id'], removeUnit: ['id'], addLink: ['link'], addUnit: ['unit'], addModel: ['model', 'data'], setPort: ['model', 'port', 'values'], setUnit: ['unit', 'settings'],
};

/**
 * Applies a patch file, `{ format, kind: 'patch', patch: [{ op, ... }] }`, and returns a new plan. The given plan stays as it is.
 * A removed unit leaves its links behind, so that a plan with loose ends can be made.
 */
export function applyPatch(plan: StationPlan, patchFile: unknown): StationPlan {
  const file = object(patchFile, 'patch file');
  checkFormat(file);
  if (file.kind !== 'patch') fail('kind', 'must be patch');
  const next = structuredClone(plan) as StationPlan;

  list(file.patch, 'patch', object).forEach((o, i) => {
    const at = `patch[${i}]`;
    if (typeof o.op === 'string' && Object.hasOwn(FIELDS, o.op)) record(o, at, 'op', ...FIELDS[o.op]!);
    const name = (key: string) => text(o[key], `${at}.${key}`);
    const find = <T>(from: T[], key: string, test: (x: T) => boolean): T => from.find(test) ?? fail(`${at}.${key}`, `"${name(key)}" does not exist`);
    const remove = <T extends { id: string }>(from: T[]) => { from.splice(from.indexOf(find(from, 'id', (x) => x.id === name('id'))), 1); };
    const model = () => Object.hasOwn(next.models, name('model')) ? next.models[name('model')]! : fail(`${at}.model`, `"${name('model')}" does not exist`);
    switch (o.op) {
      case 'removeLink': remove(next.links); break;
      case 'removeUnit': remove(next.units); break;
      case 'addLink': next.links.push(object(o.link, `${at}.link`) as never); break;
      case 'addUnit': next.units.push(object(o.unit, `${at}.unit`) as never); break;
      case 'addModel':
        id(o.model, `${at}.model`);
        if (Object.hasOwn(next.models, name('model'))) fail(`${at}.model`, `"${name('model')}" exists already`);
        next.models[name('model')] = object(o.data, `${at}.data`) as never;
        break;
      case 'setPort': Object.assign(find(model().ports, 'port', (p) => p.id === name('port')), object(o.values, `${at}.values`)); break;
      case 'setPathGain': {
        const { op: _op, model: _model, from, to, ...values } = o;
        const paths = model().paths.filter((p) => p.from === from && p.to === to);
        if (!paths.length) fail(at, 'names an internal path that does not exist');
        for (const p of paths) Object.assign(p, values);
        break;
      }
      case 'setUnit': Object.assign(find(next.units, 'unit', (u) => u.id === name('unit')).settings, object(o.settings, `${at}.settings`)); break;
      default: fail(`${at}.op`, 'is not a known operation');
    }
  });
  return readStationPlan(structuredClone(next));
}
