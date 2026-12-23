// Extended procedures PDUs: 355.1 section 5, with the baseline layouts of its annex D.
// "Own layout" marks PDUs whose field sizes the book leaves to the mission and annex D does not give.
import { concat, readUint, Reader, uint } from './bytes';
import { IV_BYTES, KEY_BYTES, MAC_BYTES } from './crypto';
import { SecurityError } from './errors';
import type { KeyState } from './keys';
import type { Channel, Link } from './sa';

/** Annex D1.2 and D4: the longest baseline PDU, and the most keys in each. */
export const MAX_EP_PDU = 995;
export const MAX_OTAR_KEYS = 28;
export const MAX_KEY_LIST = 16;
export const MAX_VERIFY_KEYS = 21;
export const CHALLENGE_BYTES = 16;

/** One log event. Own layout: an 8-bit tag, a 16-bit length in bits, a 16-bit SPI, and a 32-bit frame number or command tag. */
export interface LogEvent { readonly tag: number; readonly spi: number; readonly number: number }
export const LOG_EVENT_BYTES = 9;
const LOG_VALUE_BITS = 48;
export const MAX_LOG_EVENTS = Math.floor((MAX_EP_PDU - 3) / LOG_EVENT_BYTES);

export type EpPdu =
  | { kind: 'otar'; masterKeyId: number; iv: Uint8Array; sealed: Uint8Array; mac: Uint8Array }
  | { kind: 'activate-keys' | 'deactivate-keys' | 'destroy-keys'; keyIds: readonly number[] }
  | { kind: 'verify-keys'; keys: readonly { keyId: number; challenge: Uint8Array }[] }
  | { kind: 'verify-keys-reply'; keys: readonly { keyId: number; iv: Uint8Array; sealed: Uint8Array; mac: Uint8Array }[] }
  | { kind: 'key-inventory'; first: number; last: number }
  | { kind: 'key-inventory-reply'; keys: readonly { keyId: number; state: KeyState }[] }
  | { kind: 'create-sa'; link: Link; spi: number; counter: bigint; window: number }
  | { kind: 'rekey-sa'; link: Link; spi: number; keyId: number; counter: bigint }
  | { kind: 'start-sa'; link: Link; spi: number; channels: readonly Channel[] }
  | { kind: 'stop-sa' | 'expire-sa' | 'delete-sa' | 'sa-status' | 'read-arsn'; link: Link; spi: number }
  | { kind: 'set-arsn' | 'read-arsn-reply'; link: Link; spi: number; counter: bigint }
  | { kind: 'set-arsn-window'; link: Link; spi: number; window: number }
  | { kind: 'sa-status-reply'; link: Link; spi: number; status: number }
  | { kind: 'ping' | 'ping-reply' | 'log-status' | 'dump-log' | 'erase-log' | 'self-test' | 'reset-alarm' }
  | { kind: 'log-status-reply' | 'erase-log-reply'; events: number; space: number }
  | { kind: 'dump-log-reply'; events: readonly LogEvent[] }
  | { kind: 'self-test-reply'; ok: boolean };
export type EpKind = EpPdu['kind'];

/** Service group and procedure ID, table 5-1. Group 'sa' is 01 for TC SAs and 10 for TM SAs. */
const PROCEDURE: Readonly<Record<string, readonly [0 | 'sa' | 3, number]>> = {
  otar: [0, 1], 'activate-keys': [0, 2], 'deactivate-keys': [0, 3], 'verify-keys': [0, 4], 'destroy-keys': [0, 6], 'key-inventory': [0, 7],
  'create-sa': ['sa', 1], 'rekey-sa': ['sa', 6], 'start-sa': ['sa', 11], 'stop-sa': ['sa', 14], 'expire-sa': ['sa', 9], 'delete-sa': ['sa', 4],
  'set-arsn': ['sa', 10], 'set-arsn-window': ['sa', 5], 'sa-status': ['sa', 15], 'read-arsn': ['sa', 0],
  ping: [3, 1], 'log-status': [3, 2], 'dump-log': [3, 3], 'erase-log': [3, 4], 'self-test': [3, 5], 'reset-alarm': [3, 7],
};
const WITH_REPLY: ReadonlySet<string> = new Set(['verify-keys', 'key-inventory', 'sa-status', 'read-arsn', 'ping', 'log-status', 'dump-log', 'erase-log', 'self-test']);
export function hasReply(kind: EpKind): boolean { return WITH_REPLY.has(kind); }

