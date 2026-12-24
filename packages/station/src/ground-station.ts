import { Antenna, SignalOrigin, beamwidthDeg, dishReferenceHz } from '@klgs/equipment';
import type { AntennaRfMemory, AntennaRfState, Direction, DishConfig, EquipmentContext, Pedestal, PedestalConfig, RfFrontEnd, SystemNoise } from '@klgs/equipment';
import { PathEnvironment } from '@klgs/rf-environment';
import type { PathEnvironmentConfig, PathEnvironmentSaved } from '@klgs/rf-environment';
import { DishMount } from './dish-mount';
import type { DishMountSnapshot } from './dish-mount';
import { StationFrontEnd } from './front-end';
import type { FrontEndSnapshot, ReceiveSettings, TransmitSettings } from './front-end';
import { downlinkReading, linkCarrier } from './link';
import type { Channel, DownlinkReading } from './link';
import { SitePower } from './site-power';
import type { SiteDevice, SitePowerConfig, SitePowerSnapshot } from './site-power';
import { LOAD_OFF, STATION_FAULTS, STOW_INHIBIT } from './types';
import type { ReceiveChainView, StationEquipmentView, StationFault, StationSwitch, StationTruthView } from './types';
import { Weather } from './weather';
import type { WeatherConfig, WeatherSnapshot } from './weather';

/** Below this margin the receiver has no signal to report at all. */
const DETECT_DB = -3;

export interface GroundStationConfig {
  name: string;
  dish: Readonly<DishConfig>;
  pedestal: PedestalConfig;
  receive: ReceiveSettings;
  transmit: TransmitSettings;
  path: Readonly<PathEnvironmentConfig>;
  /** Rain that comes by itself. Default: none. */
  weather?: Readonly<WeatherConfig>;
  /** Default: `DEFAULT_SITE_POWER`. */
  sitePower?: Readonly<SitePowerConfig>;
}

/** The spacecraft as it really is now, from the station. The host joins it: the station knows no orbits and no missions. */
export interface StationTarget {
  direction: Direction;
  rangeKm: number;
  /** Received frequency over sent. */
  dopplerFactor: number;
  /** `eirpDbm` is toward the station, with every loss on the spacecraft taken off. */
  downlink: Channel & { eirpDbm: number };
  /** Whether the downlink is on. The reading in the output is what it gives when it is. */
  isTransmitting: boolean;
}

export interface GroundStationInput {
  /** Where the station's own ephemeris puts the spacecraft. The dish follows it. Null: a track holds; stow still moves. */
  predict: ((utcMs: number) => Direction) | null;
  /** Null while no spacecraft is modeled. */
  target: StationTarget | null;
  /** Frequency the uplink is tuned to. */
  uplinkHz: number;
  /** Frequency the receiver is tuned to. */
  downlinkHz: number;
  /** Replaces the station's own weather for this step. Default: what `weather` has. */
  rainRateMmH?: number;
  /** False takes the power from the equipment for this step, whatever the site's supplies give. Default true. */
  isPlantPowered?: boolean;
}

/** The uplink as it arrives where the spacecraft is, before its antenna. */
export interface UplinkArrival {
  /** As the station sends it, without Doppler. */
  frequencyHz: number;
  /** Power an isotropic antenna there would receive. */
  isotropicPowerDbm: number;
}

export interface GroundStationOutput {
  /** Actual pointing. */
  dish: Direction;
  /** Angle between the boresight and the true direction. Truth: a real station cannot read it. */
  pointingErrorDeg: number | null;
  /** Null when no signal can arrive or nothing can receive. */
  downlink: DownlinkReading | null;
  /** The receiver sees the carrier. */
  hasSignal: boolean;
  /** Null when no uplink can arrive or nothing is sent. */
  uplink: UplinkArrival | null;
}

export interface GroundStationSnapshot {
  /** Running time of the station, ms. A host continues its running clock from here. */
  runMs: number;
  frontEnd: FrontEndSnapshot;
  mount: DishMountSnapshot;
  antenna: { state: AntennaRfState; memory: AntennaRfMemory };
  environment: PathEnvironmentSaved;
  /** Not in a file from before the station had weather. It then has what its configuration says. */
  weather?: WeatherSnapshot;
  /** Not in a file from before the site had supplies of its own. They are then healthy. */
  sitePower?: SitePowerSnapshot;
}

