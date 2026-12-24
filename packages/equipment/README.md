# @klgs/equipment

Headless simulated ground station equipment. It imports `rftk` for RF math and no other package.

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

## Amplifier protection

`Hpa` takes `HpaOptions` as its fourth argument, and `RfFrontEnd` takes `{ hpa }` as its third. They are station settings: not in `state` or a snapshot, and a restore keeps them. Without them the amplifier has no limit, trip or warm-up.

| Setting | Meaning |
| --- | --- |
| `limitDbm` | Level control holds the total average output at this. A setting up to 0.05 dB over it passes. |
| `tripDbm` | Total output over this for 200 ms and at least 3 readings trips the amplifier. The trip latches until reset. Set it more than 0.05 dB above `limitDbm`. |
| `inputLimitDbm` | A trip with the input over this lists `input-overdrive`. |
| `warmup.coldMs` | Warm-up from cold, and the most ever owed. |
| `warmup.briefInterruptionMs` | A shorter power loss adds no warm-up (default 5000). |
| `warmup.perTimeOff` | Warm-up added per unit of time off (default 1.5, a modeling assumption). |

| Reading | Values |
| --- | --- |
| `operatingState` | `off`, `warming`, `standby`, `transmit` |
| `warmupRemainingMs` | 0 when warm. With power off, what it would need if power came back now. |
| `isEnableRequested` | The output switches on when the warm-up ends. |
| `isLimiting` | Level control is holding the output at the limit. |
| `trip` | `null` or `{ levelDbm, causes }` |
| `resetBlockReason` | `null`, `unpowered`, `above-trip-level` |
| `notReadyReason` | `null`, `unpowered`, `tripped`, `warming`, `output-off` |

Trip causes are `level-control-off`, `input-overdrive`, `drive-above-control-range` and `level-control-fault`. The last one means that none of the others applies.

The warm-up and the trip timer count on the run clock, so a loaded station must continue the clock of its save. To cancel a remembered
enable, use a directive. Writing `state.isHpaEnabled = false` does not cancel it.

| Event from `update` | Condition while it lasts |
| --- | --- |
| `hpa.limiting` `{ limitDbm }`, once per episode | `hpa.output-limited` `{ limitDbm }` |
| `hpa.high-power-trip` `{ levelDbm, causes }` | `hpa.high-power-trip` `{ levelDbm, causes }` |
| `hpa.enabled-after-warmup` | none |

| Directive | Result |
| --- | --- |
| `toggleOutput()` | `hpa.enable-blocked-tripped` while tripped. While warming, `hpa.enable-requested` or `hpa.enable-request-withdrawn`. |
| `withdrawEnableRequest()` | `hpa.enable-request-withdrawn`, or `null` with nothing requested. Works with the power off too. |
| `resetTrip()` | `hpa.trip-reset`, or `hpa.trip-reset-refused` with the reason. `null` with nothing tripped. The output stays off. |
| `setLimiterFailed(isFailed)` | Fault: level control ignores the limit. Saved in memory. |

## Restoring into a running station

`rfFrontEnd.restore(snapshot)`, and `restore({ state, memory })` on each module, put a snapshot into objects already in use. A save synced back into a host, or loaded over it, does not rebuild them.

- Every module keeps its `state` object. Its values are replaced by copies of the saved ones, and a setting the save does not have goes back to its default or is removed.
- A module given no `memory` starts from its settings, as its constructor does. An OMT then draws a new isolation figure.
- What is on the lines stays until the next step, so restoring the current values never empties an output. A front end snapshot with `links` puts those back instead.
- The clock and the random streams belong to the host, which restores them itself.

## Antenna pedestal and step track

`Pedestal` is the servo and its control unit: power, the STOW, MAINT, MANUAL and PROGRAM TRACK modes, staged commands, travel limits, rate and acceleration limits, wind de-pointing and lock. It owns a `StepTrack`, which climbs the beacon C/N with az/el offsets on top of program track.

- The host passes the predicted direction and the beacon C/N. The pedestal is never told where the target really is.
- Antenna gain and pattern are not in it. The host passes the -3 dB beamwidth and `patternLossDb(offAxisDeg)` at the tracking frequency.
- `setAzimuth`, `setElevation` and the `adjust` methods command the servo in MANUAL. Only `placeAt` moves the dish at once, for a setup or a restore.
- Commands outside the travel raise a fault and do not move the dish. A track that reaches the end of the azimuth travel goes back a turn; without a turn in range it stops there with a fault. A track waits at the end of the elevation travel.
- After power-on and after a plant outage the control unit takes 3 s to start. After an outage it goes back to its mode and target by itself.
- `windDePointing` grows with the square of the wind speed, as the load does. It is one number for the whole dish: it does not depend on where the wind comes from or on the elevation.
- Wind de-pointing has a random direction, so it is not added to the encoder angles. `offAxisDeg(direction)` combines it with the separation in quadrature.
- A clock jump is `clock.nowMs()` moving more than 250 ms further than `clock.runMs()` in one step. The servo then spends that time at its rate limit. This is the one place a module reads `nowMs()` for behavior.
- A host with its own state format passes a `PedestalState` and a `StepTrackState` of accessors (`PedestalHost`). `frameMs`, `onArrival`, `onTrackLockChange` and `runDueTimers()` let it step the pedestal and report from its own event system.

