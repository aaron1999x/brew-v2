import type { Metadata } from 'next';
import { BrewDetail } from '@/components/brews/log/BrewDetail';
import { requireBrewId } from '@/lib/brews/server';
import { PageShell } from '@/components/shell/PageShell';

export const metadata: Metadata = { title: 'Brew', robots: { index: false, follow: false } };

/** `/brews/[id]`: read from the phone; another person's brew, a deleted one and a missing one all show "not available". */
export default async function BrewRoute({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  requireBrewId(id);
  return (
    <PageShell>
      <BrewDetail id={id} />
    </PageShell>
  );
}
