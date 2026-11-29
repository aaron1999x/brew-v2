'use client';

import { Archive, ArchiveRestore, Copy, GitCompare, GitFork, History, Trash2 } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useState } from 'react';
import { ActionMenu } from '@/components/ui/ActionMenu/ActionMenu';
import { ConfirmDialog } from '@/components/ui/ConfirmDialog/ConfirmDialog';
import { toast } from '@/components/ui/Toast/toast';
import { useOnlineStatus } from '@/components/ui/OfflineBanner/OfflineBanner';
import {
  RECIPE_OFFLINE_MESSAGE,
  useArchiveRecipe,
  useDeleteRecipe,
  useDuplicateRecipe,
} from '@/lib/recipes/lifecycle';
import { comparePath, newVersionPath, recipePath, versionsPath } from '@/lib/recipes/paths';

type Props = Readonly<{
  id: string;
  name: string;
  handle: string;
  slug: string;
  archived: boolean;
  /** The version to duplicate (the one on screen); the latest when left out. */
  versionNo?: number | null;
  /** On the recipe page: adds New version, Versions and Compare (when `compareNos` is set) to the menu. */
  pageLinks?: Readonly<{ fromNo: number; compareNos: readonly [number, number] | null }>;
  /** Called after a delete is confirmed, e.g. to leave the recipe's own page. */
  onDeleted?: () => void;
}>;

/**
 * Duplicate, Archive or Restore, and Delete for one recipe: the menu on a list row and on the
 * recipe page. Delete asks first; archive and delete show at once and offer Undo.
 */
export function RecipeActions({ id, name, handle, slug, archived, versionNo, pageLinks, onDeleted }: Props) {
  const router = useRouter();
  const archive = useArchiveRecipe();
  const remove = useDeleteRecipe();
  const duplicate = useDuplicateRecipe();
  const [confirmingDelete, setConfirmingDelete] = useState(false);
  const online = useOnlineStatus();
  // These changes need a connection: say so, and change nothing, rather than showing a change that
  // isn't saved.
  const whenOnline = (action: () => void) => () => {
    if (online) action();
    else toast.error(RECIPE_OFFLINE_MESSAGE);
  };

  return (
    <>
      <ActionMenu
        label={`Actions for ${name}`}
        items={[
          ...(pageLinks
            ? [
                {
                  id: 'new-version',
                  label: 'New version',
                  icon: GitFork,
                  onAction: () => router.push(newVersionPath(handle, slug, pageLinks.fromNo)),
                },
                {
                  id: 'versions',
                  label: 'Versions',
                  icon: History,
                  onAction: () => router.push(versionsPath(handle, slug)),
                },
                ...(pageLinks.compareNos
                  ? [
                      {
                        id: 'compare',
                        label: 'Compare',
                        icon: GitCompare,
                        onAction: () => {
                          const [a, b] = pageLinks.compareNos!;
                          router.push(comparePath(handle, slug, a, b));
                        },
                      },
                    ]
                  : []),
              ]
            : []),
          {
            id: 'duplicate',
            label: 'Duplicate',
            icon: Copy,
            onAction: whenOnline(() =>
              duplicate.mutate(
                { handle, slug, versionNo },
                {
                  onSuccess: (copy) => {
                    toast.success(`Created ${copy.name}`);
                    router.push(recipePath(handle, copy.slug));
                  },
                },
              ),
            ),
          },
          archived
            ? {
                id: 'restore',
                label: 'Restore',
                icon: ArchiveRestore,
                onAction: whenOnline(() => archive.mutate({ id, name, archived: false })),
              }
            : {
                id: 'archive',
                label: 'Archive',
                icon: Archive,
                onAction: whenOnline(() => archive.mutate({ id, name, archived: true })),
              },
          {
            id: 'delete',
            label: 'Delete',
            icon: Trash2,
            destructive: true,
            onAction: () => setConfirmingDelete(true),
          },
        ]}
      />
      <ConfirmDialog
        isOpen={confirmingDelete}
        onOpenChange={setConfirmingDelete}
        title={`Delete ${name}?`}
        message="Its versions are removed from your recipes. You can undo this for a few seconds afterwards."
        confirmLabel="Delete"
        tone="destructive"
        onConfirm={() => {
          setConfirmingDelete(false);
          if (!online) {
            toast.error(RECIPE_OFFLINE_MESSAGE);
            return;
          }
          remove.mutate({ id, name, deleted: true });
          onDeleted?.();
        }}
      />
    </>
  );
}
