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

- **Models** describe a product: its ports, and the paths inside it with their gain. The optional `modeledOn` names the real product that a model follows: `maker`, `product`, and optionally `document` (the data sheet or manual) and `differs` (what is ours or assumed and not the product's). It is information only: no check reads it. A model that follows a product record of `@klgs/equipment` gives its id in `product` and states only what differs: a port is matched by its `id` and a path by `from`, `to`, `position` and `carries` (a path of the record without a position also takes the position that the station gives it), a stated field replaces the one of the record, and other entries are added. A basis of the record goes only with the value of the record: a value that the station states without a basis is `not-stated`. The maker, name and documents then come from the record. A record without a maker gives no maker and product, and the station can still say what differs.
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

### Connectors and signal classes

`connectorsMate` knows the common coaxial names, among them `UHF` and `RP-SMA`, which does not go on an SMA. `SMA`, `3.5 mm` and `2.92 mm` mate with each other. `audio 2.5 mm`, `audio 3.5 mm` and `audio 6.35 mm` are jacks and never mate with those. A `banana` plug goes into a `banana` socket and into a `binding post`. `power pole` has no gender. `BS 1363 plug` and `BS 1363 socket` are the UK mains plug and socket. They go only with each other, and the name gives the gender. `barrel 5.5x2.1` and `barrel 5.5x2.5` do not mate with each other, and a `barrel` without a size does not settle whether it fits one of them. Two names that are both `barrel`, without a size, are taken to mate. Two `binding post` sockets do not.

The signal class `audio` goes with no other class unless a port lists it in `acceptsAlso`.

### Transceivers and bench instruments

A `transceiver` has one antenna port that sends, with the signal class `RF` and the direction `bidirectional`. State a second RF port that only receives with the direction `in` and without `transmitDbm`; it does not send. Any other RF port of a transceiver is taken to send. `transmitDbm` is what it puts out while sending, in the form of `levelDbm`. `levelDbm` and `damageDbm` are what it takes. `transmitDbm` is allowed only on a transceiver. The check always assumes that the transceiver can send, whatever direction the port states. Its power is followed like any other signal, so every part that it reaches is compared with its damage level and power rating. A part that it sends through needs a path in that direction, and a path back to receive. Ports on the way that state `out` end the trace, and give `output-to-output`. A port with `transmitDbm` sends whatever paths lead to or from it. Power that reaches a port of a passive part from which no path leads on gives the warning `no-path`; a load and an antenna feed are ends. In a station with a transceiver, power also goes into a port without a direction, whichever end of the link is written first. A transceiver takes the place of a modem, so no modem is asked for.

- An `antenna-analyzer` that the power of a transceiver or an amplifier can reach gives `power-into-analyzer`, also through pads or a coupler. Paths that need two positions of one switch are not joined. When there are too many positions to try them all, a transceiver or amplifier whose power gets through in none of those tried gives a warning, and only the others an error. What the analyzer puts out itself is not followed. State its port as `bidirectional`, which joins an adapter, a load or an antenna. `in` also works, but not directly on a port that states `in`. In a ring the levels are not known (`value-unknown` with `levelInLoop`), and the analyzer is still found.
- On the ports of an `swr-meter`, `levelDbm.min` is the lowest power that it reads. Power below it gives the warning `level-below-need`. State it on each port where power arrives. What an antenna receives is left out.
- `duplexer` is a passive part, and so is `fuse`. `dc-supply` and `battery` are sources.

### Ratings for a limited time

A `powerRating` with `"kind": "time-limited"` also states `seconds`. Power over it is judged like power over a continuous rating. Power within it gives the warning `rating-time-limited`, because the check does not know how long the transmitter is on. Without `seconds`, the rating is unknown.

### DC current

`dc.amps` is, on a port that supplies, the most it gives, and on a port that needs DC, the most it takes. `fuseA` on a path that carries `dc` is the current of a fuse, or the most that a part in the line may carry, such as a bias tee. The check adds up the ports that each supply and fuse reaches. More than it gives is `dc-over-current`. Where a limit is stated and a port behind it does not say what it takes, that is `value-unknown` with `dc.amps`. A port that only passes the supply on by a path is not asked. Without a stated limit, nothing is asked. Where a consumer has two ways to its supply, nothing says how they share the current. A limit that the other way avoids is then only a warning, and an error when the consumers that have no other way are already over it. The same holds when the other way is not known, for example a battery port without `dc`, and the check then asks for what is missing.

A converter is a port that supplies its own `volts` without a path that carries `dc` to it. Where the input that feeds it states `amps`, that is all that the converter takes, and its load is not added on the input side. The load still counts against the `amps` of the output. A unit that only passes DC on needs a path with `carries: ["dc"]`.

A charger and a battery on one bus, as in float charging, are not modeled. While the charger is on, write the battery port as a consumer: `dc.role: "needs"` with the voltage it takes and its charging current in `amps`. The charger is then the supply. Running from the battery is a second plan, with the battery as `supplies` and the charger left out.

### DC and the 10 MHz reference

The `dc.role` of a port is `needs`, `supplies`, `blocks` (takes the voltage without harm and stops it) or `forbidden`. `supplies` means that the feed is on. State a feed that is off as `blocks` or `forbidden`.

What happens inside a unit belongs to its paths:

- A signal path has `dc: "passes"` or `dc: "blocks"`, for both directions. Without it, the check says that it cannot tell. Leave the `dc` of the ports on a path that passes DC at null.
- A path with `carries: ["dc"]` or `carries: ["10MHz"]` carries only that supply and no signal, in the direction it is written.

A supply starts at a port that supplies it. It does not start in a passive part. When a unit supplies something at one port and needs the same supply at another, the check takes the second as the origin of the first.

The `ref10MHz` of a port is `needs`, `supplies` or `none`. Null means that nobody has looked, so a port that needs a reference from there gets `value-unknown` and not an error. This matters when the reference goes over the coax of a signal. For a filter or a splitter in such a line, say what it does: write a second path with `carries: ["10MHz"]` beside the signal path when the reference goes through, or `ref10MHz: "none"` on its output when it does not.

A missing supply is reported at its cause, not again at every port behind it. A cut cable at a `required` port can give both `required-port-open` and `reference-missing`. `values.neededAt` names the other ports that lose their supply for it.

### Converters and fiber

- A `block-upconverter` is an upconverter with its power amplifier built in. It converts, and the output limit and the trip act on it.
- A signal goes through a fiber when the unit at its start has a path from a signal port to the fiber port, for example a `fiber-converter`. A network fiber has no such path and is left out. The levels on the fiber are not checked. The signal output after the fiber needs its own `levelDbm`.

### Links that must be there

A port with several links can lose one of them without a finding. `requiredLinks` lists pairs of ports that a link must join, in either direction, and says why. Without the link, `required-link-missing` is an error. In a patch, the operation is `addRequiredLink`.

```json
"requiredLinks": [
  { "from": { "unit": "test load", "port": "HOT" }, "to": { "unit": "amplifier 2", "port": "INHIBIT" },
    "reason": "Amplifier 2 must switch off when the test load is too hot." }
]
```

### Settings with an effect on the check

- `frequencyMHz` is the range in use of a source, for example of a modem.
- `outputLimitDbm` is the upper stop of the level control of an amplifier. With `levelControl: false` it does not act.
- `tripDbm` is the output power at which the amplifier switches itself off.
- `role: "spare"` marks a unit that may be without links. With no link at all it needs no supply, and its `required` ports may be open. An entry in `requiredLinks` still counts. With a link, its links and supplies are checked like those of any other unit, but a signal path that it does not complete is only a warning, because a spare can be on a test load.
- `position` is the position that a switch is set to.
- `mustWorkWithAmplifierOff: true` on a unit, beside its settings, says that it has to work while the amplifier gives no output. A test loop is an example.

`mains` on a port says that it is an outlet (`role: "supplies"`) or the supply input of a unit (`role: "needs"`). An input states the voltage range that it takes with `minV` and `maxV`, an outlet the voltage that it gives with `volts`. An outlet without `volts`, for example on a power strip, passes on what the inputs of its unit get. A voltage outside the range is the error `mains-voltage-mismatch`, and a value that is not known is `value-unknown`. `watts` on an input is what the unit takes, and `wattsKind` says whether that is `typical` or the `maximum`. The rating of a unit's own power supply is not what it takes.

For a unit of kind `ups`, `watts` on the supply inputs behind it are added up, also through power strips. `powerRating` on the mains input of the UPS is the rating of the whole UPS, `powerRating` on an outlet the rating of that outlet. A `time-limited` rating gives `rating-time-limited` for a load within it. A load over the rating is the error `ups-over-load`, and a warning when it is over only with units that have a second source. A unit whose `watts` are not known is listed as `value-unknown` and is not in the sum. A unit with two supply inputs on the same UPS counts once, with the higher number. An input that is fed from elsewhere does not count.

A setting that does nothing on a unit of its kind, for example an output limit on a waveguide, gives the warning `setting-without-effect`.

An entry in `open` with `declared: true` says that a port is left open on purpose. A port that is in `open` and has a link gives a warning, whatever `declared` says.

`findUnknownReferences` lists names that do not exist. `applyPatch` makes a changed copy of a plan, for example to try a wrong connection. A patch that removes a link also removes the link and its consumer from `feeds`, so a removed supply cable is found only when its port is `required`, states what it needs, or is in `requiredLinks`.

### Cable assemblies

[`src/assemblies.ts`](src/assemblies.ts) lists the cables that the check knows: the connector at each end and the signal classes it carries. A link with a cable that is not in the list gives the warning `cable-not-listed`. There is no finding when the connector at an end is not stated or has a name that the check does not know, one end takes bare wire or a lug (such as a terminal or a distribution panel), or the link is `direct`, waveguide, air or ground.

## How the check judges

- **Levels** are checked at both ends of every adjustment. The high end has every stage at its highest gain and every source on. The low end has the lowest gain and one source on. Inputs of a switch are counted one at a time, over all positions. Signals that need different positions of the same switch are never added, also where they meet behind it.
- **One way of a signal uses one position of each switch.** Describe a switch with sections that move on their own as separate units. In a ring, what comes round again is not known: `value-unknown` with `levelInLoop`. What is reported in and behind a ring can then depend on the order of the plan, and a level or frequency that is wrong may be missed.
- **A level that is too high in one position, or from one source, is an error** also when the level in another position or from another source is not known. The unknown value is listed as well.
- **A stage stops at its saturation power.** Without one, it stops at the highest output level of the port.
- **The level behind an amplifier with paths both ways between two ports**, such as a booster with a receive amplifier, is not judged. `value-unknown` with `levelThroughTwoWayAmplifier` lists the ports with a stated limit whose level depends on it, so check those by hand. Frequencies are still followed through it, except in a ring that leads back into it, such as a bypass switch: then `value-unknown` says `frequencyThroughTwoWayAmplifier`. The way back through a `block-upconverter` is converted like the way out, so its frequencies can be reported wrongly. What is sent into the amplifier is judged as at any port, and its power is still found on the way to an analyzer. Kinds `high-power-amplifier` and `block-upconverter` are amplifiers here.
- **Power after an amplifier** is compared with the rating of each part. A rating below the output limit, or below the trip, is an error. When only the limit or the trip keeps the power below the rating, the finding is a warning. `values.reliesOn` names the protections that act at or below the rating, so a limit above the rating is not in it. When an amplifier has both, the check assumes that the limit can fail and the trip then acts. A trip above a rating is therefore an error also when the limit is below the rating. A trip below the limit is a warning, because the amplifier then trips in normal use. Without a limit, the trip is compared with the lowest output.
- **Frequencies** that a port does not take are an error when none fits, or when the range in use does not fit. When the ranges only overlap, the finding is a warning, and only information when the range in use is stated and fits. The same holds for the output of a converter. A filter may cut frequencies off, so that is information.
- **A test loop after the amplifier** is a warning, because it is dead while the amplifier is off. It is an error when the loop must work then. Each input is judged alone.
- **A DC feed that is on** and reaches no port that needs it is a warning. When it reaches a port that forbids DC, that is an error.
- **Ports without a link** are listed unless they are declared open. An RF or waveguide output with a signal is a warning.
- **An unknown value is never taken as good.** `value-unknown` and `rating-unknown` name the port and the missing value, once for each. For an active input, the highest level at which it works (`levelDbm.max`) is asked for also when its damage level is known.
- **An unknown loss** counts as zero for the high end, and `values.lossCountedAsZero` lists it. A level that is too high only because of that is a warning. To get an error instead, state a `gainDb` with a `max` of 0, or a `lossDb` of 0, with the basis `assumed`.
- **An assumed value stays visible.** A finding about a level lists the values behind it that are assumed or not stated: gain, loss, saturation, source level, limit and trip. When a check passes on such values, `assumed-value` names them, once for each port.
- **Cable ends are plugs** on coaxial and network cables unless the link says otherwise.

## A cable in the wrong port

`signalAtPort(port, { signalClass, levelDbm, frequencyMHz })` tells what a signal does to one port. `stationModel(product)` has the ports of a product from `findProduct` in `@klgs/equipment/hardware/products`.

- `unused` names why the unit does not work with the signal, for example `output`. It is empty when nothing known speaks against it.
- `harm` is `damage` above the known limit, `none` below it, and `unknown` where no limit is known for this signal. No output in the product data has a limit, so a signal into an output gives `unknown`.
- `basis` tells whether the limit is stated by the maker or assumed. DC on the cable is not looked at.

## Known limits

- DC current: each port counts in full at the same time. A port fed by two supplies counts in full against each, and supplies in parallel do not add up. A limit belongs to a port, so a limit that several outputs share is not checked. State the current of a port that also passes DC on to others as its own draw, or it is counted twice. A change of voltage on the way is not converted into current: without `amps` on the input of a converter, the current of its load counts there as it is.
- SWR and mismatch are not checked. Receive and transmit are not switched: a transceiver is taken to send at any time.
- What an antenna receives is not compared with the lowest level of an amplifier output, whatever the gain of the path back. When an antenna and another source meet, the sum counts as sent.
- A transceiver is not part of the `no-path`, `switch-cuts-off` and redundancy checks, which start at a modem.

- Leakage from transmit into receive is not checked, for example through a diplexer into the LNB.
- Mains is checked only at ports with `mains`: a supply input without it is not looked at. The frequency and the phases of the mains are not checked, and an input with a voltage selector states one range.
- Mains power load is checked only behind a UPS: a breaker, an outlet or a strip elsewhere has no load check. A unit with outlets and no `watts` is taken to use nothing itself.
- The cable list is short, so `cable-not-listed` says only that the list has no such cable. It does not judge plug or socket, the cable type, its length or its current rating, and `link.cable` is not read. Its entries are common cables, written down without a catalog.
- Noise, intermodulation and cable length are not checked.
- A strong neighbor carrier is not compared with the wanted one. Only the total level at a port is checked.
- The level of a 10 MHz reference is checked only between ports of its own, not when it shares a cable with a signal.
- The size of a waveguide says nothing about its frequencies. State `frequencyMHz` on its ports.
- A modem that is only on a test loop, with no way to an antenna, gives `no-path`. As a `spare` it is only a warning.
- Mains and other power loads without a way back to a power source are not found, for example an outlet strip that is not plugged in.
- Switch positions are all tried, whatever `position` says. `switch-cuts-off` is information that names the transmitters and receivers that the set position cuts off from the antenna feed.

`countFindings` counts by code and port, for a comparison with a reviewed list.

## Reference station

`test/reference-station` holds a complete C-band station with 85 units and 197 links, and 52 wrong versions of it as patches. Its models that follow a real product give its record in `product`, and what is its own beside it. Product names belong to their owners, some values come from public documents and others are our own, and there is no affiliation with or endorsement by those owners. Many values that are ours or that no source gives are marked `assumed`; not every value has been checked against a document. Each patch lists the findings it must give, and the tests compare them.
