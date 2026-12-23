# KLGS

Kruczek Labs Ground Segment: the shared, headless code for running a satellite ground station. It plans passes, checks and sends commands, reads telemetry, stores payload products and describes the RF environment.

It has no user interface. Products such as web consoles, desktop receivers and training simulators import these packages and add their own.

## Packages

| Package | What it does | Status |
|---|---|---|
| `packages/rf-environment` | Sources, calibration, frequency reservations and composition rules | Experimental, contracts only |
| `packages/equipment` | Radios, amplifiers, receive and transmit chain, antenna. See its [README](packages/equipment/README.md) | In use |
| `packages/station` | Station and receiver state contracts | In use |
| `packages/mission` | Command and telemetry views, limits, procedures, timeline | In use |
| `packages/passes` | Orbit, contact and eclipse prediction, schedules | In use |
| `packages/space-link` | Modeled radio path to a simulated craft: link budget and frame loss | In use |
| `packages/payload` | Picture storage and retrieval | In use |
| `packages/server` | A ground session with its HTTP and WebSocket interface | In use |
| `missions/klsat` | KLSAT-1 packet codec, limits, procedures and protocol fixtures | In use |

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

## Command hold

The CYBER position or the instructor can stop commands to a spacecraft with a hold, and allow them again.

- The hold stops commands, resends, the command steps of a procedure and the picture list requests that the ground sends by itself.
- SAFE always passes the hold. So do the instructor's changes to the simulator, the contact hold (`contact_hold`), the ground's own HOLD or RELEASE answer to a contact request, and a schedule upload.
- FLIGHT or the instructor can send a single command through the hold and must give a reason. The hold stays in force.
- Every try to send a command is logged with its console, position and result.

## Security log

The CYBER and FLIGHT positions and the instructor get a log of refused connections and requests, spacecraft connections, tries without authority, command holds and overrides, unreadable packets, and answers to commands this ground did not send. The same event within a minute raises the count of its row. The log holds network addresses but never a pairing token.

## KLSAT protocol

The `klsat` repository owns the wire protocol. `missions/klsat/protocol` is a copy, and `SOURCE` in that folder names the commit it came from. Change the protocol in `klsat`, then run `npm run protocol:sync`.

`npm run fixtures` regenerates `fixtures.json` from the TypeScript codec. Copy the result to `klsat` and commit it there first, so that the Kotlin codec is tested against the same bytes.

## License

GNU Affero General Public License, version 3 or later. See [LICENSE](LICENSE). KLSAT and Kruczek Labs names and logos are trademarks and are not covered by that license.
