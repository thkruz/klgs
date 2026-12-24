# @klgs/hardware

Specifications of real equipment. Software that uses a radio and software that simulates it read the same file, so both have the same limits.

```ts
import { identifyUsb, productById, tuningRange } from '@klgs/hardware';

const product = identifyUsb({ vendorId: '0bda', productId: '2838', manufacturer: 'RTLSDRBlog', product: 'Blog V4' });
tuningRange(product, ['tuner', 'upconverter']); // { minHz: 500000, maxHz: 1766000000 }
```

Each product is one file in [`products`](products). The format is `klgs-hardware/1`, and its types are in [`src/types.ts`](src/types.ts).

## Where a number comes from

Every value has a basis:

- `stated`: a public document says so. `source` names it, and `sources` has its address and the day it was read.
- `assumed`: nobody says so. `note` gives the reason.
- `not-stated`: the value is null.

These rules hold for every product:

- **Public sources only.** Nothing from a document that is confidential, needs an agreement, or was leaked. The value stays `not-stated` then.
- **Facts only.** No text or pictures of a maker.
- **Products, not pieces.** A serial number, a measured frequency error or a calibration belongs to one piece and to its owner, not here.
- **No promises.** A product in the list can be described and simulated. Whether some software can use a real one is for that software to say.

## What it gives

- `PRODUCTS` and `productById`.
- `identifyUsb` finds the product of a USB device. Most RTL-SDRs share one ID and do not name themselves. They give the product `rtl2832u-generic`, not a guess.
- `tuningRange` gives the frequencies by the ways a program supports. The RTL-SDR Blog V3 reaches short wave only by direct sampling, for example.
- `receiverCapabilities` in `source.ts` turns a product into a receiver of `@klgs/rf-environment`. A real and a simulated radio differ there only in `live` and `deterministic`.
- `readProduct` in `read.ts` checks a product. `stationModel` gives its connections as a model for `@klgs/station-plan`.

## Adding a product

1. Write `products/<id>.json` and add it to the list in `src/index.ts`.
2. Give each number its source. Read the document yourself and enter the day.
3. Run `npx vitest run packages/hardware`.

The categories are for software defined radios so far. Add a category with the first product that needs it.
