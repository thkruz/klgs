/**
 * Puts saved values into a state object that is already in use. The object stays, because hosts hold on to it; the
 * values in it, nested ones included, are copies of the saved ones.
 */
export function replaceState<S extends object>(target: S, saved: S): void {
  const copy = structuredClone(saved);
  for (const key of Object.keys(target)) if (!(key in copy)) delete (target as Record<string, unknown>)[key];
  Object.assign(target, copy);
}
