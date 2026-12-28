# KLGS

Kruczek Labs Ground Segment: the shared, headless code for running a satellite ground station. It plans passes, checks and sends commands, reads telemetry, stores payload products and describes the RF environment.

It has no user interface. Products such as web consoles, desktop receivers and training simulators import these packages and add their own.

## Packages

| Package | What it does | Status |
|---|---|---|
| `packages/host` | Files, cryptography and paths of the computer: Node, or a browser page with its files in memory. See its [README](packages/host/README.md) | In use |
| `packages/rf-environment` | Sources, calibration, frequency reservations and composition rules | Experimental, contracts only |
| `packages/equipment` | Radios, amplifiers, receive and transmit chain, antenna. See its [README](packages/equipment/README.md) | In use |
| `packages/station` | One ground station: dish, receive and transmit chain, contact record. Station and receiver state contracts | In use |
| `packages/mission` | Command and telemetry views, limits, procedures, timeline | In use |
| `packages/passes` | Orbit, contact and eclipse prediction, schedules, contact plans for several spacecraft. See its [README](packages/passes/README.md) | In use |
| `packages/space-link` | Modeled radio path to a simulated craft: link budget and frame loss | In use |
| `packages/file-delivery` | CCSDS File Delivery Protocol (CFDP), classes 1 and 2. See its [conformance table](packages/file-delivery/CONFORMANCE.md) | Experimental, used by the server when the craft sends pictures as files |
| `packages/link-frames` | CCSDS space packets, time codes and transfer frames of the space link. See its [conformance table](packages/link-frames/CONFORMANCE.md) | Experimental, used by the server |
| `packages/link-coding` | CCSDS channel coding of the space link. See its [conformance table](packages/link-coding/CONFORMANCE.md) | Experimental, used by the server |
| `packages/cop1` | Communications Operation Procedure-1: confirmed delivery of commands. See its [conformance table](packages/cop1/CONFORMANCE.md) | Experimental, used by the server |
| `packages/link-security` | CCSDS Space Data Link Security (SDLS) and its extended procedures: keys, encryption and authentication. See its [conformance table](packages/link-security/CONFORMANCE.md) | Experimental, used by the server |
| `packages/packet-capture` | Turns simulated network traffic into PCAPNG files and reads them back. See its [README](packages/packet-capture/README.md) | Experimental, used by the server with `KLSAT_NETWORK=1` |
| `packages/bundle-protocol` | Bundle Protocol 7, integrity blocks, TCPCLv4 and LTP byte formats. See its [README](packages/bundle-protocol/README.md) | Experimental, used by the server with `KLSAT_NETWORK=1` |
| `packages/ground-network` | Simulated machines, links and routine traffic of a ground network. See its [README](packages/ground-network/README.md) | Experimental, used by the server with `KLSAT_NETWORK=1` |
| `packages/ground-tls` | Repeatable TLS 1.3 sessions with a key log for the simulated ground network. See its [README](packages/ground-tls/README.md) | Experimental, used by the server with `KLSAT_NETWORK=1` |
| `packages/bundle-node` | Bundle node for the simulated ground network: store, forward at planned times, sign and check. See its [README](packages/bundle-node/README.md) | Experimental, used by the server with `KLSAT_NETWORK=1` |
| `packages/tracking-data` | CCSDS Tracking Data Messages in key-value form: writer and reader. See its [conformance notes](packages/tracking-data/CONFORMANCE.md) | Experimental, used by the server |
| `packages/station-plan` | Checks the connections of a station description: connectors, order, levels, power and supplies. See its [README](packages/station-plan/README.md) | Experimental |
| `packages/spectrum-plan` | Assigns frequencies to the carriers of a group of satellites and checks them for interference. See its [README](packages/spectrum-plan/README.md) | Experimental |
| `packages/payload` | Picture storage and retrieval | In use |
| `packages/server` | A ground session with its HTTP and WebSocket interface | In use |
| `missions/klsat` | KLSAT-1 packet codec, limits, procedures and protocol fixtures | In use |

## Run

You need Node.js 24 and npm. A TypeScript project that imports the packages needs `ES2023` or later in `lib`.

```sh
npm ci
npm run check   # import rules, types and tests
npm start       # ground server on port 8787, without a web page
```

The flight simulator that connects to it is in the `klsat` repository. Set `KLSAT_DEV_TOKEN=dev` before `npm start` to accept a fixed pairing token while developing. The server listens on every network interface for the `/flight` link. All other routes answer this computer only.

