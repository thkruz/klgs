# Link security (SDLS and its extended procedures)

Books: CCSDS 355.0-B-2, *Space Data Link Security Protocol*, July 2022, and CCSDS 355.1-B-1, *SDLS Protocol: Extended Procedures*, February 2020.

The rows follow the PICS proformas in annex A of both books. "yes" means that the named test proves the row for the modes below. It is not a claim of tested interoperability with another product.
Test files are in `test/`: `sdls` (frames and the security report), `sa`, `keys`, `procedures` and `vectors` (the cases of `vectors/security.json`).

Modes: authentication with AES-256 CMAC on telecommand, and authenticated encryption with AES-256-GCM on telemetry, both with a 128-bit MAC (355.0 annex E). No other mode exists here.

## CCSDS 355.0-B-2

### Protocols and services (A4, A5)

| Requirement | Section | Supported | Test |
|---|---|---|---|
| TM Space Data Link Protocol | 3.2.2.2, 3.3.2.2 | yes | `sdls` "TM: 20 octets of additional data..." |
| TC Space Data Link Protocol | 3.2.2.3, 3.3.2.3 | yes, frames with a segment header | `sdls` "TC: MAC over the masked header..." |
| AOS, USLP | 3.2.2.4, 3.2.2.5 | no | |
| Encryption alone | 4.2.2.4 | no | |
| Authentication | 4.2.2.4 | yes, TC only | `sdls` "refuses every single changed bit..." |
| Authenticated encryption | 4.2.2.4 | yes, TM only | `sdls` "refuses every single changed bit..." |

### Security association data (A6)

| Requirement | Section | Supported | Test |
|---|---|---|---|
| GVCID; a TC SA has one VC | 3.4.2.2.1, 4.2.2.2.1 | yes | `sa` "refuses reserved SPIs, wrong channels..." |
| GMAP ID (TC) | 3.4.2.2.2 | yes | `sdls` "calls the SA bad when..." |
| SPI; 0 and 65535 reserved | 3.4.2.2.3, 4.2.2.3 | yes | `sa` "refuses reserved SPIs..." |
| Service type | 3.4.2.2.4 | fixed by the link: TC authentication, TM authenticated encryption | `sdls` "octets on the link" |
| Field lengths: SN 4 and IV 0 (TC), IV 12 and SN 0 (TM), PL 0, MAC 16 octets | 3.4.2.2.5 to 3.4.2.2.8 | fixed, not managed per SA | `sdls` "octets on the link" |
| Authentication algorithm and key | 3.4.2.3.1, 3.4.2.3.2 | yes; the algorithm is fixed by the link | `sa` "takes only an active session key..." |
| Authentication mask | 3.4.2.3.3, 4.2.2.6.2 | fixed: VC ID, MAP ID (TC) and security header | `sdls` "covers the segment header, and not the masked header bits" |
| Sequence number | 3.4.2.3.4 | yes; TM uses its IV as the number | `sa` "stops at the end of the range..." |
| Sequence window | 3.4.2.3.5 | yes, per SA | `sa` "has the window defaults...", `vectors` "has the expected outcome for each replay and window step" |
| Encryption algorithm and key | 3.4.2.4 | yes, TM | `sdls` "TM: 20 octets..." |
| Initialization vector | 3.4.2.4.3 | yes, a counter that never repeats for a key | `sa` "never repeats a (key, number) pair in a random run..." |

### ApplySecurity (A7.1.1)

