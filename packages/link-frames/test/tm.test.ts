import { describe, expect, it } from 'vitest';
import { LinkFrameError, OidSequence, TmReceiver, TmSender, decodeTmFrame, encodeSpacePacket, encodeTmFrame } from '../src';
import type { TmFrameFields, TmSenderConfig } from '../src';
import { count, hex, random, unhex } from './util';

const packet = (n: number, apid = 5) => encodeSpacePacket({ type: 0, secondaryHeader: false, apid, sequenceFlags: 3, sequenceCount: 0, data: count(n - 6, n) });
const ocf = () => unhex('01000000');
const base: TmSenderConfig = { scid: 0xa1, frameLength: 128, fecf: true, idleVc: 7, ocf };

describe('TM transfer frame', () => {
  const fields: TmFrameFields = { scid: 0x2ab, vcid: 5, mcCount: 9, vcCount: 200, firstHeaderPointer: 3, data: unhex('a0a1a2a3'), ocf: unhex('01020304') };
  it('lays out the primary header', () => {
    // 00 1010101011 101 1 | 09 c8 | 0 0 0 11 00000000011
    expect(hex(encodeTmFrame(fields, { fecf: false }))).toBe('2abb09c81803a0a1a2a301020304');
  });
  it('round trips every optional field', () => {
    const security = { 5: { headerLength: 14, trailerLength: 16 } };
    for (const fecf of [true, false]) {
      const full: TmFrameFields = { ...fields, secondaryHeader: count(63), securityHeader: count(14, 1), securityTrailer: count(16, 2) };
      const bytes = encodeTmFrame(full, { fecf });
      expect(bytes[6]).toBe(63);
      expect(decodeTmFrame(bytes, { fecf, security })).toEqual({ ...full, syncFlag: false, packetOrderFlag: 0, segmentLengthId: 3 });
    }
    const bare = decodeTmFrame(encodeTmFrame({ ...fields, ocf: undefined, firstHeaderPointer: 0x7ff }, { fecf: true }), { fecf: true });
    expect([bare.ocf, bare.firstHeaderPointer, bare.securityHeader.length]).toEqual([undefined, 0x7ff, 0]);
  });
  it('refuses malformed frames', () => {
    const bytes = encodeTmFrame(fields, { fecf: true });
    for (let n = 0; n < bytes.length; n++) expect(() => decodeTmFrame(bytes.subarray(0, n), { fecf: true, frameLength: bytes.length })).toThrow(LinkFrameError);
    const change = (at: number, value: number) => {
      const b = encodeTmFrame(fields, { fecf: false });
      b[at] = value;
      return () => decodeTmFrame(b, { fecf: false });
    };
    expect(change(0, 0x6a)).toThrow(/version/);
    expect(change(4, 0x38)).toThrow(/packet order/);
    expect(change(4, 0x00)).toThrow(/segment length/);
    expect(change(4, 0x98)).toThrow(/secondary header/);
    expect(() => encodeTmFrame({ ...fields, firstHeaderPointer: 4 }, { fecf: true })).toThrow(/pointer/);
    for (const bad of [{ scid: 1024 }, { vcid: 8 }, { mcCount: 256 }, { ocf: count(3) }, { data: count(0) }, { secondaryHeader: count(64) }]) {
      expect(() => encodeTmFrame({ ...fields, ...bad }, { fecf: true })).toThrow(LinkFrameError);
    }
  });
  it('generates the idle data pattern of the book', () => {
    const oid = new OidSequence();
    const head = hex(oid.next(7)) + hex(new OidSequence(oid.snapshot()).next(13));
    // 132.0-B-3 annex D.
    expect(head).toBe('ffffffff6db6d861451f11f19716723cbe7e00b1');
  });
});

