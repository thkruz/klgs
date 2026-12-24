import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';
import { expect, it } from 'vitest';

const server = fileURLToPath(new URL('..', import.meta.url));
// The files that a page loads. The last ones wait for ground.ts, which still needs Node.
const PAGE_FILES = [
  '@klgs/link-security', '@klgs/mission/procedures/report', '@klgs/mission/systems/devices', '@klgs/passes/schedule', '@klgs/payload/imageCache',
  ...['attitudeResolver', 'history', 'linkFile', 'linkKeys', 'linkSecurity', 'pairing', 'pictureFiles', 'playbackAck', 'replay', 'resume', 'runFile', 'sessionData'].map((n) => `./src/${n}`),
];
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
