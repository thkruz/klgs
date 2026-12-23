// The other end of the space link for tests: FARM-1, frame security and extended procedures from the same packages. Not the flight software.
import { decodeCltu } from '@klgs/link-coding';
import { Farm1 } from '@klgs/cop1';
import {
  TcReassembler, TmSender, decodeControlCommand, decodeSpacePacket, decodeTcFrame, encodeClcw, encodeSpacePacket,
} from '@klgs/link-frames';
import {
  EpRecipient, KeyFile, KeyStore, SECURITY_LENGTHS, SaTable, applySecurity, exportSecretKeyFile, missionPlan, processSecurity, provision, trainingKeyFileFor,
} from '@klgs/link-security';
import type { Channel, SaSnapshot } from '@klgs/link-security';
import { TM_FRAME_LENGTH, encodeDownlink } from '../src/spaceLink';

const OCF = 4, HEADER = 6;

export class LinkCraft {
  farm = new Farm1({ pw: 10, nw: 10 });
  sas: SaTable;
  ep: EpRecipient;
  /** Packets of accepted commands, with the virtual channel they came on. */
  commands: { vc: number; data: Uint8Array }[] = [];
  /** What became of every CLTU. */
  log: string[] = [];
  onCommand: (data: Uint8Array) => void = () => undefined;
  send: (cadu: Uint8Array) => void = () => undefined;
  /** The answers to key procedures do not go out. */
  mute = false;
  private sender: TmSender;
  private reassembler = new TcReassembler({ maxLength: 4096 });
  private newest = new Map<number, number>();
  private known = new Map<number, number[]>();
  private frames = 0;
  private replies = 0;

  /** `saved`: goes on after a restart with what `save` gave; without it the craft starts from the first keys. */
  constructor(readonly scid = 0x0a1, saved?: ReturnType<LinkCraft['save']>) {
    this.sas = saved ? SaTable.restore(saved.sas, KeyStore.fromFile(KeyFile.parse(saved.keys))) : provision('craft', trainingKeyFileFor(scid), missionPlan(scid));
    this.newest = new Map(saved?.newest);
    // A craft saves before its first frame, which reserves numbers for telemetry.
    this.save();
    this.ep = this.recipient();
    const security = { 0: SECURITY_LENGTHS.tm, 1: SECURITY_LENGTHS.tm, 2: SECURITY_LENGTHS.tm };
    this.sender = new TmSender({
      scid, frameLength: TM_FRAME_LENGTH, fecf: true, idleVc: 7, security,
      ocf: (vc) => (vc === 0 && this.frames++ % 2 ? this.ep.fsr() : this.clcw()),
      protect: (frame, vc) => {
        const { headerLength, trailerLength } = SECURITY_LENGTHS.tm, end = frame.length - OCF - trailerLength;
        const p = applySecurity(this.sas, { link: 'tm', primaryHeader: frame.subarray(0, HEADER), data: frame.slice(HEADER + headerLength, end) }, this.sendingSa(vc));
        const out = frame.slice();
        out.set(p.securityHeader, HEADER); out.set(p.data, HEADER + headerLength); out.set(p.securityTrailer, end);
        return out;
      },
    });
  }
  private recipient() { return new EpRecipient(this.sas, { mustWork: [{ link: 'tc', scid: this.scid, vcid: 1, mapId: 0 }] }); }
  /** The one that was started last. */
  private sendingSa(vc: number): number {
    const channel: Channel = { link: 'tm', scid: this.scid, vcid: vc }, now = this.sas.operationalFor(channel);
    // After a restart the kept choice counts, not the order of the list.
    const known = this.known.get(vc) ?? (this.newest.has(vc) ? now : []), fresh = now.find((spi) => !known.includes(spi));
    if (fresh !== undefined) this.newest.set(vc, fresh);
    this.known.set(vc, now);
    const chosen = this.newest.get(vc)!;
    return now.includes(chosen) ? chosen : now[0];
  }
  private clcw() {
    const r = this.farm.report();
    return encodeClcw({ statusField: 0, copInEffect: 1, vcid: 0, noRf: false, noBitLock: false, lockout: r.lockout, wait: r.wait, retransmit: r.retransmit, farmB: r.farmB, reportValue: r.reportValue });
  }

