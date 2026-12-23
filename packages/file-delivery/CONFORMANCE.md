# @klgs/file-delivery conformance

Book: CCSDS 727.0-B-5 (CCSDS File Delivery Protocol), classes 1 and 2.
"yes" means the named test exercises it. "partial" says what is missing in the note. Tests are in `test/`.
This is a self-assessment over this package's own tests; no interoperation with another implementation has been run.
`vectors/cfdp.json` holds PDUs, checksums and class 2 exchanges for a second implementation to check itself against.

## Use

`Entity` routes PDUs, limits open transactions and file size, and answers late PDUs. `Sender` and `Receiver`
can also be used alone. None of them does I/O or starts a timer: call `receive(bytes, nowMs)`, `tick(nowMs)` and
`nextPdu(nowMs)` (the caller sets the pace), and read `takeEvents()`. `Receiver.snapshot()` is plain JSON;
the file octets stay in the caller's `FileStore`, which must be durable before the snapshot is saved.
Entity IDs and sequence numbers are `bigint`. The caller allocates sequence numbers and keeps them across restarts.
A receiver remembers ended transactions; `Entity.forget` drops one, for a peer that lost its storage and counts again.

## Requirements

| Requirement | Section | Supported | Test or note |
|---|---|---|---|
| PDU CRC | 4.1 | yes | pdu: refuses a damaged CRC; transaction: delivers an empty file, a CRC link |
| Modular and null checksum | 4.2.2.3, 4.2.2.4, 4.2.5 | yes | vectors: checksum cases |
| Other checksum types | 4.2.2.5 | no | optional |
| Unavailable checksum type | 4.2.2.8 | yes | transaction: uses the modular checksum when the wanted type is not available |
| Class 1, with and without closure | 4.6.3 | yes | transaction: class 1 |
| Sending: Metadata, File Data, EOF | 4.6.1.1 | partial | bounded files only; no record boundaries |
| Receiving, repeated data, file size error | 4.6.1.2 | yes | transaction: counts repeated and overlapping segments once; declares a file size error |
| Checksum failure | 4.6.1.2.8 | yes | transaction: fails the checksum; keeps the file when ignored |
| Filestore rejection | 4.6.1.2.5 | yes | transaction: refuses a file above the limit; takes a store that fails |
| NAK scopes and sequences over several PDUs | 4.6.4.3 | yes | transaction: splits a long NAK list; asks for lost data; starts a NAK scope where the last one ended |
| Incremental lost segment detection | 4.6.4.4 | partial | prompted only; immediate and asynchronous modes are not there |
| Deferred lost segment detection, NAK limit | 4.6.4.6, 4.6.4.7 | yes | transaction: asks for lost data after the EOF; declares a NAK limit |
| Keep Alive | 4.6.5 | partial | sent on a prompt and reported as an event; none sent periodically; no Keep Alive Limit fault |
| Prompt | 4.6.4.5, 5.2.7 | yes | transaction: answers prompts before the EOF |
| Cancel | 4.6.6, 4.11.2 | yes | transaction: cancels from the sender and from the receiver |
| Suspend and resume | 4.6.7, 4.11.2.4 | yes | transaction: sends nothing while suspended; can suspend on a fault |
| Report | 4.6.8 | yes | `report()` |
| Positive acknowledgment, late PDUs | 4.7 | yes | transaction: repeats EOF and Finished; acknowledges late EOF and Finished PDUs |
| Fault handlers | 4.8 | partial | cancel, suspend, ignore, abandon from the settings; Fault Handler Override TLVs are kept but not applied |
| Filestore requests | 4.9 | no | the TLVs are passed on as options; nothing is executed |
| Inactivity | 4.10 | yes | transaction: declares inactivity, on time in contact only |
| Freeze and thaw | 4.12 | partial | one `freeze` covers transmission and reception; no one-way light time; transaction: does not run timers or send while frozen |
| Header, directives, File Data, TLV | 5 | yes | vectors: decodes and encodes; pdu: bounds segment requests and TLVs. Sizes and offsets up to 2^53 |
| Segment metadata and record continuation state | 5.3 | partial | encoded and decoded; the transactions do not use them |
| Invalid Transmission Mode, Invalid File Structure faults | 4.6.1.2.2 | no | a receiver takes both modes; files have no structure here |
| User operations (proxy, directory, remote control) | 6 | no | |
| Segmentation control, flow label, store and forward | 4, 5 | no | optional |
| Restart of the sending entity | - | no | a sender has no snapshot. The owner keeps a durable list of the files to send and its next sequence number; after a restart it sends each unfinished file again with a new sequence number, never the old one. The receiver ends the old transaction by inactivity |
| Restart of the receiving entity | - | yes | save a snapshot after `receive` or `tick` and before sending what `nextPdu` returns, at least before an ACK (EOF) or a Finished PDU; the first inactivity time after a restore is doubled, so that the repeated EOF arrives before the receiver gives up; transaction: takes up a snapshot from before the EOF; the KLGS server: pictureFiles: goes on after a restart of the server |
| Repeat of an acknowledged EOF (addition, not in the book) | 4.7.1, 4.10 | yes | once, when the inactivity time runs out at the sender, before the fault. The book releases an acknowledged PDU (4.7.1 e) and asks the receiver to acknowledge every EOF (4.7.2); transaction: takes up a snapshot from before the EOF |
| Status of a cancelled reception | 4.11.1.2.2 b | yes | `cancelledFileStatus`; the library only reports it, discarding the data is the caller's job; transaction: reports the chosen file status |
| One file at a time | - | yes | `Entity` finishes the data of one file before it starts the next; entity: sends one file after another |
| Resend list limit | 4.6.4.2.2 | yes | requests are rounded out to segment boundaries; at most 1024 pieces wait, the rest are asked for again by the NAK timer; transaction: bounds the work of hostile NAK PDUs |
| Limit on repeated data (addition) | 4.6.4.2 | yes | while data are unsent, repeats and new segments take turns; once the whole file has gone out, above 8 file sizes plus 262,144 repeated octets the sender declares NAK Limit Reached; transaction: takes turns between repeats and new segments |
| Finished kept back or file rejected by the user | 4.6.1.2 | yes | `Receiver.hold`, `release` and `reject`, for a caller that still has to store the file; not in a snapshot. The KLGS server: pictureFiles: writes the picture again after a failed write |
| Unreadable file source | 4.8 | yes | filestore rejection; transaction: rejects a source that cannot be read. With the `ignore` handler the read is tried again at the next turn |

## Timer values

`ackTimeoutMs` and `nakTimeoutMs` depend on the link rate, `segmentSize`, the number of open transactions and
the octets the caller queues. The formula is on `Settings` in `src/transaction.ts`.
