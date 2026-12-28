import { describe, expect, it } from 'vitest';
import { dnsQuery, dnsResponse, ntpRequest, ntpResponse, ntpTimestamp } from '../src/index';

const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');
const question = '03777777076578616d706c650000010001';

describe('dns', () => {
  it('asks for an A record', () => {
    expect(hex(dnsQuery({ id: 0x1234, name: 'www.example' }))).toBe(`123401000001000000000000${question}`);
  });
  it('answers with one A record', () => {
    expect(hex(dnsResponse({ id: 0x1234, name: 'www.example', address: '192.0.2.80', ttlS: 60 })))
      .toBe(`123481800001000100000000${question}c00c000100010000003c0004c0000250`);
  });
  it('rejects names it cannot encode', () => {
    expect(() => dnsQuery({ id: 1, name: 'a..example' })).toThrow('host name');
    expect(() => dnsQuery({ id: 1, name: `${'a'.repeat(64)}.example` })).toThrow('host name');
  });
});

describe('ntp', () => {
  const second = 1_000_000_000n;
  it('converts times', () => {
    expect(ntpTimestamp(0n).toString(16)).toBe('83aa7e8000000000');
    expect(ntpTimestamp(second / 2n).toString(16)).toBe('83aa7e8080000000');
    expect(ntpTimestamp(2_085_978_496n * second)).toBe(0n); // 2036-02-07 06:28:16 UTC, start of the next era.
  });
  it('accepts stratum 15 and preserves all four reference octets', () => {
    const options = { request: ntpRequest(0n), receiveNs: 20n * second, transmitNs: 21n * second, referenceIp: '192.0.2.255' };
    const response = ntpResponse({ ...options, stratum: 15 });
    expect(response[1]).toBe(15);
    expect(hex(response.subarray(12, 16))).toBe('c00002ff');
    for (const stratum of [1, 16]) expect(() => ntpResponse({ ...options, stratum })).toThrow('stratum');
  });
  it('builds a client request and the server response', () => {
    const request = ntpRequest(100n * second);
    expect(hex(request)).toBe(`23${'00'.repeat(39)}83aa7ee400000000`);
    const response = ntpResponse({ request, receiveNs: 101n * second, transmitNs: 102n * second, referenceIp: '203.0.113.1' });
    expect(hex(response)).toBe('240200ec0000008000000040cb007101' + '83aa7ed500000000' + '83aa7ee400000000' + '83aa7ee500000000' + '83aa7ee600000000');
  });
});
