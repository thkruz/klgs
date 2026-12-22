# KLGS

Kruczek Labs Ground Segment: the shared, headless code for running a satellite ground station. It plans passes, checks and sends commands, reads telemetry, stores payload products and describes the RF environment.

It has no user interface. Products such as web consoles, desktop receivers and training simulators import these packages and add their own.

## Packages

| Package | What it does | Status |
|---|---|---|
| `packages/rf-environment` | Sources, calibration, frequency reservations and composition rules | Experimental, contracts only |
| `packages/station` | Station and receiver state contracts | In use |
| `packages/mission` | Command and telemetry views, limits, procedures, timeline | In use |
| `packages/passes` | Orbit, contact and eclipse prediction, schedules | In use |
| `packages/space-link` | Modeled radio path to a simulated craft: link budget and frame loss | In use |
| `packages/payload` | Picture storage and retrieval | In use |
| `packages/server` | A ground session with its HTTP and WebSocket interface | In use |
| `missions/klsat` | KLSAT-1 packet codec, limits, procedures and protocol fixtures | In use |

`packages/equipment` (radios, LNA, AGC and antenna behavior) is planned and has no code here yet.

## Run

You need Node.js 24 and npm.

```sh
npm ci
npm run check   # import rules, types and tests
npm start       # ground server on port 8787, without a web page
```

The flight simulator that connects to it is in the `klsat` repository. Set `KLSAT_DEV_TOKEN=dev` before `npm start` to accept a fixed pairing token while developing. The server listens on every network interface for the `/flight` link. All other routes answer this computer only.

## Import rules

`npm run check:imports` enforces these:

- `rf-environment` and `equipment` import only each other.
- `station` never imports `passes`, `mission` or `payload`.
- `passes` may import `station`. `mission` may import `station`. `payload` may import `mission`.
- `space-link` imports no other package. Its RF math comes from `rftk`; `src/rf.ts` holds only what `rftk` does not have yet.
- Only `server` may import everything. Only `missions/*` holds code for one spacecraft.
- Nothing here imports a user interface, a radio driver, or the `klsat` flight code.

## KLSAT protocol

The `klsat` repository owns the wire protocol. `missions/klsat/protocol` is a copy, and `SOURCE` in that folder names the commit it came from. Change the protocol in `klsat`, then run `npm run protocol:sync`.

`npm run fixtures` regenerates `fixtures.json` from the TypeScript codec. Copy the result to `klsat` and commit it there first, so that the Kotlin codec is tested against the same bytes.

## License

GNU Affero General Public License, version 3 or later. See [LICENSE](LICENSE). KLSAT and Kruczek Labs names and logos are trademarks and are not covered by that license.