| Requirement | Section | Supported | Test |
|---|---|---|---|
| TM and TC payload | 3.2.2.2, 3.2.2.3 | yes | `sdls` "gives the data back for many sizes on both links" |
| AOS and USLP payload | 3.2.2.4, 3.2.2.5 | no | |
| GVCID and GMAP ID | 3.2.2.6, 3.2.2.7 | yes, read from the frame headers | `sdls` "reads the channel from the header" |
| Plaintext and additional data of the authenticated cipher | 4.2.3.2.2.3 | yes; the IV field counts as zeros in the additional data | `sdls` "TM: 20 octets..." |
| Encrypt | 4.2.3.3 a) | yes, TM | `sdls` "TM: 20 octets..." |
| Pad length in the header | 4.2.3.3 b) | n.a., neither mode pads | |
| Increment the number and put it in the header | 4.2.3.4 a), b) | yes; the first frame has 1 | `sdls` "octets on the link" |
| Authentication payload, mask, MAC, MAC in the trailer | 4.2.3.4 c) to g) | yes; the MAC is not truncated | `sdls` "TC: MAC over the masked header..." |
| Return status | 3.2.3 | yes, by a typed error | `sdls` "sends nothing without a working SA" |

### ProcessSecurity (A7.1.2)

| Requirement | Section | Supported | Test |
|---|---|---|---|
| TM and TC payload, GVCID, GMAP ID | 3.3.2 | yes | `sdls` "gives the data back..." |
| AOS and USLP payload | 3.3.2.4, 3.3.2.5 | no | |
| Discard frames with a wrong SA and report it | 4.2.4.3 | yes | `sdls` "calls the SA bad when..." |
| Plaintext and additional data of the authenticated cipher | 4.2.4.2.3.2 | yes | `sdls` "refuses every single changed bit..." |
| Authentication payload, mask, MAC, comparison | 4.2.4.4 a) to d) | yes, in constant time; no truncation | `sdls` "covers the segment header..." |
| Report and discard a bad MAC | 4.2.4.4 e) | yes | `sdls` "refuses every single changed bit...", "refuses cut frames of every length" |
| Read, compare and report the number; discard a bad one | 4.2.4.4 f) to i) | yes | `vectors` "has the expected outcome for each replay and window step" |
| Archive rejected frames (optional) | 4.2.4.4 e), i) | no; the caller still has the frame | |
| Update the managed number only after a good MAC | 4.2.4.4 j) | yes | `sdls` "...and moves nothing" |
| Decrypt; remove header and trailer | 4.2.4.4, 4.2.4.5 | yes | `sdls` "gives the data back..." |
| Return status | 3.3.3 | yes | `sdls` |

### Protocol data units (A8)

| Requirement | Section | Supported | Test |
|---|---|---|---|
| Header: SPI, IV, SN | 4.1.1.1.3 | yes | `sdls` "octets on the link" |
| Header: pad length | 4.1.1.5 | n.a., zero octets | |
| Maximum header length (64 octets) | 4.1.1.1.4 | yes: 6 octets (TC), 14 octets (TM) | `sdls` "octets on the link" |
| Trailer: MAC | 4.1.2.1 | yes, 16 octets | `sdls` "octets on the link" |

## CCSDS 355.1-B-1

### Key management (A5.1, A6.2 to A6.7)

| Requirement | Section | Supported | Test |
|---|---|---|---|
| OTAR | 3.2.3.1 | yes, up to 28 keys; the key block is sealed with AES-256-GCM without additional authenticated data, because the book gives none | `procedures` "moves, activates and proves new keys", "refuses forged OTAR..." |
| Key activation, key deactivation | 3.2.3.2, 3.2.3.3 | yes, up to 16 keys | `procedures` "changes all keys of a list or none" |
| Key destruction, key inventory | 3.2.3.4, 3.2.3.6 | yes; annex D gives no layout | `procedures` "lists and destroys keys..." |
| Key verification | 3.2.3.5 | yes, up to 21 keys | `procedures` "shows a key that differs, and an old answer" |
| Key states and transitions | 5.4.1.2 | yes | `keys` "has only the transitions of the book" |

### SA management (A5.2, A6.8 to A6.18)