## The antenna's RF side

`Antenna` takes a dish description (`DishConfig`) and applies it to carriers. `dish.ts` holds the same math as plain functions: gain, pattern, pointing loss, beamwidth, feed loss and polarization mismatch.

- The gain comes from an `AntennaPattern`. The default is `dishPattern(config)`. `wirePattern` describes a Yagi, helix or patch by its gain, beamwidth and front-to-back ratio, and a host can write its own for a scanned array. A pattern that is a mask (flat sidelobe floor) must also give `groundNoiseGainDbi`.
- `measureBeacon` is the tracking receiver: it measures the strongest carrier in its search band against the noise and the other carriers in its tracking bandwidth.
- `LinkEncryptor` encrypts the uplink and decrypts the downlink with one traffic key. It models the life of the key, a far end on another key, zeroize and the authentication tag, not the cipher.
- A receive carrier comes in with the power an isotropic antenna at the site would receive, so EIRP less path, gas and rain loss, and with the angle from boresight to its source. It leaves at the LNA input.
- A transmit carrier comes in at the feed and leaves as EIRP on boresight. The host takes `pointingLossDb` off for each direction.
- Path loss, gas and rain belong to the host. It passes gas and rain attenuation to the noise, G/T and C/N cost methods.
- Ground noise is `spilloverK` at the zenith. With `elevationDeg` in the noise input, the model adds what the pattern picks up at a lower elevation. `ground-noise.ts` sums the pattern in rings around boresight, and the part of each ring below a flat horizon sees 290 K instead of the sky. The S-band dish gets about 5 K more at 10 degrees, 10 K at 5 degrees and 45 K at 1 degree. The pattern is an envelope, so the figure is on the high side.
- `S_BAND_LEO_3M7` is a 3.7 m S-band dish for low orbit. Its values are assumed, apart from the LNA noise figure, whose source the code names.
- Wind counts once. The angle from `pedestal.offAxisDeg(direction)` already includes it, so leave `windDePointingDeg` at 0 when you use that angle.

## The demodulator

`Demodulator` reads one carrier out of the IF and decides whether it has lock. `modcod.ts` holds the thresholds and error rates and `adc.ts` the converter.
`readFrames` turns its result into frame sync, error rates and a channel quality, and `FrameDecoder` counts the frames that fail.

- The host passes the carriers at the AGC output, the noise at that point in any bandwidth, the IF filter and the notches. The demodulator does not hold the front end.
- Lock compares the effective Es/N0 with the threshold of the tuned modulation and coding. It acquires 0.5 dB above and drops 0.5 dB below. C/N is a reading only.
- It tunes to the widest carrier in its band, and prefers one with the modulation and coding it is set to. A carrier wider than its band is not seen.
- Two readings at the same run time are equal, so several pages can call `update` in one step.
- `afcStepHz(reading)` is how far to move the tuning. `ReceiveModem` does this for you. A host that uses the demodulator alone moves the tuning and calls `followTuning` so that the lock history stays.
- It stops at Es/N0 and lock. It does not decode frames.

## The spectrum analyzer

`RfFrontEnd.tapLines` gives the lines on the two coupled ports and `SpectrumTrace.sweep` turns them into a trace. `analyzerBandwidths` picks the filters and `instrumentNoiseDbm` the instrument's own noise.

- The display corrects for the coupler, so a weak coupling raises the instrument's noise and not the signal.
- A notch dips only the line it is on.
- The trace draws from the stream you pass. Use one of its own, so that a trace does not shift the draws of a device.

## The transponder

`operateTransponder` gives what a bent-pipe satellite sends back: the output of each carrier and the noise it picked up on the way.

## The modulator

`Modulator` is one transmit modem: start-up, carrier key, loopback, output budget, trips and an intermittent fault. `output` is the carrier that leaves it. The host puts it on the BUC input, or on the loopback input when `state.isLoopback` is set.

- `update()` returns what finished in this step, so a host can report it.
- The budget counts carrier power and bandwidth together. A keyed carrier over the budget trips the modem.

## A complete chain

