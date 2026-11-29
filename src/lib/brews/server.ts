import 'server-only';
import { notFound } from 'next/navigation';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Brew pages render from the phone's own data (M5), so the server doesn't look the brew up: a
 * brew saved offline isn't on the server yet. Only an id that can't be a brew is a 404 here; for
 * the rest the page shows the same "not available" screen whether the brew is someone else's,
 * deleted or missing (row-level security keeps other people's brews out of the phone).
 */
export function requireBrewId(id: string): void {
  if (!UUID.test(id)) notFound();
}
