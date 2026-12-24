import type { RadioView, TrackingPass } from '@klgs/mission/api';
import { writeTdm } from '@klgs/tracking-data';
import type { Observation, TdmSegment } from '@klgs/tracking-data';

export type TrackedTarget = TrackingPass['target'];

/** Passes kept, and samples of one pass. A longer pass loses every other sample. */
export const PASSES_KEPT = 20;
export const SAMPLES_KEPT = 1800;
/** A sample is due after this long in real time, or this long in mission time. */
const REAL_STEP_MS = 1000;
const MISSION_STEP_MS = 10_000;
/** A smaller step back of mission time is a correction: the recorder waits. A larger one is a clock that was set. */
const MAX_BACK_MS = 30_000;
/** A longer silence in mission time is another pass, also when a restarted server counts its contacts from 1 again. */
const MAX_GAP_MS = 5 * 60_000;

/** One moment as the station measures it. */
interface Sample { utcMs: number; azDeg: number; elDeg: number; receiveHz: number; carrierDbw: number; cn0DbHz: number }

interface Pass {
  id: string; target: TrackedTarget; station: string; craft: string;
  /** Mission clock and contact of the station. Another of either is another pass. */
  clock: string; contact: number;
  /** Frequency the craft transmits on, without Doppler. */
  transmitHz: number;
  samples: Sample[];
}

/** What the recorder gets. It has no access to the truth of the simulation. */
export interface TrackingReading {
  target: TrackedTarget; station: string; craft: string;
  /** Real time of the server. */
  nowMs: number;
  /** Mission time, null while it is unknown. */
  utcMs: number | null;
  clock: string; contact: number;
  radio: RadioView;
}

type Line = { pass: Omit<Pass, 'samples'> } | { id: string; s: number[] };

/** Records what the station measures while its receiver is locked, one pass at a time, and gives it out as tracking data. */
export class TrackingRecorder {
  private passes: Pass[] = [];
  private readonly counts: Record<TrackedTarget, number> = { sim: 0, phone: 0 };
  private readonly sampledAtMs: Partial<Record<TrackedTarget, number>> = {};

  /** `write` adds one line to the log of the session. */
  constructor(private readonly write: (line: string) => void = () => undefined) {}

  record(r: TrackingReading): void {
    const { radio, utcMs } = r; const { dish, carrierDbm, ebN0Db, dopplerHz } = radio;
    if (utcMs === null || radio.state !== 'locked' || !dish || carrierDbm === null || ebN0Db === null || dopplerHz === null) return;
    let pass = this.passes.findLast((p) => p.target === r.target);
    const last = pass?.samples.at(-1);
    if (!pass || !last || pass.clock !== r.clock || pass.contact !== r.contact || utcMs < last.utcMs - MAX_BACK_MS || utcMs > last.utcMs + MAX_GAP_MS) {
      const head = { id: `${r.target}-${this.counts[r.target] + 1}`, target: r.target, station: r.station, craft: r.craft, clock: r.clock, contact: r.contact, transmitHz: radio.frequencyHz };
      pass = this.open(head);
      this.write(JSON.stringify({ pass: head } satisfies Line));
    } else if (utcMs <= last.utcMs || (r.nowMs - (this.sampledAtMs[r.target] ?? -Infinity) < REAL_STEP_MS && utcMs - last.utcMs < MISSION_STEP_MS)) return;
    this.sampledAtMs[r.target] = r.nowMs;
    const sample: Sample = {
      utcMs: Math.round(utcMs), azDeg: dish.azDeg, elDeg: dish.elDeg, receiveHz: radio.frequencyHz + dopplerHz,
      carrierDbw: carrierDbm - 30, cn0DbHz: ebN0Db + 10 * Math.log10(radio.bitRateBps),
    };
    this.add(pass, sample);
    this.write(JSON.stringify({ id: pass.id, s: [sample.utcMs, sample.azDeg, sample.elDeg, sample.receiveHz, sample.carrierDbw, sample.cn0DbHz] } satisfies Line));
  }

