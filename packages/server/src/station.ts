import { spawn } from 'node:child_process';
import { connect, type Socket } from 'node:net';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import type { Downlink } from '@klgs/station/types';
import { paths, type Receiver, type StationView } from '@klgs/station/types';

function numberOrNull(n: unknown) {
  return typeof n === 'number' && Number.isFinite(n) ? n : null;
}

// Only project documented fields into console snapshots, never raw device metadata.
export function parseReceiver(line: string): Receiver | null {
  try {
    const r = JSON.parse(line);
    if (
      !['idle', 'starting', 'running', 'error', 'stalled'].includes(r.state) ||
      !['hackrf', 'simulation', 'mixed'].includes(r.input) ||
      typeof r.path !== 'string' ||
      !Object.hasOwn(paths, r.path)
    )
      return null;
    const live = r.state === 'running';
    const level = (x: unknown) => (live ? numberOrNull(x) : null);
    return {
      state: r.state,
      input: r.input,
      path: r.path,
      clkin: live && typeof r.clkin === 'boolean' ? r.clkin : null,
      hz: level(r.hz),
      mode: live && typeof r.mode === 'string' ? r.mode.slice(0, 8) : '',
      rate: level(r.rate),
      lna: level(r.lna),
      vga: level(r.vga),
      power: level(r.power),
      audio: live && r.audio === true,
      loss: live && typeof r.loss === 'boolean' ? r.loss : null,
    };
  } catch {
    return null;
  }
}

export interface StationPort {
  view(): Omit<StationView, 'canOpen'>;
  open(startup?: Downlink): string | null;
  select?(mode: Downlink | 'off'): void;
  onFrame?: (source: Downlink, hex: string) => boolean;
}

// One local connection per server regardless of the number of console viewers.
// Only an explicit Open request starts the instrument. Polling never claims USB.
export class Station implements StationPort {
  onFrame?: (source: Downlink, hex: string) => boolean;
  private mode: Downlink | 'off' = 'off';
  private active = false;
  private samplesAt = 0;
  private received = 0;
  private rejected = 0;
  private packetAt = 0;
  private apid: number | null = null;
  private seq: number | null = null;

  select(mode: Downlink | 'off') {
    if (this.mode === mode) return;
    this.mode = mode;
    this.active = false;
    this.received = this.rejected = this.packetAt = this.samplesAt = 0;
    this.apid = this.seq = null;
    if (this.socket?.writable) this.socket.write(mode + '\n');
  }

  private telemetry(line: string) {
    let m;
    try {
      m = JSON.parse(line);
    } catch {
      return;
    }
    if (!m || this.mode === 'off' || m.source !== this.mode || !this.active || Date.now() - this.last >= 2500) return;
    if (this.mode === 'hackrf') {
      if (this.receiver?.state !== 'running' || this.receiver.input !== 'hackrf') return;
      if (m.samples === 50000) {
        this.samplesAt = Date.now();
        return;
      }
    }
    if (m.bad === true) {
      this.rejected++;
      return;
    }
    if (typeof m.packet !== 'string' || !/^(?:[a-f0-9]{2}){15,1024}$/i.test(m.packet)) return;
    if (!this.onFrame?.(this.mode, m.packet)) {
      this.rejected++;
      return;
    }
    this.apid = parseInt(m.packet.slice(0, 4), 16) & 2047;
    this.seq = parseInt(m.packet.slice(4, 8), 16) & 16383;
    this.packetAt = Date.now();
    this.received++;
  }

  private socket?: Socket;
  private receiver: Receiver | null = null;
  private last = 0;
  private launched = 0;
  private failure = false;
  private closed = false;
  private readonly timer: NodeJS.Timeout;
  constructor(
    private directory: string,
    private reference: boolean,
    private userData: string = directory,
  ) {
    this.poll();
    this.timer = setInterval(() => this.poll(), 750);
    this.timer.unref();
  }

  private poll() {
    const path = join(this.userData, '.runtime', 'station.sock');
    if (this.closed || this.socket || !existsSync(path)) return;
    const socket = (this.socket = connect(path));
    let buffer = '';
    socket.on('connect', () => {
      if (this.mode !== 'off') socket.write(this.mode + '\n');
    });
    socket.setEncoding('utf8');
    socket.setTimeout(4000, () => socket.destroy());
    socket.on('data', (chunk) => {
      buffer += chunk;
      if (buffer.length > 8192) {
        socket.destroy();
        return;
      }
      const lines = buffer.split('\n');
      buffer = lines.pop()!;
      for (const line of lines) {
        const rx = parseReceiver(line);
        if (!rx) {
          this.telemetry(line);
          continue;
        }
        const mode = JSON.parse(line).downlink;
        this.active = mode === this.mode && mode !== 'off';
        if (mode === 'off' && this.mode !== 'off') socket.write(this.mode + '\n');
        if (
          this.receiver?.hz !== rx.hz ||
          this.receiver?.mode !== rx.mode ||
          rx.state !== 'running' ||
          rx.input !== 'hackrf'
        )
          this.samplesAt = 0;
        this.receiver = rx;
        this.last = Date.now();
        this.failure = false;
      }
    });
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      this.active = false;
      this.samplesAt = 0;
      this.socket = undefined;
      this.receiver = null;
    });
  }

  view(): Omit<StationView, 'canOpen'> {
    const age = Date.now() - this.last;
    const live = this.receiver && age < 2500;
    const status = live
      ? 'connected'
      : this.receiver
        ? 'stale'
        : this.failure
          ? 'failed'
          : Date.now() - this.launched < 8000
            ? 'opening'
            : existsSync(join(this.directory, 'ui/app.js')) &&
                existsSync(join(this.directory, 'node_modules/electron/dist/electron'))
              ? 'closed'
              : 'unavailable';
    return {
      status,
      receiver: live ? this.receiver : null,
      reference: this.reference,
      telemetry: {
        mode: this.mode,
        ready:
          !!live &&
          this.active &&
          (this.mode === 'bench' ||
            (this.receiver?.input === 'hackrf' && this.receiver.state === 'running' && Date.now() - this.samplesAt < 2500)),
        received: this.received,
        rejected: this.rejected,
        apid: this.apid,
        seq: this.seq,
        ageMs: this.packetAt ? Date.now() - this.packetAt : null,
      },
    };
  }

  open(startup?: Downlink) {
    if (this.socket?.writable && !this.socket.connecting && this.receiver) {
      this.socket.write('focus\n');
      return null;
    }
    if (this.view().status === 'unavailable') return 'Build the local SignalBench desktop application first.';
    if (Date.now() - this.launched < 2000) return null;
    this.launched = Date.now();
    this.failure = false;
    const child = spawn(join(this.directory, 'launch'), [], {
      cwd: this.directory,
      stdio: 'ignore',
      detached: true,
      env: { ...process.env, SB_DOWNLINK: startup ?? 'off' },
    });
    child.once('error', () => {
      this.failure = true;
    });
    child.once('exit', (code) => {
      if (code !== 0 && !this.receiver) this.failure = true;
      this.launched = 0;
    });
    child.unref();
    return null;
  }

  close() {
    this.closed = true;
    clearInterval(this.timer);
    this.socket?.destroy();
  }
}
