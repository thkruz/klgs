/**
 * Saved text keeps bytes as base64 in an object with this one key. The same key in the state of a program gets
 * one more `$` in front, because that state can hold text from the network.
 */
const BYTES = '$bytes';

const toBase64 = (b: Uint8Array): string => {
  let s = '';
  for (const v of b) s += String.fromCharCode(v);
  return btoa(s);
};

const rename = (o: object, from: RegExp, to: (key: string) => string): object => (
  Object.keys(o).some((k) => from.test(k)) ? Object.fromEntries(Object.entries(o).map(([k, v]) => [from.test(k) ? to(k) : k, v])) : o
);

export const toText = (value: unknown): string => JSON.stringify(value, (_key, v: unknown) => {
  if (v instanceof Uint8Array) return { [BYTES]: toBase64(v) };
  return typeof v === 'object' && v !== null && !Array.isArray(v) ? rename(v, /^\$+bytes$/, (k) => `$${k}`) : v;
});

export const fromText = (text: string): unknown => JSON.parse(text, (_key, v: unknown) => {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return v;
  if (Object.hasOwn(v, BYTES)) return Uint8Array.from(atob(String((v as Record<string, unknown>)[BYTES])), (c) => c.charCodeAt(0));
  return rename(v, /^\$\$+bytes$/, (k) => k.slice(1));
});
