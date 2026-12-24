/**
 * The RF front end: one of each module, run once per step in signal order, with values passed between them.
 */

import { Agc, type AgcCondition, type AgcMemory, type AgcState } from './agc';
import { Buc, type BucCondition, type BucInput, type BucMemory, type BucState } from './buc';
import type { EquipmentContext } from './context';
import { Coupler, type CouplerCondition, type CouplerMemory, type CouplerOutput, type CouplerState, type TapCarriers } from './coupler';
import { Gpsdo, type GpsdoCondition, type GpsdoMemory, type GpsdoState, type ReferenceDisturbance } from './gpsdo';
import { Hpa, type HpaCondition, type HpaEvent, type HpaInput, type HpaMemory, type HpaOptions, type HpaState } from './hpa';
import { IfFilter, type IfFilterCondition, type IfFilterMemory, type IfFilterState } from './if-filter';
import { Lnb, type LnbCondition, type LnbMemory, type LnbState } from './lnb';
import { NotchFilter, type NotchFilterCondition, type NotchFilterMemory, type NotchFilterState } from './notch-filter';
import { Omt, type OmtInput, type OmtMemory, type OmtState } from './omt';
import { openLine, type ReceiveLine } from './receive-modem';
import { gainToTapDb, noiseAtTapDbm, preAgcNoiseMw, type SignalPathState, totalRxGainDb } from './signal-path';
import type { AnalyzerLine } from './spectrum-analyzer';
import { TapPoint } from './tap-points';
import type { dBm, IfCarrier, RfCarrier } from './units';

/** Interconnect losses between the boxes, dB. A segment left out has none. */
export interface RfCableLosses {
  /** Transmitter to BUC (IF cable). */
  txIf?: number;
  bucToHpa?: number;
  hpaToFeed?: number;
  /** LNB to IF filter (IF cable). */
  rxIf?: number;
}

/**
 * A place where the receive IF can be open. `agcToModems` is behind the tap for the analyzer, so an analyzer on the
 * receive IF still sees the signal. `analyzerA` and `analyzerB` are the cables from the coupled ports.
 */
export type ReceiveIfSegment = 'lnbToFilter' | 'filterToAgc' | 'agcToModems' | 'analyzerA' | 'analyzerB';

export interface RfFrontEndInput {
  /** Null when no antenna is connected. */
  antenna: null | {
    isPowered: boolean;
    /** Receive carriers at the feed. */
    rxCarriers: readonly RfCarrier[];
    /** Antenna noise referred to the LNA input, K (sky, rain, spillover, sun and feed; see `noise.ts`). */
    noiseAtLnaK: number;
    /** Receiver noise figure assumed while the LNB is not running, dB (default 1). */
    fallbackReceiverNoiseFigureDb?: number;
    /** Feed angle, degrees. */
    polarizationDeg: number | null;
    isLoopback: boolean;
    /** Stowing or slewing, so an empty passband is expected. */
    isRepositioning: boolean;
    isLinearFeed?: boolean;
    xpdDb?: number;
  };
  transmit: {
    /** IF of the transmitters on air and feeding the BUC. */
    carriers: readonly IfCarrier[];
    /** IF of the transmitters on air and switched to IF loopback. */
    loopbackCarriers: readonly IfCarrier[];
  };
  gnss: {
    /** False imposes an outage on the GNSS signal, whatever the receiver's switch says. */
    isSignalAvailable: boolean;
    disturbance: ReferenceDisturbance | null;
  };
  plant: {
    isLnbSupplyPowered: boolean;
    /** Feed loss ahead of the LNA from faults outside the OMT, dB. */
    preLnaLossDb: number;
    /** Loss after the LNB on top of the IF cable, dB. */
    postLnaLossDb: number;
    /** False when the plant does not supply the AGC. Default true. */
    isAgcSupplyPowered?: boolean;
    /** Each is false when that unit gets no power, for example from a dead outlet or a broken supply cable. Default true. */
    isBucSupplyPowered?: boolean;
    isHpaSupplyPowered?: boolean;
    isGpsdoSupplyPowered?: boolean;
  };
  /** False: the station's 10 MHz does not reach this unit. Default true. The modems have theirs in `RfChainInput`. */
  references?: { buc?: boolean; lnb?: boolean };
  /** Cables that are off or broken. Behind one there is no signal, only the noise of the units that follow. Default none. */
  openIfSegments?: readonly ReceiveIfSegment[];
}

