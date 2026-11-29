import { afterEach, describe, expect, it, vi } from 'vitest';
import { showPendingFlash, flashToast, FLASH_KEY } from '@/components/ui/Toast/flash';
import { ERROR_MESSAGES, MESSAGE_NETWORK, toUserMessage } from '@/lib/errors/messages';
import { isBusy, isBusyPath, setBusy } from '@/lib/offline/busy';
import { isBrewPath, pageCacheKey, SHELL_ID, shellFor, WARM_URLS } from '@/lib/offline/routes';
import { parseTimerPath } from '@/lib/offline/useRouteParams';
import { warmBrewPath, WARM_KEY } from '@/lib/offline/warm';
import { makeQueryClient } from '@/lib/query/client';
import { indicatorFor } from '@/lib/sync/status';

vi.mock('@/components/ui/Toast/toast', () => ({ toast: { success: vi.fn() } }));
const { toast } = await import('@/components/ui/Toast/toast');

const ID = '3f2b8c1e-4d5a-4b6c-8d7e-9f0a1b2c3d4e';

describe('brew-path routes', () => {
  it('maps each dynamic brew page to its shell', () => {
    expect(shellFor(`/brews/${ID}`)).toBe(`/brews/${SHELL_ID}`);
    expect(shellFor(`/brews/${ID}/edit`)).toBe(`/brews/${SHELL_ID}/edit`);
    expect(shellFor('/@aaron/morning-v60/v/3/brew')).toBe('/@offline-shell/offline-shell/v/1/brew');
    expect(shellFor('/')).toBe('/home');
    expect(shellFor('/recipes')).toBeNull();
    expect(shellFor('/brews/compare')).toBeNull();
    expect(shellFor('/@aaron/morning-v60')).toBeNull();
  });

  it('knows the brew path', () => {
    for (const p of ['/home', '/brew', '/brews', '/brews/new', '/brews/sync', `/brews/${ID}`, `/brews/${ID}/edit`, '/@a/b/v/1/brew', '/']) {
      expect(isBrewPath(p)).toBe(true);
    }
    for (const p of ['/recipes', '/settings', '/@a/b', '/brews/compare', '/verified']) expect(isBrewPath(p)).toBe(false);
  });

  it('keys brew-path pages by path, other pages by path and query', () => {
    expect(pageCacheKey(new URL('https://x.test/brews/new?session=abc'))).toBe('https://x.test/brews/new');
    expect(pageCacheKey(new URL('https://x.test/recipes?tab=archived'))).toBe('https://x.test/recipes?tab=archived');
  });

  it('reads handle, slug and version from the timer path, public or internal', () => {
    expect(parseTimerPath('/@Aaron/morning-v60/v/3/brew')).toEqual({ handle: 'aaron', slug: 'morning-v60', versionNo: 3 });
    expect(parseTimerPath('/u/aaron/morning-v60/v/12/brew/')).toEqual({ handle: 'aaron', slug: 'morning-v60', versionNo: 12 });
    expect(parseTimerPath('/@aaron/morning-v60')).toBeNull();
  });
});

describe('warming the brew path', () => {
  function deps(okUntil = Infinity) {
    const stored = new Map<string, Response>();
    const storage = new Map<string, string>();
    let calls = 0;
    return {
      stored,
      storage,
      deps: {
        caches: { open: async () => ({ put: async (k: string, r: Response) => void stored.set(k, r) }) } as never,
        fetch: (async () => {
          calls += 1;
          if (calls > okUntil) throw new TypeError('Failed to fetch');
          return { ok: true, type: 'basic' } as Response;
        }) as typeof fetch,
        storage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => void storage.set(k, v) },
        origin: 'https://x.test',
      },
    };
  }

  it('caches every brew-path page once per build and person', async () => {
    const d = deps();
    expect(await warmBrewPath('u1', 'b1', d.deps)).toBe(WARM_URLS.length);
    expect([...d.stored.keys()]).toContain('https://x.test/home');
    expect(d.storage.get(WARM_KEY)).toBe('b1:u1');
    expect(await warmBrewPath('u1', 'b1', d.deps)).toBe(0);
    expect(await warmBrewPath('u1', 'b2', d.deps)).toBe(WARM_URLS.length);
  });

  it('tries again next time when the connection drops halfway', async () => {
    const d = deps(2);
    expect(await warmBrewPath('u1', 'b1', d.deps)).toBe(2);
    expect(d.storage.has(WARM_KEY)).toBe(false);
  });
});

describe('sync status indicator', () => {
  const base = { waiting: 0, attention: 0, conflict: 0, paused: null, running: false } as const;
  it('says what is going on, in words', () => {
    expect(indicatorFor(base)).toEqual({ state: 'synced', label: 'Synced' });
    expect(indicatorFor({ ...base, waiting: 2 })).toEqual({ state: 'waiting', label: '2 waiting to sync' });
    expect(indicatorFor({ ...base, waiting: 2, running: true })).toEqual({ state: 'syncing', label: 'Syncing…' });
    expect(indicatorFor({ ...base, attention: 1 })).toEqual({ state: 'attention', label: '1 needs attention' });
    expect(indicatorFor({ ...base, conflict: 1, waiting: 3 })).toEqual({ state: 'attention', label: '1 needs attention' });
    expect(indicatorFor({ ...base, paused: 'auth', attention: 1 })).toEqual({ state: 'auth', label: 'Sign in to sync' });
  });
});

describe('flash toasts', () => {
  afterEach(() => sessionStorage.clear());
  it('wait for the next page, once', () => {
    flashToast('success', 'Brew saved');
    expect(sessionStorage.getItem(FLASH_KEY)).not.toBeNull();
    showPendingFlash();
    expect(toast.success).toHaveBeenCalledWith('Brew saved');
    vi.mocked(toast.success).mockClear();
    showPendingFlash();
    expect(toast.success).not.toHaveBeenCalled();
  });
  it('drop a stale one', () => {
    flashToast('success', 'Old');
    showPendingFlash(Date.now() + 60_000);
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe('busy (no reload for an update)', () => {
  it('tracks unsaved forms and timer pages', () => {
    expect(isBusy()).toBe(false);
    setBusy('form', true);
    expect(isBusy()).toBe(true);
    setBusy('form', false);
    expect(isBusy()).toBe(false);
    expect(isBusyPath('/@a/b/v/2/brew')).toBe(true);
    expect(isBusyPath('/brews/new')).toBe(true);
    expect(isBusyPath('/home')).toBe(false);
  });
});

describe('writes outside the brew path offline', () => {
  afterEach(() => vi.unstubAllGlobals());
  it('say "This needs a connection." when the browser is offline', () => {
    vi.stubGlobal('navigator', { ...navigator, onLine: false });
    expect(toUserMessage(new TypeError('Failed to fetch'))).toBe(ERROR_MESSAGES.needs_connection);
  });
  it('keep the server message online', () => {
    vi.stubGlobal('navigator', { ...navigator, onLine: true });
    expect(toUserMessage(new TypeError('Failed to fetch'))).toBe(MESSAGE_NETWORK);
  });
  it('fail at once rather than pausing', () => {
    expect(makeQueryClient().getDefaultOptions().mutations?.networkMode).toBe('always');
  });
});
