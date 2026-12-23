// One end of a TLS 1.3 session, RFC 8446. It has no sockets and no clock. Its state is plain data, so a saved network can hold it.
import { createPrivateKey, sign, verify, X509Certificate } from 'node:crypto';
import { certificateProblem, CLIENT_AUTH, nodeIds, pemToDer, readCertificate, SERVER_AUTH } from './certificate';
import type { Identity } from './certificate';
import { agree, finishedMac, handshakeSecrets, nextSecret, protect, sha256, sharePublic, trafficSecrets, unprotect } from './keys';
import type { Direction, Pair } from './keys';
import { ALERT, alertName, block, concat, extension, Reader, readExtensions, readList, same, TlsProblem, uint } from './wire';
import type { AlertName } from './wire';

export interface TlsOptions {
  /** Certificate and key of this end. A server must have one. */
  identity?: Identity;
  /** Authorities to believe, as PEM text. `any` accepts every certificate, which protects against nobody who can answer in place of the other end. */
  trust: readonly string[] | 'any';
  /** Client: the host name to ask for. The certificate must have it. */
  serverName?: string;
  /** What the certificate of the other end must be for, as an object identifier, when it has a list of purposes. Default: web server or web client. */
  purpose?: string;
  /** Server: ask the client for a certificate, and end the session without one. Default false. */
  requireClient?: boolean;
}

export interface TlsState {
  role: 'client' | 'server';
  stage: 'client-hello' | 'server-hello' | 'extensions' | 'certificate' | 'certificate-verify' | 'finished' | 'open' | 'closed';
  /** Bytes of an unfinished record, and of an unfinished handshake message. */
  records: Uint8Array;
  messages: Uint8Array;
  /** All handshake messages so far. */
  transcript: Uint8Array;
  secret: Uint8Array;
  clientRandom: Uint8Array;
  read: Direction | null;
  write: Direction | null;
  handshake: (Pair & { next: Uint8Array }) | null;
  /** The traffic secrets while the handshake still needs the earlier ones. */
  traffic: Pair | null;
  /** The server asked for a certificate, and what it can check. */
  asked: { usable: boolean } | null;
  peer: Uint8Array | null;
  /** The other side wants new keys from this side. */
  updateDue: boolean;
  /** Closing alerts. Each one ends one direction (section 6.1). */
  closeSent: boolean;
  closeRead: boolean;
}

export interface TlsPeer { /** DER bytes. */ certificate: Uint8Array; nodeIds: string[] }

export interface TlsResult {
  /** Bytes for the other end. Send them even when the session ended. */
  send: Uint8Array;
  data: Uint8Array[];
  /** The handshake is complete with this call. */
  opened: boolean;
  /** Lines in SSLKEYLOGFILE format. Whoever has them can read the session. */
  keyLog: string[];
  /** The other end sends nothing more, or the session failed. `close_notify` in an open session is a clean end: answer it with `tlsClose`. */
  ended?: { by: 'here' | 'there'; alert: string; reason: string };
}

const NOTHING = new Uint8Array(0);
const TYPE = { ccs: 20, alert: 21, handshake: 22, data: 23 } as const;
const MESSAGE = { clientHello: 1, serverHello: 2, ticket: 4, extensions: 8, certificate: 11, request: 13, certificateVerify: 15, finished: 20, keyUpdate: 24 } as const;
const EXT = { serverName: 0, groups: 10, signatures: 13, versions: 43, keyShare: 51 } as const;
const X25519 = 0x001d, ED25519 = 0x0807, SUITE = 0x1301, TLS13 = 0x0304;
const MAX_RECORD = 16_384, MAX_MESSAGE = 65_536;
/** The random value that marks a HelloRetryRequest, section 4.1.3. */
const RETRY = Uint8Array.from(Buffer.from('cf21ad74e59a6111be1d8c021e65b891c2a211167abb8c5e079e09e2c8a8339c', 'hex'));

const message = (type: number, ...body: Uint8Array[]): Uint8Array => concat(uint(type, 1), block(3, ...body));
function records(s: TlsState, type: number, data: Uint8Array): Uint8Array {
  const out: Uint8Array[] = [];
  for (let at = 0; at < data.length; at += MAX_RECORD) {
    const part = data.slice(at, at + MAX_RECORD);
    out.push(s.write ? protect(s.write, type, part) : concat(Uint8Array.of(type, 3, 3), uint(part.length, 2), part));
  }
  return concat(...out);
}

