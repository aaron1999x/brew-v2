/**
 * Whether reloading the page now would interrupt the person: a running timer or a form with
 * unsaved changes. The update prompt waits until nothing is busy. No React here; see useBusy.
 */

const busy = new Set<string>();
const listeners = new Set<() => void>();

export function setBusy(key: string, value: boolean): void {
  const had = busy.has(key);
  if (value) busy.add(key);
  else busy.delete(key);
  if (had !== value) for (const l of listeners) l();
}

export function isBusy(): boolean {
  return busy.size > 0;
}

export function subscribeBusy(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/** Pages where a reload interrupts: the timer, the log and brew edit, the recipe editor. */
const BUSY_PATHS = [/\/v\/\d+\/brew\/?$/, /^\/brews\/new\/?$/, /^\/brews\/[^/]+\/edit\/?$/, /^\/recipes\/new\/?$/, /\/(edit|new-version)\/?$/];

export function isBusyPath(pathname: string): boolean {
  return BUSY_PATHS.some((p) => p.test(pathname));
}
