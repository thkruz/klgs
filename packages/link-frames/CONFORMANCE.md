# @klgs/link-frames conformance

Books: CCSDS 133.0-B-2 (space packets), 301.0-B-4 (time codes), 132.0-B-3 (TM frames), 232.0-B-4 (TC frames, CLCW).
"yes" means the named test exercises it. "partial" says what is missing in the note. Tests are in `test/`.
This is a self-assessment over this package's own tests; no interoperation with another implementation has been run.

## 133.0-B-2 (PICS items of annex A)

| Requirement | Section | Supported | Test or note |
|---|---|---|---|
| Space Packet SDU | 3.2 | yes | space-packet: lays out the primary header |
| Octet String SDU (packet assembly) | 3.2, 4.2.2 | yes | space-packet: counts per APID (`PacketSequencer.packet`) |
| APID parameter | 3.3, 3.4 | yes | space-packet: round trips many sizes |
| Secondary header indicator | 3.4 | yes | flag only; the secondary header content is the caller's |
| Packet and data loss indicators, QoS | 3.3, 3.4 | no | optional; `PacketExtractor.dropped` and frame counters report loss |
| Packet and octet string primitives | 3.3, 3.4 | partial | function calls, no service access points |
| Primary header, data field, user data | 4.1 | yes | space-packet: lays out; refuses malformed input |
| Idle packets (APID 2047, no secondary header) | 4.1.3.3.3.4 | yes | space-packet: makes idle packets |
| Sequence count per APID, modulo 16384 | 4.1.3.4.3 | yes | space-packet: counts per APID |
| Assembly, transfer, extraction, reception | 4.2, 4.3 | partial | assembly and extraction; packets are not routed by APID |
| Maximum packet length, packet type, multiplexing, service type | 5 | no | the caller's choices; lengths 7 to 65542 accepted |

## 132.0-B-3 (PICS items of annex A)

| Requirement | Section | Supported | Test or note |
|---|---|---|---|
| TM-1..5 packet, VCA, FSH, OCF, frame SDUs | 3 | partial | packets, secondary header data, OCF, frames. A VCA_SDU is only passed through in `frame.data` on receipt; none can be sent through `TmSender` |
| TM-6..49 service parameters and primitives | 3 | partial | function calls; no quality indicator, verification status or VCA status fields |
| TM-50, 51 frame and primary header | 4.1.1, 4.1.2 | yes | tm: lays out the primary header; refuses malformed frames |
| TM-52 secondary header | 4.1.3 | yes | tm: round trips every optional field; carries a secondary header. Same length on every channel in `TmSender` |
| TM-53 data field, first header pointer | 4.1.4 | yes | tm: uses the first header pointer values |
| Only idle data and its LFSR pattern | 4.1.4.6 | yes | tm: generates the idle data pattern of the book |
| TM-54 operational control field | 4.1.5 | yes | tm: round trips every optional field |
| TM-55 frame error control field | 4.1.6 | yes | crc; tm: refuses bad CRC |
| TM-56 packet processing | 4.2.2 | yes | tm: packets of many sizes; spills an idle packet. No 1 octet encapsulation idle packet |
| TM-57..61 generation and multiplexing | 4.2.3..4.2.7 | partial | VC and MC counts. No multiplexing scheme: the caller orders channels. One master channel |
| TM-62 packet extraction | 4.3.2 | yes | space-packet: packet extraction tests; tm: drops a partial packet after a lost frame. Incomplete packets are not delivered |
| TM-63..67 reception and demultiplexing | 4.3.3..4.3.7 | yes | tm: counts gaps; refuses another craft, bad CRC, wrong length |
| TM-68..88 managed parameters | 5 | partial | frame length, FECF, SCID, VCIDs, OCF, secondary header. Fixed: version 00, packet version 000 |
| TM-89..102 SDLS option | 6 | partial | field lengths, empty fields before protect, discard on failure through hooks; no cryptography here. tm: applies the security hooks. Error reports are a counter only. OCF type 2 (FSR) content is opaque |
| TM-103..106 SDLS managed parameters | 6.6 | partial | header and trailer length per virtual channel |