export type RfModuleName = 'omt' | 'buc' | 'hpa' | 'lnb' | 'filter' | 'notchFilter' | 'agc' | 'coupler' | 'gpsdo';

export type RfFrontEndEvent = { module: 'hpa' } & HpaEvent;

export type RfFrontEndCondition =
  | ({ module: 'buc' } & BucCondition)
  | ({ module: 'hpa' } & HpaCondition)
  | ({ module: 'lnb' } & (LnbCondition | { code: 'lnb.powered-off' }))
  | ({ module: 'filter' } & IfFilterCondition)
  | ({ module: 'notchFilter' } & NotchFilterCondition)
  | ({ module: 'agc' } & AgcCondition)
  | ({ module: 'coupler' } & CouplerCondition)
  | ({ module: 'gpsdo' } & GpsdoCondition);

interface Saved<State, Memory> {
  state: State;
  memory: Memory;
}

/** What modules hold from their last update outside their state and memory. */
interface Given {
  omt: OmtInput;
  buc: BucInput;
  hpa: HpaInput;
  agc: { isInputPowered: boolean; isRepositioning: boolean; hasSupply?: boolean };
  isBucPullingIn: boolean;
  isLnbPullingIn: boolean;
}

/** Everything the front end remembers, as plain data. Random stream positions belong to the host's registry. */
export interface RfFrontEndSnapshot {
  cables: RfCableLosses;
  omt: Saved<OmtState, OmtMemory>;
  buc: Saved<BucState, BucMemory>;
  hpa: Saved<HpaState, HpaMemory>;
  lnb: Saved<LnbState, LnbMemory>;
  filter: Saved<IfFilterState, IfFilterMemory>;
  notchFilter: Saved<NotchFilterState, NotchFilterMemory>;
  agc: Saved<AgcState, AgcMemory>;
  coupler: Saved<CouplerState, CouplerMemory>;
  gpsdo: Saved<GpsdoState, GpsdoMemory>;
  /**
   * The last step's input, what modules were given and put out. Saved as given, because commands between steps and
   * the reference's own update change what the same values would be if worked out again.
   */
  links: null | {
    input: RfFrontEndInput;
    given: Given;
    omt: Omt['outputs'];
    buc: RfCarrier[];
    hpa: RfCarrier[];
    hpaDistortion: RfCarrier[];
    lnb: IfCarrier[];
    lna: RfCarrier[];
    filter: IfCarrier[];
    notchFilter: IfCarrier[];
    agc: IfCarrier[];
  };
}

type Modules = Omit<RfFrontEndSnapshot, 'cables' | 'links'>;

/** A snapshot to put back. A module without memory starts from its settings. */
export type RfFrontEndRestore = {
  [M in keyof Modules]: { state: Modules[M]['state']; memory?: Modules[M]['memory'] };
} & {
  cables?: RfCableLosses;
  links?: RfFrontEndSnapshot['links'];
};

export class RfFrontEnd {
  cables: RfCableLosses;
  readonly omt: Omt;
  readonly buc: Buc;
  readonly hpa: Hpa;
  readonly lnb: Lnb;
  readonly filter: IfFilter;
  readonly notchFilter: NotchFilter;
  readonly agc: Agc;
  readonly coupler: Coupler;
  readonly gpsdo: Gpsdo;
  private input: RfFrontEndInput | null = null;
  private given: Omit<Given, 'isBucPullingIn' | 'isLnbPullingIn'> | null = null;

