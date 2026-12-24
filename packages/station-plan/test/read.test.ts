import { expect, it } from 'vitest';
import { applyPatch, findUnknownReferences, FORMAT, readStationPlan, StationPlanError } from '../src/index';
import { addLink, description, hilltop, patched, removeLink, setPort, setUnit } from './hilltop';

type Loose = Record<string, any>;
const fieldOf = (run: () => unknown) => {
  try { run(); } catch (e) { if (e instanceof StationPlanError) return e.field; throw e; }
  return null;
};
const wrongField = (change: (d: Loose) => void) => {
  const d = description() as Loose;
  change(d);
  return fieldOf(() => readStationPlan(d));
};

it('refuses another format', () => {
  expect(wrongField((d) => { d.format = 'klgs-station-plan/2'; })).toBe('format');
  expect(fieldOf(() => readStationPlan(null))).not.toBeNull();
});

it('names the wrong field', () => {
  expect(wrongField((d) => { d.models.modem.ports[0].gender = 'both'; })).toBe('models.modem.ports[0].gender');
  expect(wrongField((d) => { d.models.modem.ports[1].frequencyMHz = [1450, 950]; })).toBe('models.modem.ports[1].frequencyMHz');
  expect(wrongField((d) => { d.models.guide.ports[0].powerRating.basis = 'guessed'; })).toBe('models.guide.ports[0].powerRating.basis');
  expect(wrongField((d) => { d.units[2].settings.gainDb = '15'; })).toBe('units[2].settings.gainDb');
  expect(wrongField((d) => { d.links[3].lossDb = -1; })).toBe('links[3].lossDb');
});

it('refuses two units with one id', () => {
  expect(wrongField((d) => { d.units[1].id = d.units[0].id; })).toBe('units');
});

it('reads an absent value as null, not as a default', () => {
  const guide = hilltop().models.guide!;
  expect(guide.ports[0]).toMatchObject({ impedanceOhm: null, gender: null, damageDbm: null, levelDbm: null });
  expect(guide.paths[0]!.saturationDbm).toBeNull();
});

it('finds names that do not exist', () => {
  expect(findUnknownReferences(hilltop())).toEqual([]);
  const found = findUnknownReferences(patched(addLink('X', 'modem 1:AUX', 'attic:IN', 'IF'), { op: 'addUnit', unit: { id: 'spare', model: 'lamp' } }));
  expect(found.map((r) => [r.what, r.name])).toEqual(expect.arrayContaining([['port', 'modem 1:AUX'], ['unit', 'attic'], ['model', 'lamp']]));
  expect(found).toHaveLength(3);
});

it('applies a patch to a copy', () => {
  const plan = hilltop();
  const next = applyPatch(plan, { format: FORMAT, kind: 'patch', patch: [
    removeLink('T1'), setUnit('amplifier', { tripDbm: 51 }), setPort('dish', 'FEED', { damageDbm: 3 }),
    { op: 'addModel', model: 'lamp', data: { kind: null, ports: [] } }, { op: 'addUnit', unit: { id: 'lamp', model: 'lamp' } },
  ] });
  expect(plan).toEqual(hilltop());
  expect(next.links.map((l) => l.id)).not.toContain('T1');
  expect(next.units.find((u) => u.id === 'amplifier')!.settings).toEqual({ outputLimitDbm: 50, tripDbm: 51 });
  expect(next.models.dish!.ports[0]!.damageDbm).toBe(3);
  expect(next.units.at(-1)!.model).toBe('lamp');
});

it('refuses a patch that names nothing or does nothing it knows', () => {
  expect(fieldOf(() => patched(removeLink('Z')))).toBe('patch[0].id');
  expect(fieldOf(() => patched(removeLink('T1'), { op: 'paint' }))).toBe('patch[1].op');
  expect(fieldOf(() => patched(setPort('modem', 'TX', { gender: 'both' })))).toBe('models.modem.ports[0].gender');
});
