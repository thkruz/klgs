import { describe, expect, it } from 'vitest';
import { certificateProblem, issueCertificate, tlsClient, tlsClose, tlsPeer, tlsRead, tlsServer, tlsWrite } from '../src/index';
import type { TlsOptions, TlsResult, TlsState } from '../src/index';
import { nextSecret, protect } from '../src/keys';
import { client, DAY, issue, NOW, root, server } from './identities';

const text = (b: Uint8Array): string => Buffer.from(b).toString();
const utf8 = (s: string): Uint8Array => new TextEncoder().encode(s);
/** A repeatable source of random bytes. */
const source = (seed: number) => { let x = seed; return (n: number) => Uint8Array.from({ length: n }, () => (x = (Math.imul(x, 1103515245) + 12345) >>> 0) >>> 24); };

interface Setup { client?: Partial<TlsOptions>; server?: Partial<TlsOptions>; nowMs?: number; /** Changes bytes on the way. */ change?: (from: 'client' | 'server', b: Uint8Array) => Uint8Array; chunk?: number }
function run(o: Setup = {}) {
  const options = { client: { trust: [root.cert], serverName: 'server.example', ...o.client }, server: { trust: [root.cert], identity: server, ...o.server } };
  const random = { client: source(1), server: source(2) }, results: Record<'client' | 'server', TlsResult[]> = { client: [], server: [] };
  const start = tlsClient(options.client, random.client), states: Record<'client' | 'server', TlsState> = { client: start.state, server: tlsServer() };
  const other = { client: 'server', server: 'client' } as const;
  const pass = (from: 'client' | 'server', sent: Uint8Array): void => {
    const to = other[from], bytes = o.change ? o.change(from, sent) : sent, size = o.chunk ?? Math.max(bytes.length, 1);
    for (let at = 0; at < bytes.length; at += size) {
      const r = tlsRead(states[to], bytes.slice(at, at + size), options[to], { nowMs: o.nowMs ?? NOW, random: random[to] });
      results[to].push(r);
      if (r.send.length) pass(to, r.send);
    }
  };
  pass('client', start.send);
  return {
    states, results, pass,
    ended: (side: 'client' | 'server') => { const e = results[side].find((r) => r.ended)?.ended; return e && `${e.by}: ${e.reason}`; },
    opened: (side: 'client' | 'server') => results[side].some((r) => r.opened),
    got: (side: 'client' | 'server') => results[side].flatMap((r) => r.data).map(text).join(''),
    keyLog: (side: 'client' | 'server') => results[side].flatMap((r) => r.keyLog),
  };
}

describe('a session', () => {
  it('opens at both endpoints of the certificate validity interval', () => {
    for (const nowMs of [NOW - DAY, NOW + 365 * DAY]) {
      const session = run({ nowMs });
      expect(session.opened('client')).toBe(true);
      expect(session.opened('server')).toBe(true);
    }
  });
  it('carries data both ways and ends cleanly, also one byte at a time', () => {
    for (const chunk of [undefined, 1]) {
      const s = run({ chunk });
      expect([s.states.client.stage, s.states.server.stage]).toEqual(['open', 'open']);
      s.pass('client', tlsWrite(s.states.client, utf8('hello')));
      s.pass('server', tlsWrite(s.states.server, utf8('x'.repeat(40_000))));
      expect(s.got('server')).toBe('hello'); expect(s.got('client')).toHaveLength(40_000);
      s.pass('client', tlsClose(s.states.client));
      expect(s.ended('server')).toBe('there: close_notify');
      s.pass('server', tlsWrite(s.states.server, utf8('last')));
      s.pass('server', tlsClose(s.states.server));
      expect(s.got('client').slice(-4)).toBe('last'); expect(s.ended('client')).toBe('there: close_notify');
      expect([s.states.client.stage, s.states.server.stage]).toEqual(['closed', 'closed']);
    }
  });
  it('gives both ends the same key log', () => {
    const s = run();
    expect(s.keyLog('client')).toHaveLength(4);
    expect(s.keyLog('server')).toEqual(s.keyLog('client'));
    for (const line of s.keyLog('client')) expect(line).toMatch(/^[A-Z_0-9]+ [0-9a-f]{64} [0-9a-f]{64}$/);
  });
  it('shows who the client is', () => {
    const s = run({ client: { identity: client }, server: { requireClient: true } });
    expect(tlsPeer(s.states.server)?.nodeIds).toEqual(['ipn:7.0']);
    expect(tlsPeer(run().states.server)).toBeNull();
  });
  it('changes its keys when asked', () => {
    const s = run(), c = s.states.client;
    const update = (wanted: number): Uint8Array => { const b = protect(c.write!, 22, Uint8Array.of(24, 0, 0, 1, wanted)); c.write = { secret: nextSecret(c.write!.secret), sequence: 0 }; return b; };
    const before = s.states.server.write!.secret;
    s.pass('client', update(1)); s.pass('client', update(0));
    s.pass('client', tlsWrite(c, utf8('new keys')));
    s.pass('server', tlsWrite(s.states.server, utf8('answer')));
    expect([s.got('server'), s.got('client')]).toEqual(['new keys', 'answer']);
    expect(s.states.server.write!.secret).toEqual(nextSecret(before));
    s.pass('client', update(2));
    expect(s.ended('server')).toBe('here: not a key update');
  });
});

