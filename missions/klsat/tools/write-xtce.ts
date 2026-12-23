// Writes xtce/klsat.xtce.xml from the mission dictionary. Run with `npm run xtce`.
import { writeFileSync } from 'node:fs';
import { klsatXtce } from '../src/xtce';

writeFileSync(new URL('../xtce/klsat.xtce.xml', import.meta.url), klsatXtce());
