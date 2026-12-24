# @klgs/spectrum-plan

Gives the carriers of a group of satellites their frequencies, and checks them for interference. It takes plain data and returns plain data. It simulates nothing.

```ts
import { planSpectrum, readSpectrumPlan } from '@klgs/spectrum-plan';

const input = readSpectrumPlan(JSON.parse(text)); // throws SpectrumPlanError with the wrong field
const { assignments, findings } = planSpectrum(input);
// assignments: { id, satellite, channel, uplinkHz, downlinkHz, bandwidthHz, fixed, cniDb }
// findings:    { code: 'carrier-overlap', severity: 'error', satellites, carriers, values, fix }
```

`CODES` lists every code with its severity and meaning. Wording for a reader belongs to the product, and so does the decision to stop on an error: nothing is thrown for a plan with faults. `planSpectrum` throws `SpectrumPlanError` only for a dish whose gain, size or frequency the named pattern does not cover.

## The input

The format is `klgs-spectrum-plan/1`. The types are in [`src/types.ts`](src/types.ts). The reader is strict: it refuses a field that it does not know.

- **Satellites** have a longitude, or `moving: true`. A repeater is described as in `REPEATER.md` of klsat, and such a description can be used here as it is. `ownCarriers` are those that start or end at the satellite, such as a beacon, telemetry or commands.
- **Dishes** are single antennas on the ground, with their gain and pattern. In code, `pattern` can be the function that a simulation uses for its dish, so that both agree.
- **Carriers** go through a channel. `bandwidthHz` is all that a carrier occupies, with its guard band.
- **`simultaneous`** names the pairs with a moving satellite that one dish can have in its beam at the same time. The caller works out the passes.
- **`limits`** are the rules to check against. This package has no table of them. Without a limit, the result says that the point was not checked. `coLocatedDeg` is 0 if it is left out: only satellites at the same longitude count as one position then.

## Assignment

Channels belong to the satellite and are never changed. A carrier with a frequency keeps it. The others are placed satellite by satellite, own carriers first, in the order of the input. Each gets the lowest free place in its channel where it has the C/(N+I) that it needs and no carrier before it loses what it needs. If there is no such place, it gets the lowest free one, and an error says what is missing. The places tried are both ends of the channel and those right above and below each carrier. A partial overlap with a distant satellite that would only work between two of these places is not found.

- The same input always gives the same plan.
- A satellite at the end of the list moves nothing, unless it brings fixed frequencies: those are taken first. A new carrier on an earlier satellite can move carriers of later ones.
- Satellites at different positions can use the same frequencies. Only the calculated interference counts.
- Satellites that no dish separates share no frequencies in one polarization.

## Interference

C/(N+I) is worked out for carriers from ground to ground, over both hops: received noise, intermodulation, noise of the receiving dish, and every other carrier through the dish patterns, polarizations and overlaps.

- The beam of a satellite is taken to cover every dish at full level.
- `uplinkLossDb` and `downlinkLossDb` hold for everything in the direction of that satellite, so also for interference to and from satellites that no dish separates from it. For a satellite in another direction the loss is not known. It is taken as none, which gives the most interference.
- The power of a carrier is spread evenly over its bandwidth.
- A neighbor's uplink takes its part of the amplifier, but its intermodulation products are not counted. A strong intruder does more damage than the result says.
- The opposite polarization toward another satellite gets no credit unless `offAxisCrossPolarIsolationDb` is given.
- Between two beams of one satellite, or without `crossPolarIsolationDb`, the isolation is not known. That interference is left out, and a finding says so.
- Carriers of moving satellites are compared for overlap only.
- A carrier from a dish that is not given counts on the downlink with the full power of its channel, and not on the uplink. For an uncoordinated satellite, a finding says when interference is left out.

## Severity

| Severity | Meaning |
| --- | --- |
| `error` | The plan does not work. |
| `damage` | An `uncoordinated` satellite harms a carrier. Nothing is placed around such a satellite, and its interference is never an error of the plan. |
| `coordinate` | The operators of two networks would have to coordinate. The link can still work. |
| `not-checked` | Something that a check needs was not given. |

A `fix` was tried: it removes the finding and leaves no other carrier short that was not short before. It is one suggestion, not the only one. `null` means that none was found among other places in the channel, other channels of the satellite, up to 20 dB more power, and up to 10 degrees along the arc.