Set `KLSAT_LINK_KEYS` to a key file to give the simulated craft its own first keys for the protected space link, in place of the public training keys. The file has one set of keys with the spacecraft ID as `scid` beside its `keys`, or a list of such sets. The simulator needs the same file. A phone always uses the training keys. The server saves the keys and numbers of each link in `_link-secrets` in the sessions folder, and they stay in use when the variable changes. The server then says so at its start and in the security log, and names the files to move away.

Only one server can use a sessions folder. A lock file with the process number keeps a second one out. Two containers can have the same process number, and then the lock does not work, so give each container its own sessions folder.

Set `KLSAT_NETWORK=1` to send commands through a simulated ground network: signed bundles over TCPCL with TLS to the station, then LTP to the uplink. Instructor commands, the schedule upload and the contact handshake do not use it: a schedule sent right after a command can arrive first, and a RELEASE waits until the commands before it are up. A command is lost when the craft connected again while it was on its way. `/api/network/capture?pos=CYBER` gives the traffic as a PCAPNG file for Wireshark; add `&keys=1` for a file that can be decrypted, or `&site=control` or `&site=station` for one site. The bundle logs are in `bundles.jsonl` in the session folder. After a restart the network starts empty: a command that was still on its way is lost and shows no answer.

## Mutation testing

Run `npm run mutate` from the repository root after `npm run check`. Stryker uses Vitest and per-test coverage. The full run includes package and mission sources, mission procedures, command-line scripts and repository tools. Test fixtures and test files serve as inputs. Vitest resolves workspace imports inside the sandbox so a test in one package can detect a change in another.

The Reed–Solomon speed benchmark runs under ordinary Vitest only. The first mutation run can take many hours. The full HTML and JSON results go to `reports/mutation/`. Stryker reuses `reports/stryker-incremental.json` on later runs. Use `npm run mutate -- --force` for a fresh baseline. Read the initial test count and check for runtime errors and timeouts before interpreting the score. A timeout can reflect a loop or an expensive simulation. A surviving change may be equivalent for all valid inputs.

For independent workspace reports, run `npm run mutate:workspaces`. Pass workspace paths to limit the run, for example `npm run mutate:workspaces -- packages/payload packages/host`. Each run uses only that workspace's tests. Reports and incremental state are under `reports/workspaces/<workspace path>/`. The server group also includes repository tools. Workspace results can differ from the full run because other packages may exercise the same code.

For a focused check, use a separate incremental file and report to the terminal so the full results stay intact.

```sh
npm run mutate -- --mutate packages/passes/src/conflicts.ts --incrementalFile reports/conflicts.json --reporters clear-text
```

To restrict the test set, set `KLGS_MUTATION_TESTS` to a comma-separated list of Vitest include globs for that command. Use a separate incremental file for each selection. This keeps static mutants active while modules load. Stryker 10.2 with `--testFiles` can activate them after imports. For diagnostics, `KLGS_MUTATION_TRACE` accepts an absolute path to a local file and appends a JSON line for each completed test module.

## Import rules

`npm run check:imports` enforces these:

- `rf-environment` and `equipment` import only each other.
- `host` imports no other package. `link-security`, `mission` and `payload` import it for files, cryptography and paths, never `node:` modules.
- `station` never imports `passes`, `mission` or `payload`.
- `passes` may import `station`. `mission` may import `station`. `payload` may import `mission`.
- `space-link` imports no other package. Its RF math comes from `rftk`; `src/rf.ts` holds only what `rftk` does not have yet.
- Only `server` may import everything. Only `missions/*` holds code for one spacecraft.
- Nothing here imports a user interface, a radio driver, or the `klsat` flight code.

## Ground session in a page

`Ground` in `packages/server/src/ground.ts` is one ground session without a server. It runs in Node and in a browser page. `app.ts` and `run.ts` add the web server and read the environment variables.

- `acceptFlight(ground, link)` from `flightLink.ts` reads what a spacecraft sends, from its first hello on. The link is a WebSocket in the server and can be a function call in a page.
- Call `tickGround(ground)` every 250 ms (`GROUND_TICK_MS`) of the clock of the session.
- Give the session a clock with the options `now` (mission time) and `clock` (monotonic time).
- Three parts still use the timers of the computer and not that clock: the procedure runner, the replay, and the two short waits for a playback receipt and an attitude solution. A page that runs time faster or stops it must allow for this.
- `network: commandNetwork()` adds the simulated ground network. It needs Node.
- [`@klgs/host`](packages/host/README.md) says how a page keeps the files of a session.

## Ground station

