import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TmSender, encodeClcw, encodeSpacePacket } from '@klgs/link-frames';
import { encodeFsr, exportSecretKeyFile, trainingKeyFileFor } from '@klgs/link-security';
import { NO_RESPONSE_MS } from '@klgs/mission/systems/timeline';
import type { LinkProcedure, LinkProcedureArgs } from '@klgs/mission/api';
import { LINK_FOLDER, LinkStore, linkFileName } from '../src/linkFile';
import { LinkSecurity, PROCEDURE_APID, skipNumbers } from '../src/linkSecurity';
import type { LinkSecuritySaved } from '../src/linkSecurity';
import { MAP, SpaceLink, TM_FRAME_LENGTH, encodeDownlink, isCadu } from '../src/spaceLink';
import type { LinkOutcome, SpaceLinkSaved } from '../src/spaceLink';
import { LinkCraft } from './linkCraft';

const SCID = 0x0a1;
const packet = (n: number, length = 8) => encodeSpacePacket({ type: 1, secondaryHeader: false, apid: 5, sequenceFlags: 3, sequenceCount: n, data: new Uint8Array(length).fill(n) });
const tm = (n: number) => encodeSpacePacket({ type: 0, secondaryHeader: false, apid: 1, sequenceFlags: 3, sequenceCount: n, data: new Uint8Array(20).fill(n) });
/** Repeatable numbers (mulberry32). */
function seeded(seed: number): () => number {
  let a = seed;
  return () => { a = (a + 0x6d2b79f5) | 0; let t = Math.imul(a ^ (a >>> 15), 1 | a); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 2 ** 32; };
}
interface Saved { link: SpaceLinkSaved; security: LinkSecuritySaved; keys: string }

class Bench {
  t = 1_000_000;
  /** How far the wall clock was set. */
  wall = 0;
  rate = { up: 0 as number | null, down: 0 as number | null };
  counted = { up: [0, 0], down: [0, 0] };
  delivered: Uint8Array[] = [];
  events: { kind: string; detail: any }[] = [];
  reports: string[] = [];
  outcomes: [number, LinkOutcome, string | null][] = [];
  onAir: Uint8Array[] = [];
  saved: Saved | undefined;
  /** What was saved when each CLTU went out. */
  savedAt: Saved[] = [];
  link!: SpaceLink;
  security!: LinkSecurity;
  resets: (string | null)[] = [];
  /** Whether the disk takes the numbers. */
  disk = true;
  private bytes = seeded(11);
  constructor(public craft = new LinkCraft(SCID), readonly resettable = true) { this.boot(); this.connect(); }
  /** Starts resynchronizations as the ground does, with what the craft does with the message. */
  repair: ((m: ReturnType<LinkSecurity['reset']>) => void) | null = null;
  /** A ground, new or after a restart. */
  boot(saved?: Saved, damaged = false) {
    const ready = () => !!this.link && !!this.security;
    const save = () => { if (ready() && this.disk) this.saved = structuredClone({ link: this.link.snapshot(), security: this.security.snapshot(), keys: this.security.keyText() }); return this.disk; };
    const security = new LinkSecurity({
      scid: SCID, now: () => this.t + this.wall, clock: () => this.t, random: (n) => Uint8Array.from({ length: n }, () => this.bytes() * 256), file: trainingKeyFileFor(SCID), save, damaged, resettable: this.resettable,
      resetEnded: (problem) => { this.resets.push(problem); if (!problem) this.link.restart('reset'); this.link.release(); },
      uplink: { refusal: () => this.link.refusal(MAP.security), send: (u) => this.link.sendSequenced(u) },
      report: (_kind, _level, text) => { this.reports.push(text); }, saved: saved && { state: saved.security, keys: saved.keys },
    });
    this.security = security;
    this.link = new SpaceLink({
      scid: SCID, now: () => this.t + this.wall, clock: () => this.t, random: seeded(5), protection: security, save, saved: saved?.link,
      channel: { symbolErrorRate: (d) => this.rate[d], count: (d, ok) => { this.counted[d][ok ? 0 : 1]++; } },
      deliver: (p) => { if ((((p[0] & 7) << 8) | p[1]) === PROCEDURE_APID) security.receive(p); else this.delivered.push(p); },
      event: (kind, detail) => { this.events.push({ kind, detail }); },
    });
    save();
  }
  /** A restart after a stop without a last save. */
  crash(older = false) {
    const { security, keys } = this.saved!;
    this.saved = { ...this.saved!, security: skipNumbers({ state: security, keys }, older)! };
    this.boot(this.saved);
  }
  connect() {
    this.link.connected((b) => { this.onAir.push(b); this.savedAt.push(this.saved!); this.craft.receive(b); });
    this.craft.send = (b) => this.link.receive(b);
  }
  command(id: number, data = packet(id)) {
    return this.link.sendSequenced({ data, mapId: MAP.commands, deadlineMs: this.t + NO_RESPONSE_MS, commandId: id, outcome: (o, r) => { this.outcomes.push([id, o, r]); } });
  }
  safe(id: number) {
    return this.link.sendExpedited({ data: packet(id), mapId: MAP.commands, deadlineMs: this.t + NO_RESPONSE_MS, commandId: id, outcome: (o, r) => { this.outcomes.push([id, o, r]); } });
  }
  /** The real SAFE command. */
  always(id: number) {
    return this.link.sendExpedited({ data: packet(id), mapId: MAP.commands, deadlineMs: this.t + NO_RESPONSE_MS, commandId: id, always: true, outcome: (o, r) => { this.outcomes.push([id, o, r]); } });
  }
  /** Seconds with an idle frame and some telemetry frames each. Every second one of those has the CLCW, the others the security report. */
  run(seconds = 1, telemetry = 2) {
    for (let i = 0; i < seconds * 4; i++) {
      this.t += 250;
      if (i % 4 === 0) this.craft.idle();
      if (i % 4 === 2 || (telemetry > 1 && i % 4 === 1)) this.craft.telemetry(0, tm(i & 0xff));
      this.link.tick(); this.security.tick();
      if (this.repair && this.security.needsRepair()) this.repair(this.security.reset('repair', true));
    }
  }
  start(name: LinkProcedure, args: LinkProcedureArgs = {}) { return this.security.start(name, args, 'operator at CYBER'); }
  last(id: number) { return this.outcomes.filter(([x]) => x === id).at(-1)?.[1]; }
  resync() { this.security.resetAnswer(this.craft.reset(this.security.reset('reset'))); }
  get up() { this.run(); return this; }
  procedure() { return this.security.view().procedures.at(-1)!; }
  ids(vc?: number) { return this.craft.commands.filter((c) => vc === undefined || c.vc === vc).map((c) => c.data.at(-1)); }
}

