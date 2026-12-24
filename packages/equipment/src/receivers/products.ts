import hackrfOne from './hackrf-one.json';
import kerberosSdr from './kerberossdr.json';
import nesdrMini from './nooelec-nesdr-mini.json';
import blogV3 from './rtlsdr-blog-v3.json';
import blogV4 from './rtlsdr-blog-v4.json';
import blogV4Lite from './rtlsdr-blog-v4l.json';
import rtl2832u from './rtl2832u-generic.json';
import type { Product, TuningWay } from './product';

export type * from './product';

/** Every product. The tests read each one with `readProduct`, so nothing checks them again here. */
export const PRODUCTS = [hackrfOne, blogV3, blogV4, blogV4Lite, nesdrMini, kerberosSdr, rtl2832u] as unknown as readonly Product[];

export const productById = (id: string): Product | null => PRODUCTS.find((p) => p.id === id) ?? null;

export interface UsbDescription {
  /** Four hexadecimal digits. */
  vendorId: string;
  productId: string;
  manufacturer?: string | null | undefined;
  product?: string | null | undefined;
}

/**
 * The product that a USB device says it is. Many products share the IDs of their chip and do not name themselves: those give
 * the generic product, never a guess. Null for a device that no product here has.
 */
export function identifyUsb(device: UsbDescription): Product | null {
  const same = PRODUCTS.filter((p) => p.usb?.ids.some((i) => i.vendorId === device.vendorId.toLowerCase() && i.productId === device.productId.toLowerCase()));
  const named = same.find((p) => {
    const names = p.usb?.names?.value;
    return !!names && names.manufacturer === device.manufacturer && names.product === device.product;
  });
  return named ?? same.find((p) => p.generic) ?? (same.length === 1 ? same[0]! : null);
}

/** Lowest and highest frequency by the ways that the caller supports. Null when there is none, or when they leave a gap. */
export function tuningRange(product: Product, ways: readonly TuningWay[]): { minHz: number; maxHz: number } | null {
  const ranges = (product.radio?.tuning ?? []).filter((r) => ways.includes(r.by)).sort((a, b) => a.minHz - b.minHz);
  if (!ranges.length) return null;
  let maxHz = ranges[0]!.maxHz;
  for (const r of ranges) {
    if (r.minHz > maxHz) return null;
    maxHz = Math.max(maxHz, r.maxHz);
  }
  return { minHz: ranges[0]!.minHz, maxHz };
}

/** Whether the radio itself delivers this rate. There can be a gap between its rates. Null when they are not stated. */
export function takesSampleRate(product: Product, hz: number): boolean | null {
  const ranges = product.radio?.sampleRatesHz.value;
  return ranges ? ranges.some((r) => hz >= r.min && hz <= r.max) : null;
}
