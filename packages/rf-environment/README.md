# @klgs/rf-environment

**Status: Experimental. Not verified.**

Path losses for a ground station, and contracts for a composable RF environment: receiver sources, calibration and level reference, sample continuity, content assets, virtual transmitters, propagation, frequency reservations, composition rules and session records, with the rules that validate and resolve them.

- The types and rules may change without notice.
- It holds no signal processing. The scene rules are bookkeeping: reservation geometry, lookups and verdicts.
- Nothing in it is an accuracy claim.
- Saved environments keep the schema name `rftk-rf-environment/1`. The code came from rftk's `packages/rf-env`, and renaming the schema would break existing files.

## Path losses

`path.ts` and `PathEnvironment` compute what a path costs: free space, rain and scintillation from `rftk`, plus extra loss the host names. They import only types from `@klgs/equipment`.

- The host brings the gas loss (`gasLossDb`) and the share of the slant path that rain fills (`rainPathFactor`). This package ships no dataset, and there is no default rain cell model.
- Sources give EIRP toward the site and the emitted frequency. `arrivals` are what an isotropic antenna at the site receives, ready for `Antenna` once the host adds `offAxisDeg`.
- `noiseInput` gives the elevation of boresight, so the antenna adds its ground noise.
- `noiseInput` and `uplink` use the same path losses. The uplink is charged rain on the path to its target.
- A carrier with no polarization is charged rain at a tilt of 45 degrees.
- Rain also turns a part of a carrier into the opposite polarization. `update` puts what is left, `rainXpdDb`, on each carrier from space, and the polarization splitter and a circular feed in `@klgs/equipment` add it to their own leakage as power. It follows ITU-R P.618-14 sections 4.1 to 4.3, without the ice term, from 3.4 to 55 GHz. Without rain the field is absent and nothing changes. A host with its own path model calls `rainXpdDb` with its own rain attenuation. Not modeled: the same effect on the uplink at the satellite, and rain on a surface path.
- `authoredRainCellFactor` is an authored single rain cell model, not a published method. A host may pass it as `rainPathFactor`.
- `FeedIce` builds up and melts the ice on one antenna's feed from the load and heater the host gives it.
- `PathFading` is off unless `PathEnvironmentConfig.fading` is given. It then fades each space path, downlink and uplink, with the size of P.618 scintillation from `rftk` and an authored first-order rate. The host saves and restores the random streams and the clock along with `snapshot()`. Dishes that share a station share the fade; each call can name its dish, and a larger one averages more of it out. It is the only fading here.