describe('sequence-controlled commands', () => {
  it('starts the service with the first CLCW, and confirms commands in order', () => {
    const b = new Bench();
    expect(b.command(1)).toMatch(/not active/);
    b.run();
    for (let n = 1; n <= 25; n++) expect(b.command(n)).toBeNull();
    expect(b.link.pending).toBe(25);
    b.run(5);
    expect(b.ids()).toEqual(Array.from({ length: 25 }, (_, i) => i + 1));
    expect(b.link.pending).toBe(0);
    expect(b.last(25)).toBe('confirmed');
    expect(b.link.view().fop.state).toBe(1);
  });
  it('goes on where the craft stands, also after another ground had it', () => {
    const craft = new LinkCraft(SCID), first = new Bench(craft).up;
    first.command(1); first.run();
    const second = new Bench(craft);
    second.boot({ ...first.saved!, link: { ...first.saved!.link, vs: 0 } }); second.connect(); second.run();
    expect(second.command(2)).toBeNull(); second.run();
    expect(craft.farm.vr).toBe(2);
    expect(second.last(2)).toBe('confirmed');
  });
  it('sends a long command in segments and confirms it once', () => {
    const b = new Bench().up;
    b.command(7, packet(7, 2500)); b.run(3);
    expect(b.craft.commands.map((c) => c.data)).toEqual([packet(7, 2500)]);
    expect(b.outcomes.map(([, o]) => o)).toEqual(['sent', 'confirmed']);
  });
  it('gets every command through a lossy channel once and in order', () => {
    const b = new Bench().up;
    b.rate = { up: 0.004, down: 0.0078 };
    for (let n = 1; n <= 12; n++) { expect(b.command(n)).toBeNull(); b.run(2); }
    b.rate = { up: 0, down: 0 }; b.run(12);
    expect(b.ids()).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    expect(b.counted.up[1] + b.counted.down[1]).toBeGreaterThan(0);
    expect(b.link.view().up.channels[0].frames).toBeGreaterThan(12);
  });
  it('gives up at the deadline, says that the outcome is unknown, and starts again when the craft is heard', () => {
    const b = new Bench().up;
    b.rate = { up: 0.5, down: 0.5 };
    b.command(1); b.run(25);
    expect(b.last(1)).toBe('unknown');
    expect(b.outcomes.at(-1)![2]).toMatch(/outcome unknown/);
    expect(b.link.pending).toBe(0);
    expect(b.command(2)).toMatch(/not active/);
    b.rate = { up: 0, down: 0 }; b.run(2);
    expect(b.command(3)).toBeNull(); b.run();
    expect(b.ids()).toEqual([3]);
  });
  it('gives up what waits when the connection is replaced', () => {
    const b = new Bench().up;
    b.rate.up = 0.5;
    b.command(1); b.link.disconnected('the connection closed');
    expect(b.last(1)).toBe('unknown');
    expect(b.command(2)).toMatch(/not connected/);
    expect(b.safe(3)).toMatch(/not connected/);
    b.rate.up = 0; b.connect(); b.run(2);
    expect(b.ids()).toEqual([]);
    b.command(4); b.run();
    expect(b.ids()).toEqual([4]);
  });
  it('refuses a command after its deadline', () => {
    const b = new Bench().up;
    expect(b.link.sendSequenced({ data: packet(1), mapId: 0, deadlineMs: b.t, commandId: 1, outcome: () => undefined })).toMatch(/after its time/);
  });
});

describe('lockout, SAFE and directives', () => {
  const lockedOut = () => {
    const b = new Bench().up;
    b.craft.farm.receive({ type: 'AD', ns: 100 }, true); b.run();
    return b;
  };
  it('shows a lockout, refuses commands, and still sends SAFE on virtual channel 1', () => {
    const b = lockedOut();
    expect(b.link.view().clcw!.lockout).toBe(true);
    expect(b.events.some((e) => e.kind === 'cop1_lockout' && e.detail.active)).toBe(true);
    expect(b.command(1)).toMatch(/not active/);
    expect(b.safe(2)).toBeNull();
    expect(b.ids(1)).toEqual([2]);
    expect(b.last(2)).toBe('sent');
    expect(b.link.directive('init-ad-set-vr', 0)).toMatch(/lockout/);
    expect(b.link.directive('init-ad-unlock')).toBeNull();
    b.run(2);
    expect(b.command(3)).toBeNull(); b.run();
    expect(b.last(3)).toBe('confirmed');
  });
  it('keeps the service off when an operator ends it, until the operator starts it', () => {
    const b = new Bench().up;
    expect(b.link.directive('terminate')).toBeNull(); b.run(5);
    expect(b.command(1)).toMatch(/not active/);
    expect(b.link.directive('init-ad-clcw')).toBeNull(); b.run();
    expect(b.command(1)).toBeNull();
  });
  it('waits for the operator when auto-start is off', () => {
    const b = new Bench();
    b.link.directive('auto-start', false); b.run(3);
    expect(b.link.view().fop.state).toBe(6);
    b.link.directive('auto-start', true); b.run(2);
    expect(b.link.view().fop.state).toBe(1);
  });
  it('refuses bad directive values', () => {
    const b = new Bench().up;
    expect(b.link.directive('set-window', 0)).toMatch(/its value/);
    expect(b.link.directive('set-window', 200)).toMatch(/at most/);
    expect(b.link.directive('auto-start', 1)).toBe('bad arguments');
    expect(b.link.directive('set-t1', 5000)).toBeNull();
    expect(b.link.view().fop.t1Ms).toBe(5000);
  });
});

