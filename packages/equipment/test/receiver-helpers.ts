/** Receiver test helpers: independent of the model (own FFT, PSD, FM carrier and Gaussian generator). */

/** In-place radix-2 complex FFT on interleaved data of length 2N, N a power of two. */
export function fft(x: Float64Array): void {
  const n = x.length / 2;
  for (let i = 1, j = 0; i < n; i++) {
    let bit = n >> 1;
    for (; j & bit; bit >>= 1) j ^= bit;
    j ^= bit;
    if (i < j) {
      const tr = x[2 * i] as number;
      const ti = x[2 * i + 1] as number;
      x[2 * i] = x[2 * j] as number;
      x[2 * i + 1] = x[2 * j + 1] as number;
      x[2 * j] = tr;
      x[2 * j + 1] = ti;
    }
  }
  for (let len = 2; len <= n; len <<= 1) {
    const ang = (-2 * Math.PI) / len;
    for (let i = 0; i < n; i += len) {
      for (let k = 0; k < len / 2; k++) {
        const wr = Math.cos(ang * k);
        const wi = Math.sin(ang * k);
        const a = 2 * (i + k);
        const b = 2 * (i + k + len / 2);
        const xr = (x[b] as number) * wr - (x[b + 1] as number) * wi;
        const xi = (x[b] as number) * wi + (x[b + 1] as number) * wr;
        x[b] = (x[a] as number) - xr;
        x[b + 1] = (x[a + 1] as number) - xi;
        x[a] = (x[a] as number) + xr;
        x[a + 1] = (x[a + 1] as number) + xi;
      }
    }
  }
}

/**
 * Averaged Hann periodogram as in the measurement method: PSD in full-scale^2 per Hz, bins ordered from -fs/2
 * (index 0) to +fs/2. Input: decoded complex samples (interleaved).
 */
export function psd(y: Float64Array, nfft: number, fs: number): Float64Array {
  const n = y.length / 2;
  const segs = Math.floor(n / nfft);
  const w = new Float64Array(nfft);
  let w2 = 0;
  for (let i = 0; i < nfft; i++) {
    w[i] = 0.5 - 0.5 * Math.cos((2 * Math.PI * i) / nfft);
    w2 += (w[i] as number) ** 2;
  }
  const acc = new Float64Array(nfft);
  const buf = new Float64Array(2 * nfft);
  for (let s = 0; s < segs; s++) {
    for (let i = 0; i < nfft; i++) {
      buf[2 * i] = (y[2 * (s * nfft + i)] as number) * (w[i] as number);
      buf[2 * i + 1] = (y[2 * (s * nfft + i) + 1] as number) * (w[i] as number);
    }
    fft(buf);
    for (let k = 0; k < nfft; k++) {
      const p = (buf[2 * k] as number) ** 2 + (buf[2 * k + 1] as number) ** 2;
      acc[(k + nfft / 2) % nfft] = (acc[(k + nfft / 2) % nfft] as number) + p;
    }
  }
  for (let k = 0; k < nfft; k++) acc[k] = (acc[k] as number) / segs / (w2 * fs);
  return acc;
}

/** Mean PSD (linear) over [f1, f2] Hz, given PSD bins from psd(). Returned in dB. */
export function bandMeanDb(p: Float64Array, fs: number, f1: number, f2: number): number {
  const nfft = p.length;
  let s = 0;
  let c = 0;
  for (let k = 0; k < nfft; k++) {
    const f = ((k - nfft / 2) * fs) / nfft;
    if (f >= f1 && f <= f2) {
      s += p[k] as number;
      c++;
    }
  }
  return 10 * Math.log10(s / c);
}

/** Median PSD over [f1, f2] in dB (the passband measurement used medians per band). */
export function bandMedianDb(p: Float64Array, fs: number, f1: number, f2: number): number {
  const nfft = p.length;
  const v: number[] = [];
  for (let k = 0; k < nfft; k++) {
    const f = ((k - nfft / 2) * fs) / nfft;
    if (f >= f1 && f <= f2) v.push(p[k] as number);
  }
  v.sort((a, b) => a - b);
  return 10 * Math.log10(v[Math.floor(v.length / 2)] as number);
}

/** Decodes cu8 as (byte - 127.5) / 127.5. */
export function decodeCu8(b: Uint8Array): Float64Array {
  const y = new Float64Array(b.length);
  for (let i = 0; i < b.length; i++) y[i] = ((b[i] as number) - 127.5) / 127.5;
  return y;
}

/** Seeded xorshift32 Gaussian generator (independent of the package's counter RNG). */
export function makeGauss(seed: number): () => number {
  let s = seed >>> 0 || 1;
  const u = () => {
    s ^= s << 13;
    s >>>= 0;
    s ^= s >>> 17;
    s ^= s << 5;
    s >>>= 0;
    return (s + 0.5) / 4294967296;
  };
  return () => Math.sqrt(-2 * Math.log(u())) * Math.cos(2 * Math.PI * u());
}

/**
 * FM-like test carrier: constant envelope, deviation `devHz` from a sum of three incommensurate tones
 * (programme-like spread), at `offsetHz`, complex amplitude `amp`.
 */
export function fmCarrier(n: number, fs: number, offsetHz: number, amp: number, devHz: number, n0 = 0): Float64Array {
  const out = new Float64Array(2 * n);
  const tones = [
    [0.5, 1013],
    [0.3, 2731],
    [0.2, 6211],
  ] as const;
  for (let j = 0; j < n; j++) {
    const t = (n0 + j) / fs;
    let ph = 2 * Math.PI * offsetHz * t;
    for (const [a, f] of tones) ph += ((a * devHz) / f) * Math.sin(2 * Math.PI * f * t);
    out[2 * j] = amp * Math.cos(ph);
    out[2 * j + 1] = amp * Math.sin(ph);
  }
  return out;
}