  constructor(ctx: EquipmentContext, saved?: RfFrontEndSnapshot, options: { hpa?: HpaOptions } = {}) {
    const from = saved && structuredClone(saved);
    this.cables = from?.cables ?? {};
    // Construction order is free: only a new OMT draws here.
    this.omt = new Omt(ctx, from?.omt.state, from?.omt.memory);
    this.buc = new Buc(ctx, from?.buc.state, from?.buc.memory);
    this.hpa = new Hpa(ctx, from?.hpa.state, from?.hpa.memory, options.hpa);
    this.lnb = new Lnb(ctx, from?.lnb.state, from?.lnb.memory);
    this.filter = new IfFilter(ctx, from?.filter.state && { ...from.filter.state });
    this.notchFilter = new NotchFilter(ctx, from?.notchFilter.state);
    this.agc = new Agc(ctx.clock, from?.agc.state, from?.agc.memory);
    this.coupler = new Coupler(from?.coupler.state);
    this.gpsdo = new Gpsdo(ctx, from?.gpsdo.state, from?.gpsdo.memory);
    // The filter reloads its setting when built. A fault written into the saved figures must survive.
    if (saved) this.filter.state = structuredClone(saved.filter.state);
    if (from?.links) this.resume(from.links);
  }

  /**
   * Puts a snapshot into this front end, keeping every module and state object. The snapshot's `links` replace what
   * is on the lines. Without them the lines keep what they carry until the next step, so restoring the values the
   * front end already has changes nothing. Clock and random streams are the host's to restore.
   */
  restore(saved: RfFrontEndRestore): void {
    const from = structuredClone(saved);
    this.cables = from.cables ?? {};
    this.omt.restore(from.omt);
    this.buc.restore(from.buc);
    this.hpa.restore(from.hpa);
    this.lnb.restore(from.lnb);
    this.filter.restore(from.filter);
    this.notchFilter.restore(from.notchFilter);
    this.agc.restore(from.agc);
    this.coupler.restore(from.coupler);
    this.gpsdo.restore(from.gpsdo);
    if (from.links) this.resume(from.links);
  }

  /** Advances the chain by one 1/60 s step. */
  update(input: RfFrontEndInput): RfFrontEndEvent[] {
    this.input = input;
    const { gnss, antenna, transmit, plant } = input;

    if (gnss.isSignalAvailable === this.gpsdo.isGnssOutage) this.gpsdo.setGnssSignalPresent(gnss.isSignalAvailable);
    // Reference timers that are due run before anything reads the reference.
    const gpsdo = { disturbance: gnss.disturbance, hasSupply: plant.isGpsdoSupplyPowered ?? true };
    this.gpsdo.beginStep(gpsdo);

    const buc = this.bucInput(input);
    this.buc.update(buc);
    const hpa = this.hpaInput(input);
    const events = this.hpa.update(hpa).map((e): RfFrontEndEvent => ({ module: 'hpa', ...e }));
    // After the HPA so transmit is current, and still ahead of the LNB on receive.
    const omt = this.omtInput(input);
    this.omt.update(omt);
    this.lnb.update({
      rfCarriers: this.omt.outputs.rx,
      loopbackCarriers: this.buc.state.isLoopback ? this.buc.outputs : [],
      reference: this.reference(input.references?.lnb),
      isSupplyPowered: plant.isLnbSupplyPowered,
      ifCableLossDb: this.rxIfLossDb(input),
    });
    this.filter.update({ carriers: this.isOpen('lnbToFilter') ? [] : this.lnb.outputs, loopbackCarriers: transmit.loopbackCarriers });
    this.notchFilter.update({ carriers: this.filter.outputs });
    const agc = {
      // An open connector still gives the detector the noise of its termination.
      isInputPowered: this.isOpen('filterToAgc') || (this.filter.state.isPowered && (this.isOpen('lnbToFilter') || this.lnb.isLivePowered)),
      isRepositioning: antenna?.isRepositioning ?? false,
      ...(plant.isAgcSupplyPowered === false && { hasSupply: false }),
    };
    this.agc.update({ carriers: this.isOpen('filterToAgc') ? [] : this.notchFilter.outputs, noiseMw: preAgcNoiseMw(this.pathState()), ...agc });
    this.given = { omt, buc, hpa, agc };
    this.coupler.update();
    this.gpsdo.update(gpsdo);
    return events;
  }

