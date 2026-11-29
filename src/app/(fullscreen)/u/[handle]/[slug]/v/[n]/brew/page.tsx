import type { Metadata } from 'next';
import { notFound } from 'next/navigation';
import { BrewTimerScreen } from '@/components/brews/timer/BrewTimerScreen';
import { parseVersionNo } from '@/lib/recipes/fetch';
import { PageShell } from '@/components/shell/PageShell';

type Params = { handle: string; slug: string; n: string };

export const metadata: Metadata = { title: 'Brew', robots: { index: false, follow: false } };

/**
 * `/@handle/slug/v/N/brew?session=<id>`: the guided timer for a brew session on this device. It
 * runs from the session alone (M5: the brew path works offline), so the server looks nothing up;
 * a session that doesn't belong to this recipe and version goes back to the choice sheet.
 * (M7 opens this to visitors for public recipes.)
 */
export default async function BrewTimerRoute({ params }: { params: Promise<Params> }) {
  const { handle, slug, n } = await params;
  const versionNo = parseVersionNo(n);
  if (versionNo === null) notFound();
  return (
    <PageShell width="timer">
      <BrewTimerScreen handle={handle} slug={slug} versionNo={versionNo} />
    </PageShell>
  );
}
