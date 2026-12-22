import { describe, expect, it } from 'vitest';
import { Coupler, type TapCarriers } from '../src/coupler';
import { TapPoint } from '../src/tap-points';
import { rf } from './rx-rig';

const lines = (at: Partial<Record<TapPoint, ReturnType<typeof rf>[]>>) =>
  Object.fromEntries(Object.values(TapPoint).map((tap) => [tap, at[tap] ?? []])) as unknown as TapCarriers;

describe('Coupler', () => {
  it('starts with port B on the receive IF and port A off', () => {
    const coupler = new Coupler();
    expect(coupler.state).toMatchObject({
      tapPointA: TapPoint.TX_IF,
      tapPointB: TapPoint.RX_IF,
      couplingFactorA: -30,
      couplingFactorB: -20,
      isActiveA: false,
      isActiveB: true,
      availableTapPointsA: [TapPoint.TX_IF, TapPoint.RX_IF],
      availableTapPointsB: [TapPoint.TX_IF, TapPoint.RX_IF],
    });
  });

  it('follows the enable switches', () => {
    const coupler = new Coupler();
    coupler.setEnabledA(true);
    coupler.setEnabledB(false);
    expect([coupler.state.isActiveA, coupler.state.isActiveB]).toEqual([true, false]);
  });

  it('offers every tap point in engineering mode', () => {
    const coupler = new Coupler();
    coupler.setEngineeringMode(true);
    expect(coupler.state.availableTapPointsA).toHaveLength(8);
    coupler.setEngineeringMode(false);
    expect(coupler.state.availableTapPointsB).toEqual([TapPoint.TX_IF, TapPoint.RX_IF]);
  });

  it('delivers the composite power less the coupling factor, at the strongest carrier', () => {
    const coupler = new Coupler();
    // Two equal carriers add 3.0103 dB; the weaker third one adds 0.1 mW to 2 mW.
    const taps = lines({ [TapPoint.RX_IF]: [rf('a', 1e9, 0), rf('b', 1.1e9, 0), rf('c', 1.2e9, -10)] });
    const out = coupler.outputB(taps);
    expect(out.frequency).toBe(1e9);
    expect(out.power).toBeCloseTo(10 * Math.log10(2.1) - 20, 9);
    expect(coupler.outputA(taps)).toEqual({ frequency: 0, power: -Infinity });
  });

  it('reports both ports on one tap', () => {
    const coupler = new Coupler();
    expect(coupler.conditions()).toEqual([]);
    coupler.setTapPointA(TapPoint.RX_IF);
    expect(coupler.conditions()).toEqual([{ code: 'coupler.same-tap', tapPoint: TapPoint.RX_IF }]);
  });
});
