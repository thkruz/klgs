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

Levels are the average power of all carriers together, in dBm. A loss is a negative gain. A value that is not known is null or left out.

The reader is strict, so that a spelling mistake cannot switch a check off. It refuses a field, a signal class or a supply name that it does not know, a path that is there twice, and a colon in a name. Free text goes into `notes`, which every main object can have and no check reads. A unit kind that the check does not know gives a warning.

Ratings and levels say where they come from: `stated`, `assumed` or `not-stated`. The same goes for other values:

| Value | Its basis |
| --- | --- |
| gain, saturation, rated output, 1 dB compression point | `path.basis` |
| cable loss | `link.lossBasis` |
| output limit, trip and other settings | `unit.settingsBasis` |

Without an entry, the basis is `not-stated`.

### DC and the 10 MHz reference

The `dc.role` of a port is `needs`, `supplies`, `blocks` (takes the voltage without harm and stops it) or `forbidden`. `supplies` means that the feed is on. State a feed that is off as `blocks` or `forbidden`.

What happens inside a unit belongs to its paths:

- A signal path has `dc: "passes"` or `dc: "blocks"`, for both directions. Without it, the check says that it cannot tell. Leave the `dc` of the ports on a path that passes DC at null.
- A path with `carries: ["dc"]` or `carries: ["10MHz"]` carries only that supply and no signal, in the direction it is written.

A supply starts at a port that supplies it. It does not start in a passive part, or in a unit that needs the same supply at another port.

### Settings with an effect on the check

- `frequencyMHz` is the range in use of a source, for example of a modem.
- `outputLimitDbm` is the upper stop of the level control of an amplifier. With `levelControl: false` it does not act.
- `tripDbm` is the output power at which the amplifier switches itself off.
- `role: "spare"` marks a modem that may be without links.
- `mustWorkWithAmplifierOff: true` on a unit, beside its settings, says that it has to work while the amplifier gives no output. A test loop is an example.

An entry in `open` with `declared: true` says that a port is left open on purpose.

`findUnknownReferences` lists names that do not exist. `applyPatch` makes a changed copy of a plan, for example to try a wrong connection.

## How the check judges

- **Levels** are checked at both ends of every adjustment. The high end has every stage at its highest gain and every source on. The low end has the lowest gain and one source on. Inputs of a switch are counted one at a time, over all positions.
- **A stage stops at its saturation power.** Without one, it stops at the highest output level of the port.
- **Power after an amplifier** is compared with the rating of each part. A rating below the output limit, or below the trip, is an error. When only the limit or the trip keeps the power below the rating, the finding is a warning. `values.reliesOn` names the protections that act at or below the rating, so a limit above the rating is not in it. When an amplifier has both, the check assumes that the limit can fail and the trip then acts. A trip above a rating is therefore an error also when the limit is below the rating. A trip below the limit is a warning, because the amplifier then trips in normal use.
- **Frequencies** that a port does not take are an error when none fits, or when the range in use does not fit. When the ranges only overlap, the finding is a warning, and only information when the range in use is stated and fits.
- **A test loop after the amplifier** is a warning, because it is dead while the amplifier is off. It is an error when the loop must work then. Each input is judged alone.
- **A DC feed that is on** and reaches no port that needs it is a warning. When it reaches a port that forbids DC, that is an error.
- **Ports without a link** are listed unless they are declared open. An RF or waveguide output with a signal is a warning.
- **An unknown value is never taken as good.** `value-unknown` and `rating-unknown` name the port and the missing value, once for each. An unknown loss counts as zero for the high end, and `values.lossCountedAsZero` lists it.
- **An assumed value stays visible.** A finding about a level lists the values behind it that are assumed or not stated: gain, loss, saturation, source level, limit and trip. When a check passes on such values, `assumed-value` names them, once for each port.
- **Cable ends are plugs** on coaxial and network cables unless the link says otherwise.

## Known limits

- Leakage from transmit into receive is not checked, for example through a diplexer into the LNB.
- Noise, intermodulation, mains power load and cable length are not checked.
- Switch positions are all tried. The `position` setting is only checked against the positions of the model.

`countFindings` counts by code and port, for a comparison with a reviewed list.