describe('after a restart of the server', () => {
  it('saves the number of each frame before the frame goes out', () => {
    const b = new Bench().up;
    b.onAir = []; b.savedAt = [];
    b.command(1); b.safe(2);
    const next = (s: Saved, spi: number) => Number(s.security.sas.sas.find((x) => x.spi === spi)!.next);
    expect(b.savedAt).toHaveLength(2);
    // The craft has the number of the frame it accepted, and the save is past it.
    expect(next(b.savedAt[0], 1)).toBe(Number(b.craft.sas.counter(1)) + 1);
    expect(next(b.savedAt[1], 4)).toBe(Number(b.craft.sas.counter(4)) + 1);
  });
  it('goes on with the saved numbers and names the commands without a confirmation', () => {
    const b = new Bench().up;
    b.command(1); b.run(); b.safe(2);
    b.rate.up = 0.5; b.command(3);
    const { saved } = b;
    expect(saved!.link.open).toEqual([3]);
    b.rate.up = 0; b.boot(saved); b.connect(); b.run(2);
    expect(b.command(4)).toBeNull(); b.safe(5); b.run();
    expect(b.ids()).toEqual([1, 2, 4, 5]);
  });
  it('does not take an old telemetry frame again', () => {
    const b = new Bench().up, old: Uint8Array[] = [];
    b.link.onCadu((c) => { old.push(c); }); b.run(2);
    b.link.snapshot(); const { security } = b, saved = { link: b.link.snapshot(), security: security.snapshot(), keys: security.keyText() };
    b.boot(saved); b.connect(); b.delivered = [];
    for (const c of old) b.link.receive(c);
    expect(b.delivered).toEqual([]);
  });
  it('asks for a resynchronization when keys and numbers do not fit, sends SAFE only, and works after the reset', () => {
    const b = new Bench().up;
    b.command(1); b.safe(2); b.run();
    b.boot({ ...b.saved!, keys: 'not a key file' }); b.connect(); b.run();
    expect(b.reports.at(-1)).toMatch(/resynchronized/);
    expect(b.security.view().problem).toMatch(/resynchronized/);
    expect(b.command(3)).toMatch(/resynchronized/);
    expect(b.safe(4)).toMatch(/resynchronized/);
    expect(b.always(6)).toBeNull();
    expect(b.reports.filter((r) => /rejected a telemetry/.test(r))).toEqual([]);
    b.resync(); b.run(2);
    expect(b.security.view().problem).toBeUndefined();
    expect(b.command(5)).toBeNull(); b.run();
    expect(b.last(5)).toBe('confirmed');
  });
});

describe('resynchronization', () => {
  it('repairs a link with a craft that is far ahead, also at the end of the numbers', () => {
    const b = new Bench().up;
    b.craft.sas.setCounter(4, 0xffff_ffffn);
    expect(b.safe(1)).toBeNull(); expect(b.ids()).toEqual([]);
    b.resync(); b.run(2);
    expect(b.resets).toEqual([null]);
    expect(b.safe(2)).toBeNull(); expect(b.command(3)).toBeNull(); b.run();
    expect(b.ids()).toEqual([2, 3]);
  });
  it('takes higher numbers from the answer, and takes one answer only', () => {
    const b = new Bench().up, answer = b.craft.reset(b.security.reset('reset'));
    expect(Object.keys(answer.tcNumbersFrom)).toEqual(['1', '2', '4', '11', '12', '14']);
    for (const spi of [4, 14]) b.craft.sas.setCounter(spi, 899n);
    expect(b.security.resetAnswer({ ...answer, tcNumbersFrom: { ...answer.tcNumbersFrom, 4: 900, 14: 900 } })).toBe(true);
    expect(b.security.resetAnswer(answer)).toBe(false);
    b.run(); b.safe(1);
    expect(b.ids()).toEqual([1]);
    expect(b.craft.sas.counter(4)).toBe(900n);
  });
  it.each([
    ['a refusal', { ok: false, reason: 'no reset now ' + 'ab'.repeat(32) }, /refused: no reset now \.\.\.$/],
    ['an answer without ok', { tcNumbersFrom: { 1: 1, 2: 1, 4: 1, 11: 1, 12: 1, 14: 1 } }, /refused/],
    ['an answer without a standby association', { ok: true, tcNumbersFrom: { 1: 1, 2: 1, 4: 1, 11: 1, 12: 1 } }, /no usable numbers/],
    ['an answer at the end of the range', { ok: true, tcNumbersFrom: { 1: 1, 2: 1, 4: 0xffff_ffff, 11: 1, 12: 1, 14: 1 } }, /no usable numbers/],
    ['no answer', null, /did not answer/],
  ])('goes on with the old keys after %s', (_name, answer, why) => {
    const b = new Bench().up, before = b.security.keyText();
    b.security.reset('reset');
    expect(b.command(1)).toMatch(/being replaced/);
    expect(b.safe(9)).toMatch(/being replaced/);
    expect(b.always(2)).toBeNull(); expect(b.ids()).toEqual([]);
    if (answer) b.security.resetAnswer(answer); else b.run(6);
    expect(b.resets).toHaveLength(1); expect(b.resets[0]).toMatch(why);
    expect(b.security.keyText()).toBe(before);
    expect(b.command(3)).toBeNull(); b.run();
    expect(b.ids()).toEqual([2, 3]);
  });
});

describe('a disk that takes nothing', () => {
  it('stops all but SAFE until the numbers can be stored again', () => {
    const b = new Bench().up;
    b.disk = false;
    expect(b.command(1)).toBeNull(); expect(b.last(1)).toBe('not-sent');
    expect(b.command(2)).toMatch(/can not store/);
    expect(b.link.expeditedRefusal()).toMatch(/can not store/);
    expect(b.start('ping')).toMatch(/can not store/);
    const always = { mapId: MAP.commands, deadlineMs: b.t + NO_RESPONSE_MS, outcome: () => undefined, always: true };
    expect(b.link.sendExpedited({ ...always, data: packet(3), commandId: 3 })).toBeNull();
    expect(b.link.sendExpedited({ ...always, data: packet(4), commandId: 4 })).toBeNull();
    b.run(); expect(b.ids()).toEqual([3, 4]);
    // A restart with the state from before: the numbers of the two are not used again.
    b.disk = true; b.crash(); b.connect(); b.run();
    expect(b.safe(5)).toBeNull(); expect(b.command(6)).toBeNull(); b.run();
    expect(b.ids()).toEqual([3, 4, 5, 6]);
  });
  it('stays in the window of the craft however often the server restarts', () => {
    const b = new Bench().up;
    for (let i = 0; i < 150; i++) { b.crash(); b.connect(); b.run(); }
    expect(b.safe(1)).toBeNull(); expect(b.ids()).toEqual([1]);
    expect(b.craft.sas.counter(4)).toBeLessThan(1000n);
    // The count starts again with each frame.
    for (let i = 0; i < 100; i++) b.crash();
    b.connect(); b.run(); expect(b.safe(2)).toBeNull(); expect(b.command(3)).toBeNull(); b.run(); expect(b.ids()).toEqual([1, 2, 3]);
  });
});

