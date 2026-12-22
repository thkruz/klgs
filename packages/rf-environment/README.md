# @klgs/rf-environment

**Status: Experimental. Not verified.**

Contracts for a composable RF environment: receiver sources, calibration and level reference, sample continuity, content assets, virtual transmitters, propagation, frequency reservations, composition rules and session records, with the rules that validate and resolve them.

- The types and rules may change without notice.
- It holds no signal processing. The rules are bookkeeping: reservation geometry, lookups and verdicts.
- Nothing in it is an accuracy claim.
- Saved environments keep the schema name `rftk-rf-environment/1`. The code came from rftk's `packages/rf-env`, and renaming the schema would break existing files.
