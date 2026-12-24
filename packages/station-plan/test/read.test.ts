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

it('refuses two things with one id', () => {
  expect(wrongField((d) => { d.units[1].id = d.units[0].id; })).toBe('units');
  expect(wrongField((d) => { d.links[1].id = d.links[0].id; })).toBe('links');
  expect(wrongField((d) => { d.models.modem.ports[1].id = 'TX'; })).toBe('models.modem.ports');
});

it('refuses a signal class or a supply that it does not know', () => {
  expect(wrongField((d) => { d.models.guide.ports[0].signalClass = 'Waveguide'; })).toBe('models.guide.ports[0].signalClass');
  expect(wrongField((d) => { d.models.guide.ports[0].acceptsAlso = ['rf']; })).toBe('models.guide.ports[0].acceptsAlso[0]');
  expect(wrongField((d) => { d.links[0].signalClass = 'if'; })).toBe('links[0].signalClass');
  expect(wrongField((d) => { d.models.injector.paths[1].carries = ['DC']; })).toBe('models.injector.paths[1].carries[0]');
  expect(wrongField((d) => { d.models.injector.paths[1].carries = []; })).toBe('models.injector.paths[1].carries');
});

it('takes what a path does with DC in one place only', () => {
  expect(wrongField((d) => { d.models.splitter.paths[0].dc = 'maybe'; })).toBe('models.splitter.paths[0].dc');
  expect(wrongField((d) => { d.models.injector.paths[1].dc = 'passes'; })).toBe('models.injector.paths[1].dc');
  expect(wrongField((d) => { d.models.splitter.ports[0].dc = { role: 'passes' }; })).toBe('models.splitter.ports[0].dc.role');
  const d = description() as Loose;
  delete d.models.splitter.paths[0].dc;
  expect(readStationPlan(d).models.splitter!.paths[0]!.dc).toBeNull();
});

it('refuses a field that it does not know, and names it', () => {
  const cases: [(d: Loose) => object, string][] = [
    [(d) => d, 'color'], [(d) => d.models.guide, 'models.guide.color'], [(d) => d.models.guide.paths[0], 'models.guide.paths[0].color'],
    [(d) => d.models.guide.paths[0].gainDb, 'models.guide.paths[0].gainDb.color'], [(d) => d.models.guide.paths[0].basis, 'models.guide.paths[0].basis.color'],
    [(d) => d.models.guide.ports[0], 'models.guide.ports[0].color'], [(d) => d.models.guide.ports[0].powerRating, 'models.guide.ports[0].powerRating.color'],
    [(d) => d.models.guide.ports[0].dc, 'models.guide.ports[0].dc.color'], [(d) => d.models.modem.ports[0].levelDbm, 'models.modem.ports[0].levelDbm.color'],
    [(d) => d.units[0], 'units[0].color'], [(d) => d.units[0].settings, 'units[0].settings.color'], [(d) => d.units[0].settingsBasis, 'units[0].settingsBasis.color'],
    [(d) => d.links[0], 'links[0].color'], [(d) => d.links[0].from, 'links[0].from.color'], [(d) => d.links[0].connectors, 'links[0].connectors.color'],
    [(d) => d.feeds[0], 'feeds[0].color'], [(d) => d.redundancy[0], 'redundancy[0].color'],
  ];
  for (const [place, field] of cases) expect(wrongField((d) => { Object.assign(place(d), { color: 'stated' }); })).toBe(field);
  expect(fieldOf(() => patched({ ...removeLink('T1'), color: 'red' }))).toBe('patch[0].color');
});

it('takes free text in notes and does not read it', () => {
  expect(wrongField((d) => { for (const o of [d, d.models.guide, d.models.guide.ports[0], d.models.guide.paths[0], d.units[0], d.links[0]]) o.notes = ['free', { text: 1 }]; })).toBeNull();
});

it('refuses names that could be taken for two things', () => {
  expect(wrongField((d) => { d.units[0].id = 'a:b'; })).toBe('units[0].id');
  expect(wrongField((d) => { d.models.guide.ports[0].id = 'b:c'; })).toBe('models.guide.ports[0].id');
  expect(wrongField((d) => { d.units[0].id = 'a\nb'; })).toBe('units[0].id');
  expect(fieldOf(() => patched({ op: 'addModel', model: '__proto__', data: { kind: null, ports: [] } }))).toBe('patch[0].model');
});

it('refuses a path that is there twice, because its power would count twice', () => {
  const twice = (more: object, first: object = {}) => wrongField((d) => {
    const [path] = d.models.guide.paths;
    Object.assign(path, first);
    d.models.guide.paths.push({ ...path, ...more });
  });
  expect(twice({})).toBe('models.guide.paths[1]');
  expect(twice({ position: '1' })).toBe('models.guide.paths[1]');
  expect(twice({ position: '2' }, { position: '1' })).toBeNull();
  expect(twice({ carries: ['dc'], dc: null })).toBeNull();
});

it('refuses a wrong setting', () => {
  expect(wrongField((d) => { d.units[5].settings.levelControl = 'off'; })).toBe('units[5].settings.levelControl');
  expect(wrongField((d) => { d.units[0].settings.frequencyMHz = 1200; })).toBe('units[0].settings.frequencyMHz');
  expect(wrongField((d) => { d.units[0].mustWorkWithAmplifierOff = 'yes'; })).toBe('units[0].mustWorkWithAmplifierOff');
  expect(wrongField((d) => { d.links[0].lossBasis = 'guessed'; })).toBe('links[0].lossBasis');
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

it('reads the product that a model follows, and refuses a wrong one', () => {
  const product = { maker: 'Maker', product: 'Product', document: 'Data sheet, page 1', differs: 'The gain is assumed.' };
  const d = description() as Loose;
  d.models.modem.modeledOn = product;
  expect(readStationPlan(d).models.modem.modeledOn).toEqual(product);
  d.models.modem.modeledOn = { maker: 'Maker', product: 'Product' };
  expect(readStationPlan(d).models.modem.modeledOn).toEqual({ maker: 'Maker', product: 'Product', document: null, differs: null });
  const at = 'models.modem.modeledOn';
  const refused = (modeledOn: unknown) => wrongField((w) => { w.models.modem.modeledOn = modeledOn; });
  expect(refused('Product')).toBe(at);
  expect(refused({ product: 'Product' })).toBe(`${at}.maker`);
  expect(refused({ maker: 'Maker', product: '' })).toBe(`${at}.product`);
  expect(refused({ ...product, document: 4 })).toBe(`${at}.document`);
  expect(refused({ ...product, differs: [] })).toBe(`${at}.differs`);
  expect(refused({ ...product, url: 'x' })).toBe(`${at}.url`);
});