describe('numbers left out at a start', () => {
  const crashes = (b: Bench) => { for (let i = 0; i < 150; i++) b.crash(); b.connect(); b.run(); };
  it('count until the craft has a frame, so a lost frame does not lead out of its window', () => {
    const b = new Bench().up; crashes(b);
    b.rate.up = 0.5; expect(b.safe(1)).toBeNull(); b.run(3); b.rate.up = 0;
    crashes(b); expect(b.safe(2)).toBeNull(); expect(b.ids()).toEqual([2]);
  });
  it('count anew after a frame that the craft reports', () => {
    const b = new Bench().up; crashes(b); const skipped = () => new Map(b.security.snapshot().skipped).get(4);
    b.run(3); expect(skipped()).toBe(900); b.safe(1); expect(skipped()).toBe(900); b.run(3); expect(skipped()).toBeUndefined();
  });
});

describe('restart of either side', () => {
  const cases = (['ground', 'craft', 'both'] as const).flatMap((who) => [[who, 'kept', 'kept'], [who, 'empty', 'kept'], [who, 'kept', 'empty'], [who, 'empty', 'empty']] as const)
    .filter(([who, ground, craft]) => (who !== 'craft' || ground === 'kept') && (who !== 'ground' || craft === 'kept'));
  it.each(cases)('%s restarts, ground file %s, craft file %s: SAFE works and no old command runs', (who, groundFile, craftFile) => {
    const b = new Bench().up;
    // Both sides have keys that the key file does not have.
    for (const spi of [4, 17]) { b.start('change-key', { spi }); b.run(40); expect(b.procedure().state).toBe('done'); }
    b.command(1); b.safe(2); b.run();
    b.rate.up = 0.5; b.command(3); b.safe(4); b.run(3);
    const waited = b.onAir.slice(-6), { saved } = b;
    b.rate.up = 0;
    const kept = b.craft.save();
    b.link.disconnected('restart');
    if (who !== 'ground') b.craft = new LinkCraft(SCID, craftFile === 'kept' ? kept : undefined);
    if (who !== 'craft') b.boot(groundFile === 'kept' ? saved : undefined);
    b.connect(); b.run(3);
    expect(b.ids().filter((n) => n! > 2)).toEqual([]);
    if (groundFile === 'empty' || craftFile === 'empty') {
      b.resync(); b.run(3);
    }
    expect(b.safe(10)).toBeNull();
    expect(b.craft.commands.at(-1)).toEqual({ vc: 1, data: packet(10) });
    expect(b.command(11)).toBeNull(); b.run();
    expect(b.last(11)).toBe('confirmed');
    b.delivered = []; b.craft.telemetry(0, tm(3)); expect(b.delivered).toHaveLength(1);
    // The frames of before, heard again from another transmitter.
    const ran = b.craft.commands.length;
    if (craftFile === 'kept') { for (const c of waited) b.link.airForeign(c, 0); expect(b.craft.commands).toHaveLength(ran); }
  });
  it('a server that stopped before the last save finished goes on with the save before it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'klgs-link-'));
    try {
      const b = new Bench().up;
      const folder = join(dir, LINK_FOLDER), store = new LinkStore(dir);
      const write = () => { const saved = { scid: SCID, ...b.saved! }; store.save('sim', saved, JSON.stringify(saved)); };
      const LINK_FILE = linkFileName('sim', SCID);
      write();
      expect(readdirSync(folder)).toEqual([LINK_FILE]);
      const before = readFileSync(join(folder, LINK_FILE), 'utf8');
      b.start('change-key', { spi: 4 }); b.run(40); b.safe(1);
      // Keys and numbers are one file: the state after a stop is all old or all new.
      write();
      const after = readFileSync(join(folder, LINK_FILE), 'utf8');
      expect(readFileSync(join(folder, `${LINK_FILE}.bak`), 'utf8')).toBe(before);
      writeFileSync(join(folder, `${LINK_FILE}.tmp`), after.slice(0, 700));
      for (const text of [before, after]) {
        writeFileSync(join(folder, LINK_FILE), text);
        const read = new LinkStore(dir).find('sim', SCID)![0].saved;
        expect(existsSync(join(folder, `${LINK_FILE}.tmp`))).toBe(false);
        b.boot(read); b.connect();
        expect(b.security.view().problem).toBeUndefined();
      }
      expect(b.safe(2)).toBeNull();
      expect(b.ids(1)).toEqual([1, 2]);
    } finally { rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }); }
  });
});

