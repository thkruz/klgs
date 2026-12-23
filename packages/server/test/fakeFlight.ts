// Test-only scripted flight client. Not the flight software: it speaks just enough protocol to drive the ground.
import { WebSocket } from 'ws';
import { SequenceCounter, crc32, decode, encode, OPCODE } from '@klgs/mission-klsat/codec';
import type { ChannelSample, Command, Gps, Housekeeping, Packet, Sensors, Verification, VerificationPayload } from '@klgs/mission-klsat/codec';

const ch = (v: number, src = 2, policy = 1, quality = 0): ChannelSample =>
  ({ physical: src === 1 ? v : null, simulated: src === 2 ? v : null, effective: v, source: src, policy, quality, sampleAgeMs: 100 });

export interface FakeOptions {
  port: number;
  token: string;
  target: 'sim' | 'phone';
  host?: string;
  soc?: number;
}

export class FakeFlight {
  ws!: WebSocket;
  seq = new SequenceCounter();
  mode = 0;
  contact = 1;
  linkMode = 1;
  soc: number;
  met = 0;
  closeCode: number | null = null;
  messages: any[] = [];
  received: Command[] = [];
  effects = { setMode: 0, capture: 0 };
  finals = new Map<number, Verification>();
  recorder: Housekeeping[] = [];
  sensRecorder: Sensors[] = [];
  images = new Map<number, { data: Uint8Array; capturedUtcMs: number }>();
  nextImage = 1;
  corruptCrc = false;
  chunkSize = 4096;
  dropChunks = new Set<number>();

  constructor(public o: FakeOptions) { this.soc = o.soc ?? 80; }

