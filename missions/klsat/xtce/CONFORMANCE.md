# XTCE file of KLSAT

Book: CCSDS 660.0-B-2, which adopts OMG XML Telemetric and Command Exchange (XTCE) 1.2. `klsat.xtce.xml` implements the parts listed in the table.

`npm run xtce` writes the file from `protocol/dictionary.json`; do not edit it. The generator is `src/xtce.ts`. The tests are in
`test/xtce.test.ts`, with their own small reader in `test/xtce-reader.ts`. The OMG schema is not in this repository. To validate the file,
get `SpaceSystem.xsd` from the address in the book and run `xmllint --noout --schema SpaceSystem.xsd klsat.xtce.xml`. No test does this.

## Parts used

| Part | Section | Supported | Test |
|---|---|---|---|
| SpaceSystem and Header | 6.1, 6.1.1 | yes; one SpaceSystem, no sub-systems | `is the one the dictionary gives` |
| Parameter types: integer, float, enumerated, boolean, binary, with units | 6.1.2.1, 6.2.3 | yes | `decodes every telemetry fixture` (units and labels: `gives the units and enumeration labels`) |
| Parameters, with the dictionary id as an alias | 6.1.2.2 | yes | `decodes every telemetry fixture` |
| Times as absolute times: seconds from the UNIX epoch, sent as u64 milliseconds (scale 0.001) | 6.1.2.1, 6.1.3.1 | yes | `decodes every telemetry fixture`, `encodes every command fixture` |
| Yellow limits as the warning range, red limits as the critical range, on the effective channel values | 6.1.2.1 | yes | `puts the yellow and red limits` |
| Containers by inheritance, with a restriction on the APID | 6.1.2.3, 6.1.2.3.1 | yes | `decodes every telemetry fixture` |
| Optional trailing blocks and verification payloads, told apart by the packet data length | 6.1.2.3, 6.2.1 | yes | `decodes every telemetry fixture` |
| Repeated records of a LIST_IMAGES answer | 6.1.2.3 | yes | `decodes every telemetry fixture` |
| Argument types and valid ranges | 6.1.3.1 | yes | `gives the valid ranges` |
| MetaCommands with a common base, arguments and command containers | 6.1.3.2 to 6.1.3.2.3 | yes | `encodes every command fixture`, `has every command` |
| Hazard text of a command | 6.1.3.2.5 | yes, as the default significance "critical" | none |
| Messages, streams, algorithms, services | 6.1.2.4 to 6.1.2.6, 6.1.4 | no | |
| Transmission constraints, interlocks, verifiers, parameters to set or suspend | 6.1.3.2.4, 6.1.3.2.6 to 6.1.3.2.9 | no | |

## What the file does not say

| In the dictionary or the protocol | In the XTCE file |
|---|---|
| APID 13, file packets | One binary parameter: the CFDP PDU is not taken apart |
| APID 12, link security | Left out: the dictionary gives it no field layout |
| A float NaN means "no sample" | Read as a plain IEEE 754 value |
| A limit does not apply to a stale or unavailable channel | The alarm ranges have no such context |
| Packet rates | Only in the text of each container |
| When a command is allowed (mode, contact, craft capabilities), who may send it (`authKeys`, instructor channel) | Only in the text of each command; no constraints |
| Which commands answer with which verification payload, accepted and completed stages | The packets are described; no verifiers |
| SET_MODE is hazardous for SAFE and POWER_SAVE but not for NOMINAL | The whole command carries the warning |
| The optional interval of SET_MODE and the chunk ranges of GET_IMAGE | Separate commands: `SET_MODE_POWER_SAVE_INTERVAL`, `GET_IMAGE_RANGES` |
| The settings that each equipment item accepts | One range, 0 to 2, for all items |
| Sequence count of a command, and packet data length of `GET_IMAGE_RANGES` | Arguments that the sender must compute; commands of fixed length assign their packet data length |
| Yellow and red limits can be overridden by craft and device profiles | The limits are those of the dictionary |
| `GET_IMAGE_RANGES` sends no number of ranges | `rangeCount` is an XTCE helper that sizes the array; it is not in the packet |
| SET_GPS is hazardous for switching the receiver off | The whole command carries the warning, as for SET_MODE |
| Ground limits (`staleAfterMs`, image chunk size, override time, recorder sizes) | Left out, except the override duration as a valid range |
| Image reassembly and its CRC-32 check, capability messages, control messages | Left out: they are not packet fields |
| Sensor, craft and GPS channel details such as capability and "measured" or "modeled" | Left out |