describe('key procedures', () => {
  it.each([[1, 'command'], [2, 'procedure'], [4, 'SAFE'], [17, 'telemetry'], [18, 'playback']])('changes the key of association %i (%s) without a gap, twice', (spi) => {
    const b = new Bench().up;
    for (const [now, before] of [[spi + 10, spi], [spi, spi + 10]]) {
      expect(b.start('change-key', { spi })).toBeNull();
      b.run(40);
      expect(b.procedure()).toMatchObject({ name: 'change-key', state: 'done' });
      const list = b.security.view().associations;
      expect(list.find((a) => a.spi === now)).toMatchObject({ state: 'operational', craftStarted: true, inUse: true });
      expect(list.find((a) => a.spi === before)).toMatchObject({ state: 'unkeyed', craftStarted: false, standbyFor: now });
    }
    b.command(50); b.safe(51); b.run();
    b.delivered = []; b.craft.telemetry(1, tm(9));
    expect(b.ids()).toEqual([50, 51]);
    expect(b.delivered).toHaveLength(1);
    expect(b.link.view().down.channels.every((c) => c.securityErrors === 0)).toBe(true);
  });
  it('stops at the first failure and can start again', () => {
    const b = new Bench().up;
    b.craft.mute = true;
    b.start('change-key', { spi: 1 }); b.run(25);
    expect(b.procedure()).toMatchObject({ state: 'failed' });
    expect(b.procedure().detail).toMatch(/step \d+ of \d+/);
    b.command(1); b.run(); expect(b.last(1)).toBe('confirmed');
    b.craft.mute = false; b.run(3);
    expect(b.start('change-key', { spi: 1 })).toBeNull(); b.run(40);
    expect(b.procedure()).toMatchObject({ state: 'done' });
  });
  it('refuses whatever would leave SAFE, the procedures or their answers without an association', () => {
    const b = new Bench().up;
    for (const [name, args] of [
      ['stop-sa', { spi: 4 }], ['deactivate-keys', { keyIds: [130] }], ['deactivate-keys', { keyIds: [129] }], ['stop-sa', { spi: 2 }], ['stop-sa', { spi: 17 }],
    ] as [LinkProcedure, LinkProcedureArgs][]) expect(b.start(name, args), name).toMatch(/no other association/);
    for (const name of ['set-arsn', 'set-arsn-window'] as const) for (const spi of [4, 14]) expect(b.start(name, { spi, counter: 9, window: 9 })).toMatch(/refuses this/);
    for (const name of ['destroy-keys', 'key-inventory'] as const) expect(b.start(name, { keyIds: [131] })).toMatch(/does not support/);
    expect(b.start('use-sa', { spi: 14 })).toMatch(/not operational/);
    expect(b.start('use-sa', { spi: 27 })).toMatch(/spacecraft chooses/);
    expect(b.safe(1)).toBeNull();
    expect(b.security.view().procedures).toEqual([]);
  });
  it('runs the procedures that ask the craft something', () => {
    const b = new Bench().up;
    for (const [name, args] of [['ping', {}], ['self-test', {}], ['log-status', {}], ['dump-log', {}], ['erase-log', {}], ['verify-keys', { keyIds: [128, 131] }], ['sa-status', { spi: 1 }], ['read-arsn', { spi: 4 }], ['reset-alarm', {}]] as [LinkProcedure, LinkProcedureArgs][]) {
      expect(b.start(name, args), name).toBeNull(); b.run(2);
      expect(b.procedure(), name).toMatchObject({ name, state: 'done' });
    }
  });
  it('reports frames of others that the craft rejects', () => {
    const b = new Bench().up;
    b.safe(1); b.run(3);
    const replay = b.onAir.at(-1)!;
    b.link.airForeign(replay, 0); b.run(3);
    expect(b.craft.log.at(-1)).toBe('bad-sequence');
    expect(b.reports.some((r) => /spacecraft rejected/.test(r))).toBe(true);
    expect(b.link.view().up.cltus).toBe(1);
  });
  it('shows no key anywhere', () => {
    const b = new Bench().up;
    b.start('change-key', { spi: 1 }); b.run(40); b.start('change-key', { spi: 17 }); b.run(40);
    const reset = b.security.reset('reset'); b.security.resetAnswer(b.craft.reset(reset)); b.run(3);
    const shown = JSON.stringify([b.security.view(), b.link.view(), b.link.frames(), b.events, b.reports, b.outcomes, b.link.snapshot()]).toLowerCase();
    const secrets = [...new Set([b.security.keyText(), JSON.stringify(reset.keys), exportSecretKeyFile(b.craft.sas.keys)].flatMap((t) => t.match(/[0-9a-f]{64}/gi) ?? []))];
    expect(secrets.length).toBeGreaterThan(5);
    for (const hex of secrets) {
      expect(shown).not.toContain(hex.toLowerCase());
      expect(shown).not.toContain(Buffer.from(hex, 'hex').toString('base64').toLowerCase().replace(/=+$/, ''));
    }
  });
});