describe('a certificate that is not good', () => {
  const old = { notBefore: new Date(NOW - 9 * DAY), notAfter: new Date(NOW - DAY) };
  const stranger = issue('Another Root', { authority: true }), notAuthority = issue('server', { hosts: ['server.example'], issuer: root });
  const cases: [string, Setup['server'], string][] = [
    ['from an unknown issuer', { identity: issue('server', { hosts: ['server.example'], issuer: stranger }) }, 'unknown issuer'],
    ['signed by itself', { identity: issue('server', { hosts: ['server.example'] }) }, 'unknown issuer'],
    ['signed by a certificate that is not an authority', (() => {
      const x = issue('server', { hosts: ['server.example'], issuer: notAuthority });
      return { identity: { ...x, cert: x.cert + notAuthority.cert } };
    })(), 'unknown issuer'],
    ['for another host', { identity: issue('server', { hosts: ['other.example'], issuer: root }) }, 'for another host'],
    ['that has expired', { identity: issue('server', { hosts: ['server.example'], issuer: root, ...old }) }, 'expired'],
    ['that is an authority', { identity: issue('server', { hosts: ['server.example'], issuer: root, authority: true }) }, 'not for signatures'],
  ];
  it.each(cases)('is refused: %s', (_, o, reason) => {
    const s = run({ server: o });
    expect(s.ended('client')).toBe(`here: certificate: ${reason}`);
    expect(s.ended('server')).toBe('there: bad_certificate');
    expect(s.opened('client')).toBe(false); expect(s.opened('server')).toBe(false);
  });
  it('is refused when it hides another certificate as text, also with `any`', () => {
    // The first certificate claims a node id. The one in the text is good, and its key signs.
    const good = issue('n99', { nodeId: 'ipn:99.0', issuer: root }), raw = Buffer.from(issue('fake', { nodeId: 'ipn:20.0' }).cert.split('\n').slice(1, -2).join(''), 'base64');
    const hidden = Buffer.from(`\n${good.cert}`), all = Buffer.concat([raw, Buffer.from([4, 0x82, hidden.length >> 8, hidden.length & 255]), hidden]);
    const identity = { key: good.key, cert: `-----BEGIN CERTIFICATE-----\n${all.toString('base64')}\n-----END CERTIFICATE-----\n` };
    expect(certificateProblem([Uint8Array.from(all)], { trust: [root.cert], nowMs: NOW })).toBe('not a valid certificate');
    for (const trust of [[root.cert], 'any'] as const) {
      expect(run({ client: { identity }, server: { requireClient: true, trust } }).ended('server')).toBe('here: certificate: not a valid certificate');
      expect(run({ client: { identity: { ...client, cert: client.cert + identity.cert } }, server: { requireClient: true, trust } }).ended('server')).toBe('here: certificate: not a valid certificate');
    }
  });
  it('is accepted after the authority renewed its certificate, in both orders', () => {
    const seed = new Uint8Array(32).fill(201), before = issue('CA', { authority: true, seed, ...old }), after = issue('CA', { authority: true, seed });
    const identity = issue('server', { hosts: ['server.example'], issuer: after });
    for (const trust of [[before.cert, after.cert], [after.cert, before.cert]]) expect(run({ client: { trust }, server: { identity } }).opened('server')).toBe(true);
    expect(run({ client: { trust: [before.cert] }, server: { identity } }).ended('client')).toBe('here: certificate: issuer expired');
  });
  it('is refused for another purpose', () => {
    expect(run({ client: { purpose: '1.3.6.1.5.5.7.3.35' } }).ended('client')).toBe('here: certificate: for another purpose');
  });
  it('is refused without its private key', () => {
    expect(run({ server: { identity: { cert: server.cert, key: client.key } } }).ended('client')).toBe('here: the other end does not have the key of its certificate');
  });
  it('is refused when the client has none', () => {
    const s = run({ server: { requireClient: true } });
    expect(s.ended('server')).toBe('here: the client has no certificate'); expect(s.ended('client')).toBe('there: certificate_required');
  });
  it('is accepted through an authority in between, and with `any`', () => {
    const middle = issue('Middle', { authority: true, issuer: root }), x = issue('server', { hosts: ['server.example'], issuer: middle });
    expect(run({ server: { identity: { ...x, cert: x.cert + middle.cert } } }).opened('server')).toBe(true);
    expect(run({ client: { trust: 'any' }, server: { identity: issue('server') } }).opened('server')).toBe(true);
  });
  it('is the same for the same options', () => {
    const o = { name: 'x', seed: new Uint8Array(32).fill(200), notBefore: new Date(NOW), notAfter: new Date(NOW + DAY) };
    expect(issueCertificate(o)).toEqual(issueCertificate(o));
  });
});

