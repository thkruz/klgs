// Paths for the files in fs.browser.ts, with "/" between the names, as node:path/posix does it.

function normalize(path: string): string {
  const absolute = path.startsWith('/'), out: string[] = [];
  for (const name of path.split('/')) {
    if (name === '' || name === '.') continue;
    if (name !== '..') out.push(name);
    else if (out.length && out.at(-1) !== '..') out.pop();
    else if (!absolute) out.push(name);
  }
  const text = out.join('/');
  if (absolute) return `/${text}`;
  return text || '.';
}

/** Unlike in Node, the result never ends in "/", except for "/" itself. */
export const join = (...parts: string[]): string => normalize(parts.filter((p) => p !== '').join('/'));

export function dirname(path: string): string {
  const p = path.replace(/(?<=.)\/+$/, ''), at = p.lastIndexOf('/');
  if (at < 0) return '.';
  return p.slice(0, at).replace(/\/+$/, '') || '/';
}

export function basename(path: string): string {
  const p = path.replace(/\/+$/, '');
  return p.slice(p.lastIndexOf('/') + 1);
}
