/** Saved text keeps bytes as base64 in an object with this one key. */
const BYTES = '$bytes';

const toBase64 = (b: Uint8Array): string => {
  let s = '';
  for (const v of b) s += String.fromCharCode(v);
  return btoa(s);
};

export const toText = (value: unknown): string => JSON.stringify(value, (_key, v: unknown) => (v instanceof Uint8Array ? { [BYTES]: toBase64(v) } : v));

export const fromText = (text: string): unknown => JSON.parse(text, (_key, v: unknown) => (
  typeof v === 'object' && v !== null && BYTES in v ? Uint8Array.from(atob(String(v[BYTES])), (c) => c.charCodeAt(0)) : v
));