const bad = (why: string): SecurityError => new SecurityError('MALFORMED', `EP PDU: ${why}`);

/** The tag octet of figure 5-4: type, user flag 0, service group, procedure ID. */
export function epTag(kind: EpKind, link: Link = 'tc'): number {
  const reply = kind.endsWith('-reply');
  const [group, id] = PROCEDURE[reply ? kind.slice(0, -6) : kind];
  return (reply ? 0x80 : 0) | ((group === 'sa' ? (link === 'tc' ? 1 : 2) : group) << 4) | id;
}

const KINDS = new Map<number, { kind: EpKind; link: Link }>();
for (const [name, [group]] of Object.entries(PROCEDURE)) {
  for (const link of group === 'sa' ? (['tc', 'tm'] as const) : (['tc'] as const)) {
    for (const kind of WITH_REPLY.has(name) ? [name, `${name}-reply`] : [name]) KINDS.set(epTag(kind as EpKind, link), { kind: kind as EpKind, link });
  }
}

const KEY_STATE_CODE: readonly KeyState[] = ['pre-active', 'active', 'deactivated', 'destroyed'];
const NUMBER_BYTES = 12;

/** Annex D5.2: version number 0, spacecraft, virtual channel and MAP in 32 bits. TM leaves the MAP bits at 0. */
function packChannel(c: Channel): Uint8Array { return uint(c.scid * 4096 + c.vcid * 64 + (c.mapId ?? 0), 4); }
function unpackChannel(v: number, link: Link): Channel {
  if (v >>> 28 !== 0) throw bad('transfer frame version number');
  const scid = (v >>> 12) & 0xffff;
  const vcid = (v >>> 6) & 0x3f;
  const mapId = v & 0x3f;
  if (link === 'tc') return { link, scid, vcid, mapId };
  if (mapId) throw bad('a TM channel has no MAP');
  return { link, scid, vcid };
}

// Create SA, section 5.5.1.6.2. The suite identifiers are ours: the book leaves them to the mission. Lengths count octets.
// The mask length has 8 bits, as list item n says; figure 5-16 shows 16.
const SUITE: Readonly<Record<Link, number>> = { tm: 1, tc: 2 };
const MASK: Readonly<Record<Link, Uint8Array>> = {
  tc: Uint8Array.of(0, 0, 0xfc, 0, 0, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff),
  tm: Uint8Array.of(0, 0x0e, 0, 0, 0, 0, 0xff, 0xff, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0),
};
/** Service types and the four field lengths: EST 1, AST 1, IV 6, SN 6, PL 2, MAC 8 bits. */
const SERVICE: Readonly<Record<Link, number>> = {
  tc: (1 << 22) | (4 << 10) | MAC_BYTES,
  tm: (1 << 23) | (1 << 22) | (IV_BYTES << 16) | MAC_BYTES,
};
function createField(p: { link: Link; spi: number; counter: bigint; window: number }): Uint8Array {
  const { link } = p;
  const suite = Uint8Array.of(1, SUITE[link]);
  const empty = Uint8Array.of(0);
  const [encryption, iv, arsn] = link === 'tm'
    ? [suite, concat(Uint8Array.of(IV_BYTES), uint(p.counter, IV_BYTES)), empty]
    : [empty, empty, concat(Uint8Array.of(4), uint(p.counter, 4))];
  return concat(uint(p.spi, 2), uint(SERVICE[link], 3), encryption, iv, suite, Uint8Array.of(MASK[link].length), MASK[link], arsn, Uint8Array.of(4), uint(p.window, 4));
}
function readCreate(r: Reader, link: Link): EpPdu {
  const spi = r.num(2);
  const field = r.take(r.left);
  // Only the baseline mode of each link can be created, so every other octet has one right value.
  const at = link === 'tm' ? 6 : 9 + MASK.tc.length;
  const size = link === 'tm' ? IV_BYTES : 4;
  const windowAt = field.length - 4;
  if (windowAt < at + size) throw bad('create SA is too short');
  const pdu = { kind: 'create-sa' as const, link, spi, counter: readUint(field.subarray(at, at + size)), window: Number(readUint(field.subarray(windowAt))) };
  const same = createField(pdu).subarray(2);
  if (same.length !== field.length || !same.every((v, i) => v === field[i])) throw new SecurityError('UNSUPPORTED', `create SA: not the baseline mode of ${link}`);
  return pdu;
}