  /** Puts back the passes of an earlier run from its log. A line that a killed server left half written is skipped. */
  restore(log: string): void {
    for (const text of log.split('\n')) {
      try {
        const line = JSON.parse(text) as Line;
        if ('pass' in line) { this.open(line.pass); continue; }
        const pass = this.passes.find((p) => p.id === line.id);
        const [utcMs, azDeg, elDeg, receiveHz, carrierDbw, cn0DbHz] = line.s;
        if (pass) this.add(pass, { utcMs, azDeg, elDeg, receiveHz, carrierDbw, cn0DbHz });
      } catch { /* not a whole line */ }
    }
  }

  private open(head: Omit<Pass, 'samples'>): Pass {
    const pass: Pass = { ...head, samples: [] };
    this.counts[head.target] = Math.max(this.counts[head.target], Number(head.id.split('-')[1]));
    this.passes.push(pass);
    if (this.passes.length > PASSES_KEPT) this.passes.shift();
    return pass;
  }

  private add(pass: Pass, sample: Sample) {
    pass.samples.push(sample);
    // The newest sample always stays.
    if (pass.samples.length > SAMPLES_KEPT) pass.samples = pass.samples.filter((_, i, all) => (all.length - 1 - i) % 2 === 0);
  }

  /** Oldest first. */
  list(): TrackingPass[] {
    return this.passes.filter((p) => p.samples.length).map((p) => ({
      id: p.id, target: p.target, startUtcMs: p.samples[0].utcMs, endUtcMs: p.samples.at(-1)!.utcMs, samples: p.samples.length,
      maxElevationDeg: p.samples.reduce((max, s) => Math.max(max, Math.min(90, s.elDeg)), -90),
    }));
  }

  /** A tracking data message with one segment per pass, or null when no pass matches. `fromMs` and `toMs` pick passes with a part in that time. */
  tdm(createdMs: number, only: { pass?: string | null; target?: string | null; fromMs?: number; toMs?: number } = {}): string | null {
    const passes = this.passes.filter((p) => p.samples.length && (!only.pass || p.id === only.pass) && (!only.target || p.target === only.target)
      && p.samples.at(-1)!.utcMs >= (only.fromMs ?? -Infinity) && p.samples[0].utcMs <= (only.toMs ?? Infinity));
    return passes.length ? writeTdm({ creationDate: createdMs, originator: 'KLGS', segments: passes.map(segment) }) : null;
  }
}

/** A name as the message can hold it: printable ASCII. */
const plain = (name: string) => name.replace(/[^\x20-\x7e]/g, '?').trim() || 'UNKNOWN';

function segment(p: Pass): TdmSegment {
  return {
    comments: ['Simulated data: the radio link is modeled', 'Angles from the dish encoders, time tags in mission time'],
    metadata: {
      TIME_SYSTEM: 'UTC', START_TIME: new Date(p.samples[0].utcMs).toISOString().slice(0, -1), STOP_TIME: new Date(p.samples.at(-1)!.utcMs).toISOString().slice(0, -1),
      PARTICIPANT_1: plain(p.station), PARTICIPANT_2: plain(p.craft), MODE: 'SEQUENTIAL', PATH: '2,1', ANGLE_TYPE: 'AZEL',
    },
    // The nominal frequency once, so that a reader can work out the Doppler shift (3.3.2.1.3).
    observations: [{ time: p.samples[0].utcMs, keyword: 'TRANSMIT_FREQ_2', value: p.transmitHz } as Observation].concat(p.samples.flatMap((s): Observation[] => [
      { time: s.utcMs, keyword: 'ANGLE_1', value: s.azDeg },
      { time: s.utcMs, keyword: 'ANGLE_2', value: s.elDeg },
      { time: s.utcMs, keyword: 'RECEIVE_FREQ', value: s.receiveHz },
      { time: s.utcMs, keyword: 'CARRIER_POWER', value: s.carrierDbw },
      { time: s.utcMs, keyword: 'PC_N0', value: s.cn0DbHz },
    ])),
  };
}
