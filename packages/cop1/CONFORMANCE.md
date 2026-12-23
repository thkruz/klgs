# COP-1 (FOP-1 and FARM-1)

Book: CCSDS 232.1-B-2, *Communications Operation Procedure-1*, September 2010, with Corrigendum 1.

The book has no PICS annex, so the rows below are our own list. "yes" means that the named test proves the row. Test files are in `test/`:
`fop1-table` (FOP-1 cells), `farm1` (FARM-1 cells), `fop1`, `link` (both ends over a lossy link) and `vectors` (the two JSON files).

## FOP-1 state table (table 5-1)

Every cell is one test named `S<state> E<event>` in `fop1-table`. The expected values were typed from the page images, and each cell compares the whole state, the requests to the lower layer and the notifications.

| Requirement | Section | Supported | Test |
|---|---|---|---|
| CLCW without flags: E1, E2, E5, E6 | table 5-1 | yes | `S1..S6 E1, E2, E5, E6` |
| CLCW with flags that do not agree with the queue or with each other: E3, E4, E7 | table 5-1 | yes | `S1..S6 E3, E4, E7` |
| CLCW with retransmit: E8 to E12, E101 to E103 | table 5-1 | yes | `S1..S6 E8` to `E12`, `E101` to `E103` |
| CLCW with an N(R) that can not be right: E13 | table 5-1 | yes | `S1..S6 E13` |
| CLCW with lockout: E14 | table 5-1 | yes | `S1..S6 E14` |
| Invalid CLCW: alert, E15 | table 5-1 | yes; the caller decides what is invalid and passes `null` | `S1..S6 E15` |
| Timer T1: E16, E104, E17, E18 | table 5-1 | yes | `S1..S6 E16, E104, E17, E18` |
| Request to transfer an FDU, AD and BD: E19 to E22 | table 5-1 | yes | `S1..S6 E19` to `E22` |
| Directives: E23 to E40 | table 5-1 | yes, see below | `S1..S6 E23` to `E40` |
| Answers of the lower layer: E41 to E46 | table 5-1 | yes | `S1..S6 E41` to `E46` |
| "Not applicable" cells | table 5-1 | the event is ignored (own code) | the same cells |

## FOP-1 actions and variables

| Requirement | Section | Supported | Test |
|---|---|---|---|
| Wait_Queue holds one unit; a second one is rejected | 5.1.4 | yes | `S1 E20`, vector "Three units, the window is full" |
| Sent_Queue: units leave it when acknowledged, with a positive confirm in order | 5.1.7, 5.2.8 | yes | link "600 units arrive in order and once" |
| Not more than K frames without acknowledgement | 5.1.12 | yes | fop1 "works with a lower layer that answers from inside transmit" |
| V(S) and NN(R) count modulo 256 | 5.1.3, 5.1.8, 5.2.1 | yes | link "600 units", "the largest window", vector "Start with Set V(R)" |
| One frame of each type at a time in the lower layer | 5.1.6 | yes | `fop1-table` variants with a busy lower layer |
| Retransmission in order from the oldest frame, after an Abort request | 5.1.5, 5.2.7 | yes | vector "A lost frame" |
| Transmission limit | 5.1.10 | yes | link "a dead uplink", fop1 "transmission limit 1" |
| A purge gives a negative confirm for sent units and a reject for a waiting unit | 5.2.2, 5.2.3 | yes | link "reports every unit of both queues by id" |
| Alert with a reason | 5.2.15 | yes; one reason code for each cause | `fop1-table`, all cells with an alert |
| The Abort request is part of an alert | - | no; the book does not ask for it. The caller drops frames that still wait in its lower layer | - |

## Directives

