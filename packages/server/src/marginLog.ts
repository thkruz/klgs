import type { LinkPrediction } from '@klgs/station';

/** The downlink margin of one moment. */
export interface MarginSample {
  /** Time of the mission. */
  utcMs: number;
  /** For the usual rate of the downlink. Null: no signal. */
  marginDb: number | null;
  /** Clock of the server: the mission can run many times faster. */
  atMs: number;
}
type Pass = Pick<LinkPrediction['pass'], 'aosMs' | 'losMs'>;

/** What the ground expects over a pass beside what its receiver measured. */
export interface LinkMargin {
  prediction: LinkPrediction | null;
  /** Time of the mission, by which the dish is pointed. Null without a modeled radio link. */
  nowMs: number | null;
  serverMs: number;
  /** What a rate below the usual one adds to the margin now, dB. The prediction and the samples are for the usual rate. */
  rateDb: number;
  measured: MarginSample[];
}

/** A new schedule can start in the middle of a pass. Its loss of signal says that it is the same one. */
const SAME_PASS_MS = 60_000;

export interface MarginLogSnapshot { losMs: number | null; samples: MarginSample[] }

/** The measured margins of one craft in one pass. The run file keeps them over a restart of the server. */
export class MarginLog {
  private losMs: number | null;
  private samples: MarginSample[];

  constructor(saved?: MarginLogSnapshot) { this.losMs = saved?.losMs ?? null; this.samples = saved?.samples.map((s) => ({ ...s })) ?? []; }

  snapshot(): MarginLogSnapshot { return { losMs: this.losMs, samples: this.samples.map((s) => ({ ...s })) }; }

  add(pass: Pass, sample: MarginSample) {
    if (!this.has(pass)) { this.losMs = pass.losMs; this.samples = []; }
    // A mission clock that went back replaces what was measured later than it now says, also when it is before the pass again.
    while (this.samples.length && this.samples[this.samples.length - 1].utcMs >= sample.utcMs) this.samples.pop();
    if (sample.utcMs >= pass.aosMs && sample.utcMs <= pass.losMs) this.samples.push(sample);
  }

  of(pass: Pass): MarginSample[] {
    return this.has(pass) ? this.samples.filter((s) => s.utcMs >= pass.aosMs) : [];
  }

  private has(pass: Pass) { return this.losMs !== null && Math.abs(pass.losMs - this.losMs) < SAME_PASS_MS; }
}
