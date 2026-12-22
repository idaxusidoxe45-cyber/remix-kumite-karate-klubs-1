import {
  getCloudData,
  saveCloudData,
  setHashRecord,
  getHashRecord,
  getHashAll,
  deleteHashRecord,
  getHashLength,
  checkRateLimit,
} from './_kv.js';
import { setApiHeaders, verifySameOrigin, requireAdmin, verifySession, getClientIp } from './_auth.js';

// Legacy single-key JSON array. Kept read-only for migration from previous deployments.
const SUBMISSIONS_KEY = 'kumite_submissions';
// Atomic per-record storage: every submission lives in its own hash field, so two
// simultaneous form sends never overwrite each other (no read-modify-write of the list).
const SUBMISSIONS_HASH_KEY = 'kumite_submissions_v2';
// Reserved field inside the hash (not a submission) remembering that the legacy array
// was imported; keeps reads at a single HGETALL command.
const SUBMISSIONS_META_FIELD = '__migrated';
const NOTIFICATION_EMAIL_KEY = 'kumite_notification_email';
const MAX_SUBMISSIONS = 500;
const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function escapeHtml(input) {
  return String(input || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function createdAtTime(record) {
  const t = new Date(record?.createdAt || 0).getTime();
  return Number.isFinite(t) ? t : 0;
}

function sortNewestFirst(list) {
  return [...list].sort((a, b) => createdAtTime(b) - createdAtTime(a));
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function splitRecords(records) {
  const items = [];
  let migrated = false;
  for (const [field, value] of Object.entries(records)) {
    if (field === SUBMISSIONS_META_FIELD) {
      migrated = true;
      continue;
    }
    if (isRecord(value)) items.push(value);
  }
  return { items: sortNewestFirst(items), migrated };
}

/**
 * Reads the atomic hash and, on a first run against an older deployment, imports the
 * legacy JSON array. The `__migrated` marker prevents deleted submissions from being
 * resurrected from the legacy key.
 * @returns {Promise<Array>} submissions, newest first
 */
async function loadSubmissions() {
  const records = await getHashAll(SUBMISSIONS_HASH_KEY);

  if (records === null) {
    // Upstash unreachable: degrade to the legacy key (or RAM) instead of failing the read.
    const legacy = await getCloudData(SUBMISSIONS_KEY, []);
    return Array.isArray(legacy) ? sortNewestFirst(legacy.filter(isRecord)) : [];
  }

  const { items, migrated } = splitRecords(records);
  if (migrated) return items;

  // Not migrated yet. This branch must also run when the hash already contains new
  // submissions (items.length > 0): otherwise a visitor submitting the form before the
  // first admin read would permanently orphan every legacy record in SUBMISSIONS_KEY.
  // Idempotent: ids already present in the hash are skipped, failed imports are retried.
  const legacy = await getCloudData(SUBMISSIONS_KEY, []);
  const legacyRecords = Array.isArray(legacy) ? legacy.filter(isRecord).slice(0, MAX_SUBMISSIONS) : [];
  const presentIds = new Set(Object.keys(records));

  let failed = 0;
  let added = 0;
  for (const record of legacyRecords) {
    if (record.id === undefined || record.id === null) continue;
    const field = String(record.id);
    if (field === SUBMISSIONS_META_FIELD || presentIds.has(field)) continue;
    // Always show the legacy record to the admin (even if persisting it fails right now);
    // the next read retries the import until every record is stored and the marker is set.
    items.push(record);
    if (await setHashRecord(SUBMISSIONS_HASH_KEY, field, record)) {
      presentIds.add(field);
      added += 1;
    } else {
      failed += 1;
    }
  }

  if (failed === 0) {
    // Only mark as migrated once every legacy record made it into the hash.
    const marked = await setHashRecord(SUBMISSIONS_HASH_KEY, SUBMISSIONS_META_FIELD, true);
    if (marked && added > 0) console.log(`[submissions] migrated ${added} legacy record(s) to atomic hash storage`);
    if (!marked) console.error('[submissions] could not persist migration marker — will retry on next read');
  } else {
    console.error(`[submissions] partial legacy migration (${failed} failed) — will retry`);
  }

  return sortNewestFirst(items);
}

/** Imports the legacy array on demand (used by admin PUT when a record is not in the hash yet). */
async function ensureMigrated() {
  await loadSubmissions();
}

/** Keeps at most MAX_SUBMISSIONS records, dropping the oldest ones. */
async function pruneSubmissions() {
  // HLEN also counts the reserved `__migrated` marker, so a cheap length check is only
  // a pre-filter; the exact cap is applied on the records below.
  const length = await getHashLength(SUBMISSIONS_HASH_KEY);
  if (length === null || length <= MAX_SUBMISSIONS) return;

  const all = await getHashAll(SUBMISSIONS_HASH_KEY);
  if (!all) return;

  const { items } = splitRecords(all);
  if (items.length <= MAX_SUBMISSIONS) return;

  const oldest = items
    .slice(MAX_SUBMISSIONS)
    .map((record) => [String(record.id), record]);

  for (const [id] of oldest) {
    await deleteHashRecord(SUBMISSIONS_HASH_KEY, id);
  }
}

/** Removes a record from the legacy array too, so it cannot reappear if migration retries. */
async function removeFromLegacy(id) {
  const legacy = await getCloudData(SUBMISSIONS_KEY, []);
  if (!Array.isArray(legacy)) return;
  const filtered = legacy.filter((item) => String(item?.id) !== String(id));
  if (filtered.length !== legacy.length) {
    await saveCloudData(SUBMISSIONS_KEY, filtered);
  }
}

const STORAGE_ERROR_MESSAGE =
  'Neizdevās saglabāt pieteikumu serverī. Lūdzu, mēģiniet vēlreiz vai zvaniet mums pa tālruni +371 29177274.';

/**
 * Future-ready server-side notification hook.
 * Currently inactive unless RESEND_API_KEY (or future bot env vars) are configured in Vercel.
 * All submissions are always persisted for /admin first regardless of external delivery.
 */
async function dispatchOptionalNotification(submission) {
  try {
    const resendApiKey = (process.env.RESEND_API_KEY || '').trim();
    if (resendApiKey) {
      const kvEmail = await getCloudData(NOTIFICATION_EMAIL_KEY, null);
      const recipient =
        (typeof kvEmail === 'string' && kvEmail.includes('@') ? kvEmail : '') ||
        (process.env.NOTIFICATION_EMAIL || '').trim() ||
        'info@kumitekarate.lv';

      const cleanSubjectName = String(submission.name || '').replace(/[\r\n]+/g, ' ').trim();
      const subject =
        submission.type === 'trial'
          ? `Kumite Karate: Pieteikums treniņam - ${cleanSubjectName}`
          : `Kumite Karate: Ziņa no mājaslapas - ${cleanSubjectName}`;

      const validReplyTo =
        submission.email && EMAIL_REGEX.test(submission.email) ? submission.email : undefined;

      const fromAddress = (process.env.RESEND_FROM_EMAIL || '').trim()
        || 'Kumite Karate Klubs <onboarding@resend.dev>';
      const emailRes = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${resendApiKey}`,
          'Content-Type': 'application/json',
          'Idempotency-Key': `submission/${submission.id}`,
        },
        body: JSON.stringify({
          from: fromAddress,
          to: [recipient],
          subject,
          html: `<p><strong>Vārds:</strong> ${escapeHtml(submission.name)}</p>${
            submission.phone ? `<p><strong>Tālrunis:</strong> ${escapeHtml(submission.phone)}</p>` : ''
          }${submission.email ? `<p><strong>E-pasts:</strong> ${escapeHtml(submission.email)}</p>` : ''}${
            submission.message
              ? `<p><strong>Ziņa:</strong><br/>${escapeHtml(submission.message).replace(/\r?\n/g, '<br/>')}</p>`
              : ''
          }`,
          ...(validReplyTo ? { reply_to: validReplyTo } : {}),
        }),
        signal: AbortSignal.timeout(8000),
      });
      if (!emailRes.ok) {
        const errBody = await emailRes.text().catch(() => '');
        console.error('Resend notification failed:', emailRes.status, errBody.slice(0, 300));
      }
    }

    // Extension point for future Telegram / WhatsApp bot integration:
    // if (process.env.TELEGRAM_BOT_TOKEN && process.env.TELEGRAM_CHAT_ID) { ... }
  } catch (err) {
    console.error('Optional notification dispatch error:', err);
  }
}

export default async function handler(req, res) {
  setApiHeaders(req, res);

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  try {
    // GET: Private PII — requires authenticated Admin session
    if (req.method === 'GET') {
      const session = await requireAdmin(req, res);
      if (!session) return;

      const submissions = await loadSubmissions();
      return res.status(200).json({ success: true, submissions });
    }

    // POST: Public form submission (with honeypot & rate limit) OR Admin restore
    if (req.method === 'POST') {
      if (!verifySameOrigin(req, res)) return;
      const body = req.body || {};
      const session = await verifySession(req);

      if (!session) {
        if (body.website || body.websiteHoneypot) {
          return res.status(200).json({ success: true, ignored: true });
        }
        if (body.gdprConsent !== true) {
          return res.status(400).json({
            success: false,
            message: 'Nepieciešama piekrišana personas datu apstrādei.',
          });
        }
        const ip = getClientIp(req);
        const rl = await checkRateLimit(`sub:${ip}`, 12, 3600);
        if (!rl.allowed) {
          return res.status(429).json({
            success: false,
            message: 'Pārāk daudz pieteikumu. Lūdzu, mēģiniet vēlāk vai zvaniet mums.',
          });
        }
      }

      const name = String(body.name || '').trim().slice(0, 120);
      if (!name) {
        return res.status(400).json({ success: false, message: 'Vārds ir obligāts.' });
      }

      const newSubmission = {
        id:
          session && body.id
            ? String(body.id)
            : 'sub-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6),
        type: body.type === 'contact' ? 'contact' : 'trial',
        name,
        phone: body.phone ? String(body.phone).trim().slice(0, 40) : undefined,
        email: body.email ? String(body.email).trim().slice(0, 160) : undefined,
        message: body.message ? String(body.message).trim().slice(0, 2000) : undefined,
        createdAt: session && body.createdAt ? String(body.createdAt) : new Date().toISOString(),
        status: session && body.status ? String(body.status) : 'new',
        gdprConsent: body.gdprConsent === true,
        consentVersion:
          typeof body.consentVersion === 'string' ? body.consentVersion.slice(0, 32) : undefined,
        consentAt: body.gdprConsent === true ? new Date().toISOString() : undefined,
      };

      // Atomic single-record write: no full-list read-modify-write, so parallel
      // visitors never lose each other's submissions.
      const saved = await setHashRecord(SUBMISSIONS_HASH_KEY, String(newSubmission.id), newSubmission);
      if (!saved) {
        return res.status(503).json({ success: false, message: STORAGE_ERROR_MESSAGE });
      }

      await pruneSubmissions();

      if (!session) {
        await dispatchOptionalNotification(newSubmission);
      }

      return res.status(200).json({ success: true, submission: newSubmission });
    }

    // PUT: Admin status change
    if (req.method === 'PUT') {
      const session = await requireAdmin(req, res);
      if (!session) return;

      const { id, status } = req.body || {};
      if (!id || !['new', 'contacted', 'archived'].includes(status)) {
        return res.status(400).json({ success: false, message: 'Nederīgs ID vai statuss.' });
      }

      let current = await getHashRecord(SUBMISSIONS_HASH_KEY, String(id));
      if (!isRecord(current)) {
        // Record may still live in the legacy array if the migration has not run yet.
        await ensureMigrated();
        current = await getHashRecord(SUBMISSIONS_HASH_KEY, String(id));
      }
      if (!isRecord(current)) {
        return res.status(404).json({ success: false, message: 'Pieteikums nav atrasts.' });
      }

      const updatedRecord = { ...current, status };
      const saved = await setHashRecord(SUBMISSIONS_HASH_KEY, String(id), updatedRecord);
      if (!saved) {
        return res.status(503).json({ success: false, message: STORAGE_ERROR_MESSAGE });
      }

      return res.status(200).json({ success: true, submissions: await loadSubmissions() });
    }

    // DELETE: Admin deletion
    if (req.method === 'DELETE') {
      const session = await requireAdmin(req, res);
      if (!session) return;

      const id = req.query?.id ?? req.body?.id;
      if (!id) {
        return res.status(400).json({ success: false, message: 'ID ir obligāts.' });
      }

      // Make sure a legacy record is copied into the hash before deleting, otherwise a later
      // migration could resurrect it from the legacy array.
      await ensureMigrated();

      const deleted = await deleteHashRecord(SUBMISSIONS_HASH_KEY, String(id));
      if (!deleted) {
        return res.status(503).json({ success: false, message: STORAGE_ERROR_MESSAGE });
      }

      await removeFromLegacy(id);

      return res.status(200).json({ success: true, submissions: await loadSubmissions() });
    }

    return res.status(405).json({ success: false, message: 'Method Not Allowed' });
  } catch (error) {
    console.error('Submissions API error:', error);
    return res.status(500).json({ success: false, message: 'Server error' });
  }
}
