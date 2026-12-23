# @klgs/link-coding conformance

Books: CCSDS 131.0-B-6, TM Synchronization and Channel Coding (April 2026), and CCSDS 231.0-B-4, TC Synchronization and
Channel Coding (July 2021). Neither has a PICS proforma, so the rows below follow their sections. "yes" means that the named
test exercises the item. It is not a claim about anything the test does not check.

## 131.0 (telemetry)

| Requirement | Section | Supported | Test |
|---|---|---|---|
| Basic convolutional code, rate 1/2, K=7, G2 inverted, order C1 C2 | 4.3 | yes | impulse response gives G1 = 1111001 and inverted G2 = 1011011 |
| Punctured rates 2/3, 3/4, 5/6, 7/8, no inversion | 4.4 | yes | rate %s sends the symbols of table 4-1, without inversion |
| Hard and soft decision maximum likelihood decoding (from the zero state) | 4.3, 4.2.4 | yes | rate %s round trips over many lengths, hard and soft |
| Decoder node synchronization and puncture phase search in a running stream | 4.3, 4.4 | no | - |
| NRZ-M and differential encoding | 4.3.3 | no | - |
| Reed-Solomon (255,223) E=16 and (255,239) E=8, field and code generators | 5.3.1-5.3.4 | yes | agrees with the slow encoder; the generator polynomial matches annex G |
| Interleave depth 1, 2, 3, 4, 5, 8 | 5.3.5 | yes | agrees with the slow encoder for E=%i at every depth, full and shortened |
| Shortened codeblock by virtual fill (length a multiple of I) | 5.3.7, 5.3.8 | yes | same test |
| Dual basis representation | 5.3.9, annex F | yes | matrices are inverses and give the worked example |
| Errors-only decoding up to E symbols per codeword, failure reported | 5 (decoder is not specified) | yes | corrects up to E symbols; refuses a codeword with more than E errors |
| Erasure decoding | - | no | - |
| Attached sync marker 1ACFFC1D before the codeblock, not coded or randomized | 9.3.1, 9.4.1 | yes | is the marker followed by the randomized codeblock |
| Marker search with a settable error tolerance, octet boundaries only | 9 | yes | finds markers in a stream |
| Marker search at any bit offset, flywheel, inverted-polarity detection | 9 | no | - |
| 131071-bit pseudo-randomizer | 10.4.1 | yes | TM long sequence starts with the 40 bits of 131.0 section 10.4 |
| Legacy 255-bit pseudo-randomizer | 10.4.2 | yes | TM legacy sequence starts with the 40 bits of 131.0 section 10.4 |
| Concatenated code as one call (callers chain Reed-Solomon and convolutional) | 6 | no | - |
| Transfer frame slicing | 3 | no | - |
| Turbo coding and its markers | 7, 9.3.2 | no | - |
| LDPC coding (rate 223/255 and the AR4JA family) and its markers | 8, 9.3.3, 9.3.4 | no | - |

## 231.0 (telecommand)

| Requirement | Section | Supported | Test |
|---|---|---|---|
| BCH (63,56) codeword, complemented parity, zero filler bit | 3.2, 3.3 | yes | places the complemented parity and a zero filler bit |
| Single error correction mode (detects double errors) | 3.5 | yes | corrects every single error in SEC mode; rejects every double error |
| Triple error detection mode | 3.5 | yes | detects one to three errors in TED mode (sampled) |
| Fill of alternating bits starting with zero | 3.4.1, 3.4.2 | yes | is start sequence, codewords with 0x55 fill, tail sequence |
| Fill added after randomization (one of the two allowed orders) | 3.4.3 | yes | randomizes the frame but not the fill |
| Start sequence EB90 and tail sequence C5C5C5C5C5C5C579 | 5.2.2.2, 5.2.4.1 | yes | is start sequence, codewords with 0x55 fill, tail sequence |
| Bit-by-bit start search; one error allowed in correcting mode only | 5.3 note 1 | yes | allows one start sequence error only in SEC mode; finds a start sequence at any bit offset |
| Decoding ends at the first rejected codeword, which passes nothing up | 5.3 | yes | counts corrected bits, and stops at a rejected codeword |
| Several CLTUs from one input (one per call) | 5.3 | no | - |
| Inverted-polarity (data ambiguity) resolution | 5.1.2 | no | - |
| Pseudo-randomizer sequence | 6.2 | yes | TC sequence starts with the 40 bits of 231.0 section 6.2 |
| Randomize the frame before encoding, derandomize after decoding; optional with BCH | 6.3.1, 6.3.3 | yes | round trips over many lengths, with and without the randomizer |
| LDPC codes, their start and tail sequences and randomization order | 4, 5.2, 6.3.2, 6.3.4 | no | - |
| Physical layer operations procedures (PLOP-1, PLOP-2), acquisition and idle sequences | 7 | no | - |
| Repeated transmissions, managed parameter signaling | 2.2.5, 8 | no | - |

## Other

| Requirement | Supported |
|---|---|
| Space Link Extension services and coding variants | no |
| Bit error channel and BPSK symbol error rate (simulation aids, not from the books) | yes (channel tests) |
