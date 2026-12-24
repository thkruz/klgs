import type { Basis, Port, SignalClass } from './types';

/** What a cable brings to a port. */
export interface PortSignal {
  signalClass: SignalClass;
  /** Total average power of all carriers, dBm. */
  levelDbm: number;
  /** Lower and upper end. Left out, the frequency is taken as right. */
  frequencyMHz?: readonly [number, number];
}

/** Why a port does not use a signal. */
export type UnusedReason = 'output' | 'signal-class' | 'frequency' | 'too-weak' | 'too-strong';

export interface PortEffect {
  /** Empty when nothing known speaks against it that the unit works with the signal. */
  unused: UnusedReason[];
  /** `unknown` where no limit is known that covers this signal. */
  harm: 'none' | 'damage' | 'unknown';
  /** The limit that decided, dBm, and where it comes from. Null with `unknown`. */
  limitDbm: number | null;
  basis: Basis | null;
}

const RADIO: readonly SignalClass[] = ['IF', 'RF', '10MHz'];

/**
 * What a signal does to a port, also one that is not made for it. It knows only the limits in the port's record, so harm to
 * an output is nearly always unknown: makers do not state it. DC on the cable is not looked at.
 */
export function signalAtPort(port: Port, signal: PortSignal): PortEffect {
  const { signalClass, levelDbm, frequencyMHz } = signal;
  if (!Number.isFinite(levelDbm)) throw new RangeError('levelDbm must be a number');
  const accepted = port.signalClass === null ? null : [port.signalClass, ...port.acceptsAlso];
  const isInRange = !frequencyMHz || !port.frequencyMHz || (frequencyMHz[0] >= port.frequencyMHz[0] && frequencyMHz[1] <= port.frequencyMHz[1]);
  const unused: UnusedReason[] = [];
  if (port.direction === 'out') unused.push('output');
  if (accepted && !accepted.includes(signalClass)) unused.push('signal-class');
  if (!isInRange) unused.push('frequency');
  // On an output, `levelDbm` is what the port puts out.
  const works = port.direction === 'out' ? null : port.levelDbm;
  if (works?.min != null && levelDbm < works.min) unused.push('too-weak');
  if (works?.max != null && levelDbm > works.max) unused.push('too-strong');

  const unknown: PortEffect = { unused, harm: 'unknown', limitDbm: null, basis: null };
  // A limit in dBm is for signals, and says nothing about mains or a data line.
  const isLimitFor = accepted !== null && (accepted.includes(signalClass) || (RADIO.includes(signalClass) && accepted.some((c) => RADIO.includes(c))));
  if (!isLimitFor) return unknown;
  const { damageDbm, damageBasis } = port;
  if (damageDbm !== null && levelDbm > damageDbm) return { unused, harm: 'damage', limitDbm: damageDbm, basis: damageBasis };
  // Below a limit is safe only for what the limit was given for.
  if (!isInRange) return unknown;
  if (damageDbm !== null) return { unused, harm: 'none', limitDbm: damageDbm, basis: damageBasis };
  if (works?.max != null && levelDbm <= works.max && accepted.includes(signalClass)) return { unused, harm: 'none', limitDbm: works.max, basis: works.basis };
  return unknown;
}