  save(): { sas: SaSnapshot; keys: string; newest: [number, number][] } {
    return { sas: this.sas.snapshot({ reserve: 4096 }), keys: exportSecretKeyFile(this.sas.keys), newest: [...this.newest] };
  }

  // ---------- down ----------
  telemetry(vc: number, ...packets: Uint8Array[]) {
    for (const p of packets) this.sender.push(vc, p);
    for (const f of this.sender.flush(vc)) this.send(encodeDownlink(f));
  }
  idle() { this.send(encodeDownlink(this.sender.idleFrame())); }

  // ---------- up ----------
  receive(cltu: Uint8Array) {
    try {
      const bytes = decodeCltu(cltu, { randomize: true }).frameBytes;
      this.log.push(this.frame(bytes));
    } catch (e) { this.log.push(`unreadable ${(e as { code?: string }).code ?? (e as Error).name}`); }
  }
  private frame(bytes: Uint8Array): string {
    const control = (bytes[0] & 0x10) !== 0, vc = bytes[2] >> 2;
    const f = decodeTcFrame(bytes, { fecf: true, scid: this.scid, segmentHeader: !control, ...(control ? {} : { security: () => SECURITY_LENGTHS.tc }) });
    if (f.controlCommand) {
      const command = decodeControlCommand(f.data);
      if (!command) return 'bad control';
      this.farm.receive({ type: 'BC', control: command.type === 'unlock' ? command : { type: 'set-vr', vr: command.vr } }, true);
      return `BC ${command.type}`;
    }
    if (!f.bypass) {
      const r = this.farm.receive({ type: 'AD', ns: f.sequenceNumber }, true);
      if (r.action !== 'accept') return `AD ${r.reason}`;
    }
    const header = f.segmentHeader!;
    const got = processSecurity(this.sas, {
      link: 'tc', primaryHeader: bytes.subarray(0, 5), segmentHeader: bytes[5], securityHeader: f.securityHeader, data: f.data, securityTrailer: f.securityTrailer,
    });
    this.ep.noteFrame(got);
    if (got.status !== 'ok') return got.status;
    for (const unit of this.reassembler.push(vc, header, got.data)) {
      if (header.mapId === 1) this.procedure(unit, got.spi);
      else { this.commands.push({ vc, data: unit }); this.onCommand(unit); }
    }
    return `ok ${f.bypass ? 'BD' : 'AD'} ${vc}.${header.mapId} ${got.spi}`;
  }
  private procedure(packet: Uint8Array, via: number) {
    const outcome = this.ep.receive(decodeSpacePacket(packet).data, via);
    this.save(); // a new downlink key has no reserved numbers yet
    if (!outcome.done) { this.log.push(`refused ${outcome.kind} ${outcome.code}`); return; }
    if (!outcome.reply || this.mute) return;
    this.telemetry(0, encodeSpacePacket({ type: 0, secondaryHeader: true, apid: 12, sequenceFlags: 3, sequenceCount: this.replies++ & 0x3fff, data: Uint8Array.of(...new Uint8Array(9), ...outcome.reply) }));
  }
  /** The text message link_reset. All keys are new, so all numbers start again. */
  reset(m: { keys: unknown; tcNumbersFrom: Record<string, number> }): { type: string; ok: boolean; tcNumbersFrom: Record<string, number> } {
    this.sas = provision('craft', KeyFile.parse(JSON.stringify(m.keys)), missionPlan(this.scid));
    for (const [spi, first] of Object.entries(m.tcNumbersFrom)) this.sas.setCounter(Number(spi), BigInt(first) - 1n);
    this.ep = this.recipient();
    this.newest.clear(); this.known.clear();
    this.save();
    return { type: 'link_reset_ack', ok: true, tcNumbersFrom: m.tcNumbersFrom };
  }
}
