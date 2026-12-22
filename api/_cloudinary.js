import crypto from 'node:crypto';

const KUMITE_FOLDER = 'kumite-gallery';

export function getCloudinaryConfig() {
  const cloudName = (process.env.CLOUDINARY_CLOUD_NAME || '').trim();
  const apiKey = (process.env.CLOUDINARY_API_KEY || '').trim();
  const apiSecret = (process.env.CLOUDINARY_API_SECRET || '').trim();
  return cloudName && apiKey && apiSecret ? { cloudName, apiKey, apiSecret } : null;
}

/**
 * Extracts a public_id only for images uploaded by this project into `kumite-gallery`.
 * Returns null for static assets, external URLs, data URLs or any other Cloudinary folder.
 */
export function extractKumitePublicId(url, cloudName) {
  if (typeof url !== 'string' || !cloudName) return null;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'res.cloudinary.com') return null;
  const prefix = `/${cloudName}/image/upload/`;
  if (!parsed.pathname.startsWith(prefix)) return null;

  let rest = parsed.pathname.slice(prefix.length);
  try {
    rest = decodeURIComponent(rest);
  } catch {
    return null;
  }
  // Our signed uploads use only folder + timestamp, so there are no transformation segments.
  // Strip a leading version segment (v1234567890/) and the image extension.
  rest = rest.replace(/^v\d+\//, '').replace(/\.[a-z0-9]+$/i, '');
  if (!rest.startsWith(`${KUMITE_FOLDER}/`) || rest.includes('..')) return null;
  return rest;
}

/**
 * Permanently removes a Kumite-uploaded Cloudinary asset and invalidates CDN copies.
 * Best-effort by design: callers log failures, but never report a failed cleanup as success.
 */
export async function destroyKumiteCloudinaryAsset(url) {
  const cfg = getCloudinaryConfig();
  if (!cfg) return { skipped: true, ok: false, reason: 'not-configured' };
  const publicId = extractKumitePublicId(url, cfg.cloudName);
  if (!publicId) return { skipped: true, ok: false, reason: 'not-kumite-asset' };

  const timestamp = Math.floor(Date.now() / 1000);
  // Cloudinary signature: all request params except file/api_key, sorted alphabetically.
  const params = {
    invalidate: 'true',
    public_id: publicId,
    timestamp: String(timestamp),
  };
  const toSign = Object.keys(params).sort().map((k) => `${k}=${params[k]}`).join('&');
  const signature = crypto.createHash('sha1').update(`${toSign}${cfg.apiSecret}`).digest('hex');

  const body = new URLSearchParams({
    public_id: publicId,
    invalidate: 'true',
    timestamp: String(timestamp),
    api_key: cfg.apiKey,
    signature,
  });

  try {
    const res = await fetch(`https://api.cloudinary.com/v1_1/${cfg.cloudName}/image/destroy`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString(),
      signal: AbortSignal.timeout(8000),
    });
    const json = await res.json().catch(() => ({}));
    const ok = res.ok && (json.result === 'ok' || json.result === 'not found');
    if (!ok) console.error('Cloudinary destroy failed:', publicId, res.status, json?.result || json?.error?.message);
    return { skipped: false, ok, publicId, result: json?.result };
  } catch (error) {
    console.error('Cloudinary destroy error:', publicId, error);
    return { skipped: false, ok: false, publicId, error };
  }
}

export function collectGalleryAssetUrls(item) {
  const urls = new Set();
  if (!item || item.type !== 'gallery') return [];
  const data = item.data && typeof item.data === 'object' ? item.data : {};
  for (const value of [data.image, data.fullImage, item.previewImage]) {
    if (typeof value === 'string' && value.startsWith('https://res.cloudinary.com/')) urls.add(value);
  }
  return [...urls];
}