/**
 * One ground station: dish and pedestal, front end, and the path to one spacecraft. The host calls `update` once per
 * step. `clock.runMs` is the running time of the equipment, `clock.nowMs` the UTC of the spacecraft and the prediction.
 */
export class GroundStation {
  readonly weather: Weather;
  readonly power: SitePower;
  private readonly antenna: Antenna;
  private readonly environment: PathEnvironment;
  private readonly mount: DishMount;
  private readonly front: StationFrontEnd;

  constructor(private readonly ctx: EquipmentContext, readonly config: GroundStationConfig, saved?: GroundStationSnapshot) {
    this.antenna = new Antenna(ctx, config.dish);
    this.environment = new PathEnvironment(ctx, config.path);
    this.mount = new DishMount(ctx, config.pedestal);
    this.front = new StationFrontEnd(ctx, config.receive, config.transmit, (device) => this.power.shedLoadOf(device) === null, () => this.mount.isAwayForStow);
    this.weather = new Weather(ctx, config.weather);
    this.power = new SitePower(ctx, config.sitePower);
    if (saved) this.restore(saved);
  }

  /** The front end's devices, for a host that operates or faults them. */
  get frontEnd(): RfFrontEnd {
    return this.front.equipment;
  }

  get pedestal(): Pedestal {
    return this.mount.pedestal;
  }

  receiveView(): ReceiveChainView {
    const view = this.front.receiveView();
    return { ...view, conditions: [...view.conditions, ...this.loadOff('lnb')] };
  }

  private loadOff(...devices: SiteDevice[]): string[] {
    return devices.some((d) => this.power.shedLoadOf(d) !== null) ? [LOAD_OFF] : [];
  }

  /** What the station's own panels show, apart from the receive chain. */
  equipmentView(): StationEquipmentView {
    const { power } = this;
    const transmit = this.front.transmitView(), dish = this.mount.view();
    return {
      transmit: { ...transmit, conditions: [...transmit.conditions, ...this.loadOff('buc', 'hpa'), ...(this.mount.isAwayForStow ? [STOW_INHIBIT] : [])] },
      power: {
        source: power.source, mainsAvailable: !power.hasFault('mains'), generator: power.generator,
        batteryPercent: Math.round(power.batteryCharge * 100), equipmentPowered: power.isPlantPowered,
        ...(power.loads.length > 0 ? { loads: power.loads } : {}),
      },
      dish: { ...dish, conditions: [...dish.conditions, ...this.loadOff('pedestal')] },
      rain: this.weather.gaugeReading(),
    };
  }

  /** What is really broken and how hard it really rains: for an instructor, never for an operator. */
  truthView(): StationTruthView {
    const { rainRateMmH, isRainPending } = this.weather;
    return { faults: STATION_FAULTS.filter((f) => this.hasFault(f)), rainRateMmH, rainPending: isRainPending };
  }

  /** An operator's switch. `mute` is on when the converter is muted. False: refused. */
  setSwitch(device: StationSwitch, isOn: boolean): boolean {
    if (device !== 'mute') return !(isOn && this.power.shedLoadOf(device) !== null) && this.front.setSwitch(device, isOn);
    this.front.setMuted(isOn);
    return true;
  }

  /** The host's mission clock was set to another time, for example by the first word of a craft after a restore. The dish drives on from where it is. */
  clockChanged(): void {
    this.mount.clockChanged();
  }

  /** False: refused, because the dish has no power or its control unit is broken or still starts up. */
  setDishMode(mode: 'stow' | 'track'): boolean {
    if (this.power.shedLoadOf('pedestal') !== null) return false;
    return mode === 'stow' ? this.mount.stow() : this.mount.track();
  }

  hasFault(fault: StationFault): boolean {
    if (fault === 'mains' || fault === 'generator') return this.power.hasFault(fault);
    return fault === 'pedestal' ? this.mount.isFaulted : this.front.hasFault(fault);
  }

  /** Breaks or repairs a part of the station. */
  setFault(fault: StationFault, isFaulted: boolean): void {
    if (fault === 'mains' || fault === 'generator') this.power.setFault(fault, isFaulted);
    else if (fault === 'pedestal') this.mount.isFaulted = isFaulted;
    else this.front.setFault(fault, isFaulted);
  }