describe('downlink frames without protection', () => {
  const forger = (scid = SCID) => new TmSender({
    scid, frameLength: TM_FRAME_LENGTH, fecf: true, idleVc: 7,
    ocf: () => encodeClcw({ statusField: 0, copInEffect: 1, vcid: 0, noRf: false, noBitLock: false, lockout: true, wait: false, retransmit: false, farmB: 0, reportValue: 99 }),
  });
  it.each([0, 1, 2, 3, 4, 5, 6, 7])('gives no packet and no CLCW to the ground on virtual channel %i', (vc) => {
    const b = new Bench().up, f = forger(), before = b.delivered.length, clcw = b.link.view().clcw!.reportValue;
    f.push(vc, tm(77)); for (const frame of f.flush(vc)) b.link.receive(encodeDownlink(frame));
    expect(b.delivered).toHaveLength(before);
    expect(b.link.view().clcw).toMatchObject({ lockout: false, reportValue: clcw });
    expect(b.events.filter((e) => e.kind === 'cop1_lockout')).toEqual([]);
    expect(b.reports).toEqual([expect.stringContaining(`virtual channel ${vc}`)]);
    expect(b.link.view().down.channels.find((c) => c.vc === vc)!.securityErrors).toBe(1);
    expect(b.link.frames()[0].result).toBe('security');
    for (let i = 0; i < 50; i++) { f.push(vc, tm(i)); for (const frame of f.flush(vc)) b.link.receive(encodeDownlink(frame)); }
    expect(b.reports).toHaveLength(1);
    expect(b.link.view().down.channels.find((c) => c.vc === vc)!.securityErrors).toBe(51);
  });
  it('takes no CLCW from an idle frame, counts it, and writes nothing in the log', () => {
    const b = new Bench().up, frames = b.link.view().down.frames;
    b.link.receive(encodeDownlink(forger().idleFrame()));
    expect(b.link.view()).toMatchObject({ clcw: { lockout: false }, down: { frames: frames + 1 } });
    expect(b.link.frames()[0]).toMatchObject({ vc: 7, type: 'idle', result: 'ok' });
    b.run(30); expect(b.reports).toEqual([]);
  });
  const liar = (n: number) => new TmSender({
    scid: SCID, frameLength: TM_FRAME_LENGTH, fecf: true, idleVc: 7,
    ocf: () => encodeFsr({ alarm: true, badSequence: false, badMac: n % 2 === 0, badSa: n % 2 === 1, lastSpi: 1 + (n % 5), lastSequence: n & 0xff }),
  });
  it('takes no security report from an idle frame while the keys fit, and still shows a real one', () => {
    const b = new Bench().up; b.safe(1); b.run(3);
    const { fsr } = b.security.view();
    for (let i = 0; i < 300; i++) { b.link.receive(encodeDownlink(liar(i).idleFrame())); b.run(); }
    expect(b.reports).toEqual([]); expect(b.security.view().fsr).toMatchObject({ lastSpi: fsr!.lastSpi, sequence: fsr!.sequence, alarm: false });
    b.link.airForeign(b.onAir.at(-1)!, 0); b.run(3);
    expect(b.reports).toEqual(['The spacecraft rejected a command frame: a sequence number that is old or too far ahead']);
  });
  it('says when the craft accepts a command frame of somebody else who has the key', () => {
    const craft = new LinkCraft(SCID), b = new Bench(craft).up;
    b.command(1); b.safe(2); b.run(3);
    const accepted = () => b.reports.filter((t) => /accepted a command frame that this ground did not send/.test(t));
    const other = new Bench(craft); other.boot(b.saved!); other.connect(); other.run(2);
    expect(other.safe(9)).toBeNull(); other.run(2); expect(b.ids()).toContain(9);
    expect(accepted()).toEqual([]);
    b.connect(); b.run(3);
    expect(accepted()).toHaveLength(1);
    // the frames of this ground catch up, and are no strangers
    const quiet = new Bench().up;
    for (let n = 1; n <= 300; n++) { quiet.command(n & 0xff); quiet.run(1); }
    quiet.crash(); quiet.connect(); quiet.run(3); quiet.command(5); quiet.run(3); quiet.start('change-key', { spi: 1 }); quiet.run(40); quiet.command(6); quiet.run(3);
    expect(quiet.reports.filter((t) => /did not send/.test(t))).toEqual([]);
  });
  const strangers = (b: Bench) => b.reports.filter((t) => /did not send/.test(t));
  /** As the server does at each hello. */
  const hello = (b: Bench) => { b.connect(); b.security.connected(); };
  it('takes no frame of its own for a stranger after restarts, losses and repeats', () => {
    const b = new Bench().up; b.command(1); b.run(3);
    for (let n = 0; n < 7; n++) { b.crash(); hello(b); b.run(2); b.safe(n); b.run(3); }
    for (let n = 0; n < 2; n++) { b.crash(true); hello(b); b.run(3); b.safe(n); b.run(3); }
    b.rate.up = 0.5; for (let n = 0; n < 100; n++) b.safe(n); b.rate.up = 0; b.run(1);
    b.crash(); hello(b); b.run(3); b.safe(1); b.run(3);
    // the same without a restart, then a repeat after a loss
    b.rate.up = 0.5; for (let n = 0; n < 200; n++) b.safe(n); b.rate.up = 0; b.safe(2); b.run(3);
    b.rate.up = 0.5; b.command(3); b.run(1); b.rate.up = 0; b.run(12); b.command(4); b.run(3);
    b.start('change-key', { spi: 1 }); b.run(40); b.command(5); b.safe(6); b.run(3);
    expect(b.ids()).toContain(6); expect(strangers(b)).toEqual([]);
  });
  it('takes a craft that is far ahead of a fresh ground, and a craft that restarts, for a baseline', () => {
    const craft = new LinkCraft(SCID), before = new Bench(craft).up;
    for (let n = 1; n <= 10; n++) { before.safe(n); before.run(1); }
    const b = new Bench(craft); b.security.connected(); b.run(3);
    expect(b.security.view().fsr!.sequence).toBeGreaterThan(5); expect(strangers(b)).toEqual([]);
    // the restarted craft reports association 0 until the next frame, and that frame is judged
    b.craft = new LinkCraft(SCID, craft.save()); hello(b); b.run(3);
    expect(b.security.view().fsr).toMatchObject({ lastSpi: 0, sequence: 0 });
    expect(strangers(b)).toEqual([]);
  });
  /** A frame of somebody with the keys, so far ahead of the last number that the craft accepted. */
  const intrude = (b: Bench, ahead: number) => {
    const other = new Bench(new LinkCraft(SCID)); other.boot(b.saved!); other.craft = b.craft;
    other.link.connected((x) => other.onAir.push(x));
    const own = (b.security as any).sas, spi = own.sendingSa({ link: 'tc', scid: SCID, vcid: 1, mapId: 0 });
    (other.security as any).sas.setCounter(spi, own.counter(spi) + BigInt(ahead) - 1n);
    other.always(99); b.craft.receive(other.onAir.at(-1)!);
  };
  it.each([1, 127, 128, 200])('shows a foreign frame %i ahead once, and not the own frames after it', (ahead) => {
    const b = new Bench().up; b.security.connected(); b.safe(1); b.run(3);
    intrude(b, ahead); expect(b.ids()).toContain(99); b.run(20);
    expect(strangers(b)).toHaveLength(1);
    // the craft takes no number at or below that one, so own frames are refused until the ground is past it
    for (let n = 0; n < ahead + 3; n++) b.safe(n % 90); b.run(15);
    expect(b.ids().filter((n) => n !== 99).length).toBeGreaterThan(1); expect(strangers(b)).toHaveLength(1);
  });
  const says = (b: Bench, spi: number, number: number) => (b.security as any).report(encodeFsr({ alarm: false, badSequence: false, badMac: false, badSa: false, lastSpi: spi, lastSequence: number }), false);
  it('does not take an old number in the baseline for a new one on its way', () => {
    const b = new Bench().up, spi = 4; b.security.connected();
    (b.security as any).sent.set(spi, [0, 1]); // numbers 256 and 257, not reported yet
    for (const number of [1, 0, 1]) says(b, spi, number);
    expect(strangers(b)).toEqual([]);
    says(b, spi, 2); expect(strangers(b)).toHaveLength(1);
  });
  it('knows its own frames after 300 numbers without a report', () => {
    const b = new Bench().up, spi = 4; b.security.connected(); says(b, spi, 200);
    for (let n = 0; n < 300; n++) (b.security as any).noteSent(new Uint8Array([0, spi, 0, 0, n >> 8, n & 0xff]));
    says(b, spi, 10); says(b, spi, 50);
    expect(strangers(b)).toEqual([]);
  });
  it('takes a report about an association that it does not have', () => {
    const b = new Bench().up; b.security.connected(); b.safe(1); b.run(3);
    const ocf = encodeFsr({ alarm: false, badSequence: false, badMac: false, badSa: false, lastSpi: 999, lastSequence: 4 });
    expect(() => (b.security as any).report(ocf, false)).not.toThrow();
    expect(strangers(b)).toHaveLength(1);
  });
  it('shows one unverified text for such reports when no frame passes with the keys', () => {
    const b = new Bench(new LinkCraft(SCID), false); b.resync();
    b.craft = new LinkCraft(SCID); b.connect(); b.security.connected(); b.run(3);
    for (let i = 0; i < 100; i++) { b.link.receive(encodeDownlink(liar(i).idleFrame())); b.run(); }
    expect(b.reports.filter((t) => /spacecraft/.test(t) && /reject/.test(t))).toEqual([expect.stringMatching(/^Not verified: /)]);
    expect(b.security.view().fsr).toBeNull();
  });
  it('leaves COP-1 enough reports with one telemetry frame a second', () => {
    const b = new Bench().up;
    for (let n = 1; n <= 20; n++) { expect(b.command(n)).toBeNull(); b.run(3, 1); expect(b.last(n)).toBe('confirmed'); }
    expect(b.link.frames().filter((f) => f.flags.includes('repeated'))).toEqual([]);
  });
});