  private isOpen(segment: ReceiveIfSegment): boolean {
    return this.input?.openIfSegments?.includes(segment) ?? false;
  }

  cableLossDb(segment: keyof RfCableLosses): number {
    return Math.max(0, this.cables[segment] ?? 0);
  }

  /** The module state the signal path functions work on. */
  pathState(): SignalPathState {
    const { omt, lnb, filter, agc } = this;
    const antenna = this.input?.antenna ?? null;
    return {
      antenna: antenna && {
        isPowered: antenna.isPowered,
        noiseAtLnaK: antenna.noiseAtLnaK,
        fallbackReceiverNoiseFigureDb: antenna.fallbackReceiverNoiseFigureDb,
      },
      omt: { isPowered: omt.state.isPowered, insertionLossDb: omt.state.insertionLoss, excessRxInsertionLossDb: omt.excessRxInsertionLossDb },
      lnb: {
        isPowered: lnb.state.isPowered,
        isLivePowered: lnb.isLivePowered,
        gainDb: lnb.state.gain,
        noiseTemperatureK: lnb.state.noiseTemperature,
        compressionDb: lnb.isLivePowered ? lnb.compressionDb : 0,
      },
      filter: { isPowered: filter.state.isPowered, bandwidthMHz: filter.state.bandwidth, insertionLossDb: filter.state.insertionLoss },
      agc: { isBypassed: agc.state.isBypassed, currentGainDb: agc.state.currentGain, ...(this.input?.plant.isAgcSupplyPowered === false && { hasSupply: false }) },
      buc: { gainDb: this.buc.state.gain },
      hpa: { gainDb: this.hpa.state.gain },
      cables: { bucToHpaDb: this.cableLossDb('bucToHpa'), hpaToFeedDb: this.cableLossDb('hpaToFeed'), rxIfDb: this.rxIfLossDb(this.input) },
      noiseBand: this.noiseBand(),
      ...((this.isOpen('filterToAgc') || this.isOpen('lnbToFilter')) && { rxIfOpenBefore: this.isOpen('filterToAgc') ? 'agc' : 'filter' }),
    };
  }

  private rxIfLossDb(input: RfFrontEndInput | null): number {
    return this.cableLossDb('rxIf') + (input?.plant.postLnaLossDb ?? 0);
  }

  /** The IF filter's band: its fixed centre, or else the strongest received carrier it is following. */
  private noiseBand(): SignalPathState['noiseBand'] {
    const fixedMHz = this.filter.state.centerFrequency;
    const strongest = this.lnb.outputs.reduce<IfCarrier | null>((best, c) => (!best || c.power > best.power ? c : best), null);
    const centreHz = fixedMHz !== undefined ? fixedMHz * 1e6 : strongest?.frequency;
    if (centreHz === undefined) return undefined;
    return {
      centreHz,
      isDirectSampling: this.lnb.state.isDirectSampling ?? false,
      notches: this.notchFilter.state.isPowered ? this.notchFilter.state.notches : [],
    };
  }

  /** The carriers on the line at each tap point, as of the last step. */
  tapCarriers(): TapCarriers {
    return {
      [TapPoint.TX_IF]: this.input ? this.afterCable(this.input.transmit.carriers, 'txIf') : [],
      [TapPoint.TX_RF_POST_BUC]: this.buc.outputs,
      [TapPoint.TX_RF_POST_HPA]: this.hpa.outputs,
      [TapPoint.TX_RF_POST_OMT]: this.omt.outputs.tx,
      [TapPoint.RX_RF_PRE_OMT]: this.input?.antenna?.rxCarriers ?? [],
      [TapPoint.RX_RF_POST_OMT]: this.omt.outputs.rx,
      [TapPoint.RX_RF_POST_LNA]: this.lnb.lnaOutputs,
      [TapPoint.RX_IF]: this.agc.outputs,
    };
  }

