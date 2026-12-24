import type { Product, TuningWay } from '@klgs/equipment/receivers/product';
import { tuningRange } from '@klgs/equipment/receivers/products';
import type { GainStage, LossObservability, ReceiverSourceCapabilities } from './types.js';

export interface SourceOptions {
  /** False for a simulated one. */
  live: boolean;
  ways: readonly TuningWay[];
  /** Gain stages that the software never switches on, by name. */
  lockedStages?: readonly string[];
  loss: LossObservability;
}

/**
 * The product as a receiver of the RF environment. A real radio and a simulated one of the same product differ in `live`
 * and `deterministic` only. Null when a value that a receiver must have is not known.
 */
export function receiverCapabilities(product: Product, options: SourceOptions): ReceiverSourceCapabilities | null {
  const { radio } = product;
  const range = tuningRange(product, options.ways);
  const rates = radio?.sampleRatesHz.value;
  const stages = radio?.gainStages.value;
  if (!radio || !range || !rates?.length || !stages) return null;
  return {
    role: 'master-capable',
    live: options.live,
    seekable: false,
    retunable: true,
    finite: false,
    deterministic: !options.live,
    tuneRangeHz: [range.minHz, range.maxHz],
    sampleRatesHz: rates.length === 1 ? rates[0]! : rates,
    basebandFiltersHz: radio.basebandFiltersHz.value ?? [],
    gainStages: stages.map((s): GainStage => ({
      name: s.name,
      ...('stepsDb' in s
        ? { minDb: Math.min(...s.stepsDb), maxDb: Math.max(...s.stepsDb), ...steps(s.stepsDb) }
        : { minDb: s.minDb, maxDb: s.maxDb, stepDb: s.stepDb }),
      ...(options.lockedStages?.includes(s.name) ? { locked: true } : {}),
    })),
    // A data sheet does not give the level at which a receiver is full
    level: 'unknown',
    clock: { frequencyErrorPpm: null, uncertaintyPpm: radio.clockErrorPpm.value },
    loss: options.loss,
  };
}

function steps(settings: readonly number[]): Pick<GainStage, 'stepDb' | 'stepsDb'> {
  const sorted = [...settings].sort((a, b) => a - b);
  const [first, ...rest] = sorted.slice(1).map((s, i) => s - sorted[i]!);
  if (first !== undefined && rest.every((d) => Math.abs(d - first) < 1e-6)) return { stepDb: first };
  return { stepDb: null, stepsDb: sorted };
}
