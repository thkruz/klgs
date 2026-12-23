# Packet capture

Turns simulated network traffic into a PCAPNG file for Wireshark, and reads such files back. It opens no network connection and has no runtime dependencies.

The file format follows the IETF draft [draft-ietf-opsawg-pcapng-06](https://datatracker.ietf.org/doc/draft-ietf-opsawg-pcapng/).

## Example

```ts
import { selfSignedCertificate, tcpConversation, tlsSession, writePcapng } from '@klgs/packet-capture';

const openNs = 1_750_000_000_000_000_000n; // Nanoseconds since 1970.
const session = await tlsSession({
  ...selfSignedCertificate('service.example', new Date('2025-01-01'), new Date('2030-01-01')),
  serverName: 'service.example',
  messages: [{ from: 'client', data: requestBytes }, { from: 'server', data: replyBytes }],
});
const packets = tcpConversation({
  client: { ip: '192.0.2.10', port: 49200 },
  server: { ip: '198.51.100.20', port: 443 },
  openNs,
  writes: session.flights.map((f, i) => ({ from: f.from, data: f.data, timeNs: openNs + BigInt(i + 1) * 10_000_000n })),
  close: { from: 'client', timeNs: openNs + 200_000_000n },
});
const file = writePcapng({ tlsKeyLog: session.keyLog, packets });
```

To decrypt with a separate key log, leave `tlsKeyLog` out, save `session.keyLog` as a text file and select it in Wireshark under Preferences, Protocols, TLS, "(Pre)-Master-Secret log filename".

The writer keeps packets in the order given. Sort them by `timeNs` when you join several sources.

## Supported

| Part | What it does |
|---|---|
| `writePcapng` | One section in either byte order: section, interface, name (IPv4), TLS secrets and enhanced packet blocks. Comments on the section, interfaces and packets. Nanosecond or microsecond times. |
| `readPcapng` | Both byte orders and several sections. Also reads simple and obsolete packet blocks. Keeps the comments of every block it knows, and lists the types of the blocks it skips. |
| `ethernetFrame`, `arpRequest`, `arpReply`, `ipv4Packet`, `udpFrame`, `tcpFrame` | Frames with correct lengths and checksums. MAC addresses are `02:00` followed by the IPv4 address unless you give one. |
| `tcpConversation` | Handshake, data in both directions, segments, acknowledgments, a fixed window, lost segments that are sent again, and an orderly close. |
| `tlsSession` | A real TLS 1.3 session between two ends in memory, with the exact bytes and the key log. |
| `selfSignedCertificate` | A new key and certificate for a simulated server. No key is stored in this repository. |
| `dnsQuery`, `dnsResponse`, `ntpRequest`, `ntpResponse` | DNS for one A record, and NTP version 4 client and server messages. |

## Not supported

- IPv6, VLAN tags, IP options and IP fragments. A UDP payload above 1472 bytes gives a frame longer than normal Ethernet allows.
- TCP window scaling, selective acknowledgment, timestamps, resets and congestion control. A retransmission happens after a fixed time.
- TLS before 1.3, client certificates and session resumption. The client does not verify the server certificate.
- Repeatable TLS bytes. TLS uses new random values on every run, so save the file if you need the same one again, or use `@klgs/ground-tls`. All other output is the same for the same input.
- Comments inside block types the reader does not know. IPv6 name records and secrets other than TLS key logs are passed over.
- Writing back everything that was read. Interface statistics, packet flags, other options and `otherComments` are not written.
- The older PCAP format and compressed files.

## Tests

Run `npx vitest run packages/packet-capture` from the repository root. To also check a capture with tshark, set `TSHARK` to the path of the program. Without it, those tests are skipped.
