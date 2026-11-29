'use client';

import { useRouter } from 'next/navigation';
import { useMemo, useState } from 'react';
import { NotAvailable } from '@/components/feedback/NotAvailable';
import { QueryBoundary } from '@/components/feedback/QueryBoundary';
import { useUnsavedGuard } from '@/components/recipes/editor/useUnsavedGuard';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog/ConfirmDialog';
import { toast } from '@/components/ui/Toast/toast';
import { CHANGE_NOTE_PREFIX } from '@/lib/brews/change-note';
import { NO_TARGETS } from '@/lib/brews/extraction';
import { formFromBrewRow, showsDrawdown } from '@/lib/brews/form';
import { useBrewIdParam } from '@/lib/offline/useRouteParams';
import { useBrew, useUpdateBrew, type BrewDetailData } from '@/lib/brews/queries';
import type { BrewLogForm } from '@/lib/brews/schema';
import { toUserMessage } from '@/lib/errors/messages';
import { BrewLogFormView } from './BrewLogForm';
import styles from './BrewScreens.module.css';


/** `/brews/[id]/edit`: the same form, filled in from the saved brew. Version and quick change are fixed. */
export function EditBrewScreen(props: Readonly<{ id: string }>) {
  // From the address bar: offline, this page may be the cached copy rendered for another id.
  const id = useBrewIdParam(props.id);
  const query = useBrew(id);
  return (
    <div className={styles.page}>
      <QueryBoundary
        label="brew"
        isLoading={query.isPending}
        isError={query.isError}
        onRetry={() => void query.refetch()}
      >
        {query.data ? <Editor data={query.data} /> : <NotAvailable />}
      </QueryBoundary>
    </div>
  );
}

function Editor({ data }: Readonly<{ data: BrewDetailData }>) {
  const router = useRouter();
  const update = useUpdateBrew();
  const { brew, recipe, version } = data;
  const [dirty, setDirty] = useState(false);
  const guard = useUnsavedGuard(dirty, `/brews/${brew.id}`);
  const initial = useMemo(() => formFromBrewRow(brew), [brew]);
  const note = version?.change_note?.startsWith(CHANGE_NOTE_PREFIX) ? version.change_note : null;
  const showDrawdown = showsDrawdown({
    method: recipe?.method,
    hasTarget: version ? version.drawdown_min_s != null || version.drawdown_max_s != null : false,
    drawdownS: brew.drawdown_s,
  });

  function save(form: BrewLogForm) {
    update.mutate(
      { id: brew.id, form },
      {
        onSuccess: () => {
          toast.success('Brew updated');
          setDirty(false);
          router.replace(`/brews/${brew.id}`);
        },
        onError: (error) => toast.error(toUserMessage(error), { onRetry: () => save(form) }),
      },
    );
  }

  return (
    <>
      <BrewLogFormView
        key={brew.id}
        title="Edit brew"
        header={{
          recipeName: brew.recipe_name_snapshot,
          versionLabel: `v${brew.version_no_snapshot}`,
          changes: [],
          note: note ?? 'The recipe version this brew used can’t be changed.',
        }}
        initial={initial}
        context={{
          doseG: brew.dose_g_snapshot,
          brewWaterG: version?.brew_water_g ?? null,
          bypassG: version?.bypass_g ?? null,
          targets: version
            ? {
                tdsMin: version.tds_min,
                tdsMax: version.tds_max,
                eyMin: version.ey_min,
                eyMax: version.ey_max,
                drawdownMinS: version.drawdown_min_s,
                drawdownMaxS: version.drawdown_max_s,
              }
            : NO_TARGETS,
          showDrawdown,
          storedEy: null,
        }}
        isSaving={update.isPending}
        onSave={save}
        onCancel={guard.requestCancel}
        onDirtyChange={setDirty}
      />
      <ConfirmDialog
        isOpen={guard.prompt !== null}
        onOpenChange={(open) => {
          if (!open) guard.closePrompt();
        }}
        title="Discard your changes?"
        message="You haven't saved them yet, so they will be lost."
        confirmLabel="Discard"
        cancelLabel="Keep editing"
        tone="destructive"
        onConfirm={guard.confirmLeave}
      />
    </>
  );
}
