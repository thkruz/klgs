# @klgs/tracking-data conformance

Book: CCSDS 503.0-B-2 with corrigendum 1 (Tracking Data Message), key-value form only.
"yes" means the named test exercises it. "partial" says what is missing in the note. Tests are in `test/`.
This is a self-assessment over this package's own tests; no interoperation with another implementation has been run.
The vectors in `vectors/` hold made-up values.

| Requirement | Section | Supported | Test or note |
|---|---|---|---|
| Header, its keywords and order | 3.2, table 3-2 | yes | read: reads the one-way pass; refuses bad input. Versions 1.0 and 2.0 are accepted; ORIGINATOR is not checked against the SANA registry |
| Segments | 3.1.3, 3.3.1 | yes | write: round trips every keyword and several segments |
| Metadata keywords and order | 3.3.1, table 3-3 | yes | write: puts metadata in the order of the book; read: refuses bad input |
| Mandatory and conditional metadata | 3.3.1, table 3-3, 3.4.15.3 | yes | write: refuses what the book does not allow |
| Metadata values | table 3-3 | partial | listed values, numbers and PATH are checked. DATA_TYPES, band, frame and time system names are not; START_TIME and STOP_TIME are not compared with the records |
| MODE and PATH settings by tracking type | 3.3.2 | partial | PATH form and participants; MODE and PATH are not required, and the one-way, two-way patterns are not checked |
| Data records, comments, per-keyword order, unique time tags | 3.4, 3.4.10, 3.4.11 | yes | write and read refusal tests |
| Corrections, delays, reference location | 3.4.13 to 3.4.15 | no | the producer's job; the metadata is carried |
| ANGLE_1, ANGLE_2 and their range | 3.5.4 | yes | write: writes each keyword; refuses what the book does not allow |
| RECEIVE_FREQ with FREQ_OFFSET, TRANSMIT_FREQ_n | 3.5.2.8, 3.5.2.9 | yes | write: takes FREQ_OFFSET off the receive frequency |
| CARRIER_POWER, PC_N0, RANGE, DOPPLER_INSTANTANEOUS | 3.5.2 | yes | write: writes each keyword. Range ambiguity (RANGE_MODULUS) is not resolved |
| Other data keywords | 3.5 | partial | value kept as text and checked as a number; write: round trips every keyword |
| Printable ASCII, 254 characters, line ends, blank lines | 4.2 | yes | read: takes every line end; refuses bad input |
| Integer, fixed-point and floating-point values | 4.3.2 to 4.3.5 | yes | read: refuses bad input. Integers are not held to 32 bits |
| Time tags, calendar and day of year | 4.3.9 | yes | read: reads day of year. Time is kept to about a microsecond |
| Leap seconds | 4.3.9 (CCSDS 301 codes) | yes | read: allows a leap second only in UTC. Any month end is accepted; there is no leap second table |
| Time systems other than UTC | table 3-3, annex B | partial | read: the segment is marked `utc: false` and times are not converted |
| Comment positions | 4.5 | yes | read: refuses bad input |
| XML form | 5 | no | key-value form only |
