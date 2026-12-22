# @klgs/equipment

Headless simulated ground station equipment. It imports `rftk` for RF math and no other package except `@klgs/rf-environment`.

## How a module is built

`src/agc.ts` is the pattern. Every module follows these rules.

- **No globals.** The host passes an `EquipmentContext` with the clock and the named random streams. A module never reads the computer's clock, the DOM or an event bus.
- **Inputs are arguments.** `update(input)` receives everything the module needs from other devices. A module never holds a reference to another module. The chain that owns them passes values in signal order.
- **One `update` per step.** Behavior follows `clock.runMs()`, not the number of calls. The AGC is the exception and documents its fixed step.
- **Everything the device remembers can be saved.** Readings and settings are in `state`. Timers and hidden state are in `memory`. `snapshot()` returns both as plain data, and the constructor accepts them. A pending event is a due time in `memory`, never a callback.
- **Problems are codes.** `conditions()` returns typed codes with values. Wording belongs to the product.
- **Count each gain once.** A module changes a carrier's power only for its own gain or loss.

## The RF front end

`RfFrontEnd` owns one of each receive and transmit module and runs them once per step: OMT, BUC, HPA, LNB, IF filter,
notch filter, AGC, coupler, GPSDO. That order means the OMT transmits this step's HPA
output. Its antenna loopback returns the step before's. Reference timers that are due run
at the start of the step, so every module reads the same reference. `signal-path.ts` holds the gain and noise at each tap.

To continue a station after a restart, save three things: `rfFrontEnd.snapshot()`, the random streams' `snapshot()` and
the clock's step count.
