/** A place with one local network and one router. */
export interface Site {
  id: string;
  /** Address of the router. All machines of the site share its first three numbers. */
  router: string;
}

/** A routed connection between two sites. Sites without a link cannot reach each other. */
export interface Link extends LinkQuality {
  between: [string, string];
}

export interface LinkQuality {
  latencyMs: number;
  /** Extra random delay from 0 to this value. Packets never overtake each other. Default 0. */
  jitterMs?: number;
  /** Part of the packets that is lost, 0 to 1. Default 0. */
  loss?: number;
}

export interface Machine {
  id: string;
  site: string;
  ip: string;
  /** Host name for DNS. */
  name?: string;
  /** Node number in `ipn` endpoint ids. */
  node?: number;
  /** Programs that run on the machine, by name. */
  apps?: Record<string, App>;
}

export interface NetworkSpec { sites: Site[]; links?: Link[]; machines: Machine[] }

export interface Address { ip: string; port: number }
export interface Datagram { from: Address; /** Local port. */ port: number; data: Uint8Array }

/** Why a TCP connection ended. */
export type CloseReason = 'finished' | 'refused' | 'reset' | 'timeout';

/** A value that survives JSON. */
export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

/**
 * A program on a machine. All methods are optional. Keep everything that changes in `host.state`:
 * a saved network holds that state and not the program itself.
 */
export interface App {
  /** UDP ports it listens on. */
  udp?: number[];
  /** TCP ports it accepts connections on. */
  tcp?: number[];
  /** The machine starts, also after a power cut. */
  start?(host: Host): void;
  datagram?(host: Host, d: Datagram): void;
  /** A connection is open. `incoming` is false for one this program asked for. */
  open?(host: Host, connection: number, peer: Address, incoming: boolean): void;
  data?(host: Host, connection: number, data: Uint8Array): void;
  close?(host: Host, connection: number, reason: CloseReason): void;
  timer?(host: Host, name: string, value: Json): void;
}

/** What a program can do. */
export interface Host {
  readonly machine: Machine;
  /** False after a power cut. Then only `state`, `random` and `address` still work. */
  readonly on: boolean;
  /** UTC in milliseconds, with microseconds as decimals. */
  readonly nowMs: number;
  /** Survives a power cut, like a disk. A `Uint8Array` inside it is saved too. */
  readonly state: Record<string, Json>;
  /** From 0 to below 1, from the seed of the network. */
  random(): number;
  /** Address of a machine id. An IPv4 address passes unchanged. */
  address(machine: string): string;
  /** Reserves a free UDP port for answers to this program. */
  bind(): number;
  /** Gives a port from `bind` back. Does nothing for other ports. */
  release(port: number): void;
  sendTo(to: string, port: number, data: Uint8Array, fromPort: number): void;
  /** Opens a TCP connection and returns its number. */
  connect(to: string, port: number): number;
  write(connection: number, data: Uint8Array): void;
  /** Sends what is left and closes. */
  end(connection: number): void;
  /** Calls `timer` once. A power cut removes it. */
  after(ms: number, name: string, value?: Json): void;
}

/** One frame on the local network of a site. */
export interface SiteFrame { site: string; timeNs: bigint; data: Uint8Array }

export interface NetworkOptions {
  startMs: number;
  seed?: number;
  /** Gets every frame in time order. */
  onFrame?(frame: SiteFrame): void;
}