  update(input: GroundStationInput): GroundStationOutput {
    const { dish } = this.config;
    const { target } = input;
    const hasSitePower = this.power.update();
    const isPlantPowered = hasSitePower && (input.isPlantPowered ?? true);
    this.front.start({ uplinkHz: input.uplinkHz, isPlantPowered });
    this.mount.update(input.predict, { hasSupply: isPlantPowered && this.power.shedLoadOf('pedestal') === null, beamwidthDeg: beamwidthDeg(dish, dishReferenceHz(dish)), patternLossDb: (off) => this.antenna.pointingLossDb(off) });
    const pointingErrorDeg = target && this.mount.pedestal.separationDeg(target.direction);
    this.propagate({ ...input, isPlantPowered }, pointingErrorDeg ?? 0);
    const downlink = target && this.downlink(target);
    const uplink = target && this.uplink(target, pointingErrorDeg!);
    const hasSignal = !!target?.isTransmitting && downlink !== null && downlink.marginDb >= DETECT_DB;
    // After the budget: the link uses the last completed step of the front end.
    this.front.update({
      carrier: hasSignal ? linkCarrier('downlink', target!.downlink.frequencyHz, downlink!.carrierDbm, SignalOrigin.SATELLITE_RX, this.config.receive.polarization) : null,
      antennaNoiseK: this.systemNoise(input.downlinkHz, 0).antennaAtLnaK, uplinkHz: input.uplinkHz, isPlantPowered,
    });
    return { dish: this.mount.boresight, pointingErrorDeg, downlink, hasSignal, uplink };
  }

  /** Noise at the LNA input along the boresight, in the rain of the last step. */
  systemNoise(frequencyHz: number, receiverK: number): SystemNoise {
    return this.antenna.systemNoise({ ...this.environment.noiseInput(this.mount.boresight, frequencyHz), receiverK });
  }

  /** Carries both directions through the path and the dish. */
  private propagate({ target, rainRateMmH, isPlantPowered }: GroundStationInput, offAxisDeg: number): void {
    const { config } = this;
    this.environment.update({
      rainRateMmH: this.weather.update(rainRateMmH),
      sources: target ? [{
        ...this.path(target), kind: 'space',
        carriers: [linkCarrier('downlink', target.downlink.frequencyHz, target.downlink.eirpDbm, SignalOrigin.SATELLITE_RX, config.receive.polarization)],
      }] : [],
    });
    this.antenna.update({
      isLive: true, isLoopback: false, polarizationDeg: 0, windDePointingDeg: this.mount.pedestal.windDePointingDeg,
      rxArrivals: this.environment.arrivals.map((a) => ({ carrier: a.carrier, offAxisDeg })),
      txCarriers: isPlantPowered ? this.front.transmitted : [],
    });
  }

  private path({ direction, rangeKm, dopplerFactor }: StationTarget) {
    return { id: 'craft', direction, rangeKm, dopplerFactor };
  }

  private downlink(target: StationTarget): DownlinkReading | null {
    const [arrived] = this.antenna.rxOutputs;
    const { receiverK } = this.front;
    if (!arrived || receiverK === null) return null;
    return downlinkReading(arrived.power, this.systemNoise(target.downlink.frequencyHz, receiverK).systemK, target.downlink);
  }

  private uplink(target: StationTarget, offAxisDeg: number): UplinkArrival | null {
    const windDeg = this.mount.pedestal.windDePointingDeg;
    const [sent] = this.environment.uplink(this.antenna.txOutputs, {
      ...this.path(target), pointingLossDb: (frequencyHz) => this.antenna.pointingLossDb(offAxisDeg, frequencyHz, windDeg),
    });
    return sent ? { frequencyHz: this.antenna.txOutputs[0].frequency, isotropicPowerDbm: sent.power } : null;
  }

  snapshot(): GroundStationSnapshot {
    return structuredClone({
      runMs: this.ctx.clock.runMs(), frontEnd: this.front.snapshot(), mount: this.mount.snapshot(), antenna: this.antenna.snapshot(),
      environment: this.environment.snapshot(), weather: this.weather.snapshot(), sitePower: this.power.snapshot(),
    });
  }

  /** The host also restores its random streams, after it made the station, and continues its running clock from `runMs`. */
  restore(saved: GroundStationSnapshot): void {
    this.front.restore(saved.frontEnd);
    this.mount.restore(saved.mount);
    this.antenna.restore(saved.antenna);
    this.environment.restore(saved.environment);
    if (saved.weather) this.weather.restore(saved.weather);
    if (saved.sitePower) this.power.restore(saved.sitePower);
  }
}
