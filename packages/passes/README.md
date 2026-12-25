# Contact planning

Plans contacts between satellites and ground stations: which station talks to which satellite, and when. Works in Node and in a browser.

On npm this package is `@thkruz/klgs-passes`. In the KLGS repository its name is `@klgs/passes`.

```sh
npm install @thkruz/klgs-passes ootk
```

[ootk](https://www.npmjs.com/package/ootk) does the orbit calculations. Your app and this package use the same copy of it.

## Example

```ts
import { GroundStation, Satellite } from 'ootk';
import { ContactScheduler } from '@thkruz/klgs-passes/contactScheduler';

const station = new GroundStation({ id: 1, name: 'Station 1', lat: 38.9, lon: -77.0, alt: 0.1 });
const satellite = new Satellite({
  id: 101,
  tle1: '1 25544U 98067A   22203.46960946  .00003068  00000+0  61583-4 0  9996',
  tle2: '2 25544  51.6415 161.8339 0005168  35.9781  54.7009 15.50067047350657',
});
const start = new Date('2022-07-22T12:00:00Z');
const end = new Date('2022-07-23T12:00:00Z');

for (const contact of ContactScheduler.schedule([station], [satellite], start, end)) {
  console.log(contact.start.toISOString(), contact.end.toISOString());
}
```

In TypeScript, ootk has its own types for angles, distances and TLE lines. Write `38.9 as Degrees`, `0.1 as Kilometers` and `line as TleLine1`.

For a browser bundle with esbuild, add `--external:module --external:fs/promises`. ootk loads these two only in Node.

## What is in it

Import each file by its name, such as `@thkruz/klgs-passes/contactPlan`, or everything from `@thkruz/klgs-passes`.

| File | What it does | Loads ootk |
|---|---|---|
| `contactScheduler` | `ContactScheduler`: finds the passes and chooses contacts for many satellites and stations | Yes |
| `servingSatelliteScheduler` | `ServingSatelliteScheduler`: which satellite of a constellation serves one place, and when it changes | Yes |
| `scheduledContact` | `ScheduledContact`: one planned contact | Yes |
| `contactSelection` | `selectContacts`: takes whole contacts by priority and quality | No |
| `contactPlan` | `buildContactPlan`: divides the contact time by the data that each satellite needs. `computeCoverage`: contact time and longest gap | No |
| `fixedContacts` | `placeFixedContacts`: one contact of a fixed length in each pass, near its highest point | No |
| `conflicts` | `stationConflicts`: contacts that one station cannot do both | No |
| `contactTimes` | `mergeSpans`, `contactGaps`: join time spans and find the gaps | No |

The schedules are good ones, not proven best ones.

## Coming from ootk

`ContactScheduler`, `ServingSatelliteScheduler` and `ScheduledContact` were part of ootk 8. They have the same names, options and results here.

## License

AGPL-3.0-or-later
