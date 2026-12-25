/** A text that an operator typed, without the space around it, or why it is not taken. It comes from a socket and can be anything. */
export function readText(v: unknown, what: string, max: number): { text: string } | { refused: string } {
  const text = typeof v === 'string' ? v.trim() : '';
  if (!text) return { refused: `the ${what} is empty` };
  return text.length > max ? { refused: `the ${what} is longer than ${max} characters` } : { text };
}
