import { getCloudData, saveCloudData } from './_kv.js';
import { setApiHeaders, requireAdmin } from './_auth.js';
import { collectGalleryAssetUrls, destroyKumiteCloudinaryAsset } from './_cloudinary.js';

const TRASH_KEY = 'kumite_trash_items';
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const MAX_TRASH_ITEMS = 100;
const MAX_DATA_JSON_LEN = 2_500_000;
const STORAGE_ERROR_MESSAGE = 'Neizdevās saglabāt izmaiņas datubāzē. Lūdzu, mēģiniet vēlreiz.';

function splitExpired(items) {
  const now = Date.now();
  const active = [];
  const expired = [];
  for (const item of Array.isArray(items) ? items : []) {
    if (!item?.expiresAt) {
      active.push(item);
      continue;
    }
    const exp = new Date(item.expiresAt).getTime();
    if (Number.isFinite(exp) && exp > now) active.push(item);
    else expired.push(item);
  }
  return { active, expired };
}

async function destroyGalleryAssets(items) {
  const urls = new Set();
  for (const item of Array.isArray(items) ? items : []) {
    for (const url of collectGalleryAssetUrls(item)) urls.add(url);
  }
  if (!urls.size) return;
  await Promise.allSettled([...urls].map((url) => destroyKumiteCloudinaryAsset(url)));
}

export default async function handler(req, res) {
  setApiHeaders(req, res);

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  // Every trash endpoint is strictly Admin-only
  const session = await requireAdmin(req, res);
  if (!session) return;

  try {
    // GET: Fetch trash items (auto-prunes items older than 30 days and removes their Cloudinary assets)
    if (req.method === 'GET') {
      const raw = await getCloudData(TRASH_KEY, []);
      const { active, expired } = splitExpired(raw);
      if (expired.length > 0) {
        await destroyGalleryAssets(expired);
        await saveCloudData(TRASH_KEY, active); // best effort: pruning must not fail the read
      }
      return res.status(200).json({ success: true, items: active });
    }

    // POST: Move item to trash
    if (req.method === 'POST') {
      const item = req.body;
      if (!item || !item.id || !['gallery', 'review', 'submission'].includes(item.type)) {
        return res.status(400).json({ success: false, message: 'Nederīgs atkritnes vienuma formāts.' });
      }

      const serializedData = JSON.stringify(item.data ?? {});
      if (serializedData.length > MAX_DATA_JSON_LEN) {
        return res.status(413).json({ success: false, message: 'Vienuma dati ir pārāk lieli.' });
      }

      const now = new Date();
      const expires = new Date(now.getTime() + THIRTY_DAYS_MS);

      const trashRecord = {
        id: String(item.id).slice(0, 80),
        originalId: item.originalId !== undefined ? String(item.originalId).slice(0, 80) : String(item.id).slice(0, 80),
        type: item.type,
        title: String(item.title || 'Nenosaukts elements').trim().slice(0, 160),
        subtitle: item.subtitle ? String(item.subtitle).trim().slice(0, 200) : undefined,
        previewImage:
          typeof item.previewImage === 'string' && item.previewImage.length <= MAX_DATA_JSON_LEN
            ? item.previewImage
            : undefined,
        data: item.data ?? {},
        deletedAt: typeof item.deletedAt === 'string' ? item.deletedAt.slice(0, 40) : now.toISOString(),
        expiresAt: typeof item.expiresAt === 'string' ? item.expiresAt.slice(0, 40) : expires.toISOString(),
      };

      const raw = await getCloudData(TRASH_KEY, []);
      const { active, expired } = splitExpired(raw);
      const filtered = active.filter((i) => String(i.id) !== String(trashRecord.id));
      const combined = [trashRecord, ...filtered];
      const updated = combined.slice(0, MAX_TRASH_ITEMS);
      const dropped = [...expired, ...combined.slice(MAX_TRASH_ITEMS)];
      if (dropped.length > 0) {
        await destroyGalleryAssets(dropped);
      }

      const saved = await saveCloudData(TRASH_KEY, updated);
      if (!saved) {
        return res.status(503).json({ success: false, message: STORAGE_ERROR_MESSAGE });
      }
      return res.status(200).json({ success: true, item: trashRecord, items: updated });
    }

    // DELETE: Permanently delete one item or clear entire trash
    if (req.method === 'DELETE') {
      const clearAll = req.query?.clearAll ?? req.body?.clearAll;
      const id = req.query?.id ?? req.body?.id;
      const permanent = req.query?.permanent === 'true' || req.body?.permanent === true;

      if (clearAll === 'true' || clearAll === true) {
        if (permanent) {
          const raw = await getCloudData(TRASH_KEY, []);
          await destroyGalleryAssets(Array.isArray(raw) ? raw : []);
        }
        const saved = await saveCloudData(TRASH_KEY, []);
        if (!saved) {
          return res.status(503).json({ success: false, message: STORAGE_ERROR_MESSAGE });
        }
        return res.status(200).json({ success: true, items: [] });
      }

      if (!id) {
        return res.status(400).json({ success: false, message: 'ID ir obligāts.' });
      }

      const raw = await getCloudData(TRASH_KEY, []);
      const items = Array.isArray(raw) ? raw : [];
      const target = items.find((item) => String(item.id) === String(id));
      // `permanent=true` is sent only for permanent deletion/empty-trash. Restore cleanup omits it,
      // because in that flow the same Cloudinary asset is still used by the restored gallery item.
      if (permanent && target) {
        await destroyGalleryAssets([target]);
      }
      const updated = items.filter((item) => String(item.id) !== String(id));
      const saved = await saveCloudData(TRASH_KEY, updated);
      if (!saved) {
        return res.status(503).json({ success: false, message: STORAGE_ERROR_MESSAGE });
      }

      return res.status(200).json({ success: true, items: updated });
    }

    return res.status(405).json({ success: false, message: 'Method Not Allowed' });
  } catch (error) {
    console.error('Trash API error:', error);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
}
