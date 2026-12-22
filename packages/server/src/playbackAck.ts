import type { Packet } from '@klgs/mission-klsat/codec';

const WAIT_MS = 100;
/** Two full recorders of the craft, twice over. */
const REMEMBER = 2400;

/**
 * Confirms the recorded frames one craft sends, so that it may forget them (PROTOCOL.md, `playback_ack`). The craft repeats a
 * frame whose confirmation did not arrive; `isNew` is false for such a repeat, which is confirmed again but not stored again.
 */
export class PlaybackAck {
  private seen = new Set<string>();
  private waiting = new Map<number, number[]>();
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(private send: (json: string) => void) {}

  static confirms(p: Packet) { return (p.kind === 'housekeeping' || p.kind === 'sensors') && p.playback; }

  isNew(p: Packet, bytes: Uint8Array): boolean {
    const apid = p.kind === 'housekeeping' ? 1 : 2;
    this.waiting.set(apid, [...(this.waiting.get(apid) ?? []), p.seq]);
    this.timer ??= setTimeout(() => this.flush(), WAIT_MS); this.timer.unref?.();
    // Bytes 2 and 3 carry the sequence count, the only part that differs in a repeat.
    const key = `${Buffer.from(bytes.subarray(0, 2)).toString('latin1')}${Buffer.from(bytes.subarray(4)).toString('latin1')}`;
    if (this.seen.has(key)) return false;
    this.seen.add(key);
    if (this.seen.size > REMEMBER) this.seen.delete(this.seen.values().next().value!);
    return true;
  }

  flush() {
    clearTimeout(this.timer); this.timer = undefined;
    const all = [...this.waiting]; this.waiting.clear();
    for (const [apid, seqs] of all) this.send(JSON.stringify({ type: 'playback_ack', apid, seqs }));
  }

  /** A new connection: what waits belongs to the old one. */
  reset() { clearTimeout(this.timer); this.timer = undefined; this.waiting.clear(); }
}
