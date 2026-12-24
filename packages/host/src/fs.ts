// The files of the computer, through Node. fs.browser.ts has the same functions for a page.
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';

export {
  appendFileSync, closeSync, copyFileSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync, writeSync,
} from 'node:fs';

/** The lines of a text file, read as a stream: a log can be larger than the memory. */
export function readLines(file: string): AsyncIterable<string> {
  return createInterface({ input: createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity });
}
