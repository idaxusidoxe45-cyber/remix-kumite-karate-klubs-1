import { FormSubmission } from './emailService';

export interface TrashItem {
  id: string;
  originalId: string | number;
  type: 'gallery' | 'review' | 'submission';
  title: string;
  subtitle?: string;
  previewImage?: string;
  data: any;
  deletedAt: string;
  expiresAt: string;
}

const STORAGE_KEY = 'kumite_trash_items';
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

function filterExpired(items: TrashItem[]): TrashItem[] {
  const now = Date.now();
  return items.filter((item) => {
    if (!item.expiresAt) return true;
    return new Date(item.expiresAt).getTime() > now;
  });
}

export function getStoredTrashItems(): TrashItem[] {
  if (typeof window === 'undefined') return [];
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return [];
    const parsed: TrashItem[] = JSON.parse(raw);
    const valid = filterExpired(parsed);
    if (valid.length !== parsed.length) {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(valid));
    }
    return valid;
  } catch {
    return [];
  }
}

export async function fetchTrashFromCloud(): Promise<TrashItem[]> {
  try {
    const res = await fetch('/api/trash', { credentials: 'include' });
    if (res.status === 401) throw new Error('UNAUTHORIZED');
    const isJson = res.ok && Boolean(res.headers.get('content-type')?.includes('application/json'));
    if (isJson) {
      const data = await res.json();
      if (data.success && Array.isArray(data.items)) {
        const valid = filterExpired(data.items as TrashItem[]);
        if (typeof window !== 'undefined') {
          try {
            localStorage.setItem(STORAGE_KEY, JSON.stringify(valid));
          } catch {}
        }
        return valid;
      }
    }
  } catch (err) {
    if (err instanceof Error && err.message === 'UNAUTHORIZED') throw err;
    console.error('Failed to fetch trash from cloud:', err);
  }
  return getStoredTrashItems();
}

export async function moveToTrash(
  type: 'gallery' | 'review' | 'submission',
  itemData: any,
  title: string,
  subtitle?: string,
  previewImage?: string
): Promise<TrashItem> {
  const now = new Date();
  const expires = new Date(now.getTime() + THIRTY_DAYS_MS);

  const trashItem: TrashItem = {
    id: `trash-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`,
    originalId: itemData.id,
    type,
    title: title || 'Nenosaukts elements',
    subtitle,
    previewImage: previewImage || (type === 'gallery' ? itemData.image : undefined),
    data: itemData,
    deletedAt: now.toISOString(),
    expiresAt: expires.toISOString(),
  };

  const current = getStoredTrashItems();

  const res = await fetch('/api/trash', {
    method: 'POST',
    credentials: 'include',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(trashItem),
  });
  if (res.status === 401) throw new Error('UNAUTHORIZED');
  // Never pretend the item is safe in the trash when the server could not persist it —
  // otherwise the caller deletes the original and the record is lost for good.
  if (!res.ok) throw new Error('TRASH_SAVE_FAILED');

  if (typeof window !== 'undefined') {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify([trashItem, ...current]));
    } catch {}
  }

  return trashItem;
}

/**
 * Restores a trashed record on the server first and only then removes it from the trash.
 * If the restore request fails, the trash entry is kept so nothing is lost.
 */
