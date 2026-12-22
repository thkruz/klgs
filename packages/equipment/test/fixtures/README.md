# Parity fixtures

Expected values recorded by running the original device models that this package was ported from, with session seed 1234.
Each file holds its scenario and samples. They are not regenerated from this package: a difference is a change of behavior.

| File | Source commit |
|---|---|
| `agc-trace.json`, `rf-front-end.json` | 486d709d |
| All others | 3d22296a |

`lnb-noise-cascade.json` is the first smoothing step of the LNB noise temperature over a grid of noise figures. "NaN" and
"Infinity" are written as strings.

`rf-front-end.json` runs the whole original front end through `../rf-front-end-script.ts`, with a stand-in antenna and
transmitter. Numbers match within 1e-9 relative.
