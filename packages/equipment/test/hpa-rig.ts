// An amplifier on one or more carriers, stepped on its own clock.
import { Hpa, type HpaEvent, type HpaInput, type HpaOptions, type HpaState } from '../src/hpa';
import { context, hpaCarriers } from './rigs';

export function hpaRig(options: HpaOptions = {}, state: Partial<HpaState> = {}, count = 1) {
  const host = context();
  const unit = new Hpa(host.ctx, { ...Hpa.defaultState(), ...state }, undefined, options);
  const input: HpaInput = { carriers: hpaCarriers(count, 0), cableLossDb: 0, isBucPowered: true, isBucMuted: false, isBucLoopback: false };
  const step = (steps = 1): HpaEvent[] => {
    const events: HpaEvent[] = [];
    for (let i = 0; i < steps; i++) {
      host.clock.step();
      events.push(...unit.update(input));
    }
    return events;
  };
  return { ...host, unit, input, step, seconds: (s: number) => step(Math.round(s * 60)) };
}

export const ON = { isHpaEnabled: true, isHpaSwitchEnabled: true };