export async function restoreItem(trashId: string, knownItem?: TrashItem): Promise<TrashItem | null> {
  const current = getStoredTrashItems();
  const target = knownItem ?? current.find((t) => t.id === trashId);
  if (!target) return null;

  let res: Response;
  if (target.type === 'gallery') {
    res = await fetch('/api/gallery', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(target.data),
    });
  } else if (target.type === 'review') {
    const idNum = Number(target.originalId);
    const isBuiltIn = Number.isFinite(idNum) && idNum > 0 && idNum < 30000;
    res = await fetch('/api/reviews', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...target.data, isCustom: !isBuiltIn }),
    });
  } else {
    res = await fetch('/api/submissions', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(target.data),
    });
  }

  if (res.status === 401) throw new Error('UNAUTHORIZED');
  const payload = await res.json().catch(() => null);
  if (!res.ok || !payload?.success) {
    throw new Error('RESTORE_FAILED');
  }

  // Server confirmed the restore — now update the local caches/mirrors.
  if (typeof window !== 'undefined') {
    try {
      if (target.type === 'gallery') {
        const deletedArr: string[] = JSON.parse(localStorage.getItem('kumite_deleted_gallery_ids') || '[]');
        localStorage.setItem(
          'kumite_deleted_gallery_ids',
          JSON.stringify(deletedArr.filter((id) => String(id) !== String(target.originalId)))
        );
      } else if (target.type === 'review') {
        const overrides = JSON.parse(localStorage.getItem('kumite_review_overrides') || '{}');
        if (overrides[String(target.originalId)]) {
          delete overrides[String(target.originalId)].deleted;
          localStorage.setItem('kumite_review_overrides', JSON.stringify(overrides));
        }
        const userRevs = JSON.parse(localStorage.getItem('user_submitted_reviews') || '[]');
        if (!userRevs.some((r: any) => String(r.id) === String(target.originalId))) {
          localStorage.setItem('user_submitted_reviews', JSON.stringify([target.data, ...userRevs]));
        }
      } else {
        const storedSubs: FormSubmission[] = JSON.parse(localStorage.getItem('kumite_form_submissions') || '[]');
        if (!storedSubs.some((s) => String(s.id) === String(target.originalId))) {
          localStorage.setItem('kumite_form_submissions', JSON.stringify([target.data, ...storedSubs]));
        }
      }
    } catch {}
  }

  // Best-effort trash cleanup: the record is already restored, so a failed cleanup only
  // leaves a stale copy in the bin (which the admin can delete or restore again safely).
  try {
    const delRes = await fetch(`/api/trash?id=${encodeURIComponent(trashId)}`, {
      method: 'DELETE',
      credentials: 'include',
    });
    if (delRes.status === 401) throw new Error('UNAUTHORIZED');
    if (!delRes.ok) console.error('Trash cleanup failed after restore:', delRes.status);
  } catch (e) {
    if (e instanceof Error && e.message === 'UNAUTHORIZED') throw e;
    console.error('Error removing restored item from trash:', e);
  }

  if (typeof window !== 'undefined') {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(current.filter((t) => t.id !== trashId)));
    } catch {}
  }

  return target;
}

export async function permanentlyDeleteItem(trashId: string, knownItem?: TrashItem): Promise<void> {
  const current = getStoredTrashItems();
  const target = knownItem ?? current.find((t) => t.id === trashId);

  const res = await fetch(`/api/trash?id=${encodeURIComponent(trashId)}&permanent=true`, {
    method: 'DELETE',
    credentials: 'include',
  });
  if (res.status === 401) throw new Error('UNAUTHORIZED');
  if (!res.ok) throw new Error('TRASH_DELETE_FAILED');

  if (typeof window !== 'undefined') {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(current.filter((t) => t.id !== trashId)));
    } catch {}
  }

  if (target && target.type === 'gallery') {
    const gRes = await fetch(`/api/gallery?id=${encodeURIComponent(target.originalId)}`, {
      method: 'DELETE',
      credentials: 'include',
    });
    if (gRes.status === 401) throw new Error('UNAUTHORIZED');
    if (!gRes.ok) console.error('Gallery cleanup failed after permanent delete:', gRes.status);
  }
}

export async function emptyTrash(): Promise<void> {
  const res = await fetch('/api/trash?clearAll=true&permanent=true', {
    method: 'DELETE',
    credentials: 'include',
  });
  if (res.status === 401) throw new Error('UNAUTHORIZED');
  if (!res.ok) throw new Error('TRASH_EMPTY_FAILED');

  if (typeof window !== 'undefined') {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify([]));
    } catch {}
  }
}

export function getDaysRemaining(expiresAt: string): number {
  if (!expiresAt) return 30;
  const exp = new Date(expiresAt).getTime();
  const diff = exp - Date.now();
  if (diff <= 0) return 0;
  return Math.ceil(diff / (24 * 60 * 60 * 1000));
}
