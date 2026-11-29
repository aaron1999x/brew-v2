'use client';

import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import type { User } from '@supabase/supabase-js';
import { createClient } from '@/lib/supabase/client';

/** The last signed-in person on this device (id and email only), for opening the app offline. */
export const LAST_USER_KEY = 'brew-user:v1';

type LastUser = { id: string; email: string | null };

function readLastUser(): LastUser | null {
  try {
    const raw = window.localStorage.getItem(LAST_USER_KEY);
    const parsed = raw ? (JSON.parse(raw) as Partial<LastUser>) : null;
    return parsed && typeof parsed.id === 'string' ? { id: parsed.id, email: parsed.email ?? null } : null;
  } catch {
    return null;
  }
}

function writeLastUser(user: User | null): void {
  try {
    if (user) window.localStorage.setItem(LAST_USER_KEY, JSON.stringify({ id: user.id, email: user.email ?? null }));
    else window.localStorage.removeItem(LAST_USER_KEY);
  } catch {
    /* storage refused: offline start just won't know the user */
  }
}

/**
 * Supabase keeps the session in a cookie (`sb-<project>-auth-token`, chunked as `.0`, `.1`…).
 * When the access token has expired and the refresh fails for want of a network, `getSession()`
 * reports no session but leaves the cookie alone; a real sign-out removes it.
 */
function hasStoredSession(): boolean {
  try {
    return /(?:^|;\s*)sb-[^=]+-auth-token(?:\.\d+)?=/.test(document.cookie);
  } catch {
    return false;
  }
}

/** Forgets the last user (sign-out and account deletion). */
export function forgetLastUser(): void {
  writeLastUser(null);
}

/**
 * The signed-in user in client components. Starts as `isLoading` and settles with the first
 * auth event. A sign-out (here or in another tab) clears the TanStack Query cache so one
 * person's data can't be shown to the next.
 *
 * Offline (M5), the stored session is enough: if Supabase can't refresh an expired token because
 * there is no network, the session cookie is still there, and the person last signed in on this
 * device is used, so the brew path opens and works. Nothing here waits on the network.
 */
export function useSession(): { user: User | null; isLoading: boolean } {
  const queryClient = useQueryClient();
  const [state, setState] = useState<{ user: User | null; isLoading: boolean }>({
    user: null,
    isLoading: true,
  });

  useEffect(() => {
    const supabase = createClient();
    const { data } = supabase.auth.onAuthStateChange((event, session) => {
      if (event === 'SIGNED_OUT') {
        queryClient.clear();
        writeLastUser(null);
        setState({ user: null, isLoading: false });
        return;
      }
      if (session?.user) {
        writeLastUser(session.user);
        setState({ user: session.user, isLoading: false });
        return;
      }
      const last = hasStoredSession() ? readLastUser() : null;
      setState({ user: last ? ({ id: last.id, email: last.email ?? undefined } as User) : null, isLoading: false });
    });
    return () => data.subscription.unsubscribe();
  }, [queryClient]);

  return state;
}

/**
 * The signed-in user's id, read from the stored session at the moment of a save. Mutations use
 * this instead of `useSession()`, whose state starts empty in every component that calls it and
 * so can still be "no user" when a save fires right after mount.
 */
export async function currentUserId(): Promise<string> {
  const { data } = await createClient().auth.getSession();
  const id = data.session?.user.id ?? (hasStoredSession() ? readLastUser()?.id : undefined);
  if (!id) throw new Error('not_authenticated');
  return id;
}