`ReceiveModem` is a demodulator with its power switch, tuning and automatic frequency control. `update` returns `'locked'` or `'lock-lost'` when the lock changes. `RfFrontEnd.receiveLine()` makes its input.

`RfChain` runs one antenna's equipment in signal order: transmit modems, front end, receive modems. A station with several antennas has one chain for each. The antenna itself stays outside, because its input comes from the site.

- Update the antenna first and pass its carriers and noise to `chain.update`.
- `update` returns what the devices reported: `modulator` and `receiveModem` events with the modem's place in its list, and `frontEnd` events such as an amplifier trip.
- `hasModemSupply: false` stops every carrier and lock. A transmit modem keeps its settings and sends again when the supply returns. It does not start up again.

Faults of single cables and supplies are optional inputs of `chain.update`. Each one left out means that all is well.

| Input | Meaning |
|---|---|
| `modulatorConnections[i].isIfConnected` | False: the carrier of transmit modem `i` does not reach the up-converter. IF loopback still works. |
| `modulatorConnections[i].hasSupply` | False: the modem is dead. When the supply returns it starts up for 4 s, clears a trip and sends again if it was keyed. |
| `modulatorConnections[i].hasReference` | False: the modem runs on its own oscillator, off by `internalReferencePpm` of its configuration (default 1 ppm). |
| `receiveModemConnections[i].isIfConnected` | False: receive modem `i` sees only thermal noise. |
| `receiveModemConnections[i].line` | The cable of receive modem `i` comes from another front end, for example from a wrong AGC output. Pass that one's `receiveLine()`. |
| `receiveModemConnections[i].hasSupply` | False: it loses its lock. |
| `receiveModemConnections[i].hasReference` | False: it tunes on its own oscillator (default 0.06 ppm off). Such a small error rarely costs the lock. |
| `references.buc`, `references.lnb` | False: the 10 MHz does not reach this converter. It loses lock at once and drifts. |
| `openIfSegments` | Open places in the receive IF: `lnbToFilter`, `filterToAgc`, `agcToModems`, `analyzerA`, `analyzerB`. |
| `plant.isAgcSupplyPowered` | False: nothing leaves the AGC, also when it is bypassed. |
| `plant.isBucSupplyPowered`, `plant.isHpaSupplyPowered`, `plant.isGpsdoSupplyPowered` | False: the unit is dead. Its power switch stays where it is. |

- `conditions()` has `agc.no-supply`, `buc.no-supply`, `hpa.no-supply` or `gpsdo.no-supply` while the unit has no power. A unit that is switched off has no such condition.
- Do not write `state.isPowered` of the up-converter, the amplifier or the GPSDO to model a lost supply. `state.isPowered` says whether the unit runs, `isSwitchedOn` where its switch is and `hasSupply` whether it has power. `setPower` moves the switch, also while the supply is gone.
- When the supply returns, a unit that is switched on runs again without an operator. The GPSDO warms up from the start. The amplifier takes its output enable back, after its warm-up where it has one.
- An amplifier that has power while its up-converter has none switches itself off and stays off.
- `line` is the state of the other front end at its last step. Two chains that feed each other are one step apart.
- Behind an open `lnbToFilter` or `filterToAgc` the AGC sees thermal noise at 290 K and turns its gain up to the limit. The AGC's own noise figure is not modeled, so a real unit shows more.
- `agcToModems` is behind the analyzer's tap, so the analyzer still sees the signal. An open analyzer cable leaves only the analyzer's own noise.
- The IF loopback of the transmit modems joins at the filter, behind `lnbToFilter`.

## Mains power in a rack

`PowerFeed` tells which units have power through UPS, automatic transfer switch (ATS) and power strip. `isPowered(unit)` is what the other models take as their supply.

```ts
const feed = new PowerFeed(clock, {
  supplies: ['mains'],
  units: [
    { id: 'ups', kind: 'ups', battery: APC_SMT2200RM2U_BATTERY, outlets: ['Outlet 1'], inputs: { 'Input cord': 'mains' } },
    { id: 'modem', kind: 'load', watts: 100, inputs: { psu: 'ups/Outlet 1' } },
  ],
});
feed.update({ live: { mains: false } }); // once per step
feed.ups('ups').remainingMs;
```

- `live` names what is dead: a supply, an outlet or an input. A name that does not exist throws.
- A load with several inputs runs while one is live and draws in equal parts from the live ones. The equal parts are an assumption.
- A UPS switches to its battery at once. An ATS transfers within one step, so the units behind it do not notice, and goes back 30 s after its preferred input returned.
- An overloaded UPS does not trip, and the power that recharges its battery is not in the load.
- The supply of the whole site, with its generator, is `SitePower` in `@klgs/station`. Pass its state as one of the `supplies`.

