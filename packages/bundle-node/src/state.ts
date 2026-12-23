import type { Host } from '@klgs/ground-network';
import type { TlsState } from '@klgs/ground-tls';
import type { BundleRecord, Contact, IntegrityCheck, TlsMode } from './types';

/** Largest bundle that a node takes. */
export const MAX_BUNDLE = 1024 * 1024;

export interface Stored {
  key: string;
  /** Neighbor that gets it next. */
  next: number;
  bytes: Uint8Array;
  receivedMs: number;
  expiresMs: number;
  retryAtMs: number;
  info: NonNullable<BundleRecord['bundle']>;
}

export interface TcpclSession {
  outgoing: boolean;
  /** Neighbor for an outgoing session. */
  next: number | null;
  peer: string;
  stage: 'connecting' | 'contact' | 'tls' | 'init' | 'ready' | 'ending';
  /** Null without TLS. */
  tls: TlsState | null;
  /** Bytes of an unfinished message. */
  rest: Uint8Array;
  segmentMru: number;
  transferMru: number;
  nextTransfer: number;
  sending: { key: string; bytes: Uint8Array; id: number; started: boolean } | null;
  receiving: { id: string; parts: Uint8Array[]; length: number; /** Length that the sender announced. */ total: number | null } | null;
  refused: { id: string; reason: number } | null;
  lastMs: number;
}

export interface LtpSender {
  next: number;
  key: string;
  block: Uint8Array;
  /** Last checkpoint serial, and that segment. */
  checkpoint: number;
  last: Uint8Array;
  /** Reports that were answered. */
  reports: number[];
  /** Parts of the block that reports claim, from start to end, in order. */
  claimed: [number, number][];
  tries: number;
  timer: number;
}

export interface LtpReceiver {
  /** The segments that matter, in order of arrival. They rebuild the receiver after a restore. */
  segments: Uint8Array[];
  /** Bytes of all of them. */
  bytes: number;
  firstReport: number;
  nextReport: number;
  done: boolean;
  lastMs: number;
}

/** Everything that changes in a node. It lives in `host.state`. */
export interface NodeState {
  sequence: number;
  store: Stored[];
  /** Bundles that came in, until they expire. */
  seen: Record<string, number>;
  log: BundleRecord[];
  contacts: Contact[];
  check: IntegrityCheck;
  /** Missing until somebody changes it: then the options of the node count. */
  tlsMode?: TlsMode;
  /** Missing means that copies are dropped. */
  takeCopies?: boolean;
  /** Bundle on its way to each neighbor. */
  active: Record<number, string>;
  /** Next planned look at each neighbor. */
  wake: Record<number, number>;
  tcpcl: Record<number, TcpclSession>;
  ltpNumber: number;
  ltpSend: Record<number, LtpSender>;
  ltpReceive: Record<string, LtpReceiver>;
}

export const stateOf = (h: Host): NodeState => h.state as unknown as NodeState;

/** Waits, but never zero, so that rounding cannot make a timer that repeats at the same moment. */
export const later = (h: Host, ms: number, name: string, value: string | number): void => h.after(Math.min(Math.max(ms, 0.001), 1e11), name, value);

/** What a way to carry bundles tells the node. */
export interface Carrier {
  received(h: Host, bytes: Uint8Array, over: 'tcpcl' | 'ltp', peer: string): void;
  done(h: Host, next: number, key: string): void;
  failed(h: Host, next: number, key: string, reason: string): void;
}
