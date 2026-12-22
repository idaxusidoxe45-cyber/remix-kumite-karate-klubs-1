import { getCloudData, saveCloudData, isKvConfigured, checkRateLimit, resetRateLimit } from './_kv.js';
import {
  PASS_HASH_KEY,
  setApiHeaders,
  verifySameOrigin,
  getClientIp,
  getConfiguredCredential,
  verifyAdminPassword,
  hashPasswordScrypt,
  createSessionToken,
  verifySession,
  appendSessionCookie,
  clearSessionCookie,
  requireAdmin,
} from './_auth.js';

export const NOTIFICATION_EMAIL_KEY = 'kumite_notification_email';

async function getSafeNotificationEmail() {
  const kvEmail = await getCloudData(NOTIFICATION_EMAIL_KEY, null);
  if (typeof kvEmail === 'string' && kvEmail.includes('@')) return kvEmail;
  return (process.env.NOTIFICATION_EMAIL || 'info@kumitekarate.lv').trim();
}

export default async function handler(req, res) {
  setApiHeaders(req, res);

  if (req.method === 'OPTIONS') {
    return res.status(200).end();
  }

  try {
    if (req.method === 'GET') {
      const cred = await getConfiguredCredential();
      const session = cred ? await verifySession(req) : null;
      const kvReady = isKvConfigured();
      const response = {
        success: true,
        authenticated: Boolean(session),
        needsSetup: Boolean(!cred && kvReady),
        missingConfig: Boolean(!cred && !kvReady),
        hasKv: kvReady,
      };
      if (session) {
        response.notificationEmail = await getSafeNotificationEmail();
      }
      return res.status(200).json(response);
    }

    if (req.method === 'POST') {
      if (!verifySameOrigin(req, res)) return;
      const action = req.query?.action || req.body?.action || 'login';

      if (action === 'logout') {
        // Clearing our own HttpOnly cookie (Max-Age=0) is sufficient. A broad
        // `Clear-Site-Data: "cookies"` header was removed: on non-HTTPS origins Chrome ignores it
        // and even fails to apply the Set-Cookie deletion, and on HTTPS it wipes unrelated cookies.
        clearSessionCookie(req, res);
        return res.status(200).json({ success: true });
      }

      if (action === 'setup') {
        // Public first-run setup must never override credentials that are already
        // configured in the environment (Vercel env vars) — otherwise anyone could
        // claim the admin panel on a fresh/preview deployment.
        const envCredentialConfigured = Boolean(
          (process.env.ADMIN_PASSWORD || '').trim() || (process.env.ADMIN_PASSWORD_HASH || '').trim()
        );
        if (envCredentialConfigured) {
          return res.status(403).json({
            success: false,
            message:
              'Administratora parole jau ir iestatīta servera vidē (ADMIN_PASSWORD). Piesakieties ar to.',
          });
        }

        const existing = await getConfiguredCredential();
        if (existing) {
          return res.status(403).json({
            success: false,
            message: 'Sākotnējā parole jau ir iestatīta.',
          });
        }
        if (!isKvConfigured()) {
          return res.status(503).json({
            success: false,
            message: 'Datubāze (Upstash KV) nav konfigurēta — iestatiet ADMIN_PASSWORD vides mainīgo.',
          });
        }

        const newPass = String(req.body?.password || '');
        if (newPass.length < 8) {
          return res.status(400).json({
            success: false,
            message: 'Parolei jābūt vismaz 8 simbolus garai.',
          });
        }

        const { salt, hash } = hashPasswordScrypt(newPass);
        const record = { salt, hash, version: 1, updatedAt: new Date().toISOString() };
        const stored = await saveCloudData(PASS_HASH_KEY, record);
        if (!stored) {
          return res.status(503).json({
            success: false,
            message: 'Neizdevās saglabāt paroli datubāzē. Lūdzu, mēģiniet vēlreiz.',
          });
        }

        const token = await createSessionToken(record.version);
        appendSessionCookie(req, res, token);
        return res.status(200).json({
          success: true,
          authenticated: true,
          notificationEmail: await getSafeNotificationEmail(),
        });
      }

      if (action === 'login') {
        const ip = getClientIp(req);
        const rl = await checkRateLimit(`login:${ip}`, 6, 15 * 60, { failClosed: true });
        if (rl.unavailable) {
          return res.status(503).json({
            success: false,
            message: 'Autentifikācijas pakalpojums īslaicīgi nav pieejams. Lūdzu, mēģiniet vēlreiz pēc brīža.',
          });
        }
        if (!rl.allowed) {
          return res.status(429).json({
            success: false,
            message: 'Pārāk daudz neveiksmīgu mēģinājumu. Mēģiniet vēlreiz pēc 15 minūtēm.',
          });
        }

        const username = String(req.body?.username || '').trim().toLowerCase();
        const password = String(req.body?.password || '');

        if (username !== 'admin') {
          return res.status(401).json({ success: false, message: 'Nepareizs lietotājvārds vai parole!' });
        }

        const result = await verifyAdminPassword(password);
        if (result.needsSetup) {
          return res.status(428).json({
            success: false,
            needsSetup: true,
            message: 'Vispirms izveidojiet administratora paroli.',
          });
        }

        if (!result.ok) {
          return res.status(401).json({ success: false, message: 'Nepareizs lietotājvārds vai parole!' });
        }

        // Successful sign-in: only failed attempts should count towards the IP budget.
        await resetRateLimit(`login:${ip}`);

        const token = await createSessionToken(result.version);
        appendSessionCookie(req, res, token);
        return res.status(200).json({
          success: true,
          authenticated: true,
          notificationEmail: await getSafeNotificationEmail(),
        });
      }

      if (action === 'change-password') {
        const session = await requireAdmin(req, res);
        if (!session) return;

        if (!isKvConfigured()) {
          return res.status(400).json({
            success: false,
            message: 'Lai mainītu paroli tieši no vadības paneļa, pievienojiet Upstash KV datubāzi (vai atjauniniet ADMIN_PASSWORD Vercel iestatījumos).',
          });
        }

        const currentPassword = String(req.body?.currentPassword || '');
        const newPassword = String(req.body?.newPassword || '');

        const currentCheck = await verifyAdminPassword(currentPassword);
        if (!currentCheck.ok) {
          return res.status(403).json({
            success: false,
            message: 'Pašreizējā parole ir nepareiza.',
          });
        }

        if (newPassword.length < 8) {
          return res.status(400).json({
            success: false,
            message: 'Jaunajai parolei jābūt vismaz 8 simbolus garai.',
          });
        }

        const nextVersion = Number(currentCheck.version || 1) + 1;
        const { salt, hash } = hashPasswordScrypt(newPassword);
        const stored = await saveCloudData(PASS_HASH_KEY, {
          salt,
          hash,
          version: nextVersion,
          updatedAt: new Date().toISOString(),
        });
        if (!stored) {
          return res.status(503).json({
            success: false,
            message: 'Neizdevās saglabāt jauno paroli datubāzē. Vecā parole joprojām ir spēkā.',
          });
        }

        const token = await createSessionToken(nextVersion);
        appendSessionCookie(req, res, token);
        return res.status(200).json({ success: true, message: 'Parole veiksmīgi nomainīta!' });
      }

      if (action === 'update-settings') {
        const session = await requireAdmin(req, res);
        if (!session) return;

        const email = String(req.body?.notificationEmail || '').trim();
        if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 160) {
          return res.status(400).json({
            success: false,
            message: 'Lūdzu, ievadiet derīgu e-pasta adresi.',
          });
        }

        const stored = await saveCloudData(NOTIFICATION_EMAIL_KEY, email);
        if (!stored) {
          return res.status(503).json({
            success: false,
            message: 'Neizdevās saglabāt e-pasta adresi datubāzē. Lūdzu, mēģiniet vēlreiz.',
          });
        }
        return res.status(200).json({ success: true, notificationEmail: email });
      }

      return res.status(400).json({ success: false, message: 'Nezināma darbība.' });
    }

    return res.status(405).json({ success: false, message: 'Method Not Allowed' });
  } catch (error) {
    console.error('Auth API error:', error);
    return res.status(500).json({ success: false, message: 'Servera kļūda' });
  }
}