/** Annex D5.7: a reply has 4 octets for a TC number and 12 for a TM IV. Figure D-12 shows 96 bits for both. */
const REPLY_NUMBER_BYTES = { tc: 4, tm: 12 } as const;
const wideCounter = (link: Link, v: bigint): Uint8Array => {
  if (link === 'tc' && v > 0xffff_ffffn) throw new RangeError('a TC number has 32 bits');
  return uint(v, NUMBER_BYTES);
};
function readCounter(r: Reader, link: Link): bigint {
  const v = readUint(r.take(NUMBER_BYTES));
  if (link === 'tc' && v > 0xffff_ffffn) throw bad('a TC number has its left 64 bits at zero');
  return v;
}

function field(p: EpPdu): Uint8Array {
  switch (p.kind) {
    case 'otar': return concat(uint(p.masterKeyId, 2), p.iv, p.sealed, p.mac);
    case 'activate-keys': case 'deactivate-keys': case 'destroy-keys': return concat(...p.keyIds.map((id) => uint(id, 2)));
    case 'verify-keys': return concat(...p.keys.flatMap((k) => [uint(k.keyId, 2), k.challenge]));
    case 'verify-keys-reply': return concat(...p.keys.flatMap((k) => [uint(k.keyId, 2), k.iv, k.sealed, k.mac]));
    case 'key-inventory': return concat(uint(p.first, 2), uint(p.last, 2));
    case 'key-inventory-reply': return concat(uint(p.keys.length, 2), ...p.keys.flatMap((k) => [uint(k.keyId, 2), Uint8Array.of(KEY_STATE_CODE.indexOf(k.state))]));
    case 'create-sa': return createField(p);
    case 'rekey-sa': return concat(uint(p.spi, 2), uint(p.keyId, 2), wideCounter(p.link, p.counter));
    case 'start-sa': return concat(uint(p.spi, 2), ...p.channels.map(packChannel));
    case 'stop-sa': case 'expire-sa': case 'delete-sa': case 'sa-status': case 'read-arsn': return uint(p.spi, 2);
    case 'set-arsn': return concat(uint(p.spi, 2), wideCounter(p.link, p.counter));
    case 'read-arsn-reply': return concat(uint(p.spi, 2), uint(p.counter, REPLY_NUMBER_BYTES[p.link]));
    case 'set-arsn-window': return concat(uint(p.spi, 2), uint(p.window, 4));
    case 'sa-status-reply': return concat(uint(p.spi, 2), uint(p.status, 1));
    case 'log-status-reply': case 'erase-log-reply': return concat(uint(p.events, 2), uint(p.space, 2));
    case 'dump-log-reply': return concat(...p.events.flatMap((e) => [uint(e.tag, 1), uint(LOG_VALUE_BITS, 2), uint(e.spi, 2), uint(e.number, 4)]));
    case 'self-test-reply': return Uint8Array.of(p.ok ? 0 : 0x80);
    default: return new Uint8Array(0);
  }
}

/** Refuses a PDU that its own decoder would refuse. */
export function encodeEp(pdu: EpPdu): Uint8Array {
  const data = field(pdu);
  const bytes = concat(Uint8Array.of(epTag(pdu.kind, 'link' in pdu ? pdu.link : 'tc')), uint(data.length * 8, 2), data);
  decodeEp(bytes);
  return bytes;
}

/** Repeats `one` until the data ends. */
function many<T>(r: Reader, limit: number, one: () => T): T[] {
  const out: T[] = [];
  while (r.left) {
    if (out.length === limit) throw bad(`more than ${limit} entries`);
    out.push(one());
  }
  if (!out.length) throw bad('no entries');
  return out;
}