  async connect(): Promise<void> {
    this.ws = new WebSocket(`ws://${this.o.host ?? '127.0.0.1'}:${this.o.port}/flight?token=${this.o.token}`);
    this.ws.on('close', (code) => { this.closeCode = code; });
    this.ws.on('message', (data, isBinary) => {
      if (!isBinary) { this.messages.push(JSON.parse(data.toString())); return; }
      const buf = data as Buffer;
      this.onBinary(new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength).slice());
    });
    await new Promise<void>((ok, fail) => { this.ws.once('open', () => ok()); this.ws.once('error', fail); this.ws.once('close', () => ok()); });
  }
  /** Announce that GET_IMAGE takes chunk ranges, and lose the final message of a transfer. */
  imageRanges = false;
  /** More capabilities for the hello. */
  capabilities: Record<string, unknown> = {};
  protected onBinary(bytes: Uint8Array) { this.onCommand(decode(bytes) as Command); }
  dropImageEnd = false;
  hello(protocol = 2, device?: { manufacturer: string; model: string }) {
    this.ws.send(JSON.stringify({ type: 'hello', protocol, target: this.o.target, build: '0.0.0-test', capabilities: { battery: true, camera: true, ...this.capabilities, ...(this.imageRanges ? { imageRanges: true } : {}) }, ...(device ? { device } : {}) }));
  }
  get open() { return this.ws.readyState === WebSocket.OPEN; }

  hk(playback = false, utcMs = Date.now()): Housekeeping {
    return {
      kind: 'housekeeping', seq: this.seq.next(1), utcMs, playback, mode: this.mode, missionElapsedS: this.met, contact: this.contact, sun: 2,
      linkMode: this.linkMode,
      channels: [ch(this.soc), ch(3.8), ch(0.4), ch(26), ch(2.5), ch(1.5), ch(128000)], imageCount: this.images.size, lastImageId: this.nextImage - 1,
      captureState: 0, recorderDepth: this.recorder.length, bootCount: 1,
    };
  }
  sens(playback = false, utcMs = Date.now(), lightLux: number | null = 100): Sensors {
    return {
      kind: 'sensors', seq: this.seq.next(2), utcMs, playback, lightLux, pressureHpa: 1013.25, proximityCm: 5,
      accel: [0, 0, 9.81], gyro: [0, 0.01, 0], mag: [20, 5, -40], source: 2, sampleAgeMs: 0,
    };
  }
  gpsReceiver = true;
  gpsReal = false;
  /** Include the network (Wi-Fi) position block; gpsNoFix makes the fake GPS receiver report NO_FIX. Fake coordinates only. */
  netPos = false;
  gpsNoFix = false;
  /** A GPS packet as the craft would send it; coordinates are fake test values. */
  gps(): Gps {
    const fix = this.gpsReceiver && !this.gpsNoFix;
    const net = this.netPos ? {
      netState: this.gpsReceiver ? 2 : 0, netAccM: 25, netAgeS: 7,
      netLatDeg: this.gpsReal && this.gpsReceiver ? 0.5 : null, netLonDeg: this.gpsReal && this.gpsReceiver ? 0.75 : null, netAltM: this.gpsReal && this.gpsReceiver ? 12 : null,
    } : {};
    return {
      ...net,
      kind: 'gps', seq: this.seq.next(10), utcMs: Date.now(), playback: false,
      simLatDeg: 10.5, simLonDeg: -170.25, simAltKm: 510.5, simSpeedKmS: 7.5,
      receiverState: fix ? 4 : this.gpsReceiver ? 2 : 0, realSent: this.gpsReal, receiverEnabled: this.gpsReceiver,
      satsInView: 12, satsUsed: 8, meanCn0DbHz: 33.5, hAccM: 5, fixAgeS: 0.5,
      realLatDeg: this.gpsReal && fix ? 1.25 : null, realLonDeg: this.gpsReal && fix ? 2.5 : null, realAltM: this.gpsReal && fix ? 30 : null,
    };
  }
  sendGps() { this.tx(this.gps()); }
  protected tx(p: Packet) { this.ws.send(encode(p)); }
  /** One beacon: live when in contact (or ENGINEERING), recorded otherwise. */
  beacon() {
    this.met += 1;
    if (this.contact === 1 || this.linkMode === 0) { this.tx(this.hk()); this.tx(this.sens()); }
    else { this.recorder.push(this.hk(true)); this.sensRecorder.push(this.sens(true)); }
  }
  attitude(q: [number, number, number, number] = [0, 0, 0, 1], utcMs = Date.now(), playback = false) {
    this.tx({ kind: 'attitude', seq: this.seq.next(3), utcMs, playback, q, source: 2, quality: 0, sampleAgeMs: 0 });
  }
  acquire() {
    this.contact = 1;
    for (const f of this.recorder) this.tx(f);
    this.recorder = [];
    for (const f of this.sensRecorder) this.tx(f);
    this.sensRecorder = [];
  }
  sendRaw(bytes: Uint8Array) { this.ws.send(bytes); }

  private verify(c: Command, stage: number, reason: number, payload: VerificationPayload = { type: 'none' }) {
    const v: Verification = { kind: 'verification', seq: this.seq.next(9), utcMs: Date.now(), playback: false, commandId: c.commandId, stage, reason, payload };
    if (stage !== 1) this.finals.set(c.commandId, v);
    this.tx(v);
  }
  protected onCommand(c: Command) {
    this.received.push(c);
    const stored = this.finals.get(c.commandId);
    if (stored) { this.tx({ ...stored, seq: this.seq.next(9), stage: stored.stage, reason: 5 }); return; }
    const operator = (c.opcode >= 1 && c.opcode <= 5) || c.opcode === OPCODE.SET_POINTING || c.opcode === OPCODE.SET_EQUIPMENT;
    if (operator && this.linkMode === 1 && this.contact !== 1) { this.verify(c, 3, 4); return; }
    this.verify(c, 1, 0);
    switch (c.opcode) {
      case OPCODE.PING: this.verify(c, 2, 0); break;
      case OPCODE.SET_GPS: this.gpsReceiver = !!c.gpsReceiver; this.gpsReal = !!c.gpsReal; this.verify(c, 2, 0); break;
      case OPCODE.SET_MODE: this.effects.setMode++; this.mode = c.mode ?? 0; this.verify(c, 2, 0); break;
      case OPCODE.CAPTURE: {
        if (this.mode !== 1) { this.finals.delete(c.commandId); this.verify(c, 3, 3); break; }
        this.effects.capture++;
        const id = this.captureNow();
        this.verify(c, 2, 0, { type: 'capture', imageId: id });
        break;
      }
      case OPCODE.LIST_IMAGES:
        this.verify(c, 2, 0, { type: 'list', images: [...this.images].map(([imageId, i]) => ({ imageId, length: i.data.length, crc32: crc32(i.data), capturedUtcMs: i.capturedUtcMs })) });
        break;
      case OPCODE.GET_IMAGE: {
        const img = this.images.get(c.imageId ?? 0);
        if (!img) { this.verify(c, 3, 7); break; }
        const n = Math.max(1, Math.ceil(img.data.length / this.chunkSize));
        const crc = crc32(img.data) ^ (this.corruptCrc ? 1 : 0);
        for (let i = 0; i < n; i++) {
          if (this.dropChunks.has(i) || (c.imageRanges && !c.imageRanges.some(([f, k]) => i >= f && i < f + k))) continue;
          const part = img.data.subarray(i * this.chunkSize, (i + 1) * this.chunkSize);
          this.tx({ kind: 'imageChunk', seq: this.seq.next(8), utcMs: Date.now(), playback: false, imageId: c.imageId!, chunkIndex: i, chunkCount: n, totalLength: img.data.length, crc32: crc, dataHex: Buffer.from(part).toString('hex') });
        }
        if (this.dropImageEnd) break;
        this.verify(c, 2, 0, { type: 'getImage', imageId: c.imageId!, chunkCount: n });
        break;
      }
      case OPCODE.SET_OVERRIDE: case OPCODE.CLEAR_OVERRIDE: case OPCODE.SET_FAULT: case OPCODE.SET_POINTING: case OPCODE.SET_EQUIPMENT: this.verify(c, 2, 0); break;
      default: this.finals.delete(c.commandId); this.verify(c, 3, 1);
    }
  }
  /** Scheduled capture (no command). */
  captureNow(capturedUtcMs = Date.now()): number {
    const id = this.nextImage++;
    const data = new Uint8Array(9000);
    data[0] = 0xff; data[1] = 0xd8;
    for (let i = 2; i < data.length; i++) data[i] = (i * 31 + id) & 0xff;
    this.images.set(id, { data, capturedUtcMs });
    return id;
  }
  close() { this.ws.close(); }
}
