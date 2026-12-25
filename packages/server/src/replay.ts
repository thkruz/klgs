import { join } from '@klgs/host/path';
import { fromHex } from '@klgs/mission-klsat/codec';
import { SESSION_ID, readEvents, readLabel, readLog, recordedHello, sessionSummary, aboutInstructor } from './sessionData';
import { existsSync } from '@klgs/host/fs';

export const REPLAY_SPEEDS = [1, 4, 16, 60] as const;
/** Most packets the replay keeps in memory at once (a 24 h session has hundreds of thousands). */
export const REPLAY_WINDOW = 4000;

import type { ReplayMarker, ReplayStatus } from '@klgs/mission/api';
export type { ReplayMarker, ReplayStatus };

/** What the replay needs from the ground station. */
export interface ReplayHost {
  /** forget the replay target and start it over; [hello] is the recorded hello of the session (or null) */
  replayReset(hello: unknown | null): void;
  /** feed received packets through the normal decode and view path */
  /** [passedOver]: those of the chunks that answer the instructor. */
  replayFeed(chunks: Uint8Array[], passedOver: ReadonlySet<Uint8Array>): void;
  replayActive(active: boolean): void;
}

interface Rec { t: number; bytes: Uint8Array; instructor: boolean; /** Instructor records up to and including this one. */ hidden: number }

/**
 * Plays the received packets of one past session through [host] with their original spacing. The clock runs in recorded time:
 * a tick moves the position by (real time since the last tick) x speed and feeds every packet up to it. Going back resets the
 * replay target and feeds from the start without delay. Nothing is ever written to the replayed session.
 *
 * The packet log is never loaded whole. Opening makes one streaming pass for the count and the time span; playback then reads the
 * log in batches of at most [windowSize] packets, keeps one batch at a time, and reads the next one when the position passes the end
 * of the current batch. A log that fits in one batch stays in memory, so seeking back inside it needs no second read.
 */
export class Replay {
  private win: Rec[] = [];      // the current batch
  private winStart = 0;         // absolute index (among the source's received packets) of win[0]
  private i = 0;                // absolute index of the next packet to feed
  private hidden = 0;           // instructor records among those fed
  private total = 0;
  private reader: AsyncGenerator<Rec> | null = null;
  private readerDone = false;   // the reader has delivered its last batch
  private filling: Promise<void> | null = null;
  private wantMs = 0;           // feed everything up to this recorded time as soon as the data is there
  private fillId = 0;
  private epoch = 0;            // bumped on close and on a restart so a stale refill is dropped
  /** Largest number of packets held at once since the replay opened (for tests). */
  peakHeld = 0;
  private status: ReplayStatus | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private lastTickMs = 0;
  private hello: unknown | null = null;
  private opening = false;
  private file = '';
  private src: NonNullable<ReplayStatus['source']> = 'phone';
  constructor(private host: ReplayHost, private sessionsDir: string, private currentMissionId: string,
    private clock: () => number = Date.now, private tickMs = 100, private windowSize = REPLAY_WINDOW) {}

  get open(): boolean { return this.status !== null; }
  /** Packets held in memory right now. */
  get held(): number { return this.win.length; }
  current(): ReplayStatus | null {
    return this.status ? { ...this.status, fed: this.i - this.hidden } : null;
  }
  /** Resolves when no background read is pending (tests; the server does not need it). */
  async settled(): Promise<void> { while (this.filling) await this.filling; }

  private async *records(): AsyncGenerator<Rec> {
    let hidden = 0;
    for await (const r of readLog(this.file)) {
      if (r.dir !== 'rx' || r.target !== this.src) continue;
      let bytes: Uint8Array;
      try { bytes = fromHex(r.hex); } catch { continue; /* bad hex */ }
      if (r.instructor) hidden++;
      yield { t: r.t, bytes, instructor: !!r.instructor, hidden };
    }
  }

  async openSession(id: string, source?: 'phone' | 'sim' | 'bench' | 'hackrf'): Promise<string | null> {
    const file = join(this.sessionsDir, id, 'packets.jsonl');
    if (!SESSION_ID.test(id) || !existsSync(file)) return `unknown session ${id}`;
    if (this.opening) return 'a replay is still opening';
    this.opening = true;
    try {
      const sum = await sessionSummary(this.sessionsDir, id, this.currentMissionId);
      const src = source ?? sum.source;
      if (!src) return 'that session has no received packets';
      // pass 1: count and span only, nothing is kept
      let count = 0, hidden = 0, startMs = 0, endMs = 0;
      this.file = file; this.src = src;
      for await (const r of this.records()) { if (count === 0) startMs = r.t; endMs = r.t; count++; hidden = r.hidden; }
      if (count === 0) return `session ${id} has no ${src} packets`;
      this.stopTimer();
      this.total = count;
      const contacts: { startMs: number; endMs: number }[] = [];
      const markers: ReplayMarker[] = [];
      let open: number | null = null;
      for await (const e of readEvents(this.sessionsDir, id)) {
        // Every console gets the markers.
        if ((e.target && e.target !== src) || aboutInstructor(e)) continue;
        const d = e.detail ?? {};
        if (e.kind === 'contact_changed') {
          if (d.contact === 'YES' && open === null) { open = e.t; markers.push({ t: e.t, kind: 'mode', level: 'info', text: 'AOS (contact)' }); }
          else if (d.contact !== 'YES' && open !== null) { contacts.push({ startMs: open, endMs: e.t }); open = null; markers.push({ t: e.t, kind: 'mode', level: 'info', text: 'LOS (contact lost)' }); }
        } else if (e.kind === 'sys_event' && d.kind === 'LIMIT' && (d.level === 'caution' || d.level === 'warning')) {
          markers.push({ t: e.t, kind: 'limit', level: d.level, text: String(d.text ?? d.tag ?? 'limit') });
        } else if (e.kind === 'mode_changed') {
          markers.push({ t: e.t, kind: 'mode', level: 'info', text: `mode ${d.mode}` });
        } else if (e.kind === 'command_sent' && !d.auto) {
          markers.push({ t: e.t, kind: 'command', level: 'info', text: `${d.name} sent`, ...(d.role === 'instructor' ? { by: 'instructor' as const } : {}) });
        }
      }
      if (open !== null) contacts.push({ startMs: open, endMs });
      markers.sort((a, b) => a.t - b.t);
      this.hello = await recordedHello(this.sessionsDir, id, src);
      this.peakHeld = 0;
      this.restartReader();
      await this.fill();
      this.status = {
        session: id, label: readLabel(this.sessionsDir, id), source: src, startMs, endMs, positionMs: startMs, speed: 1, playing: false, finished: false,
        contacts, markers, packets: count - hidden, fed: 0, recordedDevice: this.hello !== null,
      };
      this.i = 0; this.hidden = 0;
      this.host.replayReset(this.hello);
      this.host.replayActive(true);
      this.feedUpTo(startMs);
      return null;
    } finally { this.opening = false; }
  }