export function decodeEp(bytes: Uint8Array): EpPdu {
  if (bytes.length < 3) throw bad('shorter than its header');
  if (bytes.length > MAX_EP_PDU) throw bad(`longer than ${MAX_EP_PDU} octets`);
  if (bytes[0] & 0x40) throw new SecurityError('UNSUPPORTED', 'EP PDU: a user-defined procedure');
  const found = KINDS.get(bytes[0]);
  if (!found) throw new SecurityError('UNSUPPORTED', 'EP PDU: unknown procedure');
  // Section 5.3.2.2.3: the length counts bits.
  if (((bytes[1] << 8) | bytes[2]) !== (bytes.length - 3) * 8) throw bad('the length field is wrong');
  const { kind, link } = found;
  const r = new Reader(bytes.subarray(3), `EP PDU ${kind}`);
  const pdu = read(kind, link, r);
  r.end();
  return pdu;
}

function read(kind: EpKind, link: Link, r: Reader): EpPdu {
  switch (kind) {
    case 'otar': {
      const masterKeyId = r.num(2);
      const iv = r.take(IV_BYTES);
      const size = r.left - MAC_BYTES;
      const each = 2 + KEY_BYTES;
      if (size <= 0 || size % each || size > MAX_OTAR_KEYS * each) throw bad('OTAR has no whole number of keys');
      return { kind, masterKeyId, iv, sealed: r.take(size), mac: r.take(MAC_BYTES) };
    }
    case 'activate-keys': case 'deactivate-keys': case 'destroy-keys': return { kind, keyIds: many(r, MAX_KEY_LIST, () => r.num(2)) };
    case 'verify-keys': return { kind, keys: many(r, MAX_VERIFY_KEYS, () => ({ keyId: r.num(2), challenge: r.take(CHALLENGE_BYTES) })) };
    case 'verify-keys-reply': return { kind, keys: many(r, MAX_VERIFY_KEYS, () => ({ keyId: r.num(2), iv: r.take(IV_BYTES), sealed: r.take(CHALLENGE_BYTES), mac: r.take(MAC_BYTES) })) };
    case 'key-inventory': {
      const first = r.num(2);
      const last = r.num(2);
      if (last < first) throw bad('the last key ID is below the first');
      return { kind, first, last };
    }
    case 'key-inventory-reply': {
      const count = r.num(2);
      if (r.left !== count * 3) throw bad('the key count is wrong');
      return { kind, keys: Array.from({ length: count }, () => {
        const keyId = r.num(2);
        const state = KEY_STATE_CODE[r.num(1)];
        if (!state) throw bad('unknown key state');
        return { keyId, state };
      }) };
    }
    case 'create-sa': return readCreate(r, link);
    case 'rekey-sa': return { kind, link, spi: r.num(2), keyId: r.num(2), counter: readCounter(r, link) };
    case 'start-sa': {
      const spi = r.num(2);
      return { kind, link, spi, channels: many(r, (MAX_EP_PDU - 5) >> 2, () => unpackChannel(r.num(4), link)) };
    }
    case 'stop-sa': case 'expire-sa': case 'delete-sa': case 'sa-status': case 'read-arsn': return { kind, link, spi: r.num(2) };
    case 'set-arsn': return { kind, link, spi: r.num(2), counter: readCounter(r, link) };
    case 'read-arsn-reply': return { kind, link, spi: r.num(2), counter: readUint(r.take(REPLY_NUMBER_BYTES[link])) };
    case 'set-arsn-window': return { kind, link, spi: r.num(2), window: r.num(4) };
    case 'sa-status-reply': {
      const spi = r.num(2);
      const status = r.num(1);
      if (status > 15) throw bad('unknown SA status');
      return { kind, link, spi, status };
    }
    case 'log-status-reply': case 'erase-log-reply': return { kind, events: r.num(2), space: r.num(2) };
    case 'dump-log-reply': return { kind, events: r.left ? many(r, MAX_LOG_EVENTS, () => {
      const tag = r.num(1);
      if (r.num(2) !== LOG_VALUE_BITS) throw bad(`a log event has ${LOG_VALUE_BITS} bits`);
      return { tag, spi: r.num(2), number: r.num(4) };
    }) : [] };
    case 'self-test-reply': return { kind, ok: (r.num(1) & 0x80) === 0 };
    default: return { kind };
  }
}