| Requirement | Section | Supported | Test |
|---|---|---|---|
| Start, Stop, Rekey, Expire SA | 3.3.3.1 to 3.3.3.4 | yes | `sa` "has only the transitions of figure 5-11", `procedures` "changes the key of a TC channel without a gap" |
| Create SA | 3.3.3.5 | only the two modes above; other lengths and masks are refused | `procedures` "creates, keys, starts and removes a downlink SA" |
| Delete SA | 3.3.3.6 | yes | same |
| Set sequence number | 3.3.3.7 | yes; for TM only forward, so that no IV repeats | `procedures` "sets and reads numbers and windows" |
| Set sequence number window | 3.3.3.8 | yes, 4 octets (own choice) | same |
| SA status request | 3.3.3.9 | yes | `procedures` "changes the key of a TC channel without a gap" |
| Read sequence number | 3.3.3.10 | yes; 4 octets for TC, 12 for TM | `procedures` "sets and reads numbers and windows" |

### Monitoring and control (A5.3, A6.19 to A6.27)

| Requirement | Section | Supported | Test |
|---|---|---|---|
| Ping | 3.4.3.1 | yes | `procedures` "answers ping, self-test and the log..." |
| Log status, dump log, erase log | 3.4.3.2 to 3.4.3.4 | yes; the event tags and the event value are our own | same |
| Self-test | 3.4.3.5 | yes; 0x00 is good, 0x80 is failed (own choice) | `procedures` "reports a failed self-test..." |
| Alarm flag reset | 3.4.3.6 | yes | `sdls` "has flags of the last frame only..." |

### PDUs and the channel

| Requirement | Section | Supported | Test |
|---|---|---|---|
| Header: type, user flag, service group, procedure, length in bits (A6.1) | 5.3.2.2 | yes; a PDU with the user flag is refused | `vectors` "has EP PDUs with the octets worked out by hand...", `procedures` "refuses every cut or longer PDU..." |
| Every data field of A6.2 to A6.27 for the supported modes | 5.4 to 5.6 | yes | same |
| Frame security report | 4.2.2 | yes | `sdls` "frame security report", `vectors` "has frame security reports..." |
| MAP packet service on TC, VC packet service on TM | 4.2.1 | the caller's job | |
| Procedures only over an authenticated channel | 4.3.1.1 | yes, if the caller passes the SPI of the frame that brought the PDU | `procedures` "needs a protected channel..." |

## Our own choices and limits

- One TM key serves one SA for its whole life, and a TM number never goes back.
- A TM number is never sent past the last saved snapshot (`RESERVE_USED`), so a restart from the newest snapshot repeats no IV. An SA that was never saved has no such bound: save before its first frame. TC numbers are saved exactly, by the caller, before each frame goes out.
- The bytes of a destroyed key, or of a used key that was replaced, are refused for good. The snapshot keeps SHA-256 digests of them, and a fingerprint of each used key. A restore with other keys fails with `KEY_MISMATCH`.
- On channels that must keep a working SA, the recipient refuses to stop the last one, to set the number or window of a serving or standby SA, and to start an SA with a number set by hand, a number in the upper half of the range, or a smaller window. It cannot see that the ground holds another key or number: verify the key and send a frame over the new SA before the old one stops.
- A refused procedure gets no reply. The recipient puts it in its log.
- Create SA uses our own cipher suite identifiers: 1 for GCM, 2 for CMAC.
- The mask leaves out the spacecraft ID, frame length, frame count and bypass flag. Two spacecraft that share keys are kept apart only by the channel check on the spacecraft ID.
- The books disagree with themselves in a few figures. For Create SA we follow the text (mask length in 8 bits), and for Rekey SA we follow figure D-8.
- Set ARSN and Rekey SA refuse a number in the upper half of the range on every SA (`BAD_SEQUENCE`).
- `resynchronize` gives every SA a new key and starts its numbers at 0.
- `src/link-keys.training.json` is public. Its keys protect nothing, and neither do the keys per spacecraft that `trainingKeyFileFor` derives from it.
