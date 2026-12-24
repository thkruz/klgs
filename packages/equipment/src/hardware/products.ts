import apcAp4450 from './apc-ap4450.json';
import apcAp9567 from './apc-ap9567.json';
import apcSmt2200rm2u from './apc-smt2200rm2u.json';
import ciscoC9200l24t4g from './cisco-c9200l-24t-4g.json';
import ciscoIpPhone8841 from './cisco-ip-phone-8841.json';
import ciscoIsr4331 from './cisco-isr-4331.json';
import ciscoIsr4331Lte from './cisco-isr-4331-lte.json';
import comtechCdd564l from './comtech-cdd-564l.json';
import cpi9mCassegrainExtendedC from './cpi-9m-cassegrain-extended-c.json';
import cpiT22ci from './cpi-t22ci.json';
import dellKb216 from './dell-kb216.json';
import dellMs116 from './dell-ms116.json';
import dellP2723de from './dell-p2723de.json';
import dellPrecision3660Tower from './dell-precision-3660-tower.json';
import etl22460 from './etl-22460.json';
import etlGenusGnr2022uAltG2a from './etl-genus-gnr-202-2u-alt-g2a.json';
import etlSwfG2sY124 from './etl-swf-g2s-y-124.json';
import fairviewFmsm1002 from './fairview-fmsm1002.json';
import fairviewFmwct1114 from './fairview-fmwct1114.json';
import fairviewFmwgs6025 from './fairview-fmwgs6025.json';
import fairviewSi1550 from './fairview-si1550.json';
import keysightN9010b from './keysight-n9010b.json';
import lenovoThinkpadP14sGen4 from './lenovo-thinkpad-p14s-gen4.json';
import lorch3nf10002000N from './lorch-3nf-1000-2000-n.json';
import lorch5tf100020005 from './lorch-5tf-1000-2000-5.json';
import mci341535c from './mci-341535c.json';
import miniCircuitsBwN20w5 from './mini-circuits-bw-n20w5.json';
import miniCircuitsZapd2dcS from './mini-circuits-zapd-2dc-s.json';
import nardaMiteqDns6139 from './narda-miteq-dns-6-1-3-9.json';
import nardaMiteqUpb1u from './narda-miteq-upb-1u.json';
import orbitalRsslna11C from './orbital-rsslna-1-1-c.json';
import polyBlackwire5220 from './poly-blackwire-5220.json';
import probecomCBandDiplexerCpr137 from './probecom-c-band-diplexer-cpr137.json';
import radyneDm240 from './radyne-dm240.json';
import researchConceptsRc3000 from './research-concepts-rc3000.json';
import safenetSafeenterpriseHssi from './safenet-safeenterprise-hssi.json';
import samsungGalaxyXcover6Pro from './samsung-galaxy-xcover6-pro.json';
import samsungQm55b from './samsung-qm55b.json';
import smwCBdc525C from './smw-c-bdc-5-25-c.json';
import srsFs752 from './srs-fs752.json';
import teledyneParadiseRcp2 from './teledyne-paradise-rcp2.json';
import upliftV2TFrame from './uplift-v2-t-frame.json';
import type { Product } from '../receivers/product';
import { PRODUCTS } from '../receivers/products';

export type * from '../receivers/product';

/** The equipment of a ground station that is not a radio. The tests read each one with `readProduct`. */
export const HARDWARE = [
  apcAp4450,
  apcAp9567,
  apcSmt2200rm2u,
  ciscoC9200l24t4g,
  ciscoIpPhone8841,
  ciscoIsr4331,
  ciscoIsr4331Lte,
  comtechCdd564l,
  cpi9mCassegrainExtendedC,
  cpiT22ci,
  dellKb216,
  dellMs116,
  dellP2723de,
  dellPrecision3660Tower,
  etl22460,
  etlGenusGnr2022uAltG2a,
  etlSwfG2sY124,
  fairviewFmsm1002,
  fairviewFmwct1114,
  fairviewFmwgs6025,
  fairviewSi1550,
  keysightN9010b,
  lenovoThinkpadP14sGen4,
  lorch3nf10002000N,
  lorch5tf100020005,
  mci341535c,
  miniCircuitsBwN20w5,
  miniCircuitsZapd2dcS,
  nardaMiteqDns6139,
  nardaMiteqUpb1u,
  orbitalRsslna11C,
  polyBlackwire5220,
  probecomCBandDiplexerCpr137,
  radyneDm240,
  researchConceptsRc3000,
  safenetSafeenterpriseHssi,
  samsungGalaxyXcover6Pro,
  samsungQm55b,
  smwCBdc525C,
  srsFs752,
  teledyneParadiseRcp2,
  upliftV2TFrame,
] as unknown as readonly Product[];

/** Radios and equipment together. The `category` of a product says what kind it is. */
export const listProducts = (): readonly Product[] => [...PRODUCTS, ...HARDWARE];

export const findProduct = (id: string): Product | null => listProducts().find((p) => p.id === id) ?? null;