`GroundStation` in `packages/station` is one station: dish and pedestal, front end, and the path to one spacecraft. Any program can host it.

- The host gives it a clock, seeded random streams and a configuration. `S_BAND_LEO_STATION` is the one the server uses.
- The host calls `update` once per step with the predicted direction and the true state of the spacecraft. The dish follows the prediction, so a wrong prediction costs signal.
- Where the azimuth travel is not continuous, the dish plans each pass ahead and takes the turn on which all of it fits, so it does not go back a turn in the middle. A pass that fits on no turn is not started, and the dish shows `pedestal.pass-beyond-travel` before it.
- `update` returns the received signal and the uplink power at the spacecraft. The uplink comes from the modem, the frequency converter, the power amplifier, the feed and the dish.
- `snapshot` and the constructor's `saved` argument carry a station over a restart, with its dish position, warm-up and faults. The server saves it in the run file.
- `@klgs/station/types` holds only types and constants, so a browser can import it.

### Weather

`station.weather` holds the rain over the station. It is dry until a rain cell begins. Nothing comes from the internet.

- A rain cell has a start, a duration, a peak rate, and a rise and a fall time. A configuration can carry cells in `weather.cells`, and `weather.start()` starts one now. `weather.stop()` lets the rain fall off over its fall time.
- The rate swings by up to 15 percent below the authored curve. The station's random streams decide how, so the same seed gives the same rain. Overlapping cells add up. The run file carries the cells.
- The rain costs signal on both links and adds noise to the receiver. At S-band this is a few tenths of a dB. The dish has no rain on its own surface.
- `weather.gaugeReading()` is what a tipping bucket gauge reports. One tip is 0.2 mm. The gauge needs two tips for a rate and reads zero after 15 minutes without one, so it follows the real rain late.

### Site power

`station.power` is the supply of the site. It is healthy until somebody breaks the mains or the generator with `setFault`.

- When the mains goes out, the battery of the UPS carries the whole site and the generator starts. The generator takes over after 15 s, fills the battery and stops when the mains is back.
- A full battery lasts 10 minutes and takes 4 hours to fill. `sitePower` in the configuration changes these times.
- Everything on the site is one load behind the UPS unless `sitePower.loads` names separate loads, each with a draw and the devices it `feeds`. `sitePower.baseDraw` is what stays on whatever is shed. `station.power.setLoad(name, on)` or the message `station_load` sheds or restores a load. The battery then lasts in proportion to the draw still on. The times above are with all loads on.
- The first station has four loads. `Transmitter` feeds the converter and the amplifier, `Receiver` the LNB, `Dish drive` the pedestal, and `Building services` no device. The frequency reference and the control computers stay on. All the draws are assumed.
- A shed load takes the power from its devices, as a loss of site power does: a restore brings the switches back where they were, the converter locks again and the dish drives start up. A broken device stays broken. A switch cannot be turned on, and the dish takes no command, while its load is off. The functions of those devices read `halted` with the condition `site.load-off`.
- With an empty battery and no generator, the equipment and the dish lose their power. When the power returns, the switches are where they were, the converter locks again and the dish drives start up.
- The run file carries the charge, the faults, the loads that are shed and a generator that is starting.

### Converter faults and the power amplifier

A fault of the frequency converter switches the power amplifier off. It stays off after the repair until an operator switches it on, because an amplifier must not start to radiate by itself. This also holds when the converter breaks while the amplifier has no power or is broken itself. A power failure without a converter fault is different: the switches are then where they were when the power returns.

### Path fading

The first station has path fading on. The signal on both links goes slowly up and down, by a few tenths of a dB near the horizon and much less high in the sky. The dish size comes from the station's own dish. The wet refractivity of 60 N-units and the wind of 10 m/s are authored values. The same seed gives the same fading, and the run file carries it. `withoutFading(config)` gives the same station in steady air, for comparisons.

### Station functions

The station also reads as five functions, following the CCSDS Functional Resource Model (901.3-M-1). `observeStation(station)` copies what the operator's views show, `readResources` turns that into the functions, and `resourceEvents` compares two readings. None of them changes the station, and none sees an instructor's fault, the real rain or the pointing error. `@klgs/station/resources/types` holds only types and constants.

