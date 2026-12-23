import type { Eid, ShaVariant } from '@klgs/bundle-protocol';
import type { App, Host } from '@klgs/ground-network';
import type { Identity } from '@klgs/ground-tls';

export type Convergence = 'tcpcl' | 'ltp';

/** A node that this one can send to directly. */
export interface Neighbor {
  /** Machine id or IPv4 address. */
  machine: string;
  over: Convergence;
  /** Send only during the contacts given to `setContacts`. Default false: send at once. */
  planned?: boolean;
}

/** A planned time to send to a neighbor. The end is not part of it. */
export interface Contact { node: number; startMs: number; endMs: number }

/**
 * What a node does with the integrity block of a bundle that arrives.
 * `off` ignores it, `record` writes the result in the log, `require` also drops every bundle without a valid one.
 */
export type IntegrityCheck = 'off' | 'record' | 'require';

/**
 * What a node with a certificate does about TLS. `off` offers none and takes none, `optional` goes on without it when the other node
 * offers none, `required` refuses that.
 */
export type TlsMode = 'off' | 'optional' | 'required';

export interface Delivery { source: Eid; destination: Eid; createdMs: number; sequence: string; payload: Uint8Array; integrity: string }

export interface NodeTls {
  identity: Identity;
  /** Certificates of the authorities to believe, as PEM text. */
  trust: readonly string[];
  /** Default true. When false, a session with a node that does not offer TLS goes on without it, and somebody on the way can cause that. */
  required?: boolean;
}

export interface NodeOptions {
  /** Number in the `ipn` endpoint ids of this node. */
  node: number;
  neighbors?: Record<number, Neighbor>;
  /** The neighbor for each node that is further away. */
  routes?: Record<number, number>;
  /** Receives the payloads for each service number of this node. */
  services?: Record<number, (host: Host, d: Delivery) => void>;
  /** Signs every bundle made here. The key is never part of a saved network. */
  sign?: { key: Uint8Array; shaVariant?: ShaVariant };
  /** Keys of other nodes, by node number. */
  keys?: Record<number, Uint8Array>;
  /** Default `require` when there are keys, otherwise `off`. */
  check?: IntegrityCheck;
  /** Wait after a transfer failed. Default 10 s. */
  retryMs?: number;
  /**
   * TLS for all TCPCL sessions. Both ends must show a certificate with their node id. Without this, the node offers no TLS.
   * The key is never part of a saved network, but the secrets of the sessions are.
   */
  tls?: NodeTls;
  /** Close a TCPCL session without traffic. Default 30 s. */
  idleMs?: number;
  /** Send an LTP checkpoint again when no report came. Default 3 s. It must be longer than the way there and back, and below 20 s. */
  ltpTimeoutMs?: number;
  /** Most bytes of bundles that wait to go on. Default 64 MiB. A bundle that does not fit is dropped. */
  storeBytes?: number;
  /** Entries to keep in the log. Default 5000. */
  logLimit?: number;
  onRecord?(host: Host, r: BundleRecord): void;
}

export interface SendOptions {
  destination: Eid;
  payload: Uint8Array;
  lifetimeMs: number;
  /** Service number of the sender. Default 1. */
  service?: number;
  /** Default: the time now. */
  createdMs?: number;
  /** Default: one more than the last. */
  sequence?: number;
  /** Default 16. */
  hopLimit?: number;
}

export type BundleAction = 'created' | 'received' | 'forwarded' | 'delivered' | 'retry' | 'dropped';

/** One line of the log of a node. The fields of the bundle are missing when its bytes could not be read. */
export interface BundleRecord {
  atMs: number;
  action: BundleAction;
  /** Why it was dropped or must be sent again. */
  reason?: string;
  /** Address of the other machine, and how the bundle went. */
  peer?: string;
  over?: Convergence;
  bytes: number;
  bundle?: {
    source: Eid;
    destination: Eid;
    createdMs: number;
    /** As text, because it can be above 2^53. */
    sequence: string;
    lifetimeMs: string;
    /** `valid`, `none`, `not checked`, `no key`, `incomplete`, or the reason why it is wrong. */
    integrity: string;
  };
}

/** A program for a machine, with functions for its owner. Pass the host of the machine that it runs on. */
export interface BundleNode extends App {
  /** Makes a bundle and sends or stores it. */
  send(host: Host, o: SendOptions): void;
  /** Replaces the plan. Bundles for planned neighbors go out in the order they came in. */
  setContacts(host: Host, contacts: Contact[]): void;
  setCheck(host: Host, check: IntegrityCheck): void;
  /** Ends all TCPCL sessions, so the next ones follow the new rule. A bundle on its way goes out again. Only for a node with `tls`. */
  setTls(host: Host, mode: TlsMode): void;
  /** Whether the node drops a bundle that it already had. It does when it starts. When false, a copy counts as a new bundle. */
  setDropCopies(host: Host, drop: boolean): void;
  /** Oldest first. */
  log(host: Host): readonly BundleRecord[];
  /** Number of bundles that wait to go on. */
  stored(host: Host): number;
}
