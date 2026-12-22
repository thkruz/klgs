import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { mkdtempSync, cpSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createServer, type Socket } from 'node:net';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import { linkModel } from '@klgs/station/types';
import { Station, parseReceiver } from '../src/station';
import { startServer } from '../src/app';

const frame = {
  state: 'running',
  input: 'hackrf',
  path: 'nominal',
  hz: 104100000,
  power: -31,
  clkin: true,
  mode: 'wfm',
  audio: true,
};
const scratch = () => mkdtempSync(join(tmpdir(), 'kl-station-'));

describe('Ground communications', () => {
  it('keeps a nominal receive path transparent and never enables a transmitter', () => {
    expect(linkModel('nominal')).toMatchObject({ deltaDb: 0, txEirpDbm: 34 });
    expect(linkModel('feed')).toMatchObject({ deltaDb: -12, txEirpDbm: 22 });
    expect(linkModel('bypass').deltaDb).toBe(-12);
    expect(linkModel('stowed').deltaDb).toBe(-20);
  });

  it('keeps clock detection separate from lock and drops stale readings and unknown fields', () => {
    expect(parseReceiver(JSON.stringify({ ...frame, serial: 'sensitive', locked: true }))).not.toHaveProperty('serial');
    expect(parseReceiver(JSON.stringify({ ...frame, locked: true }))).not.toHaveProperty('locked');
    expect(parseReceiver(JSON.stringify({ ...frame, state: 'error' }))).toMatchObject({
      power: null,
      hz: null,
      clkin: null,
      audio: false,
    });
    expect(parseReceiver(JSON.stringify({ ...frame, clkin: false }))).toMatchObject({ clkin: false });
    expect(parseReceiver(JSON.stringify({ ...frame, path: 'invalid' }))).toBeNull();
    expect(parseReceiver('broken')).toBeNull();
  });

  it.skipIf(process.platform === 'win32')(
    'shares one local socket, accepts fragmented updates and clears stale or disconnected readings',
    async () => {
      const dir = scratch();
      mkdirSync(join(dir, '.runtime'));
      const server = createServer();
      server.listen(join(dir, '.runtime', 'station.sock'));
      await once(server, 'listening');
      const ready = once(server, 'connection');
      const station = new Station(dir, true);
      try {
        const [client] = (await ready) as [Socket];
        const msg = JSON.stringify(frame);
        client.write(msg.slice(0, 9));
        client.write(msg.slice(9) + '\n');
        await vi.waitFor(() => expect(station.view().receiver).toMatchObject(frame));
        const focus = once(client, 'data');
        expect(station.open()).toBeNull();
        expect(String((await focus)[0])).toBe('focus\n');
        const future = Date.now() + 3000;
        const spy = vi.spyOn(Date, 'now').mockReturnValue(future);
        try {
          expect(station.view()).toMatchObject({ status: 'stale', receiver: null });
        } finally {
          spy.mockRestore();
        }
        client.end();
        await vi.waitFor(() => expect(station.view().receiver).toBeNull());
      } finally {
        station.close();
        server.close();
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  it('limits opening to live authorized consoles and keeps flight state independent', async () => {
    const dir = scratch();
    cpSync(fileURLToPath(new URL('./fixtures/recorded', import.meta.url)), dir, { recursive: true });
    const station = {
      open: vi.fn(() => null),
      view: () => ({ status: 'connected' as const, receiver: parseReceiver(JSON.stringify(frame)), reference: true }),
    };
    const srv = await startServer({ station, port: 0, sessionsDir: dir, liveSchedule: false, quiet: true });
    try {
      const g = srv.ground,
        key = {};
      expect(g.snapshot('operator', srv.port).selected).toBeNull();
      expect(g.snapshot('operator', srv.port).station?.receiver?.hz).toBe(frame.hz);
      expect(g.snapshot('operator', srv.port, 'EPS').station?.canOpen).toBe(false);
      for (const pos of ['WALL', 'EPS', 'PAYLOAD'] as const)
        expect(g.handleMessage('operator', { type: 'station_open' }, pos)).toBeTruthy();
      expect(g.handleMessage('instructor', { type: 'station_open' }, 'WALL')).toBeTruthy();
      expect(await g.handleReplay('operator', 'COMMS', { type: 'replay_open', session: 'm-20260101-01' }, key)).toBeNull();
      expect(g.snapshot('operator', srv.port, 'COMMS', key).station).toBeUndefined();
      expect(g.handleMessage('operator', { type: 'station_open' }, 'COMMS', key)).toBeTruthy();
      expect(station.open).not.toHaveBeenCalled();
      const host = '127.0.0.1:' + srv.port;
      for (const origin of ['http://localhost:9999', 'http://' + host]) {
        const ws = new WebSocket('ws://' + host + '/console?pos=COMMS', { origin });
        await once(ws, 'open');
        const notice = vi.fn();
        ws.on('message', (d) => {
          if (JSON.parse(String(d)).type === 'notice') notice();
        });
        ws.send(JSON.stringify({ type: 'station_open' }));
        await vi.waitFor(() => expect(origin.endsWith(':9999') ? notice : station.open).toHaveBeenCalled());
        ws.close();
      }
      expect(station.open).toHaveBeenCalledTimes(1);
      expect(g.snapshot('operator', srv.port).selected).toBeNull();
    } finally {
      await srv.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