| Function | `halted` | `interrupted` | `configured` | `operational` |
| --- | --- | --- | --- | --- |
| `Antenna` | the `Dish drive` load is off, stowed, manual or another mode than track | no plant power, or the control unit reports a fault or its azimuth limit | the control unit starts up | on the track |
| `Ccsds401SpaceLinkCarrierXmit` | the `Transmitter` load is off, or converter or amplifier switched off | switched on without power, a high-power trip, or ready with no output | muted, without reference lock, with the output off or the dish away for stow | sends a carrier |
| `Ccsds401SpaceLinkCarrierRcpt` | the `Receiver` load is off | the LNB has no power | no carrier | carrier received |
| `klgsFreqReference` | warming up | no plant power | not disciplined: holdover or acquiring | disciplined to GNSS |
| `klgsSitePower` | not used | nothing feeds the equipment | not used | mains, generator or battery feeds it |

Where this departs from CCSDS:

- There are no ASN.1 types, registry numbers, parameters, directives or transfer services yet.
- `klgsFreqReference` and `klgsSitePower` are our own types and are not registered with anyone.
- The status of the receive function does not use the expected start and end of a pass.
- An antenna that drives back to the track, or waits for the target at the end of its elevation travel, already reads `operational`. The view has no lock reading.
- An amplifier that warms up is not shown. The station has no warm-up today.
- An antenna in a mode that the view does not name, such as step track, reads `halted`. A reference that is switched off on its own reads `configured`. The server uses neither.
- The event is called `statusChange`. The model has a name of its own for each type, such as `ccsds401CarrierXmitResourceStatChange`.
- A carrier at the detection limit can switch the receive function a few times at the start or end of a pass.
- Only a change of status gives an event. A change that starts and ends between two readings is missed.

The server reads the functions after each step of a modeled station. It writes each change to the session's `events.jsonl` as `resource_status`, with the target and `{ name: { type, instance }, event: 'statusChange', value, runMs, utcMs }` as its detail. `runMs` is the running time of the station's equipment. `utcMs` is UTC: the spacecraft's clock while the dish follows it, otherwise the server's. The event names no cause. The first reading after a start or a restore writes nothing, and a replay writes nothing. So the record has no starting status, and what changed while the server was down is missing. After a switch the server reads again only when the equipment has run with it. The console event log, the replay markers and the CSV downloads leave these events out. The view field `resources` has the last reading of each function, next to `stationEquipment`. It is missing in a replay, before the first reading, and while the link is a cable (`ENGINEERING` mode or a schedule without real passes).

### Operating the station

FLIGHT, COMMS and the instructor can operate the station. The server checks every message, and the security log has every refusal for a missing authority. No message acts on a replay.

| Message | Who | What it does |
| --- | --- | --- |
| `station_switch` | FLIGHT, COMMS, instructor | Switches the power of the frequency converter (`buc`) or the amplifier (`hpa`), or mutes the converter (`mute`) |
| `station_dish` | FLIGHT, COMMS, instructor | Sends the dish to its stow position at the zenith, or back to the track |
| `station_load` | FLIGHT, COMMS, instructor | Sheds (`on` false) or restores a load behind the UPS, by its name |
| `station_fault` | instructor | Breaks or repairs `mains`, `generator`, `buc`, `hpa`, `lnb` or `pedestal` |
| `station_assign` | FLIGHT, COMMS, instructor | The dish of a site follows this spacecraft from now on |
| `station_rain` | instructor | Starts a shower with an optional `peakMmH` and `durationS`, or stops it |

- The amplifier does not start without a powered converter. When the converter loses its power alone, the amplifier switches off and stays off until somebody switches it on.
- A broken device is dead. After the repair its switch is where it was. A pedestal with a broken control unit goes to its last commanded position, stays there and takes no command.
- The dish takes `stow` and `track` and moves also without a spacecraft and in ENGINEERING mode. A track follows the station's own prediction, which needs a schedule with real passes; without one it holds the dish where it is.
- A stowed dish, or one on its way to or from stow, does not radiate. The output is held back and the switches stay as they are. The transmit chain has the condition `transmit.dish-stow` and the transmit function reads `configured`. A return from stow ends when the dish is within 1 degree of the track (assumed), or at once when there is no prediction to come back to. Normal tracking inhibits nothing.
- The view field `stationEquipment` shows the transmit chain, the site power, the dish and the rain gauge. It shows a dead device but not the reason. The faults and the real rain rate are in `instructor.stationTruth` only.

## Commands outside the contact list

In MISSION link mode the ground refuses a command while the spacecraft does not report a contact. A craft that announces `capabilities.link.listensAlways` hears every authenticated frame, so for it the ground also sends while the selected site sees it: the radio is modeled, the dish follows the craft and the expected orbit is above the mask. Such a craft then transmits for 60 s. COP-1 starts when the craft has been heard, so the first command goes out expedited. Queued commands wait until the craft has been heard, and picture files wait for a contact of the list.

