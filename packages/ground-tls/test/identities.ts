import { issueCertificate } from '../src/index';
import type { CertificateOptions, Identity } from '../src/index';

export const NOW = Date.UTC(2030, 0, 1), DAY = 86_400_000;
let seeds = 0;
export const issue = (name: string, o: Partial<CertificateOptions> = {}): Identity =>
  issueCertificate({ name, seed: new Uint8Array(32).fill(++seeds), notBefore: new Date(NOW - DAY), notAfter: new Date(NOW + 365 * DAY), ...o });
export const root = issue('Test Root', { authority: true });
export const server = issue('server', { hosts: ['server.example'], issuer: root });
export const client = issue('client', { nodeId: 'ipn:7.0', issuer: root });