  close() {
    this.stopTimer();
    this.epoch++; this.filling = null; this.fillId++;
    this.reader?.return(undefined).catch(() => { /* closing */ });
    this.reader = null; this.win = []; this.winStart = 0; this.status = null; this.i = 0; this.hidden = 0; this.total = 0;
    this.host.replayActive(false);
    this.host.replayReset(null);
  }

  play() {
    const s = this.status; if (!s) return;
    if (s.finished) this.seek(s.startMs);
    s.playing = true; this.lastTickMs = this.clock();
    if (!this.timer) { this.timer = setInterval(() => this.tick(), this.tickMs); this.timer.unref?.(); }
  }
  pause() { if (this.status) this.status.playing = false; this.stopTimer(); }
  setSpeed(v: number): string | null {
    if (!this.status) return 'no replay open';
    if (!(REPLAY_SPEEDS as readonly number[]).includes(v)) return 'speed must be 1, 4, 16 or 60';
    this.status.speed = v; return null;
  }

  /** Move to recorded time [ms]; going back starts the replay target over. */
  seek(ms: number) {
    const s = this.status; if (!s || !Number.isFinite(ms)) return;
    const to = Math.min(s.endMs, Math.max(s.startMs, ms));
    if (to < s.positionMs) {
      this.host.replayReset(this.hello); this.i = 0; this.hidden = 0;
      // a log that fits in one batch is still in memory; a longer one is read again from its start
      if (this.winStart !== 0) { this.restartReader(); void this.fill(); }
    }
    s.positionMs = to; s.finished = false;
    this.feedUpTo(to);
  }

  /** Jump to the next marked event after the current position; false when there is none. */
  next(): boolean {
    const s = this.status; if (!s) return false;
    const m = s.markers.find((x) => x.t > s.positionMs + 500);
    if (!m) return false;
    this.seek(m.t);
    return true;
  }

  /** One timer step; public so tests can drive the clock. */
  tick() {
    const s = this.status; if (!s || !s.playing) return;
    const now = this.clock();
    const dt = Math.max(0, now - this.lastTickMs); this.lastTickMs = now;
    s.positionMs = Math.min(s.endMs, s.positionMs + dt * s.speed);
    this.feedUpTo(s.positionMs);
    this.checkFinished();
  }

  private checkFinished() {
    const s = this.status;
    if (s && s.playing && s.positionMs >= s.endMs && this.i >= this.total) { s.playing = false; s.finished = true; this.stopTimer(); }
  }

  private restartReader() {
    this.epoch++; this.filling = null; this.fillId++;
    this.reader?.return(undefined).catch(() => { /* restarting */ });
    this.reader = this.records(); this.readerDone = false; this.win = []; this.winStart = 0;
  }

  /** Read the next batch from the reader into the window (the window then holds only that batch). */
  private fill(): Promise<void> {
    if (this.filling) return this.filling;
    const epoch = this.epoch; const id = ++this.fillId;
    const p = (async () => {
      const r = this.reader; if (!r || this.readerDone) return;
      const batch: Rec[] = [];
      while (batch.length < this.windowSize) {
        const n = await r.next();
        if (this.epoch !== epoch) return;
        if (n.done) { this.readerDone = true; break; }
        batch.push(n.value);
      }
      this.winStart += this.win.length;
      this.win = batch;
      this.peakHeld = Math.max(this.peakHeld, batch.length);
    })().finally(() => { if (this.fillId === id) this.filling = null; }).then(() => {
      // data arrived: carry on feeding toward the wanted position
      if (this.status && this.epoch === epoch) { this.feedUpTo(this.wantMs); this.checkFinished(); }
    }).catch(() => { /* the log could not be read: the replay stays where it is */ });
    this.filling = p;
    return p;
  }

  private feedUpTo(ms: number) {
    this.wantMs = ms;
    if (this.filling) return; // the fill's completion feeds on
    const chunks: Uint8Array[] = [], passedOver = new Set<Uint8Array>();
    let needMore = false;
    while (this.i < this.total) {
      const k = this.i - this.winStart;
      if (k >= this.win.length) { needMore = !this.readerDone; break; }
      const rec = this.win[k];
      if (rec.t > ms) break;
      chunks.push(rec.bytes); this.i++; this.hidden = rec.hidden;
      if (rec.instructor) passedOver.add(rec.bytes);
    }
    if (chunks.length) this.host.replayFeed(chunks, passedOver);
    if (needMore) void this.fill();
  }
  private stopTimer() { if (this.timer) { clearInterval(this.timer); this.timer = null; } }
}
