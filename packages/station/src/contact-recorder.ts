import type { ContactRecord, PredictedPass } from './types';

/** Closed and open contacts kept. */
export const CONTACTS_KEPT = 50;
/** A contact ends when its predicted LOS is over and there was no signal for this long, ms. */
const CLOSE_AFTER_MS = 30_000;
/** A signal belongs to a pass this long before its AOS or after its LOS, ms. */
const PASS_SLACK_MS = 5 * 60_000;
/** Longer steps mean that the station did not run: running time and UTC, ms. UTC may run faster in a simulation. */
const MAX_STEP_RUN_MS = 10_000;
const MAX_STEP_UTC_MS = 60_000;
/** A smaller step back in UTC is a correction, ms. */
const MAX_BACK_MS = 10_000;

/** What the station reads in one step. */
export interface ContactReading {
  /** UTC that the predictions use. */
  nowMs: number;
  /** Running time of the station. */
  runMs: number;
  /** Null without a signal. */
  signal: { carrierDbm: number; marginDb: number } | null;
  /** From the encoders of the dish. */
  dishElevationDeg: number;
  /** The passes the station expects now, from the host. */
  passes: readonly PredictedPass[];
}

interface Entry {
  record: ContactRecord;
  /** Last moment with a signal. */
  signalAtMs: number | null;
  /** Time without a signal after the predicted LOS. It counts when the signal comes back. */
  trailingS: number;
  /** Streams with a frame in this contact. */
  streams: number[];
  /** Ids of the commands sent in this contact, and of those with an answer. */
  sentIds: number[];
  answeredIds: number[];
  rejectedIds: number[];
}

export interface ContactRecorderSnapshot {
  nextId: number;
  entries: Entry[];
}

const add = (list: number[], value: number): boolean => {
  if (list.includes(value)) return false;
  list.push(value);
  return true;
};

/** Writes down each contact of a station with one spacecraft from what the station itself can know. */
export class ContactRecorder {
  private nextId: number;
  private readonly entries: Entry[];
  private last: { nowMs: number; runMs: number } | null = null;

  constructor(saved?: ContactRecorderSnapshot) {
    this.nextId = saved?.nextId ?? 1;
    this.entries = structuredClone(saved?.entries ?? []);
  }

  /** Newest first. */
  records(max = CONTACTS_KEPT): ContactRecord[] {
    return this.entries.slice(-max).map(({ record }) => structuredClone(record)).reverse();
  }

  snapshot(): ContactRecorderSnapshot {
    return structuredClone({ nextId: this.nextId, entries: this.entries });
  }

  update(reading: ContactReading): void {
    const { nowMs, signal } = reading;
    const stepMs = this.step(reading);
    if (stepMs === null) this.resume(reading);
    const ongoing = this.open;
    if (ongoing && stepMs) this.addTime(ongoing, stepMs / 1000, reading);
    const entry = ongoing ?? this.begin(reading, stepMs !== null);
    if (!entry) return;
    if (signal) this.measure(entry, signal, reading);
    else if (nowMs - this.endMs(entry) >= CLOSE_AFTER_MS) this.close();
  }

  /** Time since the last step, ms. Null when the station did not run in between, or the clock was set. */
  private step({ nowMs, runMs }: ContactReading): number | null {
    const { last } = this;
    // The time from the spacecraft moves back a little when a new report corrects it. The recorder waits.
    if (last && nowMs < last.nowMs && last.nowMs - nowMs <= MAX_BACK_MS) {
      last.runMs = runMs;
      return 0;
    }
    this.last = { nowMs, runMs };
    if (!last || nowMs < last.nowMs || nowMs - last.nowMs > MAX_STEP_UTC_MS || runMs - last.runMs > MAX_STEP_RUN_MS) return null;
    return nowMs - last.nowMs;
  }

  /** After an interruption an open contact goes on only if it can still be the same one. */
  private resume({ nowMs, signal }: ContactReading): void {
    const entry = this.open;
    if (!entry) return;
    entry.record.interrupted = true;
    const sinceEndMs = nowMs - this.endMs(entry);
    const isEarlier = nowMs < (entry.record.predicted?.aosMs ?? entry.signalAtMs ?? 0) - PASS_SLACK_MS;
    if (isEarlier || sinceEndMs >= (signal ? PASS_SLACK_MS : CLOSE_AFTER_MS)) this.close();
  }

