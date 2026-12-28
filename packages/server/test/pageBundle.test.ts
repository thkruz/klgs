import { readFileSync, readdirSync } from 'node:fs';
import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { expect, it } from 'vitest';
import { WebSocket } from 'ws';
import { FakeFlight } from './fakeFlight';

const server = fileURLToPath(new URL('..', import.meta.url));
// A ground session, and what a page may also load by itself.
const PAGE_FILES = ['./src/ground', './src/flightLink', '@klgs/link-security', '@klgs/mission/procedures/report'];
const bundle = (contents: string, platform: 'browser' | 'node') => build({
  stdin: { contents, resolveDir: server, loader: 'ts' }, bundle: true, write: false, format: 'esm', platform, metafile: true, logLevel: 'silent',
  // ootk loads these only when it runs in Node.
  external: ['module', 'fs/promises'],
});
const imports = PAGE_FILES.map((f, i) => `export * as m${i} from '${f}';`).join('\n');

it('bundles for a page without any part of Node', async () => {
  const { metafile } = await bundle(imports, 'browser');
  const outside = Object.values(metafile.outputs).flatMap((o) => o.imports).filter((i) => i.external).map((i) => i.path);
  expect(outside.filter((p) => p !== 'module' && p !== 'fs/promises')).toEqual([]);
  expect(Object.keys(metafile.inputs).some((f) => f.includes('@noble/ciphers'))).toBe(true);
  // A page has no Buffer and no process either, and a bundler does not report them.
  const ours = Object.keys(metafile.inputs).filter((f) => /\.ts$/.test(f) && !f.includes('node_modules'));
  const code = (f: string) => {
    const source = readFileSync(resolve(f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    // Stryker injects this guarded lookup in each mutated module. Keep
    // scanning the entire application, including other uses of process.
    if (!process.env.STRYKER_MUTATOR_WORKER) return source;
    return source.replace(
      /if \(ns\.activeMutant === undefined && g\.process && g\.process\.env && g\.process\.env\.__STRYKER_ACTIVE_MUTANT__\) \{\s*ns\.activeMutant = g\.process\.env\.__STRYKER_ACTIVE_MUTANT__;\s*\}/,
      '',
    );
  };
  expect(ours.length).toBeGreaterThan(50);
  expect(ours.filter((f) => /\bBuffer\b|\bprocess\.|\b__dirname\b|\bsetImmediate\b/.test(code(f)))).toEqual([]);
});

it('carries every device profile of the mission package', async () => {
  const folder = fileURLToPath(new URL('../../../missions/klsat/profiles/devices/', import.meta.url)), source = readFileSync(`${server}src/ground.ts`, 'utf8');
  for (const f of readdirSync(folder).filter((n) => n.endsWith('.json'))) expect(source).toContain(`profiles/devices/${f}'`);
});

it('keeps the cryptography of Node in Node', async () => {
  const { metafile } = await bundle(imports, 'node');
  expect(Object.keys(metafile.inputs).filter((f) => /@noble|\.browser\.ts/.test(f))).toEqual([]);
});

it('the bundle for a page seals the same frame parts as Node, and keeps pictures over a restart', async () => {
  const { outputFiles } = await bundle(`
    import { gcmSeal, gcmOpen, aesCmac } from '@klgs/link-security/crypto';
    import { trainingKeyFileFor } from '@klgs/link-security';
    import { markOf } from './src/linkSecurity';
    import { ImageCache } from '@klgs/payload/imageCache';
    import { crc32 } from '@klgs/mission-klsat/codec';
    import { loadFiles, saveFiles } from '@klgs/host/fs';
    export { gcmSeal, gcmOpen, aesCmac, trainingKeyFileFor, markOf, ImageCache, crc32, loadFiles, saveFiles };`, 'browser');
  const page = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);
  const node = { ...await import('@klgs/link-security/crypto'), ...await import('@klgs/link-security'), ...await import('../src/linkSecurity') };
  const key = new Uint8Array(32).fill(3), iv = new Uint8Array(12).fill(5), text = new TextEncoder().encode('frame'), aad = new Uint8Array([1]);
  const sealed = node.gcmSeal(key, iv, text, aad);
  expect(page.gcmSeal(key, iv, text, aad)).toEqual(sealed);
  expect(page.gcmOpen(key, iv, sealed.ciphertext, sealed.mac, aad)).toEqual(text);
  expect(page.gcmOpen(key, iv, sealed.ciphertext, sealed.mac.map((b) => b ^ 1), aad)).toBeNull();
  for (const n of [0, 5, 16, 40]) expect(page.aesCmac(key, new Uint8Array(n).fill(7))).toEqual(node.aesCmac(key, new Uint8Array(n).fill(7)));
  expect(page.markOf(page.trainingKeyFileFor(42))).toBe(node.markOf(node.trainingKeyFileFor(42)));

  const picture = Uint8Array.from({ length: 5000 }, (_, i) => (i * 7) & 0xff), crc = page.crc32(picture);
  new page.ImageCache('/images', 'sim').put(1, picture, crc, null, 0);
  const saved = JSON.parse(JSON.stringify(page.saveFiles()));
  page.loadFiles();
  expect(new page.ImageCache('/images', 'sim').idx.images).toEqual([]);
  page.loadFiles(saved);
  expect(new page.ImageCache('/images', 'sim').idx.images).toMatchObject([{ imageId: 1, length: 5000, crc32: crc }]);
});

it('runs a ground session in a page: commands, a picture and a restart', async () => {
  const { outputFiles } = await bundle(`
    export { Ground } from './src/ground'; export { acceptFlight, tickGround } from './src/flightLink';
    export { readFileSync, loadFiles, saveFiles } from '@klgs/host/fs';`, 'browser');
  const page = await import(`data:text/javascript;base64,${Buffer.from(outputFiles[0].contents).toString('base64')}`);
  const start = () => new page.Ground({ sessionsDir: '/sessions', schedulesDir: '/none', port: 0, hosts: [], liveSchedule: true, ootkVersion: 'page' });
  const connect = (ground: any, craft: FakeFlight) => {
    const link = { send: (d: string | Uint8Array) => { if (typeof d === 'string') craft.messages.push(JSON.parse(d)); else (craft as any).onBinary(d.slice()); }, close: (code: number) => { craft.closeCode = code; } };
    const receiver = page.acceptFlight(ground, link);
    craft.ws = { readyState: WebSocket.OPEN, send: (d: string | Uint8Array) => { if (typeof d === 'string') receiver.text(d); else receiver.binary(d); } } as unknown as WebSocket;
    return receiver;
  };
  const craft = new FakeFlight({ port: 0, token: '', target: 'sim' });
  let ground = start(); ground.startLinks();
  const stranger = new FakeFlight({ port: 0, token: '', target: 'sim' });
  connect(ground, stranger); stranger.hello(99); expect(stranger.closeCode).toBe(4002);
  const receiver = connect(ground, craft);
  const step = () => { craft.beacon(); page.tickGround(ground); };
  const run = (m: object) => { const c = ground.command('operator', { type: 'command', ...m }, { position: 'FLIGHT' }); for (let i = 0; i < 4; i++) step(); return c; };
  craft.hello(); step();
  expect(run({ name: 'SET_MODE', mode: 1, confirmed: true }).stage).toBe('completed');
  expect(run({ name: 'CAPTURE' }).stage).toBe('completed');
  run({ name: 'LIST_IMAGES' }); run({ name: 'GET_IMAGE', imageId: 1 });
  const same = () => expect(Buffer.from(page.readFileSync(ground.imageFile('sim', 1))).equals(Buffer.from(craft.images.get(1)!.data))).toBe(true);
  same();

  // A session is resumed only when its schedule was sent.
  ground.sendSchedule('sim'); step();
  receiver.closed('closed by craft');
  const mission = ground.missionId; ground.close();
  const saved = JSON.parse(JSON.stringify(page.saveFiles()));
  page.loadFiles(saved);
  ground = start();
  await ground.restoreHistory(); ground.startLinks();
  expect([ground.resumed, ground.missionId]).toEqual([true, mission]);
  same();
  connect(ground, craft); craft.hello(); step();
  expect(run({ name: 'PING' }).stage).toBe('completed');
  ground.close();
});