describe('a wall clock that is set back', () => {
  it('ends a reset after its time, and SAFE goes out', () => {
    const b = new Bench().up;
    b.security.reset('test'); expect(b.always(1)).toBeNull(); b.wall = -3_600_000;
    b.run(5); expect(b.ids(1)).toEqual([1]);
  });
  it('lets no command go out or be repeated after its deadline', () => {
    const b = new Bench().up; b.rate.up = 0.5;
    b.link.directive('set-limit', 255); b.command(1); b.wall = -3_600_000; b.run(21); b.rate.up = 0; b.run(30);
    expect(b.ids()).toEqual([]); expect(b.last(1)).toBe('unknown');
  });
});

describe('simulation hooks and records', () => {
  it('goes on when a listener throws, and tells it once per listener', () => {
    const b = new Bench().up, heard: number[] = [], bad = () => { throw new Error('no space left'); };
    b.link.onCltu(bad); b.link.onCltu((c) => { heard.push(c.length); });
    expect(b.always(1)).toBeNull(); expect(b.always(2)).toBeNull(); b.command(3); b.run(3);
    expect(b.ids()).toEqual([1, 2, 3]); expect(heard).toHaveLength(3);
    const told = () => b.events.filter((e) => e.kind === 'link_listener_failed');
    expect(told()).toEqual([{ kind: 'link_listener_failed', detail: { text: 'no space left' } }]);
    b.link.onCltu(() => { throw new Error('another'); }); b.always(4); b.always(5); expect(told()).toHaveLength(2);
  });
  it('lets a listener hear CLTUs and a filter change or drop CADUs', () => {
    const b = new Bench().up, heard: Uint8Array[] = [];
    const end = b.link.onCltu((c) => { heard.push(c); });
    b.safe(1); end(); b.safe(2);
    expect(heard).toEqual([b.onAir.at(-2)]);
    const stop = b.link.onCadu((c) => { expect(isCadu(c)).toBe(true); return null; });
    const before = b.link.view().down.frames; b.run(2);
    expect(b.link.view().down.frames).toBe(before);
    stop(); b.run();
    expect(b.link.view().down.frames).toBeGreaterThan(before);
  });
  it('keeps 200 frames each way and shows 30, newest first, without content', () => {
    const b = new Bench().up;
    b.safe(1); b.run(250);
    expect(b.link.frames().filter((f) => f.direction === 'down')).toHaveLength(200);
    expect(b.link.frames().filter((f) => f.direction === 'up').length).toBeGreaterThan(0);
    const { recent } = b.link.view();
    expect(recent).toHaveLength(30);
    expect(recent[0].atMs).toBeGreaterThanOrEqual(recent[29].atMs);
    expect(Object.keys(recent[0]).sort()).toEqual(['atMs', 'count', 'direction', 'flags', 'length', 'result', 'type', 'vc']);
  });
});

describe('SAFE before everything else', () => {
  it('is not undone by a repetition of an older command that got lost', () => {
    const b = new Bench().up;
    b.rate.up = 0.5; expect(b.command(1)).toBeNull(); b.run();
    b.rate.up = 0; expect(b.always(2)).toBeNull();
    b.run(10);
    expect(b.ids()).toEqual([2]);
    expect(b.outcomes.filter(([id]) => id === 1).at(-1)).toEqual([1, 'unknown', expect.stringMatching(/SAFE went out/)]);
    // The service comes back by itself.
    expect(b.link.view().fop.state).toBe(1);
    expect(b.command(3)).toBeNull(); b.run(); expect(b.last(3)).toBe('confirmed');
  });
  it('leaves the service off when an operator stopped the automatic start, and other expedited commands purge nothing', () => {
    const b = new Bench().up;
    b.rate.up = 0.5; b.command(1); b.rate.up = 0; expect(b.safe(2)).toBeNull(); b.run(6);
    expect(b.ids()).toEqual([2, 1]); expect(b.last(1)).toBe('confirmed');
    b.link.directive('auto-start', false);
    b.rate.up = 0.5; b.command(3); b.rate.up = 0; b.always(4); b.run(10);
    expect(b.ids()).toEqual([2, 1, 4]); expect(b.link.view().fop.state).toBe(6);
  });
  it('waits for the end of a resynchronization and goes out with the new keys', () => {
    const b = new Bench().up, answer = b.craft.reset(b.security.reset('reset')), before = b.onAir.length;
    expect(b.always(1)).toBeNull(); expect(b.onAir).toHaveLength(before);
    b.security.resetAnswer(answer);
    expect(b.ids()).toEqual([1]); expect(b.last(1)).toBe('sent');
  });
  it.each([true, false])('reaches a craft that did not answer the resynchronization, new keys on board %s', (took) => {
    const b = new Bench().up, message = b.security.reset('reset');
    if (took) b.craft.reset(message);
    b.always(1); b.run(4); expect(b.ids()).toEqual([]);
    b.run(2); expect(b.ids()).toEqual([1]);
  });
  it('is not sent when the connection ends first', () => {
    const b = new Bench().up; b.security.reset('reset'); b.always(1);
    b.link.disconnected('gone'); expect(b.last(1)).toBe('not-sent');
  });
  it('is tried with the first keys when a craft that takes no reset lost the file of the ground', () => {
    const b = new Bench(new LinkCraft(SCID), false); b.boot(undefined, true); b.connect(); b.run(2);
    expect(b.command(1)).toMatch(/link_plain/); expect(b.safe(2)).toMatch(/link_plain/); expect(b.start('ping')).toMatch(/link_plain/);
    expect(b.always(3)).toBeNull(); expect(b.ids()).toEqual([3]);
    expect(b.security.needsRepair()).toBe(false);
  });
});

