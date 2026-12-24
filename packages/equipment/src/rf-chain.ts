/** One antenna's RF chain: transmit modems, front end and receive modems, run in one fixed order. A station has one or more. */
import type { Modulator, ModulatorEvent, ModulatorInput, ModulatorMemory, ModulatorState } from './modulator';
import { openLine } from './receive-modem';
import type { ReceiveLine, ReceiveModem, ReceiveModemEvent, ReceiveModemMemory, ReceiveModemState } from './receive-modem';
import type { RfFrontEnd, RfFrontEndEvent, RfFrontEndInput, RfFrontEndSnapshot } from './rf-front-end';

/** What reaches one transmit modem. Everything left out is there. */
export interface ModulatorConnections extends ModulatorInput {
  /** False: its transmit IF cable is off. Its carrier does not reach the up-converter. IF loopback is not affected. */
  isIfConnected?: boolean;
}

/** What reaches one receive modem. Everything left out is there. */
export interface ReceiveModemConnections {
  hasSupply?: boolean;
  /** False: the external 10 MHz is missing and the modem tunes on its own oscillator. */
  hasReference?: boolean;
  /** False: its receive IF cable is off, so it sees only noise. */
  isIfConnected?: boolean;
  /** Its receive IF cable comes from another front end, for example from a wrong AGC output: what `receiveLine()` of that one gives. Default this chain's. */
  line?: ReceiveLine;
}

export interface RfChainInput extends Omit<RfFrontEndInput, 'transmit'> {
  /** The plant supplies the modems. */
  hasModemSupply: boolean;
  /** By the modem's place in `modulators`. A modem without an entry has everything connected. */
  modulatorConnections?: readonly (ModulatorConnections | undefined)[];
  /** By the modem's place in `receiveModems`. A modem without an entry has everything connected. */
  receiveModemConnections?: readonly (ReceiveModemConnections | undefined)[];
}

/** What a device reported, in signal order. `index` is the modem's place in its list. */
export type RfChainEvent =
  | { device: 'modulator'; index: number; event: ModulatorEvent }
  | { device: 'frontEnd'; event: RfFrontEndEvent }
  | { device: 'receiveModem'; index: number; event: ReceiveModemEvent };

export interface RfChainSnapshot {
  modulators: { state: ModulatorState; memory: ModulatorMemory }[];
  frontEnd: RfFrontEndSnapshot;
  receiveModems: { state: ReceiveModemState; memory: ReceiveModemMemory }[];
}

/** The carriers that leave these modems now, to the up-converter and in loopback. */
export function transmitCarriers(modulators: readonly Modulator[], connections: RfChainInput['modulatorConnections'] = []): RfFrontEndInput['transmit'] {
  const of = (isLoopback: boolean) =>
    modulators.flatMap((m, i) => (m.state.isLoopback === isLoopback && (isLoopback || connections[i]?.isIfConnected !== false) && m.output) || []);
  return { carriers: of(false), loopbackCarriers: of(true) };
}

export class RfChain {
  constructor(
    readonly frontEnd: RfFrontEnd,
    readonly modulators: readonly Modulator[] = [],
    readonly receiveModems: readonly ReceiveModem[] = []
  ) {}

  /** Advances the chain by one 1/60 s step, in signal order. Returns what the devices reported. */
  update({ hasModemSupply, modulatorConnections = [], receiveModemConnections = [], ...input }: RfChainInput): RfChainEvent[] {
    const events: RfChainEvent[] = [];
    this.modulators.forEach((m, index) => {
      for (const event of m.update(modulatorConnections[index])) events.push({ device: 'modulator', index, event });
    });
    const transmit = transmitCarriers(hasModemSupply ? this.modulators : [], modulatorConnections);
    for (const event of this.frontEnd.update({ ...input, transmit })) events.push({ device: 'frontEnd', event });
    const line = this.frontEnd.receiveLine();
    this.receiveModems.forEach((m, index) => {
      const { hasSupply = true, hasReference, isIfConnected = true, line: other = line } = receiveModemConnections[index] ?? {};
      const event = m.update({ hasSupply: hasModemSupply && hasSupply, hasReference, line: isIfConnected ? other : openLine() });
      if (event) events.push({ device: 'receiveModem', index, event });
    });
    return events;
  }

  snapshot(): RfChainSnapshot {
    return {
      modulators: this.modulators.map((m) => m.snapshot()),
      frontEnd: this.frontEnd.snapshot(),
      receiveModems: this.receiveModems.map((m) => m.snapshot()),
    };
  }

  /** The chain must have as many modems as the saved one. */
  restore(saved: RfChainSnapshot): void {
    if (saved.modulators.length !== this.modulators.length || saved.receiveModems.length !== this.receiveModems.length) {
      throw new RangeError('the saved chain has another number of modems');
    }
    this.modulators.forEach((m, i) => m.restore(saved.modulators[i]));
    this.frontEnd.restore(saved.frontEnd);
    this.receiveModems.forEach((m, i) => m.restore(saved.receiveModems[i]));
  }
}
