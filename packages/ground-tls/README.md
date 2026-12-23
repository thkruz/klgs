# @klgs/ground-tls

TLS 1.3 (RFC 8446) for programs on the simulated machines of `@klgs/ground-network`. The same seed gives the same bytes, a session can be saved and restored at any point, and each session gives a key log, so Wireshark can decrypt a capture.

**For simulated networks only.** The random values come from the seed of the network, so anybody who has the seed can read the sessions. Do not use this package to protect real data. It makes no claim of conformance.

## What is supported

| Part | Source |
| --- | --- |
| One end of a session, without sockets: full handshake, data, alerts, key updates from the other end | `session.ts` |
| Cipher suite `TLS_AES_128_GCM_SHA256`, key exchange X25519, signatures Ed25519 | `keys.ts` |
| Certificates for servers, clients, authorities and bundle nodes (RFC 5280; node id of RFC 9174 section 4.4) | `certificate.ts` |
| Check of a certificate: issuer up to a trusted authority, dates, host name, signature use and purpose | `certificate.ts` |
| Client certificates | `session.ts` |
| `overTls`: puts any TCP program of the network on TLS without a change to it | `over-tls.ts` |

## Example

```ts
import { GroundNetwork, statusReporter } from '@klgs/ground-network';
import { issueCertificate, overTls, tlsKeyLog, tlsLog } from '@klgs/ground-tls';
import { writePcapng } from '@klgs/packet-capture';

const dates = { notBefore: new Date(startMs), notAfter: new Date(startMs + 365 * 86_400_000) };
const root = issueCertificate({ name: 'Ground Root', authority: true, seed: rootSeed, ...dates });
const identity = issueCertificate({ name: 'collector', hosts: ['status.example'], issuer: root, seed: collectorSeed, ...dates });

const reporter = overTls(statusReporter({ collector: 'collector', port: 8443, everyMs: 60_000 }), { trust: [root.cert], serverName: 'status.example' });
const collector = overTls(collectorProgram, { trust: [], identity });

const net = new GroundNetwork(spec, { startMs, onFrame: (f) => packets.push(f) });
net.advanceTo(startMs + 600_000);
tlsLog(net.host('collector', 'status')); // Who opened a session, and why others failed.
const file = writePcapng({ packets, tlsKeyLog: `${tlsKeyLog(net.host('collector', 'status')).join('\n')}\n` });
```

A program that starts TLS in the middle of a connection uses `tlsClient`, `tlsServer`, `tlsRead`, `tlsWrite` and `tlsClose` itself, as `@klgs/bundle-node` does.

## Choices to know about

- **What a saved network holds.** The secrets of the sessions and the key log, because it must be able to go on. The private keys of the certificates are options of the program and are not in it.
- **Key log.** Whoever has these lines can read the sessions. `writePcapng` puts them in the file when you ask for it.
- **`trust: 'any'`** accepts every certificate. The session is then encrypted, but nobody knows with whom.
- **End.** A connection that closes without a closing alert is reported to the program as `reset`, because somebody can have cut off the end of the data. As on the plain network, a program can write and end before the connection is open, and still gets data after its own `end`.
- **Acting from outside.** `net.host(machine, program)` is the host below TLS: what it writes to an open connection goes out readable and breaks the session, and a connection it opens never reaches the program. Use `tlsHost(net.host(machine, program))` to write, end or connect as the program.
- **Limits.** A handshake must finish within 30 s. One address can have 32 sessions with a server. The last 5000 key log lines and events are kept, so long runs lose the oldest keys.
- **Same certificate, same bytes.** A certificate depends only on its options, also its key and its serial number.

## What is not supported

- TLS 1.2 and earlier. Other cipher suites, key exchanges and signatures: an end without X25519 and Ed25519 gets `handshake_failure`. There is no second try with another key share (HelloRetryRequest).
- Session resumption, early data, and key updates that start here.
- Revocation (OCSP and lists), name constraints, path length limits, and a check for unknown critical extensions in a certificate.

## Tests

`npx vitest run packages/ground-tls`. The tests run real sessions with the TLS of Node (OpenSSL) in both roles, and change each byte of a handshake. Set `TSHARK` to the path of `tshark` to also decrypt a capture with it.