describe('TM sender and receiver', () => {
  it('carries packets of many sizes across frames and channels', () => {
    const r = random(5);
    const sender = new TmSender(base);
    const got: Uint8Array[][] = [[], [], []];
    const want: Uint8Array[][] = [[], [], []];
    const ocfs: number[] = [];
    const receiver = new TmReceiver({ scid: 0xa1, frameLength: 128, fecf: true, onOcf: (_, vc) => ocfs.push(vc) });
    const deliver = (frames: Uint8Array[]) => {
      for (const f of frames) {
        expect(f.length).toBe(128);
        const x = receiver.receive(f);
        if (!x.ok) throw new Error(x.reason);
        if (x.frame.vcid < 3) got[x.frame.vcid]!.push(...x.packets);
        else expect(x.packets).toEqual([]);
      }
    };
    let total = 0;
    for (let i = 0; i < 400; i++) {
      const vc = r.int(0, 2);
      const p = packet(r.int(0, 9) ? r.int(7, 120) : r.int(120, 700));
      want[vc]!.push(p);
      sender.push(vc, p);
      const frames = r.int(0, 2) ? sender.frames(vc) : sender.flush(vc);
      total += frames.length;
      deliver(frames);
      if (i % 11 === 0) {
        deliver([sender.idleFrame()]);
        total++;
      }
    }
    for (let vc = 0; vc < 3; vc++) deliver(sender.flush(vc));
    expect(got).toEqual(want);
    const state = receiver.snapshot();
    expect([state.lost, state.crcErrors, state.rejected]).toEqual([0, 0, 0]);
    expect(state.channels.map((c) => c.gaps + c.dropped)).toEqual([0, 0, 0, 0]);
    expect(state.channels[3]!.idle).toBe(state.channels[3]!.frames);
    expect(state.frames).toBeGreaterThanOrEqual(total);
    expect(ocfs.length).toBe(state.frames);
  });
  it('spills an idle packet into the next frame when under 7 octets are left', () => {
    const sender = new TmSender(base);
    const size = sender.dataFieldLength(0);
    for (let room = 1; room <= 7; room++) {
      const receiver = new TmReceiver({ scid: 0xa1, frameLength: 128, fecf: true });
      const first = packet(size - room);
      sender.drop();
      sender.push(0, first);
      const frames = sender.flush(0);
      expect(frames.length).toBe(1);
      expect(sender.pending(0)).toBe(0);
      expect(sender.flush(0)).toEqual([]);
      const next = packet(30);
      sender.push(0, next);
      const later = sender.flush(0);
      // The rest of a 7 octet idle packet comes before the next packet.
      expect(decodeTmFrame(later[0]!, base).firstHeaderPointer).toBe(room < 7 ? 7 - room : 0);
      const all = [...frames, ...later].flatMap((f) => {
        const x = receiver.receive(f);
        return x.ok ? x.packets : [];
      });
      expect(all).toEqual([first, next]);
    }
  });
  it('uses the first header pointer values', () => {
    const sender = new TmSender(base);
    const size = sender.dataFieldLength(0);
    sender.push(0, packet(3 * size));
    sender.push(0, packet(20));
    const pointers = sender.flush(0).map((f) => decodeTmFrame(f, base).firstHeaderPointer);
    expect(pointers).toEqual([0, 0x7ff, 0x7ff, 0]);
    expect(decodeTmFrame(sender.idleFrame(), base).firstHeaderPointer).toBe(0x7fe);
  });
  it('drops a partial packet after a lost frame and counts the gap', () => {
    const sender = new TmSender(base);
    const receiver = new TmReceiver({ scid: 0xa1, frameLength: 128, fecf: true });
    sender.push(0, packet(300));
    const small = packet(40);
    sender.push(0, small);
    const frames = sender.flush(0);
    const out = frames.filter((_, i) => i !== 1).flatMap((f) => {
      const x = receiver.receive(f);
      return x.ok ? x.packets : [];
    });
    expect(out).toEqual([small]);
    const s = receiver.snapshot();
    expect([s.lost, s.channels[0]!.gaps, s.channels[0]!.dropped]).toEqual([1, 1, 1]);
  });
  it('recovers when the sender drops a part-sent packet', () => {
    const sender = new TmSender(base);
    const receiver = new TmReceiver({ scid: 0xa1, frameLength: 128, fecf: true });
    sender.push(0, packet(300));
    const first = sender.frames(0);
    sender.drop(0);
    const next = packet(20);
    sender.push(0, next);
    const out = [...first, ...sender.flush(0)].flatMap((f) => {
      const x = receiver.receive(f);
      return x.ok ? x.packets : [];
    });
    expect(out).toEqual([next]);
    expect(receiver.snapshot().channels[0]!.dropped).toBe(1);
  });
  it('refuses bad CRC, another craft and a wrong length', () => {
    const receiver = new TmReceiver({ scid: 0xa2, frameLength: 128, fecf: true });
    const frame = new TmSender(base).idleFrame();
    expect(receiver.receive(frame)).toEqual({ ok: false, reason: 'scid' });
    expect(receiver.receive(frame.subarray(1))).toEqual({ ok: false, reason: 'truncated' });
    frame[50]! ^= 4;
    expect(receiver.receive(frame)).toEqual({ ok: false, reason: 'crc' });
    expect(receiver.snapshot()).toMatchObject({ frames: 0, crcErrors: 1, rejected: 2 });
  });
  it('applies the security hooks and discards a frame that fails', () => {
    const security = { 0: { headerLength: 14, trailerLength: 16 } };
    // A stand-in for SDLS: inverts the data field and marks the security fields.
    const flip = (frame: Uint8Array) => {
      const out = new Uint8Array(frame);
      for (let i = 20; i < out.length - 20; i++) out[i]! ^= 0xff;
      return out;
    };
    const protect = (frame: Uint8Array) => {
      const out = flip(frame);
      out.fill(0xee, 6, 20);
      return out;
    };
    const sender = new TmSender({ ...base, security, protect });
    expect(sender.dataFieldLength(0)).toBe(128 - 6 - 30 - 4 - 2);
    let fail = false;
    let ocfs = 0;
    const receiver = new TmReceiver({ scid: 0xa1, frameLength: 128, fecf: true, security, unprotect: (f) => (fail ? null : flip(f)), onOcf: () => ocfs++ });
    const p = packet(200);
    sender.push(0, p);
    const [a, b, c] = sender.flush(0);
    const one = receiver.receive(a!);
    fail = true;
    expect(receiver.receive(b!)).toEqual({ ok: false, reason: 'security', vcid: 0 });
    fail = false;
    const three = receiver.receive(c!);
    expect([one.ok && one.packets, three.ok && three.packets]).toEqual([[], []]);
    expect(receiver.snapshot().channels[0]).toMatchObject({ securityErrors: 1, dropped: 1, gaps: 0 });
    expect(ocfs).toBe(2);
    const whole = new TmReceiver({ scid: 0xa1, frameLength: 128, fecf: true, security, unprotect: flip });
    expect([a!, b!, c!].flatMap((f) => { const x = whole.receive(f); return x.ok ? x.packets : []; })).toEqual([p]);
    expect(() => new TmSender({ ...base, security: { 7: security[0] }, protect })).toThrow(/idle/);
    expect(() => new TmSender({ ...base, security })).toThrow(/protect/);
    expect(() => new TmReceiver({ scid: 1, frameLength: 128, fecf: true, security })).toThrow(/unprotect/);
  });
  it('carries a secondary header', () => {
    const sender = new TmSender({ ...base, secondaryHeaderLength: 3, secondaryHeader: () => unhex('c0ffee') });
    expect(decodeTmFrame(sender.idleFrame(), base).secondaryHeader).toEqual(unhex('c0ffee'));
  });
  it('restores counts from snapshots, modulo 256', () => {
    const a = new TmSender(base);
    for (let i = 0; i < 260; i++) a.idleFrame();
    const receiver = new TmReceiver({ scid: 0xa1, frameLength: 128, fecf: true });
    receiver.receive(a.idleFrame());
    const b = new TmSender(base, JSON.parse(JSON.stringify(a.snapshot())));
    const restored = new TmReceiver({ scid: 0xa1, frameLength: 128, fecf: true }, JSON.parse(JSON.stringify(receiver.snapshot())));
    const next = b.idleFrame();
    expect(next).toEqual(a.idleFrame());
    const x = restored.receive(next);
    expect(x.ok && [x.frame.mcCount, x.frame.vcCount, x.lost]).toEqual([5, 5, 0]);
    expect(restored.snapshot().frames).toBe(2);
  });
});