describe('changed bytes', () => {
  it('never open a session on both ends and never throw, for each byte of the handshake', () => {
    let total = 0;
    run({ client: { identity: client }, server: { requireClient: true }, change: (_, b) => { total += b.length; return b; } });
    expect(total).toBeGreaterThan(1000);
    const wrong: number[] = [];
    for (let target = 0; target < total; target++) {
      let at = 0;
      const s = run({
        client: { identity: client }, server: { requireClient: true },
        change: (_, b) => { const i = target - at; at += b.length; if (i < 0 || i >= b.length) return b; const c = b.slice(); c[i] ^= 1 << (target % 8); return c; },
      });
      if (s.opened('client') && s.opened('server')) wrong.push(target);
    }
    // Only the version in the headers of the unprotected records may differ (section 5.1).
    const hello = tlsClient({ trust: [root.cert], serverName: 'server.example', identity: client }, source(1)).send.length;
    expect(wrong).toEqual([1, 2, hello + 1, hello + 2]);
  }, 60_000);
  it('end an open session, and so does a repeated record', () => {
    const s = run(), record = tlsWrite(s.states.client, utf8('go'));
    s.pass('client', record); s.pass('client', record);
    expect(s.got('server')).toBe('go');
    expect(s.ended('server')).toBe('here: a record was changed or has the wrong key'); expect(s.ended('client')).toBe('there: bad_record_mac');
  });
  it('are refused when they are not TLS, or too long', () => {
    const read = (b: Uint8Array) => tlsRead(tlsServer(), b, { trust: [], identity: server }, { nowMs: NOW, random: source(3) }).ended?.alert;
    expect(read(utf8('GET / HTTP/1.1\r\n'))).toBe('unexpected_message');
    expect(read(Uint8Array.of(22, 3, 1, 0x40, 1))).toBe('record_overflow');
    expect(read(Uint8Array.of(22, 3, 1, 0, 4, 1, 255, 255, 255))).toBe('decode_error');
    expect(read(Uint8Array.of(23, 3, 3, 0, 1, 0))).toBe('unexpected_message');
  });
});