describe('a mismatch of keys', () => {
  it('is repaired by itself when the craft took the new keys and the answer got lost', () => {
    const b = new Bench().up; let tries = 0;
    b.repair = (m) => { tries++; b.security.resetAnswer(b.craft.reset(m)); };
    b.craft.reset(b.security.reset('reset'));
    b.run(40);
    expect(b.resets[0]).toMatch(/did not answer/); expect(b.resets.at(-1)).toBeNull(); expect(tries).toBe(1);
    expect(b.command(1)).toBeNull(); b.run(); expect(b.last(1)).toBe('confirmed');
  });
  it('is shown again after a failed reset, and the ground stops trying after three', () => {
    const b = new Bench().up; let tries = 0;
    b.repair = () => { tries++; };
    b.craft.reset(b.security.reset('reset'));
    b.run(120);
    expect(tries).toBe(3);
    expect(b.security.view().problem).toMatch(/do not pass with the keys/);
    expect(b.reports.filter((r) => /do not pass with the keys/.test(r))).toHaveLength(1);
  });
  it('names the plain packets for a craft that takes no reset', () => {
    const craft = new LinkCraft(SCID), b = new Bench(craft, false).up;
    const other = new Bench(craft); other.resync(); b.connect(); b.security.connected(); b.run(40);
    expect(b.security.view().problem).toMatch(/link_plain/);
  });
});

describe('the start of COP-1', () => {
  it('waits for a report about the last frame, so no command is confirmed by the frame of another', () => {
    const b = new Bench().up;
    b.command(1); // The craft has it, and no report came yet.
    expect(b.link.directive('terminate', undefined)).toBeNull();
    for (const d of ['init-ad', 'init-ad-clcw', 'init-ad-unlock'] as const) expect(b.link.directive(d, undefined)).toMatch(/did not report yet/);
    b.run(2);
    expect(b.link.directive('init-ad-clcw', undefined)).toBeNull(); b.run(2);
    expect(b.command(2)).toBeNull(); b.run();
    expect(b.ids()).toEqual([1, 2]); expect(b.last(2)).toBe('confirmed');
  });
  it('goes on some seconds after a frame that got lost', () => {
    const b = new Bench().up;
    b.rate.up = 0.5; b.command(1); b.link.directive('terminate', undefined); b.rate.up = 0;
    b.run(1); expect(b.link.directive('init-ad', undefined)).toMatch(/did not report yet/);
    b.run(4); expect(b.link.directive('init-ad', undefined)).toBeNull();
    b.command(2); b.run(); expect(b.ids()).toEqual([2]); expect(b.last(2)).toBe('confirmed');
  });
});

describe('a craft that connects again and asks for a repetition', () => {
  /** The craft missed one frame and got the next one, so its report has the retransmit flag. */
  const asking = () => {
    const b = new Bench().up; b.command(1); b.run(2);
    b.rate.up = 0.5; b.command(2); b.rate.up = 0; b.command(3);
    expect(b.craft.farm.report().retransmit).toBe(true);
    b.link.disconnected('test'); b.onAir = []; b.events = []; return b;
  };
  const sets = (b: Bench) => b.events.filter((e) => e.kind === 'cop1_directive');
  it('starts the service with Set V(R) once, and sends no frame of before', () => {
    const b = asking(), vr = b.craft.farm.report().reportValue; b.connect(); b.run(3);
    expect(b.link.view()).toMatchObject({ fop: { state: 1 }, clcw: { retransmit: false, reportValue: vr } });
    expect(b.onAir).toHaveLength(1); expect(b.events.some((e) => e.kind === 'cop1_alert')).toBe(false);
    expect(sets(b)).toEqual([{ kind: 'cop1_directive', detail: expect.objectContaining({ directive: 'init-ad-set-vr', value: vr, auto: true }) }]);
    expect(b.last(2)).toBe('unknown'); expect(b.last(3)).toBe('unknown');
    expect(b.command(4)).toBeNull(); b.run(2); expect(b.ids()).toEqual([1, 4]); expect(b.last(4)).toBe('confirmed');
  });
  it('tries it once per connection', () => {
    const b = asking(); b.rate.up = 0.5; b.connect(); b.run(60); expect(sets(b).filter((e) => e.detail.auto)).toHaveLength(1);
    b.rate.up = 0; b.connect(); b.run(3); expect(b.link.view().fop.state).toBe(1);
  });
  it.each(['lockout', 'wait'] as const)('leaves %s to an operator', (flag) => {
    const b = asking(), report = b.craft.farm.report(); b.craft.farm.report = () => ({ ...report, [flag]: true });
    b.connect(); b.run(10); expect(b.onAir).toEqual([]); expect(b.link.view().fop.state).toBe(6);
  });
});

describe('arguments and errors', () => {
  const bad: [LinkProcedure, unknown][] = [
    ['change-key', { spi: 1, keyIds: 'abc' }], ['verify-keys', { keyIds: Array.from({ length: 12_000 }, (_, i) => i) }], ['verify-keys', { keyIds: [1.5] }], ['ping', { keyIds: {} }],
    ['key-inventory', { keyId: '1' }], ['set-arsn', { spi: 1, counter: -1 }], ['set-arsn-window', { spi: 1, window: 1e12 }], ['start-sa', { spi: null }], ['otar', { masterKeyId: 128, keyIds: [140] }], ['nothing' as LinkProcedure, {}], ['__proto__' as LinkProcedure, {}],
  ];
  it.each(bad)('refuses %s %#', (name, args) => {
    const b = new Bench().up; expect(b.start(name, args as LinkProcedureArgs)).toBe('bad arguments');
  });
  it('refuses COP-1 values out of range', () => {
    const b = new Bench().up; b.link.directive('terminate', undefined); b.run(4);
    for (const [name, value] of [['set-vs', 256], ['set-vs', '1'], ['set-window', 1.5], ['set-t1', 1e12], ['set-limit', 0], ['auto-start', 1], ['nothing', 1]]) expect(b.link.directive(name as 'set-vs', value as number)).toEqual(expect.any(String));
  });
  it('answers an error of frame security to an expedited command', () => {
    const b = new Bench().up; b.security.protect = () => { throw new Error('no key'); };
    expect(b.safe(1)).toMatch(/no key/); expect(b.always(2)).toMatch(/no key/);
  });
  it('repeats no frame after the deadline, also when a report asks for it first', () => {
    const b = new Bench().up;
    b.rate.up = 0.5; b.command(1); b.rate.up = 0;
    const send = b.craft.send; b.craft.send = () => undefined;
    b.t += NO_RESPONSE_MS; b.craft.send = send; const before = b.onAir.length;
    b.craft.farm.receive({ type: 'AD', ns: 5 }, true); b.craft.telemetry(0, tm(1)); b.craft.telemetry(0, tm(2));
    expect(b.onAir).toHaveLength(before); expect(b.last(1)).toBe('unknown');
  });
});
