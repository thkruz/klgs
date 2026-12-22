# Working in klgs

This repository is the headless ground segment. It is meant to be public under AGPL-3.0-or-later, so treat every commit as public.

- No user interface, radio driver, credential, recorded real session, personal location or machine name goes in here.
- Do not commit PROJECT_STATE.md. It is ignored and stays local.
- Run `npm run check` before every commit. `tools/check-imports.mjs` holds the import rules. Do not add to its `KNOWN` list.
- Create a package only when it has code.
- Device behavior belongs in `equipment`, tracking and station authority in `station`, command authority in `mission`. The spacecraft still validates every command itself.
- An acknowledgment from the ground never proves that the spacecraft did something. Keep accepted, completed and observed separate, and keep an unknown outcome unknown.
- `ootk` and `rftk` own general orbit and RF math. Do not copy their functions here.
- `StationPort` in `packages/server/src/station.ts` and its role checks are the only station registry. Do not build a second one.

If the division checkout is available, read ARCHITECTURE.md, DEPENDENCIES.md, SIMULATION-CONTRACTS.md and EXTRACTION-BACKLOG.md one folder up.