const blank = (role: TlsState['role'], stage: TlsState['stage']): TlsState => ({
  role, stage, records: NOTHING, messages: NOTHING, transcript: NOTHING, secret: NOTHING, clientRandom: NOTHING,
  read: null, write: null, handshake: null, traffic: null, asked: null, peer: null, updateDue: false, closeSent: false, closeRead: false,
});

/** `random` gives that many random bytes. */
export type RandomBytes = (n: number) => Uint8Array;

export const tlsServer = (): TlsState => blank('server', 'client-hello');
/** Starts a client. Send the bytes first. */
export function tlsClient(o: TlsOptions, random: RandomBytes): { state: TlsState; send: Uint8Array } {
  const s = blank('client', 'server-hello');
  s.secret = random(32); s.clientRandom = random(32);
  const hello = message(
    MESSAGE.clientHello, uint(0x0303, 2), s.clientRandom, block(1), block(2, uint(SUITE, 2)), block(1, Uint8Array.of(0)),
    block(
      2, ...(o.serverName ? [extension(EXT.serverName, block(2, Uint8Array.of(0), block(2, new TextEncoder().encode(o.serverName))))] : []),
      extension(EXT.groups, block(2, uint(X25519, 2))), extension(EXT.signatures, block(2, uint(ED25519, 2))), extension(EXT.versions, block(1, uint(TLS13, 2))),
      extension(EXT.keyShare, block(2, uint(X25519, 2), block(2, sharePublic(s.secret)))),
    ),
  );
  s.transcript = hello;
  return { state: s, send: records(s, TYPE.handshake, hello) };
}

/** Protects data. The session must be open. */
export function tlsWrite(s: TlsState, data: Uint8Array): Uint8Array {
  if (s.stage !== 'open' || s.closeSent) throw new Error('the TLS session is not open');
  let first: Uint8Array = NOTHING;
  if (s.updateDue) {
    first = records(s, TYPE.handshake, message(MESSAGE.keyUpdate, Uint8Array.of(0)));
    s.write = { secret: nextSecret(s.write!.secret), sequence: 0 }; s.updateDue = false;
  }
  return concat(first, records(s, TYPE.data, data));
}
function finish(s: TlsState, alert: AlertName): Uint8Array {
  if (s.stage === 'closed') return NOTHING;
  // Level 1 is for the two alerts that are not errors, level 2 for the rest.
  const out = s.closeSent ? NOTHING : records(s, TYPE.alert, Uint8Array.of(alert === 'close_notify' ? 1 : 2, ALERT[alert]));
  s.stage = 'closed'; s.records = s.messages = s.transcript = s.secret = NOTHING; s.read = s.write = s.handshake = s.traffic = null;
  return out;
}
/** Says that this end sends nothing more. Send the bytes, then close the connection. An open session still reads until the other end closes too. */
export function tlsClose(s: TlsState): Uint8Array {
  if (s.stage !== 'open' || s.closeRead) return finish(s, 'close_notify');
  if (s.closeSent) return NOTHING;
  const out = records(s, TYPE.alert, Uint8Array.of(1, ALERT.close_notify));
  s.closeSent = true;
  return out;
}