## Two spacecraft and one dish

The sites belong to the ground, not to a spacecraft. Each dish follows one spacecraft at a time. This matters when both the `sim` and the `phone` connection carry a craft that declares a radio; a craft without one never uses a dish.

- The first craft gets every dish. A later one waits: it hears nothing from a site that does not follow it, and its telemetry from there does not arrive. `station_assign` with a `site` and a `target` gives the dish to that craft.
- While the assigned craft has no modeled radio, the site serves the other one. The assignment stays and is saved with the session.
- Switches, faults, weather and power of a site are the same for both craft.
- Both craft run on one mission time. A schedule for a later craft starts at the time of the one that runs, and setting the time moves both.
- The view field `sites[].follows` names the craft of each dish. `dishPlan.conflicts` lists the next times at which both craft are above the mask of one site, from the schedules. The time that the dish needs to turn from one craft to the other is not part of it. `isSameTime` is false, and the list empty, while the mission times differ.
- The host option `orbits` gives the ground another orbit for a craft, by the id in its hello. It must be the one that the craft flies.

## Contact plans

`@klgs/passes/contactPlan` plans the contacts of several spacecraft over several sites. It takes contacts (`craft`, `site`, `startMs`, `endMs`) from any source and loads no orbit library.

- `computeCoverage` gives the contact time and the longest gap of each spacecraft, for each site, for each pair of up to five sites and for all sites. Time in view of two sites counts once.
- `buildContactPlan` suggests a schedule: one spacecraft per site at a time, one site per spacecraft at a time, a setup time between spacecraft and a shortest contact. It can use a part of a pass. With a data rate and the data that each spacecraft needs, it also gives the volume and the shortfall. It is a good schedule, not a proven best one, so each spacecraft also has its upper bound.
- `stationConflicts` in `@klgs/passes/conflicts` is the one conflict check. `passConflicts` uses it for the passes over one site.

## Contact schedulers from ootk