## 232.0-B-4 (PICS items of annex A)

| Requirement | Section | Supported | Test or note |
|---|---|---|---|
| TC-1..59 SDUs, service parameters, primitives | 3 | partial | packets and MAP_SDUs; no COP management directives, no VCA, VCF or MCF service objects |
| TC-60, 61 frame and primary header | 4.1.1, 4.1.2 | yes | tc: lays out the headers; round trips every data size |
| TC-62 data field, segment header, control commands | 4.1.3 | yes | tc: lays out; makes Type-BC frames |
| TC-63 frame error control field | 4.1.4 | yes | crc; tc: validates in order |
| TC-64 CLCW | 4.2.1 | yes | tc: CLCW lays out all fields. COP-1 only; type-2 reports refused |
| TC-65, 66 MAP packet processing and generation | 4.3.1, 4.3.2 | partial | segmentation: tc: cuts and joins. The sender does not block several packets in one segment |
| TC-67..72 multiplexing, VC and frame generation | 4.3.3..4.3.8 | partial | frame encoding only; sequence numbers come from COP-1 (another package) |
| TC-73, 74 MAP extraction and reception | 4.4.1, 4.4.2 | yes | tc: accepts blocked packets; drops units with missing portions. Incomplete packets are not delivered |
| TC-75..79 demultiplexing, VC reception | 4.4.3..4.4.7 | no | routing is the caller's; FARM-1 is not in this package |
| TC-80 all frames reception: delimiting, fill removal, checks | 4.4.9 | partial | tc: drops fill; validates in order. One frame per call; a second frame in the same data unit is left to the caller |
| TC-81..118 managed parameters | 5 | partial | FECF, SCID, segment header presence, MAP IDs, maximum lengths |
| TC-119..133 SDLS option | 6 | partial | security field lengths in encode and decode; no cryptography, and the FARM-then-SDLS order (6.5.2.1) is the caller's |
| TC-141..144 SDLS managed parameters | 6.6 | partial | lengths by virtual channel and MAP |

## 301.0-B-4

| Requirement | Section | Supported | Test or note |
|---|---|---|---|
| CUC, epoch level 1 (1958 TAI) and level 2 | 3.2 | yes | time: CUC round trips every width. No leap seconds (TAI) |
| CUC P-field and its extension, implicit P-field | 3.2.2 | yes | time: extends the P-field. A third P-field octet is refused |
| CDS, 16 and 24 bit day; ms, us, ps | 3.3 | yes | time: CDS. UTC: millisecond of day up to 86,400,999 accepted; which days have a leap second is not checked, and there is no table |
| CCS, month/day and day of year, 0 to 6 subsecond octets | 3.4 | yes | time: lays out CCS as BCD. UTC: second 60 accepted on any day |
| ASCII A and B | 3.5.1 | yes | time: ASCII examples of the book. UTC: second 60 accepted on any day; "Z" optional |
| ASCII calendar or time subsets | 3.5.1.3 | no | only the fraction may be absent |
| Agency-defined codes | 2 | no | refused |
| Conversion between codes, epochs or UTC and TAI | - | no | values are fields, not instants |

The KLSAT UTC field (an unsigned 64 bit count of milliseconds) is **not a CCSDS time code**.
It has no P-field and none of the codes above, and this package does not claim it under 301.0.

## Sending and receiving state

`snapshot()` keeps counts: `TmSender` (MC, VC, idle packet count, idle pattern register), `TmReceiver`
(counters; packet extraction restarts at the next first header pointer), `PacketSequencer`, and
`TcReassembler` (counters and partial units). Packets waiting in `TmSender` are not saved.
