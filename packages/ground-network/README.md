# @klgs/ground-network

Simulate the machines of a ground network and get every frame they send. The simulation runs in its own time and has no sockets, no clock and no user interface. It uses `@klgs/packet-capture` to build the frames.

The same network, programs, seed and calls give the same frames. This package makes no claim of conformance. It is not a model of network performance.

## What is supported

| Part | Source |
| --- | --- |
| Sites with one local network and one router, and links with delay, jitter and loss | `network.ts` |
| Machines with an address, a host name and a node number. Each can be switched off and on | `network.ts` |
| ARP questions and answers, new hardware addresses and a lower time to live at each router | `network.ts`, `packet.ts` |
| UDP datagrams up to 1472 bytes | `network.ts` |
| TCP: open, send, acknowledge, send again after a loss, refuse, reset, time out and close | `tcp.ts` |
| Routine programs: NTP, DNS, and status reports over TCP | `services.ts` |
| Save and restore as text | `save.ts` |

## Example

```ts
import { GroundNetwork, NetworkCapture, timeClient, timeServer } from '@klgs/ground-network';

const spec = {
  sites: [{ id: 'center', router: '192.0.2.1' }, { id: 'station', router: '198.51.100.1' }],
  links: [{ between: ['center', 'station'] as [string, string], latencyMs: 20 }],
  machines: [
    { id: 'clock', site: 'center', ip: '192.0.2.53', apps: { time: timeServer({ referenceIp: '192.0.2.1' }) } },
    { id: 'modem', site: 'station', ip: '198.51.100.20', apps: { time: timeClient({ server: 'clock', everyMs: 16_000 }) } },
  ],
};
const capture = new NetworkCapture(spec);
const startMs = Date.UTC(2030, 0, 1);
const net = new GroundNetwork(spec, { startMs, onFrame: capture.record });
net.advanceTo(startMs + 60_000);

const file = capture.export({ sites: ['station'], comment: 'First minute at the station' });

// Later: continue from the same moment.
const again = GroundNetwork.restore(spec, net.save());
```

A program is an object with the methods of `App`. It gets a `Host` to send, connect and wait. Keep everything that changes in `host.state`, because a saved network does not hold the program itself.

## Choices to know about

- **Save between calls.** `save`, `advanceTo` and `setPower` throw an error when a program or `onFrame` calls them, because an event can be half done at that moment. A packet on its way is saved and arrives once. A packet that arrived is not delivered again.
- **Power.** A machine that is switched off loses its connections, timers and extra ports without telling the other end. It keeps `host.state`.
- **Capture file.** `NetworkCapture` writes one PCAPNG file, with an interface for each site and the names of the machines. It keeps the last 64 MiB of frames unless you set `maxBytes`. When older frames are missing from an export, a second comment in the file says so. It is not part of `save`.
- **Several sites in one file.** A packet between two sites is then in the file twice, once from each site, and Wireshark marks the second one as a retransmission. Export one site to avoid that.
- **Keys.** An export holds TLS keys only when you pass them as `tlsKeyLog`. Whoever gets the file can then read those sessions.
- **Capture point.** `onFrame` gives the frames on the local network of a site, as a mirror port of its switch would. A packet between two sites appears once at each site.
- **Order.** Packets on one path never overtake each other.
- **Close.** When the other end closes, this end can send nothing more. A side that closed waits 60 s for the other side and then reports `timeout`. The side that closes first does not keep the connection afterwards (no TIME_WAIT), so a lost last acknowledgment shows as a reset in the capture. Data after the first gap is dropped and sent again by the other end.
- **Silent connections.** As in real TCP without keep-alive messages, a connection with nothing to send does not notice that the other end is gone. A program that waits for an answer needs its own time limit.
- **Names.** The name server does not answer for a name that is not in its table.

## What is not supported

- IPv6, ICMP, fragments, VLANs, DHCP, and more than two routers on a route.
- TCP congestion control, selective acknowledgment, window changes and keep-alive messages.
- Bandwidth. A link delays packets but does not fill up.
- Clock errors. All machines share the time of the simulation.
- Bundles, LTP and TLS. See `@klgs/bundle-node` and `@klgs/ground-tls`.

## Tests

`npx vitest run packages/ground-network`. Set `TSHARK` to the path of `tshark` to also read two minutes of routine traffic back with it. That test expects no malformed packets, no wrong checksums and no TCP warnings.
