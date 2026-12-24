// The spacecraft side of a ground session, apart from its transport: a WebSocket in app.ts, or a craft in the same page.
import type { TargetId } from '@klgs/mission/api';
import dictionary from '@klgs/mission-klsat/protocol/dictionary.json';
import type { FlightLink, Ground } from './ground';

export interface FlightReceiver {
  text(text: string): void;
  binary(data: Uint8Array): void;
  /** The transport ended. It does nothing before the first hello. */
  closed(detail: string): void;
}

/** Reads what one connection sends. Its first hello says which spacecraft it is, and everything before that is ignored. */
export function acceptFlight(ground: Ground, link: FlightLink, remote?: string): FlightReceiver {
  let target: TargetId | null = null;
  const refuse = (text: string, reason: string) => {
    ground.security({ kind: 'link_refused', level: 'caution', target: null, source: remote ?? 'unknown address', text });
    link.close(4002, reason);
  };
  return {
    text(text) {
      if (target === null) {
        let hello: any;
        try { hello = JSON.parse(text); } catch { return; }
        if (hello?.type !== 'hello') return;
        if (!dictionary.protocolsAccepted.includes(hello.protocol)) return refuse('A connection with a protocol this ground does not know', 'protocol version mismatch');
        if (hello.target !== 'sim' && hello.target !== 'phone') return refuse('A connection from an unknown spacecraft', 'unknown target');
        target = hello.target as TargetId;
        ground.flightConnected(target, link, remote);
      }
      if (ground.isCurrentLink(target, link)) ground.flightText(target, text);
    },
    binary(data) { if (target !== null && ground.isCurrentLink(target, link)) ground.flightBinary(target, data); },
    closed(detail) { if (target !== null) ground.flightClosed(target, link, detail); },
  };
}

/** How often the host calls tickGround, in milliseconds of the clock of the session. */
export const GROUND_TICK_MS = 250;
/** One step of a session: held contacts, radio link, command queue, ground network and mission time. */
export function tickGround(ground: Ground): void {
  ground.holdTick(); ground.radioTick(); ground.queueTick(); ground.networkTick(); ground.timeTick();
}