| Directive | Section | Supported | Test |
|---|---|---|---|
| Initiate AD without CLCW check | table 5-1 E23 | yes | `S6 E23`, link "and a later initiate works" |
| Initiate AD with CLCW check | E24 | yes | `S6 E24`, link "and a later initiate works" |
| Initiate AD with Unlock | E25, E26 | yes | `S6 E25`, `S6 E26`, link "Unlock, with V(S) set" |
| Initiate AD with Set V(R) | E27, E28 | yes | `S6 E27`, `S6 E28`, link "Set V(R) alone does not end a lockout" |
| Terminate AD | E29 | yes; in S6 it purges nothing, also while suspended (section 4.1 note 1) | `S1..S6 E29`, link "terminate" (4 tests) |
| Resume AD | E30 to E34 | yes | `S6 E30` to `S6 E34`, link "suspend and resume" |
| Set V(S) | E35 | yes; only in S6 and not suspended | `S1..S6 E35`, `S6 E35 while suspended` |
| Set FOP_Sliding_Window_Width | E36 | yes | `S1..S6 E36`, fop1 "a new T1 counts" |
| Set T1_Initial | E37 | yes | `S1..S6 E37`, fop1 "a new T1 counts" |
| Set Transmission_Limit | E38 | yes | `S1..S6 E38`, link "a suspended service keeps its units" |
| Set Timeout_Type | E39 | yes | `S1..S6 E39` |
| Invalid directive | E40 | yes; also for a value out of range (own code) | `S1..S6 E40`, fop1 "rejects a directive" |

## FARM-1 state table (table 6-1)

Every cell is one test named `S<state> E<event>` in `farm1`, and at least one step in `vectors/farm1.json`.

| Requirement | Section | Supported | Test |
|---|---|---|---|
| AD frame with the expected number: E1, E2 | table 6-1 | yes | `S1..S3 E1, E2` |
| AD frame in the positive part, the negative part, or outside: E3, E4, E5 | table 6-1, 6.3.1 | yes | `S1..S3 E3, E4, E5`, "puts all 256 numbers in the right part" |
| `S2 E1` is "Not applicable" | table 6-1 | discarded until the buffer release signal (own code) | `S2 E1 not applicable`, vector "The expected frame comes with a free buffer" |
| BD frame: E6 | table 6-1 | yes; always accepted | `S1..S3 E6` |
| Unlock and Set V(R): E7, E8 | table 6-1 | yes; Set V(R) in lockout is only counted | `S1..S3 E7, E8` |
| Invalid frame: E9 | table 6-1 | yes; the caller does the frame validation of the Transfer Frame books | `S1..S3 E9` |
| BC frame with an unknown control command is invalid | 6.3.2.1 | yes | "treats an unknown control command as an invalid frame" |
| Buffer release signal: E10 | table 6-1 | yes | `S1..S3 E10` |
| CLCW report: E11 | table 6-1 | yes; the values only. The caller builds the CLCW and decides when to send it | `S1..S3 E11` |
| Wait_Flag after S2 E5 | 6.1.4, table 6-1 | stays 1 in Lockout, as in the table. Section 6.1.4 says 1 only in Wait | `S2 E5`, vector "Unlock clears the wait flag" |
| FARM-B_Counter | 6.1.6 | the two bits that the CLCW reports | `S1..S3 E6, E7, E8` |

## Parameters

| Parameter | Range | Supported | Test |
|---|---|---|---|
| FOP_Sliding_Window_Width K | 1 to 255 | yes; the check that K is not above PW is not made, because FOP-1 does not know PW | "refuses parameters outside table 7-1" |
| T1_Initial | above 0, in ms | yes | the same |
| Timeout_Type | 0 or 1 | yes | the same; `S1..S6 E16, E17, E18` |
| Transmission_Limit | 1 and up | yes | the same |
| FARM_Sliding_Window_Width W, PW, NW | PW = 1 to 256, NW = 0 to 127, sum not above 256 | yes; W is PW + NW. With repeats, section 6.1.8.3.1 asks for PW = NW; this is not enforced | "refuses window widths outside table 7-2" |

## Not supported

| Item | Supported |
|---|---|
| Virtual Channel handling: one `Fop1` and one `Farm1` serve one Virtual Channel | n.a.; the caller makes one of each for a channel |
| COP in effect, Virtual Channel and status checks on the CLCW before it reaches FOP-1 | no; caller |
| No RF Available and No Bit Lock flags | no; caller |
| CLCW reporting period (table 7-2) | no; caller |
| Segmentation, MAPs, frame building and CLCW coding | n.a.; other packages |

## Own code, not from the book

- After the lower layer refuses a frame, that frame type is ready again. The table does not say when; without this the type would stay blocked.
- A refused BD unit also gets a reject notification with its id.
- A BD unit gets two accepts: `by: 'fop'` when it is taken, `by: 'lower'` when the lower layer has it.
- A new Initiate gives a negative confirm to an older one that is still open.
- Snapshot, restore and the link view.