/** Takes bytes from the other end. */
export function tlsRead(s: TlsState, bytes: Uint8Array, o: TlsOptions, now: { nowMs: number; random: RandomBytes }): TlsResult {
  const out: TlsResult = { send: NOTHING, data: [], opened: false, keyLog: [] };
  if (s.stage === 'closed' || s.closeRead) return out;
  const send = (b: Uint8Array): void => { out.send = concat(out.send, b); };
  try {
    s.records = concat(s.records, bytes);
    let at = 0;
    const rest = (): Uint8Array => s.records.subarray(at);
    while (rest().length && !out.ended) {
      const head = rest().slice(0, 5), type = head[0], length = head[3] * 256 + head[4];
      if (type < TYPE.ccs || type > TYPE.data) throw new TlsProblem('unexpected_message', 'not a TLS record');
      if (head.length < 5) break;
      if (length > MAX_RECORD + (s.read ? 256 : 0)) throw new TlsProblem('record_overflow', 'a record is too long');
      if (rest().length < 5 + length) break;
      const body = rest().slice(5, 5 + length);
      at += 5 + length;
      record(type, head, body);
    }
    s.records = s.records.slice(at);
  } catch (e) {
    if (!(e instanceof TlsProblem)) throw e;
    send(finish(s, e.alert));
    out.ended = { by: 'here', alert: e.alert, reason: e.message };
  }
  return out;

  function record(type: number, head: Uint8Array, body: Uint8Array): void {
    if (type === TYPE.ccs) {
      // Appendix D.4: other implementations send this for old equipment on the way.
      if (s.stage === 'open' || s.stage === 'client-hello' || body.length !== 1 || body[0] !== 1) throw new TlsProblem('unexpected_message', 'a change cipher spec that does not belong here');
      return;
    }
    let data = body;
    // A client that does not accept the ServerHello has no keys for its alert yet.
    const early = type === TYPE.alert && s.role === 'server' && s.stage !== 'open' && s.read?.sequence === 0;
    if (s.read && !early) {
      if (type !== TYPE.data) throw new TlsProblem('unexpected_message', 'a record without protection');
      ({ type, data } = unprotect(s.read, head, body));
    } else if (type === TYPE.data) throw new TlsProblem('unexpected_message', 'data before the handshake');
    if (type !== TYPE.handshake && s.messages.length) throw new TlsProblem('unexpected_message', 'another record inside a handshake message');
    if (type === TYPE.alert) {
      if (data.length !== 2) throw new TlsProblem('decode_error', 'not an alert');
      if (data[1] === ALERT.user_canceled) return;
      const alert = alertName(data[1]);
      // An open session can still write, so that the program can answer what came before the end. After an error there is nothing to say.
      if (alert !== 'close_notify') finish(s, 'close_notify');
      else if (s.stage !== 'open' || s.closeSent) send(finish(s, 'close_notify'));
      else s.closeRead = true;
      out.ended = { by: 'there', alert, reason: alert };
    } else if (type === TYPE.data) {
      if (s.stage !== 'open') throw new TlsProblem('unexpected_message', 'data before the handshake ended');
      if (data.length) out.data.push(data);
    } else if (type === TYPE.handshake) {
      if (!data.length) throw new TlsProblem('unexpected_message', 'an empty handshake record');
      s.messages = concat(s.messages, data);
      while (s.messages.length >= 4) {
        const size = 4 + new Reader(s.messages.slice(1, 4)).uint(3);
        if (size > MAX_MESSAGE) throw new TlsProblem('decode_error', 'a handshake message is too long');
        if (s.messages.length < size) break;
        const whole = s.messages.slice(0, size), keys = s.read;
        s.messages = s.messages.slice(size);
        handshake(whole);
        if (s.read !== keys && s.messages.length) throw new TlsProblem('unexpected_message', 'a message goes on after a change of keys');
      }
    } else throw new TlsProblem('unexpected_message', 'not a TLS record');
  }

  function log(name: string, secret: Uint8Array): void {
    out.keyLog.push([name, s.clientRandom, secret].map((x) => (typeof x === 'string' ? x : Buffer.from(x).toString('hex'))).join(' '));
  }
  function useHandshakeKeys(shared: Uint8Array): void {
    const k = s.handshake = handshakeSecrets(shared, sha256(s.transcript));
    s.secret = NOTHING;
    log('CLIENT_HANDSHAKE_TRAFFIC_SECRET', k.client); log('SERVER_HANDSHAKE_TRAFFIC_SECRET', k.server);
    const [mine, other] = s.role === 'client' ? [k.client, k.server] : [k.server, k.client];
    s.read = { secret: other, sequence: 0 }; s.write = { secret: mine, sequence: 0 };
  }
  function makeTraffic(): Pair {
    const t = trafficSecrets(s.handshake!.next, sha256(s.transcript));
    log('CLIENT_TRAFFIC_SECRET_0', t.client); log('SERVER_TRAFFIC_SECRET_0', t.server);
    return t;
  }
  function open(): void { s.stage = 'open'; s.handshake = s.traffic = null; s.transcript = NOTHING; out.opened = true; }

  /** What a certificate owner signs, section 4.4.3. */
  function signedText(by: TlsState['role']): Uint8Array {
    return concat(new Uint8Array(64).fill(32), new TextEncoder().encode(`TLS 1.3, ${by} CertificateVerify`), Uint8Array.of(0), sha256(s.transcript));
  }
  /** Certificate and CertificateVerify of this end, or an empty Certificate. */
  function proof(): Uint8Array {
    const from = s.transcript.length;
    const { identity } = o, add = (m: Uint8Array): void => { s.transcript = concat(s.transcript, m); };
    if (!identity || s.asked?.usable === false) add(message(MESSAGE.certificate, block(1), block(3)));
    else {
      add(message(MESSAGE.certificate, block(1), block(3, ...pemToDer(identity.cert).map((x) => concat(block(3, x), block(2))))));
      add(message(MESSAGE.certificateVerify, uint(ED25519, 2), block(2, sign(null, signedText(s.role), createPrivateKey(identity.key)))));
    }
    return s.transcript.slice(from);
  }
  function finished(by: TlsState['role']): Uint8Array { return finishedMac(s.handshake![by], sha256(s.transcript)); }

  function handshake(whole: Uint8Array): void {
    const type = whole[0], r = new Reader(whole.slice(4));
    const wrong = (): never => { throw new TlsProblem('unexpected_message', `handshake message ${type} does not belong here`); };
    const keep = (): void => { s.transcript = concat(s.transcript, whole); };
    switch (s.stage) {
      case 'client-hello': if (type !== MESSAGE.clientHello) wrong(); keep(); clientHello(r); return;
      case 'server-hello': if (type !== MESSAGE.serverHello) wrong(); keep(); serverHello(r); return;
      case 'extensions': {
        if (type !== MESSAGE.extensions) wrong();
        const all = readExtensions(r.block(2));
        r.end();
        for (const x of all.keys()) if (x !== EXT.serverName && x !== EXT.groups) throw new TlsProblem('unsupported_extension', `extension ${x} was not asked for`);
        keep(); s.stage = 'certificate';
        return;
      }
      case 'certificate':
        if (type === MESSAGE.request && s.role === 'client' && !s.asked) {
          if (r.block(1).length) throw new TlsProblem('illegal_parameter', 'a certificate request with a context');
          const algorithms = readExtensions(r.block(2)).get(EXT.signatures);
          r.end();
          if (!algorithms) throw new TlsProblem('missing_extension', 'a certificate request without signature algorithms');
          s.asked = { usable: readList(algorithms, 2).includes(ED25519) };
          keep();
          return;
        }
        if (type !== MESSAGE.certificate) wrong();
        certificate(r); keep();
        return;
      case 'certificate-verify': {
        if (type !== MESSAGE.certificateVerify) wrong();
        if (r.uint(2) !== ED25519) throw new TlsProblem('illegal_parameter', 'a signature of another kind than offered');
        const signature = r.block(2);
        r.end();
        if (!verify(null, signedText(s.role === 'client' ? 'server' : 'client'), new X509Certificate(s.peer!).publicKey, signature)) throw new TlsProblem('decrypt_error', 'the other end does not have the key of its certificate');
        keep(); s.stage = 'finished';
        return;
      }
      case 'finished': {
        if (type !== MESSAGE.finished) wrong();
        if (!same(r.take(r.left), finished(s.role === 'client' ? 'server' : 'client'))) throw new TlsProblem('decrypt_error', 'the handshake was changed on the way');
        keep();
        if (s.role === 'server') { s.read = { secret: s.traffic!.client, sequence: 0 }; open(); return; }
        const t = makeTraffic(), answer = s.asked ? proof() : NOTHING;
        send(records(s, TYPE.handshake, concat(answer, message(MESSAGE.finished, finished('client')))));
        s.read = { secret: t.server, sequence: 0 }; s.write = { secret: t.client, sequence: 0 };
        open();
        return;
      }
      case 'open':
        if (type === MESSAGE.ticket && s.role === 'client') return;
        if (type !== MESSAGE.keyUpdate) wrong();
        {
          const wanted = r.uint(1);
          r.end();
          if (wanted > 1) throw new TlsProblem('illegal_parameter', 'not a key update');
          s.read = { secret: nextSecret(s.read!.secret), sequence: 0 };
          if (wanted) s.updateDue = true;
        }
        return;
      default: wrong();
    }
  }

  function clientHello(r: Reader): void {
    r.uint(2); s.clientRandom = r.take(32);
    const session = r.block(1), suites = readList(block(2, r.block(2)), 2), compression = r.block(1), all = readExtensions(r.left ? r.block(2) : NOTHING);
    r.end();
    const versions = all.get(EXT.versions), algorithms = all.get(EXT.signatures), shares = all.get(EXT.keyShare), groups = all.get(EXT.groups);
    if (!versions || !readList(versions, 1).includes(TLS13)) throw new TlsProblem('protocol_version', 'the client does not have TLS 1.3');
    if (compression.length !== 1 || compression[0]) throw new TlsProblem('illegal_parameter', 'the client asks for compression');
    if (!algorithms || !shares || !groups) throw new TlsProblem('missing_extension', 'the client does not say which keys it can use');
    const outer = new Reader(shares), list = new Reader(outer.block(2));
    outer.end();
    let share: Uint8Array | undefined;
    while (list.left) { const group = list.uint(2), key = list.block(2); if (group === X25519) share ??= key; }
    if (!suites.includes(SUITE) || !readList(algorithms, 2).includes(ED25519) || !share) throw new TlsProblem('handshake_failure', 'no cipher suite, signature or key share in common');
    if (!o.identity) throw new TlsProblem('handshake_failure', 'this server has no certificate');

    const secret = now.random(32);
    const hello = message(
      MESSAGE.serverHello, uint(0x0303, 2), now.random(32), block(1, session), uint(SUITE, 2), Uint8Array.of(0),
      block(2, extension(EXT.versions, uint(TLS13, 2)), extension(EXT.keyShare, uint(X25519, 2), block(2, sharePublic(secret)))),
    );
    const shared = agree(secret, share);
    s.transcript = concat(s.transcript, hello);
    send(records(s, TYPE.handshake, hello));
    useHandshakeKeys(shared);
    const from = s.transcript.length;
    s.transcript = concat(
      s.transcript, message(MESSAGE.extensions, block(2)),
      ...(o.requireClient ? [message(MESSAGE.request, block(1), block(2, extension(EXT.signatures, block(2, uint(ED25519, 2)))))] : []),
    );
    proof();
    s.transcript = concat(s.transcript, message(MESSAGE.finished, finished('server')));
    send(records(s, TYPE.handshake, s.transcript.slice(from)));
    s.traffic = makeTraffic();
    s.write = { secret: s.traffic.server, sequence: 0 };
    s.stage = o.requireClient ? 'certificate' : 'finished';
  }

  function serverHello(r: Reader): void {
    r.uint(2);
    const random = r.take(32), session = r.block(1), suite = r.uint(2), compression = r.uint(1), all = readExtensions(r.left ? r.block(2) : NOTHING);
    r.end();
    const version = all.get(EXT.versions), share = all.get(EXT.keyShare);
    if (!version || !same(version, uint(TLS13, 2))) throw new TlsProblem('protocol_version', 'the server does not have TLS 1.3');
    if (same(random, RETRY)) throw new TlsProblem('handshake_failure', 'the server wants another kind of key share');
    if (suite !== SUITE || session.length || compression) throw new TlsProblem('illegal_parameter', 'the server chose something that was not offered');
    for (const x of all.keys()) if (x !== EXT.versions && x !== EXT.keyShare) throw new TlsProblem('unsupported_extension', `extension ${x} was not asked for`);
    if (!share) throw new TlsProblem('missing_extension', 'the server sent no key share');
    const k = new Reader(share);
    if (k.uint(2) !== X25519) throw new TlsProblem('illegal_parameter', 'the server chose something that was not offered');
    const key = k.block(2);
    k.end();
    useHandshakeKeys(agree(s.secret, key));
    s.stage = 'extensions';
  }

  function certificate(r: Reader): void {
    if (r.block(1).length) throw new TlsProblem('illegal_parameter', 'a certificate with a context');
    const list = new Reader(r.block(3)), chain: Uint8Array[] = [];
    r.end();
    while (list.left) { chain.push(list.block(3)); readExtensions(list.block(2)); }
    if (!chain.length) throw s.role === 'client' ? new TlsProblem('decode_error', 'the server sent no certificate') : new TlsProblem('certificate_required', 'the client has no certificate');
    let ids: string[], kind: string | undefined;
    try { kind = chain.map(readCertificate)[0].publicKey.asymmetricKeyType; ids = nodeIds(chain[0]); } catch { throw new TlsProblem('bad_certificate', 'certificate: not a valid certificate'); }
    if (kind !== 'ed25519') throw new TlsProblem('unsupported_certificate', `certificate: a key of the kind ${kind}`);
    const problem = o.trust === 'any' ? null : certificateProblem(chain, { trust: o.trust, nowMs: now.nowMs, host: s.role === 'client' ? o.serverName : undefined, purpose: o.purpose ?? (s.role === 'client' ? SERVER_AUTH : CLIENT_AUTH) });
    if (problem) throw new TlsProblem('bad_certificate', `certificate: ${problem}${ids.length ? ` (${ids[0].slice(0, 100)})` : ''}`);
    s.peer = chain[0]; s.stage = 'certificate-verify';
  }
}

/** Who the other end is, by its certificate. Null when it did not have to show one. */
export const tlsPeer = (s: TlsState): TlsPeer | null => (s.peer ? { certificate: s.peer, nodeIds: nodeIds(s.peer) } : null);
