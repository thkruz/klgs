# @klgs/bundle-node

A Bundle Protocol 7 node for the simulated machines of `@klgs/ground-network`. It makes bundles, signs them, stores them, sends them on at planned times, checks them and writes a log. The byte formats come from `@klgs/bundle-protocol`.

This package makes no claim of conformance. It runs only inside the simulation and does not open a real connection.

## What is supported

| Part | Source |
| --- | --- |
| Make, deliver, store and forward bundles; routes; expiry; hop count, previous node and bundle age blocks | `node.ts` |
| Send to a neighbor only during planned contacts | `node.ts` |
| Sign with BIB-HMAC-SHA2 over the primary block and the payload, and check it at each node | `node.ts`, `integrity.ts` |
| Drop a copy of a bundle that already came in | `node.ts` |
| TCPCL version 4 sessions and transfers (RFC 9174), with TLS 1.3 from `@klgs/ground-tls` | `tcpcl-carrier.ts` |
| LTP over UDP with repair after a loss (RFC 5326) | `ltp-carrier.ts` |

## Example

```ts
import { bundleNode } from '@klgs/bundle-node';
import { GroundNetwork } from '@klgs/ground-network';

const control = bundleNode({ node: 10, neighbors: { 20: { machine: 'station', over: 'tcpcl' } }, routes: { 30: 20 }, sign: { key } });
const station = bundleNode({ node: 20, neighbors: { 30: { machine: 'uplink', over: 'ltp', planned: true } }, keys: { 10: key } });
const uplink = bundleNode({ node: 30, keys: { 10: key }, services: { 1: (host, d) => transmit(d.payload) } });

// Each node is one program: { id: 'station', site: ..., ip: ..., apps: { bundles: station } }
const net = new GroundNetwork(spec, { startMs });
station.setContacts(net.host('station', 'bundles'), [{ node: 30, startMs: startMs + 60_000, endMs: startMs + 660_000 }]);
control.send(net.host('ops', 'bundles'), { destination: 'ipn:30.1', payload: command, lifetimeMs: 3_600_000 });
net.advanceTo(startMs + 700_000);
station.log(net.host('station', 'bundles')); // Each record has the time, action, source, destination, sequence, lifetime and integrity.
```

## Choices to know about

- **Order.** A node sends one bundle at a time to each neighbor, in the order they came in. A bundle that cannot go through holds back the ones behind it until it goes through or expires.
- **End of a contact.** A node starts nothing after the end. A transfer that already runs goes on.
- **Once.** After a broken transfer the bundle goes out again. The receiver knows it by its source, creation time and sequence number, and delivers it once.
- **Integrity check.** `require` drops every bundle without a valid signature of its source, `record` only writes the result, and `off` does not look. `setCheck` changes it while the network runs.
- **Switches.** `setTls` turns TLS off, or makes it optional or required, and ends the sessions that are open. `setDropCopies` decides if a bundle that comes a second time is dropped. A power cut does not change them.
- **TLS.** With `tls`, both nodes show a certificate from a known authority, and the node id in it must be the one that the node says. A session without TLS is refused unless `required` is false; then somebody on the way can switch TLS off. Without `tls`, everything between the nodes is readable. `tlsLog(host)` and `tlsKeyLog(host)` from `@klgs/ground-tls` give the events and the key log. LTP has no such protection.
- **Keys.** Keys are options of the program. A saved network does not contain them, but it does contain the secrets of TLS sessions.
- **Power cut.** Stored bundles, the log and the plan stay. So do the parts of a bundle that LTP received. Other running transfers start again.
- **TCPCL.** The side that opened a session sends the bundles, one at a time. Keepalive is off (interval 0), and an idle session is closed. The node writes all segments of a transfer at once, so a refusal stops none of them; the receiver refuses each one.
- **LTP.** A whole bundle is red data. A lost report is repeated when its checkpoint comes again, not by a timer of the receiver. A lost cancel is not repeated; the other side forgets the session after 120 seconds without a segment. A sender must give up before that, because it counts what earlier reports claimed; so `ltpTimeoutMs` must be below 20 seconds. The same rule holds for any other LTP sender that talks to this node. A report or a cancel counts only from the address of the neighbor, but a false source address gets through, because LTP here has no authentication.
- **Limits.** A bundle has at most 1 MiB and is dropped when it grows above that on the way. When `storeBytes` is full, a new bundle is dropped with the reason `storage full`. That bundle is lost: the machine that sent it counts it as delivered and does not send it again. A node remembers the last 10,000 bundles to find copies, so an older copy can be delivered again. One address can have 16 open TCPCL sessions and 32 unfinished LTP blocks with 4 MiB together.
- **Capture warnings.** Wireshark warns that a signed primary block has no CRC. That is allowed when an integrity block covers it (RFC 9171, 4.3.1). Read captures with `tshark -2`; one pass gives false TCPCL errors.

## What is not supported

- Encryption blocks and wrapped keys. TLS protects a bundle between two nodes, not inside them.
- A check of the host name or network address in a certificate. Only the node id counts.
- Status reports, custody and multicast.
- Fragments. A node drops them with the reason `fragment`.
- Discovery of neighbors and computed routes.
- TCPCL transfers from the side that accepted the session.

## Tests

`npx vitest run packages/bundle-node`. Set `TSHARK` to the path of `tshark` to also read the traffic back with it.
