import type { Metadata } from 'next';
import { EditBrewScreen } from '@/components/brews/log/EditBrewScreen';
import { requireBrewId } from '@/lib/brews/server';
import { PageShell } from '@/components/shell/PageShell';

export const metadata: Metadata = { title: 'Edit brew', robots: { index: false, follow: false } };

export default async function EditBrewRoute({ params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  requireBrewId(id);
  return (
    <PageShell>
      <EditBrewScreen id={id} />
    </PageShell>
  );
}