  /** What a receive modem on the IF output gets, as of the last step. */
  receiveLine(): ReceiveLine {
    if (this.isOpen('agcToModems')) return openLine();
    const path = this.pathState();
    const gainDb = totalRxGainDb(path);
    const { centerFrequency, bandwidth, order } = this.filter.state;
    return {
      carriers: this.agc.outputs,
      noiseDbm: (bandwidthHz) => noiseAtTapDbm(path, TapPoint.RX_IF, bandwidthHz) + gainDb,
      driveTargetDbm: this.agc.state.targetLevel,
      filter: { centerHz: centerFrequency === undefined ? undefined : centerFrequency * 1e6, bandwidthHz: bandwidth * 1e6, order },
      notches: this.outputNotches(),
    };
  }

  /** The notches that shape the noise at the receive IF output. Behind a break after them there are none. */
  private outputNotches() {
    const { isPowered, notches } = this.notchFilter.state;
    return isPowered && !this.isOpen('filterToAgc') ? notches.filter((n) => n.enabled) : [];
  }

  /** The lines a spectrum analyzer on the two coupled ports sees, as of the last step. */
  tapLines(): { a: AnalyzerLine; b: AnalyzerLine } {
    const { tapPointA, tapPointB, couplingFactorA, couplingFactorB } = this.coupler.state;
    // The analyzer adds its own noise, which counts its terminated input.
    const open = (): AnalyzerLine => ({ carriers: [], noiseDbm: () => Number.NEGATIVE_INFINITY, couplingLossDb: 0, notches: [] });
    return {
      a: this.isOpen('analyzerA') ? open() : this.tapLine(tapPointA, couplingFactorA),
      b: this.isOpen('analyzerB') ? open() : this.tapLine(tapPointB, couplingFactorB),
    };
  }

  private tapLine(tapPoint: TapPoint, couplingFactorDb: number): AnalyzerLine {
    const path = this.pathState();
    const gainDb = gainToTapDb(path, tapPoint);
    const distortion = { [TapPoint.TX_RF_POST_HPA]: this.hpa.distortion, [TapPoint.TX_RF_POST_OMT]: this.omt.outputs.txDistortion } as Partial<TapCarriers>;
    return {
      carriers: [...(this.tapCarriers()[tapPoint] ?? []), ...(distortion[tapPoint] ?? [])] as (IfCarrier | RfCarrier)[],
      noiseDbm: (bandwidthHz) => noiseAtTapDbm(path, tapPoint, bandwidthHz) + gainDb,
      couplingLossDb: -couplingFactorDb,
      notches: tapPoint === TapPoint.RX_IF ? this.outputNotches() : [],
    };
  }

  /** What the two coupled ports deliver now. A broken cable behind a port does not change it. */
  get tapOutputs(): { a: CouplerOutput; b: CouplerOutput } {
    const taps = this.tapCarriers();
    return { a: this.coupler.outputA(taps), b: this.coupler.outputB(taps) };
  }

  get states() {
    return {
      omt: this.omt.state,
      buc: this.buc.state,
      hpa: this.hpa.state,
      lnb: this.lnb.state,
      filter: this.filter.state,
      notchFilter: this.notchFilter.state,
      agc: this.agc.state,
      coupler: this.coupler.state,
      gpsdo: this.gpsdo.state,
    };
  }

  /** What is wrong now, each entry naming its module. */
  conditions(): RfFrontEndCondition[] {
    const of = <M extends RfModuleName, C extends object>(module: M, found: readonly C[]) => found.map((c) => ({ module, ...c }));
    const off = this.lnb.state.isPowered ? [] : [{ code: 'lnb.powered-off' as const }];
    return [
      ...of('buc', this.buc.conditions()),
      ...of('hpa', this.hpa.conditions()),
      ...of('lnb', [...off, ...this.lnb.conditions()]),
      ...of('filter', this.filter.conditions()),
      ...of('notchFilter', this.notchFilter.conditions()),
      ...of('agc', this.agc.conditions()),
      ...of('coupler', this.coupler.conditions()),
      ...of('gpsdo', this.gpsdo.conditions()),
    ];
  }