  /** `lost` is how many frames the sequence count of the stream says are missing before this one. */
  frameReceived(stream: number, lost: number): void {
    const entry = this.open;
    if (!entry) return;
    entry.record.downlinkFrames.received++;
    // What the first frame of a stream misses can be from the time between two contacts.
    if (!add(entry.streams, stream)) entry.record.downlinkFrames.lost += lost;
  }

  frameSent(): void {
    if (this.open) this.open.record.uplinkFrames.sent++;
  }

  commandSent(commandId: number): void {
    if (this.open && add(this.open.sentIds, commandId)) this.open.record.commands.sent++;
  }

  /** The answer counts for the last contact in which the command was sent. */
  commandAnswered(commandId: number, isRejected = false): void {
    const entry = this.entries.findLast((e) => e.sentIds.includes(commandId));
    if (!entry) return;
    if (add(entry.answeredIds, commandId)) entry.record.commands.acknowledged++;
    if (isRejected && add(entry.rejectedIds, commandId)) entry.record.commands.rejected++;
  }

  private get open(): Entry | null {
    const entry = this.entries.at(-1);
    return entry?.record.open ? entry : null;
  }

  private begin({ nowMs, signal, passes }: ContactReading, isContinuous: boolean): Entry | null {
    const near = passes.filter((p) => nowMs >= p.aosMs - PASS_SLACK_MS && nowMs <= p.losMs + PASS_SLACK_MS && !this.isRecorded(p, nowMs));
    const isInside = (p: PredictedPass) => nowMs >= p.aosMs && nowMs < p.losMs;
    const predicted = near.find(isInside) ?? (signal ? near[0] : undefined);
    if (!signal && !predicted) return null;
    const entry: Entry = {
      record: {
        id: this.nextId++, open: true, interrupted: !isContinuous, predicted: predicted ? { ...predicted } : null,
        measured: { aosMs: null, losMs: null, maxElevationDeg: null, peakCarrierDbm: null, peakMarginDb: null, minMarginDb: null },
        lockedS: 0, weakS: 0, noSignalS: 0,
        downlinkFrames: { received: 0, lost: 0 }, uplinkFrames: { sent: 0 }, commands: { sent: 0, acknowledged: 0, rejected: 0 },
      },
      signalAtMs: null, trailingS: 0, streams: [], sentIds: [], answeredIds: [], rejectedIds: [],
    };
    this.entries.push(entry);
    if (this.entries.length > CONTACTS_KEPT) this.entries.shift();
    return entry;
  }

  /** The last contact was this pass, also when a new schedule moved it a little. */
  private isRecorded(pass: PredictedPass, nowMs: number): boolean {
    const last = this.entries.at(-1)?.record.predicted;
    return !!last && nowMs >= last.losMs && pass.aosMs < last.losMs && pass.losMs > last.aosMs;
  }

  /** The predicted LOS or a later signal. */
  private endMs({ record, signalAtMs }: Entry): number {
    return Math.max(record.predicted?.losMs ?? 0, signalAtMs ?? 0);
  }

  private addTime(entry: Entry, stepS: number, { nowMs, signal }: ContactReading): void {
    const { record } = entry;
    if (signal) {
      record.noSignalS += entry.trailingS;
      entry.trailingS = 0;
      if (signal.marginDb >= 0) record.lockedS += stepS;
      else record.weakS += stepS;
    } else if (record.predicted && nowMs <= record.predicted.losMs) record.noSignalS += stepS;
    else entry.trailingS += stepS;
  }

  private measure(entry: Entry, { carrierDbm, marginDb }: NonNullable<ContactReading['signal']>, { nowMs, dishElevationDeg }: ContactReading): void {
    const { measured } = entry.record;
    entry.signalAtMs = nowMs;
    measured.aosMs ??= nowMs;
    // A dish that swings past the zenith was at the zenith.
    measured.maxElevationDeg = Math.max(measured.maxElevationDeg ?? -Infinity, Math.min(90, dishElevationDeg));
    measured.peakCarrierDbm = Math.max(measured.peakCarrierDbm ?? -Infinity, carrierDbm);
    measured.peakMarginDb = Math.max(measured.peakMarginDb ?? -Infinity, marginDb);
    measured.minMarginDb = Math.min(measured.minMarginDb ?? Infinity, marginDb);
  }

  private close(): void {
    const entry = this.open;
    if (!entry) return;
    entry.record.open = false;
    entry.record.measured.losMs = entry.signalAtMs;
  }
}