## Radios

Each radio in `src/receivers` has one record, `<id>.json`: what its maker and its driver state, with the source of every value. The HackRF One and the RTL-SDR Blog V3 also have a receiver profile, `<id>.ts`, for how they behave. A profile reads its ranges, steps, rates and filters from the record, so software that uses the real radio and software that simulates it have the same limits.

```ts
import { identifyUsb, productById, tuningRange } from '@klgs/equipment/receivers/products';

const product = identifyUsb({ vendorId: '0bda', productId: '2838', manufacturer: 'RTLSDRBlog', product: 'Blog V4' });
tuningRange(product, ['tuner', 'upconverter']); // { minHz: 500000, maxHz: 1766000000 }
```

Every value in a record has a basis: `stated` means a public document that is named in `sources` or in `document`, `assumed` gives the reason in `note`, and `not-stated` is null.

- **Public sources only.** Nothing from a document that is confidential, needs an agreement, or was leaked.
- **Records are of products, not pieces.** What was measured on one unit belongs in a profile, marked as such. Serial numbers stay out.
- **No promises.** Whether some software can use a real one is for that software to say.
- `takesSampleRate(product, hz)` says whether the radio delivers a rate. The RTL-SDR Blog V3 has a gap from 300 001 to 900 000 S/s. The receiver model in `rftk/rx-frontend` knows only the lowest and the highest rate and accepts a rate in the gap, so ask first.
- `identifyUsb` never guesses. Most RTL-SDRs share one ID and do not name themselves, and give `rtl2832u-generic`.
- `receiverCapabilities` in `@klgs/rf-environment/product-source` makes a receiver of a record. `stationModel` in `@klgs/station-plan` gives its connections.

To add a radio, write its `<id>.json`, add it to the list in `products.ts`, and run `npx vitest run packages/equipment packages/station-plan`.

## Equipment

`src/hardware` holds a record for each other product of a ground station, such as amplifiers, converters, modems, switches and power equipment, in the same format as the radios. `category` says what kind a product is. These records name their documents in `document`, without a public address, so their `sources` are empty.

```ts
import { findProduct, listProducts } from '@klgs/equipment/hardware/products'; // radios and equipment
```

A record holds only what is the product's. What a station assumes or changes stays in its station plan.

`mains` on a supply input gives the power that the unit takes. `wattsKind` says whether the maker states it as `typical` or as the `maximum`, and `notes` says in which condition. `watts: null` means that no power is published, or only the rating of the power supply, a current or a VA figure. Do not read it as 0 W. Two inputs of one unit share the power.

## Receiver profiles

`src/receivers` describes two receive-only radios for the sample-level receiver model in `rftk/rx-frontend` (Experimental): gain steps, noise, clipping, frequency error, passband and 8-bit output.

- **RTL-SDR Blog V3.** One unit, about +/-2 dB absolute. Passband, DC offset and the broadband clip level come from that unit receiving off-air on 2026-12-17, uncalibrated; the rest of the measurements from a signal generator and terminated-input runs. The +/-2 dB does not cover direct sampling (assumed full scale) or tuning below 30 MHz (response held). Unit-to-unit spread, cold start and the response above 340 MHz are not measured. The clock error is an assumed typical value.
- **HackRF One.** Estimated from published documents (MAX2837 revisions, not r9). No unit has been measured. Levels are about +/-10 dB: use it for how the controls act, not for absolute power. Overload ahead of the converter is reported by `hackrfOneInputLimits`, not applied to the samples.

The main index does not export them, so only code that imports a profile needs `rftk/rx-frontend`.

```ts
import { ReceiverFrontend } from 'rftk/rx-frontend';
import { RTLSDR_BLOG_V3 } from '@klgs/equipment/receivers/rtlsdr-blog-v3';
import { hackrfOneProfile } from '@klgs/equipment/receivers/hackrf-one';

const rtlsdr = new ReceiverFrontend({ profile: RTLSDR_BLOG_V3, sampleRateHz: 2.4e6, centreHz: 435e6, gainDb: 29.7, seed: 1, reference: { kind: 'dbm', fullScaleDbm: -30 } });

// A HackRF One profile holds for one tuning, rate, amplifier, LNA and filter setting. Build a new one after a change.
const setting = { centreHz: 435e6, sampleRateHz: 10e6, ampOn: false, lnaDb: 16 };
const hackrf = new ReceiverFrontend({ profile: hackrfOneProfile(setting), sampleRateHz: setting.sampleRateHz, centreHz: setting.centreHz, gainDb: 16, seed: 1, reference: { kind: 'dbm', fullScaleDbm: -30 } });
```