  snapshot(): RfFrontEndSnapshot {
    return structuredClone({
      cables: this.cables,
      omt: this.omt.snapshot(),
      buc: this.buc.snapshot(),
      hpa: this.hpa.snapshot(),
      lnb: this.lnb.snapshot(),
      filter: this.filter.snapshot(),
      notchFilter: this.notchFilter.snapshot(),
      agc: this.agc.snapshot(),
      coupler: this.coupler.snapshot(),
      gpsdo: this.gpsdo.snapshot(),
      links: this.input &&
        this.given && {
        input: this.input,
        given: { ...this.given, isBucPullingIn: this.buc.isPullingIn, isLnbPullingIn: this.lnb.isPullingIn },
        omt: this.omt.outputs,
        buc: this.buc.outputs,
        hpa: this.hpa.outputs,
        hpaDistortion: this.hpa.distortion,
        lnb: this.lnb.outputs,
        lna: this.lnb.lnaOutputs,
        filter: this.filter.outputs,
        notchFilter: this.notchFilter.outputs,
        agc: this.agc.outputs,
      },
    });
  }

  /** Puts back what the last step left on the lines, and what each module was last given. */
  private resume(links: NonNullable<RfFrontEndSnapshot['links']>): void {
    const { input, given } = links;
    this.input = input;
    this.given = given;
    this.omt.outputs = links.omt;
    this.buc.outputs = links.buc;
    this.hpa.outputs = links.hpa;
    this.hpa.distortion = links.hpaDistortion;
    this.lnb.outputs = links.lnb;
    this.lnb.lnaOutputs = links.lna;
    this.filter.outputs = links.filter;
    this.notchFilter.outputs = links.notchFilter;
    this.agc.outputs = links.agc;

    this.gpsdo.resume({ disturbance: input.gnss.disturbance });
    this.omt.resume(given.omt);
    this.buc.resume(given.buc, given.isBucPullingIn);
    this.hpa.resume(given.hpa);
    this.lnb.resume(given.isLnbPullingIn);
    this.agc.resume(given.agc);
  }

  private omtInput(input: RfFrontEndInput): OmtInput {
    const { antenna } = input;
    return {
      rxCarriers: antenna?.rxCarriers ?? [],
      txCarriers: this.hpa.outputs,
      txDistortion: this.hpa.distortion,
      antenna: antenna && {
        polarizationDeg: antenna.polarizationDeg,
        isLoopback: antenna.isLoopback,
        isLinearFeed: antenna.isLinearFeed,
        xpdDb: antenna.xpdDb,
      },
      hpaToFeedLossDb: this.cableLossDb('hpaToFeed'),
      preLnaLossDb: input.plant.preLnaLossDb,
    };
  }

  private reference(isConnected = true) {
    const { isPresent, isWarmedUp, fractionalFrequencyError } = this.gpsdo.outputs;
    return { isPresent: isPresent && isConnected, isWarmedUp, fractionalFrequencyError };
  }

  private bucInput(input: RfFrontEndInput): BucInput {
    return { carriers: input.transmit.carriers, cableLossDb: this.cableLossDb('txIf'), reference: this.reference(input.references?.buc), hasSupply: input.plant.isBucSupplyPowered ?? true };
  }

  private hpaInput(input: RfFrontEndInput): HpaInput {
    const { isPowered, isMuted, isLoopback } = this.buc.state;
    return {
      carriers: this.buc.outputs,
      cableLossDb: this.cableLossDb('bucToHpa'),
      isBucPowered: isPowered,
      isBucMuted: isMuted,
      isBucLoopback: isLoopback,
      hasSupply: input.plant.isHpaSupplyPowered ?? true,
    };
  }

  private afterCable(carriers: readonly IfCarrier[], segment: keyof RfCableLosses): readonly IfCarrier[] {
    const lossDb = this.cableLossDb(segment);
    return lossDb === 0 ? carriers : carriers.map((c) => ({ ...c, power: (c.power - lossDb) as dBm }));
  }
}
