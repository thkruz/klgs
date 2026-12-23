# @klgs/bundle-protocol

Encode and decode the byte formats of space networking: bundles, integrity blocks, and two ways to carry bundles between nodes. The package has pure functions and two small collectors. It has no sockets, no timers, no simulation and no user interface. It has no dependencies and uses `node:crypto` for the HMAC.

This package makes no claim of conformance. Use it for a simulated ground network, not to protect a real one.

## What is supported

| Part | Source | Sections of the RFC |
| --- | --- | --- |
| CBOR subset: integers, byte and text strings, arrays | `cbor.ts` | RFC 8949, 4.2.1 |
| Bundle Protocol version 7: `ipn` and `dtn` endpoint ids, primary block, payload, bundle age, previous node and hop count blocks, CRC-16 and CRC-32C, expiry | `eid.ts`, `primary.ts`, `blocks.ts`, `bundle.ts`, `crc.ts` | RFC 9171, 4.1 to 4.4 and 5.5 |
| Security block format | `bpsec.ts` | RFC 9172, 3.6 |
| Integrity block with BIB-HMAC-SHA2 256, 384 and 512, and scope flags | `bib.ts` | RFC 9172, 3.7; RFC 9173, 3 |
| TCPCL version 4 messages and a stream decoder | `tcpcl.ts` | RFC 9174, 4 to 6 |
| LTP segments, split, repair from reports, join | `sdnv.ts`, `ltp.ts`, `ltp-block.ts` | RFC 5326, 2, 3, 6.11, 6.13 and 6.21 |

## Example

```ts
import { addBib, decodeBundle, encodeBundle, expired, payloadBlock, toDtnTime, verifyBib } from '@klgs/bundle-protocol';
import type { Bundle } from '@klgs/bundle-protocol';

const bundle: Bundle = {
  primary: {
    flags: 0, crcType: 1, destination: 'ipn:20.7', source: 'ipn:10.1', reportTo: 'ipn:10.0',
    created: { time: toDtnTime(Date.now()), sequence: 0 }, lifetime: 60_000,
  },
  blocks: [payloadBlock(new TextEncoder().encode('hello'), { crcType: 2 })],
};

const signed = addBib(bundle, { targets: [0, 1], key, source: 'ipn:10.1' });
const received = decodeBundle(encodeBundle(signed));
const check = verifyBib(received, 2, key); // { ok: true, targets } or { ok: false, reason, targets }
const late = expired(received, Date.now());
```

## Errors

- Bytes that break a format throw a `WireError`.
- Wrong arguments throw a `RangeError`.
- `verifyBib` returns a reason for a bad bundle and does not throw.
- `TcpclDecoder` sets `problem` and stops. Messages before the problem are still returned.

Integers above 2^53 - 1 are a `bigint`, all others are a `number`.

## Choices to know about

- **Primary block as an integrity target.** RFC 9173 Appendix A.3 computes this HMAC with an extra byte string head that section 3.7 does not have. Erratum 9192 reports the difference and is not yet verified. The default follows section 3.7. Set `wrapPrimaryTarget` to match the published example.
- **Order of signatures.** Signing the primary block removes its CRC, which breaks an earlier signature whose scope covers the primary block. `addBib` refuses that order. Sign the primary block first, or in the same integrity block.
- **Creation time zero.** Such a bundle needs a bundle age block. The first published examples A.1, A.2 and A.4 lack it (verified erratum 9291), so `decodeBundle` refuses them.
- **Primary block without a CRC.** RFC 9171 allows it only when an integrity block targets the primary block. The package does not check this, because the RFC 9173 examples do not follow it.
- **Key length.** RFC 9173 asks for a key as long as the HMAC output. The package accepts any length above zero, because the RFC examples use 16 bytes.
- **CBOR.** Only the shortest definite-length form is accepted inside blocks.

## What is not supported

- Encryption blocks (BCB) and wrapped keys. An encryption block is kept as it is, and `verifyBib` reports `encrypted` for a block it covers.
- Administrative records, status reports, and making or joining bundle fragments. The fragment fields themselves are supported.
- The `ipn` changes of RFC 9758.
- TLS, the TCPCL session rules, and splitting a transfer into TCPCL segments.
- LTP timers, retry limits, and the meaning of LTP extensions. The caller chooses serial numbers.

## Tests

`npx vitest run packages/bundle-protocol`. The integrity examples of RFC 9173 Appendix A.1, A.3 and A.4 are compared byte for byte. The TCPCL and LTP bytes were written by hand from the figures in the RFCs, because those RFCs have no complete example messages. Simulated TCPCLv4, LTP and bundle traffic was also opened with `tshark` 5.0.1, which decoded it without errors. That traffic had no TCPCL refusals or rejections, no LTP cancellation, no repair after loss and no LTP green data. `tshark` does not check the HMAC values.