ootk 9 keeps the orbit and visibility math and drops its two schedulers. They are here now, with the same names, options and results as in ootk 8.5.0. No option was dropped. On npm it is [`@thkruz/klgs-passes`](https://www.npmjs.com/package/@thkruz/klgs-passes), see the [README](packages/passes/README.md). `node tools/build-passes-npm.mjs --check` builds the package and tries it in an empty project. The workflow `release-passes.yml` publishes it.

There is one contact scheduler with two ways to choose:

- `selectContacts` in `@klgs/passes/contactSelection` takes whole contacts by priority and quality, with limits, channels per site and handovers. `ContactScheduler` is the same function for ootk stations and satellites: it finds the access windows first.
- `buildContactPlan` in `@klgs/passes/contactPlan` divides the contact time by the data that each spacecraft needs, and can use a part of a contact.

Both take the same contacts and share the conflict check and the coverage times.

`placeFixedContacts` in `@klgs/passes/fixedContacts` is separate. It places one contact of a fixed length in each pass over one site, as close as possible to the maximum elevation. When all channels of the site are busy, it moves the contact inside its pass. The result has the channel and the shift of each contact, and says why a pass was skipped: too short, or conflict.

The files `conflicts`, `contactTimes`, `contactSelection`, `contactPlan` and `fixedContacts` load no orbit library.

| Export of ootk 8.5.0 | Replacement |
|---|---|
| `ContactScheduler`, `ContactSelectionStrategy`, types `ScheduleOptions`, `CoverageStatistics`, `SatelliteCoverageStats`, `StationCoverageStats` | Same names in `@klgs/passes/contactScheduler` |
| `ScheduledContact`, types `ScheduledContactParams`, `TimeWindow` | Same names in `@klgs/passes/scheduledContact` |
| `ServingSatelliteScheduler`, `ServingStrategy`, types `ServingSchedulerOptions`, `ServingSchedule`, `ServingSegment`, `ServingGap`, `ServingStats`, `ServingCandidate`, `SelectionContext`, `SelectionCallback`, `HandoverReason`, `GapReason`, `SkyTraceEntry` | Same names in `@klgs/passes/servingSatelliteScheduler` |
| `PositionSource`, `Sgp4WasmBatchLike`, `AccessCalculator`, `AccessWindow` | Stay in ootk |

```ts
// before
import { AccessCalculator, ContactScheduler, ServingSatelliteScheduler } from 'ootk';
// after
import { AccessCalculator } from 'ootk';
import { ContactScheduler } from '@klgs/passes/contactScheduler';
import { ServingSatelliteScheduler } from '@klgs/passes/servingSatelliteScheduler';
```

## Several sites

One control center can use several sites for one spacecraft. All of them follow it and receive, unless a dish is assigned to another spacecraft (next section). Only the selected one transmits, and the station views and commands are about it.

- The schedule builders of `packages/passes` take `furtherStations`. The AOS and LOS events are then the contacts of all sites together; overlapping or touching contacts become one. `station` and `passes` of the schedule description stay those of the first site, and `sites` lists every site with its passes. `WHITE_SANDS_STATION` is an example of a second site.
- `RadioLink` in `packages/server` takes the further sites with their equipment configuration. Positions and passes come from the schedule by id. Each site has its own equipment, random numbers and contact record, and the saved state keeps them and the selection.
- `selectSite` hands over. `siteViews` gives for each site what the ground can know: signal, margin, dish and the next pass.
- A frame arrives on the ground if at least one site receives it, with one draw against the combined chance. The symbol error rate is that of the best site, which ignores the small gain of combining. Extra noise on the downlink is local to the selected site's receiver.
- `furtherSites` of a ground session, or `KLGS_SITES=white-sands` for the server, adds sites. Every schedule that the ground makes then has their passes. The view field `sites` shows them; it is absent with one site.
- The message `station_select` hands over (FLIGHT, COMMS or the instructor). It needs no pass: a site can be selected before its AOS.
- `contacts` has the contacts of all sites, and each says its `site`. Their numbers do not repeat between sites.
- Tracking data, the margin log and the link prediction are those of the selected site.

## Relay spacecraft

A spacecraft in geostationary orbit can repeat the signals between a ground terminal and a spacecraft that no site sees. It decodes and stores nothing. `Relay` in `packages/space-link` describes one, and the host option `relays` of a ground session lists them. For the server, `KLGS_RELAYS` names a JSON file with one description or a list. A description that says what the spacecraft repeats, as in `missions/klsat/protocol/REPEATER.md`, is read too; `missions/klsat/relays` has an example. There is none by default.

- `relayGeometry` gives the hop between relay and craft: distance, Doppler shift, the angle off the direction to Earth's center, Earth between the two, and the field of view of the relay's antenna. The atmosphere is left out.
- `relayLinkState` gives the budget in both directions. The noise of the hop to the ground terminal adds to that of the hop to the craft. The relay sends to the craft with the same power whatever it receives, and its antenna is taken as pointed exactly.
- The ground terminal is not one of the sites. It has its own equipment, which is not modeled, and it takes the Doppler shift out of the signal to the craft.
- The message `station_relay` sends and receives through a relay, or with `null` through the selected site again (FLIGHT, COMMS or the instructor). Meanwhile no site transmits to the craft, and those that see it go on receiving. The selected site keeps `radiates: true`.
- The view field `relays` has what the ground can know: the time in view and the budget that it expects, from its own orbit prediction for a craft that points to nadir, and what the terminal receives.
- Coded frames in both directions wait for the time that the signal is on its way, about a quarter of a second. T1 and the loss of signal allow for the way there and back. With a downlink frame of more than 250 ms, over a relay or not, they also allow for two frames.
- What comes only through a relay is in no contact record, and tracking data and the margin log stay those of the sites.
- A telemetry rate that works at a site can be far too fast for a relay: 40,000 km cost some 30 dB more than 1500 km.

## Contact record

`ContactRecorder` in `packages/station` writes down each contact. The run file keeps the last 50. The view field `contacts` has the last 10, newest first. A record that still runs has `open: true`.

- `predicted` comes from the schedule. Its AOS and LOS are at the station's elevation mask.
- `measured` comes from the receiver and the dish. Its AOS and LOS are the first and last signal, which can be outside the predicted times. The elevation is where the dish pointed, not where the spacecraft was.
- `downlinkFrames.lost` counts the gaps in the sequence counts between frames of the same contact. Frames lost before the first or after the last frame are not in it.
- The station cannot know which of its own frames arrived. It counts the frames sent, and the commands sent and answered.
- `interrupted` means that the station did not run during a part of the contact.

What really happened on the link is in the instructor's view only.

## Command hold

The CYBER position or the instructor can stop commands to a spacecraft with a hold, and allow them again.

- The hold stops commands, resends, the command steps of a procedure and the picture list requests that the ground sends by itself.
- SAFE always passes the hold. So do the instructor's changes to the simulator, the contact hold (`contact_hold`), the ground's own HOLD or RELEASE answer to a contact request, and a schedule upload.
- FLIGHT or the instructor can send a single command through the hold and must give a reason. The hold stays in force.
- Every try to send a command is logged with its console, position and result.

## Command queue

An operator can queue commands for a spacecraft before contact. The ground sends them in order once contact starts. The console message is `command_queue`, and the view shows the queue in `commandQueue`.

- A queued command passes the same checks as a direct one: position, arguments, confirmation, hold and target. The checks run when it is queued and again when it is sent. A hazardous command needs its typed confirmation when it is queued.
- The queue sends only while commands are permitted, and only after a fresh housekeeping packet of the present connection.
- One command goes out at a time. The next one follows when the spacecraft reports the last one completed.
- A rejection, a refusal, or 20 seconds without an answer pauses the queue, and the view says why. An operator then resumes, skips the command or clears the queue. Nothing is sent again without that decision.
- Resuming after a missing answer sends the same command number, so a spacecraft that did receive it does not act twice.
- A command hold stops the queue, and it goes on when the hold is lifted. SAFE goes out during a hold when it is the next command; it never passes the ones before it, but it can still be sent directly.
- A command can have an expiry of up to 7 days. One that is not sent by then is dropped, and the log says so.
- A queue holds at most 30 commands. The instructor's simulator commands cannot be queued, and a replay has no queue.
- To change the queue, a position needs the authority to send the commands it changes. Every action is logged with its console and position.
- A restarted server keeps the queue. If a command was waiting for its answer, the queue is paused.

## Pictures by CFDP

A craft that offers `capabilities.files` with the link layer sends each picture as a file (CCSDS 727.0-B-5, class 2; `missions/klsat/protocol/PROTOCOL.md`), and the server answers `paired` with `"files":1`. The ground is the receiving entity (`packages/server/src/pictureFiles.ts`). Other craft send chunks as before.

- GET_IMAGE starts a transfer. The view lists the running ones and the last 10 ended as `transfers`; `file_action` (suspend, resume, cancel, report) is for PAYLOAD, FLIGHT and the instructor.
- The octets and the state of each transaction are in the session folder under `files/`, written before the acknowledgment of EOF and before Finished, so a resumed session goes on where it was.
- Without contact the timers stand still. A complete picture passes the same CRC-32 and picture list checks as one of chunks.
- When the craft restarts, or nothing comes for 10 minutes of contact, the ground sends GET_IMAGE again, at most twice for one picture until someone asks for it anew.
- A command hold does **not** stop the protocol's PDUs: the acknowledgments, NAKs and Finished of a transfer that was asked for still go up. A hold does stop new GET_IMAGE commands, the automatic ones too. What stops the PDUs: no contact or no connection, COP-1 not active or locked out, link security refusing the frame. Suspend stops the NAKs and Finished of one transfer; cancel ends it.
- A PDU goes up only when nothing else waits for the uplink, so a command is at most one PDU behind.

## Security log

The CYBER and FLIGHT positions and the instructor get a log of refused connections and requests, spacecraft connections, tries without authority, command holds and overrides, unreadable packets, and answers to commands this ground did not send. The same event within a minute raises the count of its row. The log holds network addresses but never a pairing token.

## Security incidents

The team records a security matter as an incident: a title, copies of the security log events that belong to it, notes and, at the end, a finding. The consoles that get the security log also get the incidents, newest first.

- CYBER and the instructor open an incident, link events to it and close it. CYBER, FLIGHT and the instructor add notes and say who handles it. The server refuses everyone else, and the security log has the refusal.
- Only events that the console's security log shows can be linked. The incident keeps a copy of each, as it was when linked, because the log is bounded. An unknown event or incident number refuses the whole message.
- The incident's target is that of its events when they all have the same one, and none when they differ. An incident without events takes the target selected when it was opened.
- The owner of an incident is CYBER, FLIGHT or the instructor, with the name of the person if you give one. The incident keeps each change of owner, at most 50.
- A closed incident takes no change and cannot be reopened.
- A session holds at most 30 incidents. An incident holds at most 50 notes and 50 events. A title has at most 80 characters, a note or a finding 500. At a limit the server refuses, and nothing is dropped.
- An incident changes nothing else. Every change is in the session's event log, and a restarted server keeps the incidents.

## Findings of the analysis

ANALYSIS and the instructor write down what they conclude from the data: a title, a text, and if they want the time it is about and at most 8 channels that show it. Every console gets the findings, newest first.

- FLIGHT or the instructor confirms that a finding was read.
- A finding is never edited. Its writer withdraws a wrong one with a reason, and it stays in the list.
- A session holds at most 50 findings. A title has at most 80 characters, a text 1000 and a reason 200. At a limit the server refuses.
- A finding changes nothing else. Every change is in the session's event log, and a restarted server keeps the findings.

## Tracking data

While the receiver of a modeled radio link is locked, the server records what the station measures: azimuth and elevation of the dish from its encoders, received frequency, carrier power (dBW) and C/N0 (dBHz), about once a second, with mission time as the time tag. Nothing is recorded while mission time is unknown. There is no range, and nothing comes from the simulator's truth.

- `/api/tracking` lists the passes: id, target, start and end, sample count and highest elevation.
- `/api/tracking.tdm` gives a CCSDS Tracking Data Message in key-value form with one segment per pass. `?pass=<id>` or `?target=sim` selects. A cable link models nothing, so it has no data and the answer is 404.
- The server keeps the last 20 passes and at most 1800 samples of each, thinned beyond that. They are in `tracking.jsonl` in the session folder, and a resumed session has them again.

## Command plan

`@klgs/mission/commandPlan` holds a command plan for each pass. The server keeps the plans of each craft, sends a summary in its state message and gives a whole plan at `/api/plan?target=sim&pass=<id>`.

- Plans use mission time, which runs faster than real time when the schedule does. The passes are those of the uploaded schedule, or of the next one before the first upload.
- The server compares each command that goes out during a pass with the revision in force. The result is in the command audit, and a command outside the plan is in the security log. The plan stops nothing.
- An uploaded schedule starts mission time again, so its planned commands count as not sent. A plan whose pass is no longer in the schedule goes to `plans.jsonl` in the session folder.
- A planned command that the spacecraft rejects, or that surely never left the ground, does not count as sent and may go out again in its time window. The ground knows that for a first send that found the operations machine off, or, while the network drops copies, that the space link refused or that found the craft's connection gone or changed. After any other loss the command stays `sent`, because it may still have reached the craft. Once a planned command was tried again, the earlier command cannot be resent. The plan shows the result of each tried command (`sent`, `accepted`, `completed`, `rejected` or `failed`), and it is complete only when every command of the revision in force is completed. A resend belongs to the same command and is not compared again. A procedure step that is tried again is a new command, so it is reported as `already sent`.

- The team edits a draft. FLIGHT or the instructor approves it as a numbered revision, and only the last revision is in force. A change to the draft, also a cancelled command, has no effect before the next approval. To stop a plan at once, withdraw it.
- Whoever creates, changes, cancels or deletes a planned command needs the authority to send that command. When a command is no longer valid, for example after an update, FLIGHT or the instructor can take it out, and the plan cannot be approved with it.
- Each change is kept with its time, role and position, and the command before and after it. A plan takes at most 50 commands and 500 changes. At a limit a change is refused, and nothing is dropped. A plan that is full can still be withdrawn.
- There is room for 100 plans. `archive` takes the plan of a finished pass out and returns it with its record, for the host to keep.
- An approval names the draft that the approver saw. When somebody changed it since, the approval is refused. A revision also says when the approver's position and role made one of its active commands, or changed it last. It compares positions, not people.
- Each planned command has a time window inside the pass and may go out once. With another name or other arguments it is a new command with a new number. `checkAgainstPlan` compares a command with a revision and gives the planned command or a reason, such as `not in the plan`, `other arguments` or `too late`. It stops nothing: the caller decides, and must always let a command through that makes the spacecraft safe.
- A pass needs an id that stays the same when a new prediction moves it. A revision keeps the pass times it was approved with, and the caller must notice when the pass has moved since.

## KLSAT protocol

`npm run xtce` writes the dictionary as XTCE 1.2 to `missions/klsat/xtce/klsat.xtce.xml`; `npm run check` fails when that file is old. Run it after a protocol sync. [`CONFORMANCE.md`](missions/klsat/xtce/CONFORMANCE.md) lists what the file holds and leaves out.

The `klsat` repository owns the wire protocol. `missions/klsat/protocol` is a copy, and `SOURCE` in that folder names the commit it came from. Change the protocol in `klsat`, then run `npm run protocol:sync`.

`npm run fixtures` regenerates `fixtures.json` from the TypeScript codec. Copy the result to `klsat` and commit it there first, so that the Kotlin codec is tested against the same bytes.

## License

GNU Affero General Public License, version 3 or later. See [LICENSE](LICENSE). KLSAT and Kruczek Labs names and logos are trademarks and are not covered by that license.
