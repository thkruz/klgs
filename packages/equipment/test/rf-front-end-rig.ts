// Drives RfFrontEnd through the front end script.
import { SimulationClock } from '../src/clock';
import { randomStreams } from '../src/random';
import { RfFrontEnd, type RfFrontEndInput, type RfFrontEndSnapshot } from '../src/rf-front-end';
import { externalNoiseDbm, gainToTapDb, noiseAtTapDbm, systemNoiseK } from '../src/signal-path';
import { CABLES, type Driver, line, newWorld, pickState, STATE_KEYS, TAPS, type World } from './rf-front-end-script';

export const toInput = (world: World, isGnssAvailable = true): RfFrontEndInput =>
  structuredClone({
    antenna: world.antenna,
    transmit: { carriers: world.txCarriers, loopbackCarriers: world.ifLoopbackCarriers },
    gnss: { isSignalAvailable: isGnssAvailable, disturbance: null },
    plant: { isLnbSupplyPowered: true, preLnaLossDb: 0, postLnaLossDb: 0 },
  }) as unknown as RfFrontEndInput;

export function rig(seed = 1234, saved?: RfFrontEndSnapshot) {
  const clock = new SimulationClock();
  const random = randomStreams(seed);
  const rf = new RfFrontEnd({ clock, random }, saved);
  return { clock, random, rf };
}

export function command(rf: RfFrontEnd, name: string, value?: unknown): void {
  const v = value as never;
  const ops: Record<string, () => unknown> = {
    engineering: () => rf.coupler.setEngineeringMode(v),
    gpsdoPower: () => rf.gpsdo.setPower(v),
    gpsdoWarmup: () => (rf.gpsdo.state.warmupTimeRemaining = v),
    gnssSwitch: () => rf.gpsdo.setGnssSwitch(v),
    lnbPower: () => rf.lnb.setPower(v),
    lnbGain: () => (rf.lnb.state.gain = v),
    bucUnlock: () => (rf.buc.state.isExtRefLocked = false),
    bucGain: () => rf.buc.setGain(v),
    bucMute: () => (rf.buc.state.isMuted = v),
    bucPower: () => (rf.buc.state.isPowered = v),
    bucLoopback: () => (rf.buc.state.isLoopback = v),
    notch: () => rf.notchFilter.setNotch(0, v),
    filterBandwidth: () => rf.filter.setBandwidthIndex(v),
    hpaPower: () => rf.hpa.setPower(v),
    hpaToggle: () => rf.hpa.toggleOutput(),
    hpaBackOff: () => rf.hpa.setBackOff(v),
    omtLoss: () => (rf.omt.state.insertionLoss = v),
    agcBypass: () => (rf.agc.state.isBypassed = v),
  };
  if (!ops[name]) throw new Error(`unknown command ${name}`);
  ops[name]();
}

export function sample(rf: RfFrontEnd) {
  const path = rf.pathState();
  const taps = rf.tapCarriers();
  return {
    states: Object.fromEntries(Object.entries(STATE_KEYS).map(([m, keys]) => [m, pickState(rf.states[m as keyof typeof STATE_KEYS] as never, keys)])),
    lines: TAPS.map((tap) => line(taps[tap])),
    notch: line(rf.notchFilter.outputs),
    ifFilter: line(rf.filter.outputs),
    lnb: line(rf.lnb.outputs),
    coupled: TAPS.map((tap) => {
      const before = rf.coupler.state.tapPointA;
      rf.coupler.setTapPointA(tap);
      const out = rf.tapOutputs.a;
      rf.coupler.setTapPointA(before);
      return out;
    }),
    systemNoiseK: systemNoiseK(path),
    externalNoise: externalNoiseDbm(path),
    noise: TAPS.map((tap) => noiseAtTapDbm(path, tap, 1e6)),
    gain: TAPS.map((tap) => gainToTapDb(path, tap)),
  };
}

type Station = ReturnType<typeof rig>;

/** Saves a station through JSON, as a host would, and builds a new one from the save. */
export function reload({ clock, random, rf }: Station, seed = 1234): Station {
  const save = JSON.parse(JSON.stringify({ steps: Math.round((clock.runMs() * 60) / 1000), random: random.snapshot(), rf: rf.snapshot() }));
  const next = rig(seed, save.rf);
  next.clock.step(save.steps);
  next.random.restore(save.random);
  return next;
}

/** With `onReload`, the station is saved and rebuilt before every command and every run. */
export function rfFrontEndDriver(onReload?: (before: RfFrontEnd, after: RfFrontEnd) => void): Driver {
  let station = rig();
  let { clock, rf } = station;
  const cycle = () => {
    if (!onReload) return;
    const next = reload(station);
    onReload(station.rf, next.rf);
    station = next;
    ({ clock, rf } = next);
  };
  rf.cables = { ...CABLES };
  const world = newWorld();
  let isGnssAvailable = true;
  return {
    world,
    run(seconds) {
      cycle();
      for (let n = Math.max(1, Math.round(seconds * 60)); n > 0; n--) {
        clock.step();
        rf.update(toInput(world, isGnssAvailable));
      }
    },
    op(name, value) {
      cycle();
      // The outage is given between steps, where its timers start in the original; the input then agrees with it.
      if (name === 'gnssSignal') rf.gpsdo.setGnssSignalPresent((isGnssAvailable = value as boolean));
      else command(rf, name, value);
    },
    sample: () => sample(rf),
  };
}
