# @klgs/host

What the ground segment needs from the computer it runs on. Code that also runs in a browser page imports these three and no `node:` module:

| Import | In Node | In a page |
|---|---|---|
| `@klgs/host/fs` | `node:fs` | Files in memory |
| `@klgs/host/crypto` | `node:crypto` | `@noble/ciphers` and `@noble/hashes` |
| `@klgs/host/path` | `node:path` | Paths with `/` |

A bundler for the web takes the page version by the `browser` condition in `package.json`. Node, `tsx` and Vitest take the Node version. A project that maps `@klgs/*` to source files with its own aliases must map these three to the `.browser.ts` files.

## Files in a page

There is one set of files for the page. Nothing keeps it by itself: `saveFiles()` from `@klgs/host/fs.browser` gives all files as an object for JSON, and `loadFiles(saved)` puts them back. End the ground session before `loadFiles`. The object holds the keys of the space link, as the sessions folder of a server does.

The functions take the options that this repository uses and fail with the codes of Node (`ENOENT`, `EEXIST` and so on). File permissions mean nothing here, and `fsyncSync` does nothing.

## Cryptography in a page

WebCrypto only answers with a promise, and the space link needs its frames at once. `test/crypto.test.ts` checks that both versions give the same bytes and refuse the same input. The library versions are pinned. JavaScript can not promise constant time, so do not use the page version to protect real traffic.
