# @klgs/station-plan

Checks how the equipment of a ground station is connected. It takes a station description as plain JSON and returns what is wrong as data. It simulates nothing.

```ts
import { checkStation, countFindings, readStationPlan } from '@klgs/station-plan';

const plan = readStationPlan(JSON.parse(text)); // throws StationPlanError with the wrong field
const findings = checkStation(plan);
// { code: 'trip-above-rating', severity: 'error', units: ['run', 'amplifier'], ports: ['run:A'], links: [], values: { ... } }
```

`CODES` lists every code with its meaning. Wording for a reader belongs to the product. The same plan always gives the same findings in the same order.

## The description

The format is `klgs-station-plan/1`. The types are in [`src/types.ts`](src/types.ts), and [`test/hilltop.ts`](test/hilltop.ts) has a complete small station.

- **Models** describe a product: its ports, and the paths inside it with their gain.
- **Units** are pieces of equipment of a model, with their settings.
- **Links** join two ports. `cable: "direct"` joins two parts without a cable.
- **Redundancy** names pairs of a primary unit and its backup.

Levels are the average power of all carriers together, in dBm. A loss is a negative gain. A value that is not known is null or left out. A rating says where it comes from: `stated`, `assumed` or `not-stated`.

`findUnknownReferences` lists names that do not exist. `applyPatch` makes a changed copy of a plan, for example to try a wrong connection.

## How the check judges

- **Levels** are checked at both ends of every adjustment. The high end has every stage at its highest gain and every source on. The low end has the lowest gain and one source on. Inputs of a switch are counted one at a time, over all positions.
- **A stage stops at its saturation power.** Without one, it stops at the highest output level of the port.
- **Power after an amplifier** is compared with the rating of each part. A rating below the output limit, or below the trip, is an error. When only the limit or the trip keeps the power below the rating, the finding is a warning and `values.reliesOn` names the protection. When an amplifier has both, the check assumes that the limit can fail and the trip then acts.
- **An unknown value is never taken as good.** `value-unknown` and `rating-unknown` name the port and the missing value, once for each. An unknown loss counts as zero for the high end, and `values.lossCountedAsZero` lists it.
- **An assumed value stays visible.** Findings list the assumed values they rest on, or their basis.
- **Cable ends are plugs** on coaxial and network cables unless the link says otherwise.

It does not check noise, intermodulation, leakage between transmit and receive, mains power load or cable length.

`countFindings` counts by code and port, for a comparison with a reviewed list.
