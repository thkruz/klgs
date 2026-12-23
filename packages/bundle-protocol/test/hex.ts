export const hex = (b: Uint8Array): string => Buffer.from(b).toString('hex');
/** Spaces are ignored. */
export const unhex = (s: string): Uint8Array => new Uint8Array(Buffer.from(s.replace(/\s/g, ''), 'hex'));
export const text = (s: string): Uint8Array => new TextEncoder().encode(s);
