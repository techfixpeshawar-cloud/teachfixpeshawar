import 'dotenv/config';

// Force default server timezone to Pakistan Standard Time (PKT - Asia/Karachi, UTC+5)
process.env.TZ = 'Asia/Karachi';

import express from 'express';
import path from 'path';
import fs from 'fs';
import crypto from 'crypto';
import nodemailer from 'nodemailer';
import { fileURLToPath } from 'url';
// Official Firebase Admin SDK singleton for persistent, high-performance Vercel serverless durability
import { getAdminFirestore, initFirebaseAdmin } from './server/firebaseAdmin.ts';
import { getAuth } from 'firebase-admin/auth';
import {
  sendEmail as dispatchUnifiedEmail,
  testBothEmailProviders,
  saveEmailSettings as persistEmailConfigToFirestore,
  getFullEmailSettings
} from './server/email/emailService.ts';
import { detectEmailDomainTypo } from './src/utils/emailNormalization.ts';

const APP_ROOT = path.dirname(fileURLToPath(import.meta.url));

// Time formatting helpers for Pakistan Standard Time (PKT, UTC+5)
export function getPeshawarTimeString(date: Date | string | number = new Date()): string {
  const d = typeof date === 'string' || typeof date === 'number' ? new Date(date) : date;
  return d.toLocaleTimeString('en-US', {
    timeZone: 'Asia/Karachi',
    hour: 'numeric',
    minute: '2-digit',
    second: '2-digit',
    hour12: true
  });
}

export function getPeshawarShortTimeString(date: Date | string | number = new Date()): string {
  const d = typeof date === 'string' || typeof date === 'number' ? new Date(date) : date;
  return d.toLocaleTimeString('en-US', {
    timeZone: 'Asia/Karachi',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  });
}

export function getPeshawarDateTimeString(date: Date | string | number = new Date()): string {
  const d = typeof date === 'string' || typeof date === 'number' ? new Date(date) : date;
  return d.toLocaleString('en-US', {
    timeZone: 'Asia/Karachi',
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    hour12: true
  });
}

const app = express();
const PORT = 3000;
// On Vercel the project filesystem is read-only; /tmp is the only writable location.
// On local/self-hosted we keep the original path so existing data.json is used.
const IS_VERCEL = !!process.env.VERCEL;
const DB_FILE = IS_VERCEL
  ? path.join('/tmp', 'techfix_database.json')
  : path.join(process.cwd(), 'data', 'database.json');

// ─────────────────────────────────────────────────────────────────
// Firebase Firestore — Official Server Admin SDK Singleton (Vercel-safe)
// Uses Google Cloud gRPC/HTTP with Service Account credentials.
// Completely eliminates the 10-second client timeout and offline fallback.
// ─────────────────────────────────────────────────────────────────

function getFirestoreInstance() {
  try {
    return getAdminFirestore();
  } catch (err) {
    console.error('[FIRESTORE] Admin Firestore init failed:', err);
    return null;
  }
}

/**
 * Verify a Firebase ID token with the Admin SDK and return the user's email.
 * Replaces the old REST fallback (verifyFirebaseIdTokenFallback) which called
 * the Identity Toolkit `accounts:lookup` endpoint with the web API key and
 * the WRONG project's config (techfixpeshawar-01023). Admin SDK verification
 * checks the token signature against the real project
 * (gen-lang-client-0759593306) and needs no API key. Returns null when the
 * token is invalid/expired or the Admin SDK has no service account — callers
 * treat that as "not authenticated".
 */
async function verifyFirebaseIdToken(idToken: string): Promise<string | null> {
  if (!idToken || typeof idToken !== 'string') return null;

  try {
    const { app } = initFirebaseAdmin();
    const decoded = await getAuth(app).verifyIdToken(idToken);
    return (decoded.email || '').toLowerCase() || null;
  } catch (err) {
    console.warn('[AUTH] Firebase ID token verification failed:', (err as any)?.message);
    return null;
  }
}

// F8 security fix: the HMAC session secret MUST come from the environment.
// There is deliberately no literal fallback in source — anyone who can read
// this repo could otherwise forge admin session tokens. Set
// ADMIN_SESSION_SECRET (or ADMIN_SECRET) in Vercel → Project Settings →
// Environment Variables (and in a local .env for development) before
// deploying, or the server will refuse to start.
const SESSION_SECRET = (process.env.ADMIN_SESSION_SECRET || process.env.ADMIN_SECRET || '').trim();
if (!SESSION_SECRET) {
  throw new Error('[SECURITY] ADMIN_SESSION_SECRET (or ADMIN_SECRET) environment variable is required. Set it in Vercel → Project Settings → Environment Variables before deploying. The server refuses to start without it.');
}

export function generateAdminSessionToken(adminIdentifier = 'admin'): string {
  const issuedAt = Date.now();
  const nonce = crypto.randomBytes(16).toString('hex');
  const payload = `${adminIdentifier}:${issuedAt}:${nonce}`;
  const signature = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');
  return `techfix_sess_${Buffer.from(payload).toString('base64url')}_${signature}`;
}

export function verifyAdminSessionToken(token: string): boolean {
  if (!token || typeof token !== 'string') return false;
  if (!token.startsWith('techfix_sess_')) return false;

  const parts = token.slice('techfix_sess_'.length).split('_');
  if (parts.length !== 2) return false;

  const [encodedPayload, signature] = parts;
  try {
    const payload = Buffer.from(encodedPayload, 'base64url').toString('utf8');
    const expectedSig = crypto.createHmac('sha256', SESSION_SECRET).update(payload).digest('hex');

    const sigBuf = Buffer.from(signature);
    const expBuf = Buffer.from(expectedSig);
    if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
      return false;
    }

    const [, issuedAtStr] = payload.split(':');
    const issuedAt = parseInt(issuedAtStr, 10);
    // Sessions last 24 hours (was 7 days). Logout only deletes the token
    // from the browser — there is no server-side revocation list — so a
    // shorter lifetime limits how long a copied token stays usable.
    const maxAgeMs = 24 * 60 * 60 * 1000; // 24 hours
    if (isNaN(issuedAt) || Date.now() - issuedAt > maxAgeMs || Date.now() < issuedAt - 60000) {
      return false;
    }

    return true;
  } catch {
    return false;
  }
}

function validateImageMagicBytes(buffer: Buffer): { valid: boolean; ext: string } {
  if (!buffer || buffer.length < 12) return { valid: false, ext: '' };

  // PNG: 89 50 4E 47
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4E && buffer[3] === 0x47) {
    return { valid: true, ext: 'png' };
  }
  // JPEG: FF D8 FF
  if (buffer[0] === 0xFF && buffer[1] === 0xD8 && buffer[2] === 0xFF) {
    return { valid: true, ext: 'jpg' };
  }
  // WebP: RIFF (52 49 46 46) .... WEBP (57 45 42 50)
  if (
    buffer[0] === 0x52 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x46 &&
    buffer[8] === 0x57 && buffer[9] === 0x45 && buffer[10] === 0x42 && buffer[11] === 0x50
  ) {
    return { valid: true, ext: 'webp' };
  }
  // GIF: GIF8
  if (buffer[0] === 0x47 && buffer[1] === 0x49 && buffer[2] === 0x46 && buffer[3] === 0x38) {
    return { valid: true, ext: 'gif' };
  }

  return { valid: false, ext: '' };
}

const SECRET_SETTINGS_KEYS = [
  'resendApiKey',
  'gmailAppPassword',
  'smtpPassword',
  'smtpUser',
  'adminPassword',
  'apiSecret',
  'brevoApiKey'
];

function stripSecretSettings(settings: Record<string, any>): Record<string, any> {
  const safe: Record<string, any> = { ...settings };
  for (const key of SECRET_SETTINGS_KEYS) {
    delete safe[key];
  }
  return safe;
}

function sanitizeSettingsForClient(rawSettings: Record<string, any> | null | undefined): Record<string, any> {
  const s = rawSettings || {};
  const effectiveResendKey = (
    (s.resendApiKeyCleared ? s.resendApiKey : (s.resendApiKey || process.env.RESEND_API_KEY)) || ''
  ).trim();
  const effectiveSmtpPass = (
    (s.smtpPasswordCleared ? s.gmailAppPassword : (s.gmailAppPassword || s.smtpPassword || process.env.GMAIL_APP_PASSWORD || process.env.GOOGLE_APP_PASSWORD || process.env.SMTP_PASS)) || ''
  ).replace(/['"]/g, '').replace(/\s+/g, '').trim();

  const safe = stripSecretSettings(s);
  safe.resendApiKeyConfigured = effectiveResendKey.length >= 10;
  safe.smtpPasswordConfigured = effectiveSmtpPass.length >= 8;
  safe.gmailAppPasswordConfigured = effectiveSmtpPass.length >= 16;
  return safe;
}

async function saveSettingsToFirestore(settings: any): Promise<void> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb) return;
    const clean: any = {};
    for (const [k, v] of Object.entries(settings)) {
      if (typeof v !== 'function' && typeof v !== 'undefined') clean[k] = v;
    }
    const cleanWithMeta = { ...clean, _updatedAt: new Date().toISOString() };
    const publicSafeWithMeta = { ...stripSecretSettings(clean), _updatedAt: cleanWithMeta._updatedAt };
    await Promise.all([
      fsDb.collection('settings').doc('admin').set(cleanWithMeta, { merge: true }),
      fsDb.collection('settings').doc('site_config').set(publicSafeWithMeta, { merge: true })
    ]);
    console.log('[FIRESTORE] ✅ Settings saved to Firestore (admin & sanitized site_config)');
  } catch (err) {
    console.error('[FIRESTORE] ❌ Save failed:', err);
  }
}

async function loadSettingsFromFirestore(): Promise<Record<string, any> | null> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb) return null;
    const [adminSnap, emailSnap, siteSnap] = await Promise.all([
      fsDb.collection('settings').doc('admin').get(),
      fsDb.collection('settings').doc('email').get(),
      fsDb.collection('settings').doc('site_config').get()
    ]);

    const merged: Record<string, any> = {};
    if (siteSnap.exists) Object.assign(merged, stripSecretSettings(siteSnap.data() || {}));
    if (adminSnap.exists) Object.assign(merged, adminSnap.data() || {});
    if (emailSnap.exists) {
      const e = emailSnap.data() || {};
      if (e.provider) merged.emailProvider = e.provider;
      if (e.senderEmail) merged.resendFromEmail = e.senderEmail;
      if (e.adminEmail) merged.resendTargetEmail = e.adminEmail;
      if (e.smtpUser) merged.gmailUser = e.smtpUser;
      if (e.smtpHost) merged.smtpHost = e.smtpHost;
      if (e.smtpPort) merged.smtpPort = e.smtpPort;
      if (typeof e.resendApiKey === 'string' && e.resendApiKey.trim()) merged.resendApiKey = e.resendApiKey.trim();
      if (typeof e.smtpPassword === 'string' && e.smtpPassword.trim()) merged.gmailAppPassword = e.smtpPassword.trim();
      if (e.resendApiKeyCleared) merged.resendApiKeyCleared = true;
      if (e.smtpPasswordCleared) merged.smtpPasswordCleared = true;
    }

    if (Object.keys(merged).length > 0) {
      delete merged._updatedAt;
      console.log('[FIRESTORE] ✅ Settings loaded from Firestore');
      return merged;
    }
    console.log('[FIRESTORE] No saved settings in Firestore yet — using defaults');
    return null;
  } catch (err) {
    console.error('[FIRESTORE] ❌ Load failed:', err);
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────
// Problem Leads — Firestore Persistence
// ─────────────────────────────────────────────────────────────────
async function saveProblemLeadToFirestore(lead: any): Promise<boolean> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb || !lead?.id) return false;
    const clean: any = {};
    for (const [k, v] of Object.entries(lead)) {
      if (typeof v !== 'function' && typeof v !== 'undefined') clean[k] = v;
    }
    await fsDb.collection('inquiries').doc(String(lead.id)).set({
      ...clean,
      type: 'problem-lead',
      _updatedAt: new Date().toISOString()
    }, { merge: true });
    console.log(`[FIRESTORE] ✅ Problem lead saved: ${lead.id}`);
    return true;  } catch (err) {
    console.error(`[FIRESTORE] ❌ Problem lead save failed (${lead?.id}):`, err);
    return false;  }
}

async function deleteProblemLeadFromFirestore(id: string): Promise<boolean> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb || !id) return false;
    await fsDb.collection('inquiries').doc(String(id)).delete();
    console.log(`[FIRESTORE] ✅ Problem lead deleted: ${id}`);
    return true;  } catch (err) {
    console.error(`[FIRESTORE] ❌ Problem lead delete failed (${id}):`, err);
    return false;  }
}

async function loadProblemLeadsFromFirestore(): Promise<any[] | null> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb) return null;
    const snap = await fsDb.collection('inquiries').get();
    if (!snap.empty) {
      const items: any[] = [];
      snap.docs.forEach((d: any) => {
        const data = d.data();
        if (data.type === 'problem-lead' || d.id.startsWith('LEAD-PRB-')) {
          const item: any = { id: d.id, ...data };
          delete item._updatedAt;
          items.push(item);
        }
      });
      items.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
      return items;
    }
  } catch (err) {
    console.error('[FIRESTORE] ❌ Problem leads load failed:', err);
    return null;  }
  return [];
}

// ─────────────────────────────────────────────────────────────────
// Problem Solutions — Firestore Persistence
// ─────────────────────────────────────────────────────────────────
async function saveProblemSolutionsToFirestore(solutions: any[]): Promise<void> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb || !Array.isArray(solutions)) return;
    const cleanList = solutions.map(item => {
      const clean: any = {};
      for (const [k, v] of Object.entries(item)) {
        if (typeof v !== 'function' && typeof v !== 'undefined') clean[k] = v;
      }
      return clean;
    });
    await fsDb.collection('settings').doc('problem_solutions').set({
      items: cleanList,
      _updatedAt: new Date().toISOString()
    }, { merge: true });
    console.log(`[FIRESTORE] ✅ ${solutions.length} Problem solutions saved`);
  } catch (err) {
    console.error('[FIRESTORE] ❌ Problem solutions save failed:', err);
  }
}

// Tri-state: { exists, items } when the doc exists (items may be [] when the
// admin deleted every solution — that is a real empty list, NOT a reason to
// re-seed); null when the doc does not exist yet (first run — seeding is
// allowed) OR when the read failed (never seed on an error).
async function loadProblemSolutionsFromFirestore(): Promise<{ exists: boolean; items: any[] } | null> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb) return null;
    const snap = await fsDb.collection('settings').doc('problem_solutions').get();
    if (snap.exists) {
      const data: any = snap.data();
      const items = Array.isArray(data?.items) ? data.items : [];
      console.log(`[FIRESTORE] ✅ ${items.length} Problem solutions loaded from Firestore`);
      return { exists: true, items };
    }
    return { exists: false, items: [] };
  } catch (err) {
    console.error('[FIRESTORE] ❌ Problem solutions load failed:', err);
    return null;
  }
}

// ─────────────────────────────────────────────────────────────────
// Canonical Customer Email Normalization
// ─────────────────────────────────────────────────────────────────
function extractCustomerEmail(record: any): string {
  if (!record || typeof record !== 'object') return '';
  const candidates = [
    record.email,
    record.customerEmail,
    record.emailAddress,
    record.customer_email,
    record.clientEmail,
    record.contactEmail,
    record.userEmail
  ];
  for (const c of candidates) {
    if (typeof c === 'string') {
      const trimmed = c.trim();
      if (trimmed.length >= 5 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(trimmed)) {
        const lower = trimmed.toLowerCase();
        const invalidPlaceholders = ['not provided', 'no email', 'none', 'null', 'undefined', 'n/a'];
        if (!invalidPlaceholders.some(p => lower.includes(p))) {
          return trimmed;
        }
      }
    }
  }
  return '';
}

// ─────────────────────────────────────────────────────────────────
// Bookings & Inquiries — Firestore Persistence
// ─────────────────────────────────────────────────────────────────
async function saveBookingToFirestore(booking: any): Promise<void> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb || !booking?.id) return;
    const clean: any = {};
    for (const [k, v] of Object.entries(booking)) {
      if (typeof v !== 'function' && typeof v !== 'undefined') clean[k] = v;
    }

    // Canonicalize email across legacy fields
    const normalizedEmail = extractCustomerEmail(clean);
    if (normalizedEmail) {
      clean.email = normalizedEmail;
    } else {
      // CRITICAL: delete clean.email if empty so merge:true does NOT overwrite an existing email in Firestore!
      delete clean.email;
    }

    const cleanDoc = { ...clean, _updatedAt: new Date().toISOString() };
    await Promise.all([
      fsDb.collection('requests').doc(String(booking.id)).set(cleanDoc, { merge: true }),
      fsDb.collection('bookings').doc(String(booking.id)).set(cleanDoc, { merge: true }),
      fsDb.collection('serviceRequests').doc(String(booking.id)).set(cleanDoc, { merge: true })
    ]);
    console.log(`[FIRESTORE] ✅ Booking saved: ${booking.id} | HasEmail=${Boolean(clean.email)}`);
  } catch (err) {
    console.error(`[FIRESTORE] ❌ Booking save failed (${booking?.id}):`, err);
  }
}

async function deleteBookingFromFirestore(id: string): Promise<boolean> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb || !id) return false;
    // Also remove the per-booking shadow lead the client writes to
    // `inquiries` as `inq-<bookingId>` (api.ts submitServiceRequest), so a
    // deleted booking does not leave a phantom lead behind.
    await Promise.all([
      fsDb.collection('requests').doc(String(id)).delete(),
      fsDb.collection('bookings').doc(String(id)).delete(),
      fsDb.collection('serviceRequests').doc(String(id)).delete(),
      fsDb.collection('inquiries').doc(`inq-${String(id)}`).delete()
    ]);
    console.log(`[FIRESTORE] ✅ Booking deleted: ${id}`);
    return true;
  } catch (err) {
    console.error(`[FIRESTORE] ❌ Booking delete failed (${id}):`, err);
    return false;
  }
}

async function loadBookingsFromFirestore(): Promise<any[] | null> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb) return null;

    const [reqSnap, inqSnap, custSnap] = await Promise.all([
      fsDb.collection('requests').get(),
      fsDb.collection('inquiries').get().catch(() => null),
      fsDb.collection('customers').get().catch(() => null)
    ]);

    const inqDocs = inqSnap && !inqSnap.empty ? inqSnap.docs.map((d: any) => d.data()) : [];
    const custDocs = custSnap && !custSnap.empty ? custSnap.docs.map((d: any) => d.data()) : [];

    if (!reqSnap.empty) {
      const items: any[] = [];
      reqSnap.docs.forEach((d: any) => {
        const data = d.data();
        let email = extractCustomerEmail(data);
        let emailSource = email ? 'requests' : 'none';

        // Cross-reference linked inquiry if email not in requests doc
        if (!email && inqDocs.length > 0) {
          const phoneKey = (data.phone || data.whatsapp || '').replace(/\D/g, '');
          const matchingInq = inqDocs.find((i: any) => 
            i.bookingId === d.id || 
            (phoneKey.length >= 7 && (i.phone || '').replace(/\D/g, '') === phoneKey)
          );
          if (matchingInq) {
            email = extractCustomerEmail(matchingInq);
            if (email) emailSource = 'inquiries';
          }
        }

        // Cross-reference linked customer profile if still missing
        if (!email && custDocs.length > 0) {
          const phoneKey = (data.phone || data.whatsapp || '').replace(/\D/g, '');
          if (phoneKey.length >= 7) {
            const matchingCust = custDocs.find((c: any) => 
              (c.phone || '').replace(/\D/g, '') === phoneKey
            );
            if (matchingCust) {
              email = extractCustomerEmail(matchingCust);
              if (email) emailSource = 'customers';
            }
          }
        }

        const item: any = { 
          id: d.id, 
          ...data,
          email: email || undefined 
        };
        delete item._updatedAt;
        items.push(item);
      });
      items.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
      console.log(`[CUSTOMER-EMAIL] loadBookingsFromFirestore: ${items.length} total, ${items.filter((i: any) => i.email).length} with email`);
      return items;
    }
  } catch (err) {
    console.error('[FIRESTORE] ❌ Bookings load failed:', err);
    return null;  }
  return [];
}

async function saveInquiryToFirestore(inquiry: any): Promise<boolean> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb || !inquiry?.id) return false;
    const clean: any = {};
    for (const [k, v] of Object.entries(inquiry)) {
      if (typeof v !== 'function' && typeof v !== 'undefined') clean[k] = v;
    }
    const normalizedEmail = extractCustomerEmail(clean);
    if (normalizedEmail) {
      clean.email = normalizedEmail;
    } else {
      delete clean.email;
    }
    await fsDb.collection('inquiries').doc(String(inquiry.id)).set({
      ...clean,
      _updatedAt: new Date().toISOString()
    }, { merge: true });
    console.log(`[FIRESTORE] ✅ Inquiry saved: ${inquiry.id} | HasEmail=${Boolean(clean.email)}`);
    return true;
  } catch (err) {
    console.error(`[FIRESTORE] ❌ Inquiry save failed (${inquiry?.id}):`, err);
    return false;
  }
}

async function deleteInquiryFromFirestore(id: string): Promise<void> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb || !id) return;
    await fsDb.collection('inquiries').doc(String(id)).delete();
    console.log(`[FIRESTORE] ✅ Inquiry deleted: ${id}`);
  } catch (err) {
    console.error(`[FIRESTORE] ❌ Inquiry delete failed (${id}):`, err);
  }
}

async function loadInquiriesFromFirestore(): Promise<any[] | null> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb) return null;
    const snap = await fsDb.collection('inquiries').get();
    if (!snap.empty) {
      const items: any[] = [];
      snap.docs.forEach((d: any) => {
        const data = d.data();
        if (data.type !== 'problem-lead' && !d.id.startsWith('LEAD-PRB-')) {
          const item: any = { id: d.id, ...data };
          const normalizedEmail = extractCustomerEmail(data);
          if (normalizedEmail) {
            item.email = normalizedEmail;
          }
          delete item._updatedAt;
          items.push(item);
        }
      });
      items.sort((a, b) => new Date(b.createdAt || 0).getTime() - new Date(a.createdAt || 0).getTime());
      return items;
    }
  } catch (err) {
    console.error('[FIRESTORE] ❌ Inquiries load failed:', err);
    return null;  }
  return [];
}

// ─────────────────────────────────────────────────────────────────
// Services — Firestore Persistence
// ─────────────────────────────────────────────────────────────────
// Canonical service status vocabulary is 'active' | 'inactive' (audit F11).
// Older documents may still carry 'PUBLISHED'/'published'/'UNPUBLISHED'/
// 'ARCHIVED' etc. — normalize them on every read/write boundary so the rest
// of the code only ever sees the canonical values.
function normalizeServiceStatus(status: any): 'active' | 'inactive' {
  const s = String(status || 'active').toLowerCase();
  if (s === 'active' || s === 'published') return 'active';
  return 'inactive';
}

async function saveServiceToFirestore(service: any): Promise<boolean> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb || !service?.id) return false;
    const clean: any = {};
    for (const [k, v] of Object.entries(service)) {
      if (typeof v !== 'function' && typeof v !== 'undefined') clean[k] = v;
    }
    // Canonical status vocabulary (F11): never persist a legacy value.
    if ('status' in clean) clean.status = normalizeServiceStatus(clean.status);
    await fsDb.collection('services').doc(String(service.id)).set({
      ...clean,
      _updatedAt: new Date().toISOString()
    }, { merge: true });
    console.log(`[FIRESTORE] ✅ Service saved: ${service.id} (${service.title})`);
    return true;
  } catch (err) {
    console.error(`[FIRESTORE] ❌ Service save failed (${service?.id}):`, err);
    return false;
  }
}

async function deleteServiceFromFirestore(id: string): Promise<boolean> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb || !id) return false;

    // F6: resolve the REAL Firestore document id(s) before deleting. The id
    // an admin row carries may be a seed id (e.g. 'srv-...') or a `key`
    // while the Firestore document lives under a different id — deleting
    // doc(id) blindly then "verifying" doc(id) is how CMD survived: the
    // delete and the check both missed the real document. Resolve by direct
    // id, then by `key`, then by `title`; delete every document found.
    const targetIds = new Set<string>();
    const direct = await fsDb.collection('services').doc(String(id)).get();
    if (direct.exists) targetIds.add(direct.id);
    const byKey = await fsDb.collection('services').where('key', '==', String(id)).get();
    byKey.forEach((d: any) => targetIds.add(d.id));
    if (targetIds.size === 0) {
      const byTitle = await fsDb.collection('services').where('title', '==', String(id)).get();
      byTitle.forEach((d: any) => targetIds.add(d.id));
    }
    if (targetIds.size === 0) {
      console.error(`[FIRESTORE] ❌ Service delete: no Firestore document found for (${id}) — nothing deleted`);
      return false;
    }

    for (const docId of targetIds) {
      await fsDb.collection('services').doc(docId).delete();
    }
    // Verify every resolved document is actually gone — Firestore is the
    // authoritative store on Vercel (the local /tmp database.json is
    // ephemeral per cold start).
    for (const docId of targetIds) {
      const check = await fsDb.collection('services').doc(docId).get();
      if (check.exists) {
        console.error(`[FIRESTORE] ❌ Service delete did not remove (${docId}): document still exists`);
        return false;
      }
    }
    console.log(`[FIRESTORE] ✅ Service deleted: ${[...targetIds].join(', ')} (requested as ${id})`);
    return true;
  } catch (err) {
    console.error(`[FIRESTORE] ❌ Service delete failed (${id}):`, err);
    return false;
  }
}

async function loadServicesFromFirestore(): Promise<any[] | null> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb) return null;
    const snap = await fsDb.collection('services').get();
    if (!snap.empty) {
      const items: any[] = [];
      snap.docs.forEach((d: any) => {
        const data = d.data();
        const item: any = { id: d.id, ...data };
        // Normalize legacy statuses (PUBLISHED/published/…) to active/inactive.
        item.status = normalizeServiceStatus(item.status);
        delete item._updatedAt;
        items.push(item);
      });
      items.sort((a, b) => (a.order || 99) - (b.order || 99));
      return items;
    }
  } catch (err) {
    console.error('[FIRESTORE] ❌ Services load failed:', err);
    return null;  }
  return [];
}

// ─────────────────────────────────────────────────────────────────
// FAQs — Firestore Persistence
// ─────────────────────────────────────────────────────────────────
async function saveFaqToFirestore(faq: any): Promise<boolean> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb || !faq?.id) return false;
    const clean: any = {};
    for (const [k, v] of Object.entries(faq)) {
      if (typeof v !== 'function' && typeof v !== 'undefined') clean[k] = v;
    }
    await fsDb.collection('faq').doc(String(faq.id)).set({
      ...clean,
      _updatedAt: new Date().toISOString()
    }, { merge: true });
    console.log(`[FIRESTORE] ✅ FAQ saved: ${faq.id}`);
    return true;
  } catch (err) {
    console.error(`[FIRESTORE] ❌ FAQ save failed (${faq?.id}):`, err);
    return false;
  }
}

async function deleteFaqFromFirestore(id: string): Promise<void> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb || !id) return;
    await fsDb.collection('faq').doc(String(id)).delete();
    console.log(`[FIRESTORE] ✅ FAQ deleted: ${id}`);
  } catch (err) {
    console.error(`[FIRESTORE] ❌ FAQ delete failed (${id}):`, err);
  }
}

async function loadFaqsFromFirestore(): Promise<any[] | null> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb) return null;
    const snap = await fsDb.collection('faq').get();
    if (!snap.empty) {
      const items: any[] = [];
      snap.docs.forEach((d: any) => {
        const data = d.data();
        const item: any = { id: d.id, ...data };
        delete item._updatedAt;
        items.push(item);
      });
      return items;
    }
  } catch (err) {
    console.error('[FIRESTORE] ❌ FAQs load failed:', err);
    return null;  }
  return [];
}

// ─────────────────────────────────────────────────────────────────
// Case Studies — Firestore Persistence
// ─────────────────────────────────────────────────────────────────
async function saveCaseStudyToFirestore(cs: any): Promise<boolean> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb || !cs?.id) return false;
    const clean: any = {};
    for (const [k, v] of Object.entries(cs)) {
      if (typeof v !== 'function' && typeof v !== 'undefined') clean[k] = v;
    }
    await fsDb.collection('caseStudies').doc(String(cs.id)).set({
      ...clean,
      _updatedAt: new Date().toISOString()
    }, { merge: true });
    console.log(`[FIRESTORE] ✅ Case Study saved: ${cs.id}`);
    return true;  } catch (err) {
    console.error(`[FIRESTORE] ❌ Case Study save failed (${cs?.id}):`, err);
    return false;  }
}

async function deleteCaseStudyFromFirestore(id: string): Promise<void> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb || !id) return;
    await fsDb.collection('caseStudies').doc(String(id)).delete();
    console.log(`[FIRESTORE] ✅ Case Study deleted: ${id}`);
  } catch (err) {
    console.error(`[FIRESTORE] ❌ Case Study delete failed (${id}):`, err);
  }
}

async function loadCaseStudiesFromFirestore(): Promise<any[] | null> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb) return null;
    const snap = await fsDb.collection('caseStudies').get();
    if (!snap.empty) {
      const items: any[] = [];
      snap.docs.forEach((d: any) => {
        const data = d.data();
        const item: any = { id: d.id, ...data };
        delete item._updatedAt;
        items.push(item);
      });
      return items;
    }
  } catch (err) {
    console.error('[FIRESTORE] ❌ Case Studies load failed:', err);
    return null;  }
  return [];
}

// ─────────────────────────────────────────────────────────────────
// Customers — Firestore Persistence
// ─────────────────────────────────────────────────────────────────
async function saveCustomerToFirestore(cust: any): Promise<boolean> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb || !cust?.id) return false;
    const clean: any = {};
    for (const [k, v] of Object.entries(cust)) {
      if (typeof v !== 'function' && typeof v !== 'undefined') clean[k] = v;
    }
    await fsDb.collection('customers').doc(String(cust.id)).set({
      ...clean,
      _updatedAt: new Date().toISOString()
    }, { merge: true });
    console.log(`[FIRESTORE] ✅ Customer saved: ${cust.id} (${cust.name})`);
    return true;  } catch (err) {
    console.error(`[FIRESTORE] ❌ Customer save failed (${cust?.id}):`, err);
    return false;  }
}

async function deleteCustomerFromFirestore(id: string): Promise<boolean> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb || !id) return false;
    await fsDb.collection('customers').doc(String(id)).delete();
    console.log(`[FIRESTORE] ✅ Customer deleted: ${id}`);
    return true;
  } catch (err) {
    console.error(`[FIRESTORE] ❌ Customer delete failed (${id}):`, err);
    return false;
  }
}

async function loadCustomersFromFirestore(): Promise<any[] | null> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb) return null;
    const snap = await fsDb.collection('customers').get();
    if (!snap.empty) {
      const items: any[] = [];
      snap.docs.forEach((d: any) => {
        const data = d.data();
        const item: any = { id: d.id, ...data };
        delete item._updatedAt;
        items.push(item);
      });
      return items;
    }
  } catch (err) {
    console.error('[FIRESTORE] ❌ Customers load failed:', err);
    return null;  }
  return [];
}

// ─────────────────────────────────────────────────────────────────
// Page Sections & CMS — Firestore Persistence
// ─────────────────────────────────────────────────────────────────
async function savePageSectionsToFirestore(pageSections: any): Promise<void> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb || !pageSections) return;
    await fsDb.collection('settings').doc('page_sections').set({
      sections: pageSections,
      _updatedAt: new Date().toISOString()
    }, { merge: true });
    console.log('[FIRESTORE] ✅ Page sections saved to Firestore');
  } catch (err) {
    console.error('[FIRESTORE] ❌ Page sections save failed:', err);
  }
}

async function loadPageSectionsFromFirestore(): Promise<any | null> {
  try {
    const fsDb = getFirestoreInstance();
    if (!fsDb) return null;
    const snap = await fsDb.collection('settings').doc('page_sections').get();
    if (snap.exists) {
      const data: any = snap.data();
      if (data?.sections) {
        console.log('[FIRESTORE] ✅ Page sections loaded from Firestore');
        return data.sections;
      }
    }
  } catch (err) {
    console.error('[FIRESTORE] ❌ Page sections load failed:', err);
  }
  return null;
}

// --- SECURITY HARDENING MIDDLEWARE ---

// 1. Security Headers
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-XSS-Protection', '0');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  res.setHeader('Content-Security-Policy', "default-src 'self' https: data: blob: 'unsafe-inline' 'unsafe-eval';");
  next();
});

// 2. Simple In-Memory Rate Limiter for Sensitive/Auth/Submission Endpoints
function createRateLimiter(windowMs: number, maxRequests: number, message: string) {
  const limiterMap = new Map<string, { count: number; resetTime: number }>();
  return (req: express.Request, res: express.Response, next: express.NextFunction) => {
    // Skip rate limiting in local test runs if TEST_MODE is active
    if (process.env.TEST_MODE === 'true') return next();

    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    const now = Date.now();
    let record = limiterMap.get(ip);

    if (!record || now > record.resetTime) {
      record = { count: 1, resetTime: now + windowMs };
      limiterMap.set(ip, record);
      return next();
    }

    record.count++;
    if (record.count > maxRequests) {
      return res.status(429).json({
        success: false,
        message: message || 'Too many requests, please try again later.',
        retryAfter: Math.ceil((record.resetTime - now) / 1000)
      });
    }
    next();
  };
}

const authRateLimiter = createRateLimiter(15 * 60 * 1000, 15, 'Too many authentication attempts. Please try again later.');
const uploadRateLimiter = createRateLimiter(60 * 1000, 20, 'Upload rate limit exceeded. Please slow down.');
const publicApiRateLimiter = createRateLimiter(60 * 1000, 60, 'Too many requests. Please try again shortly.');

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: true, limit: '10mb' }));

const UPLOADS_DIR = IS_VERCEL
  ? path.join('/tmp', 'techfix_uploads')
  : path.join(process.cwd(), 'public', 'uploads');

// Shared Database Reference (declared early to prevent TDZ)
let db: any = null;

// Dynamic Getters for Resend Credentials & Notification Destination (allows dynamic Admin Panel updates)
export function getNotificationDestination(): string {
  return (
    db?.settings?.resendTargetEmail ||
    db?.settings?.email ||
    process.env.NOTIFICATION_TARGET_EMAIL ||
    process.env.NOTIFICATION_EMAIL ||
    "techfixpeshawar@gmail.com"
  );
}

export function getTechnicianPhone(): string {
  return (db?.settings as any)?.phoneNumber || process.env.BUSINESS_PHONE || "0327 5526107";
}

export function getTechnicianWhatsApp(): string {
  const raw = (db?.settings as any)?.whatsappNumber || process.env.BUSINESS_WHATSAPP || "923275526107";
  return raw.replace(/[^0-9]/g, '');
}

export function getResendApiKey(): string {
  if (db?.settings?.resendApiKeyCleared) {
    return (db?.settings?.resendApiKey || "").trim();
  }
  return (
    (db?.settings?.resendApiKey && String(db.settings.resendApiKey).trim()) ||
    (process.env.RESEND_API_KEY || "").trim()
  );
}

export function getResendFromEmail(): string {
  return (
    (db?.settings?.resendFromEmail && String(db.settings.resendFromEmail).trim()) ||
    process.env.RESEND_FROM ||
    "TechFix Support <onboarding@resend.dev>"
  );
}

export let NOTIFICATION_DESTINATION = "techfixpeshawar@gmail.com";
let lastSettingsSyncMs = 0;

export async function ensureFreshEmailSettings(forceRefresh = false): Promise<void> {
  await Promise.race([
    firestoreReady,
    new Promise(resolve => setTimeout(resolve, 3000))
  ]);

  const now = Date.now();
  if (!forceRefresh && now - lastSettingsSyncMs < 15000) {
    return;
  }

  try {
    const firestoreSettings = await loadSettingsFromFirestore();
    if (firestoreSettings && typeof firestoreSettings === 'object' && Object.keys(firestoreSettings).length > 0) {
      db.settings = { ...db.settings, ...firestoreSettings };
      // Areas have ONE source: the Firestore settings list. Without this the
      // server kept serving the seed areas while admin showed the edited list.
      if (Array.isArray(db.settings.serviceAreas) && db.settings.serviceAreas.length > 0) {
        db.serviceAreas = db.settings.serviceAreas;
      }
      NOTIFICATION_DESTINATION = getNotificationDestination();
    }
    lastSettingsSyncMs = Date.now();
  } catch (err) {
    console.warn('[FIRESTORE] Refresh settings note:', (err as any)?.message || err);
  }
}

// Email Anti-Spam Subject Sanitizer (removes heuristic spam triggers like [TEST], [URGENT], all-caps brackets)
export function sanitizeEmailSubject(rawSubject: string): string {
  if (!rawSubject) return "TechFix Peshawar On-Site Service Notification";
  let clean = rawSubject
    .replace(/\[VERIFIED TEST\]/gi, 'TechFix Verification Test:')
    .replace(/\[TEST\]/gi, 'TechFix Test:')
    .replace(/\[URGENT\]/gi, 'Priority Notice:')
    .replace(/\[CONFIRMED\]/gi, 'Appointment Confirmed:')
    .replace(/\[LEAD INQUIRY\]/gi, 'Customer Inquiry:')
    .replace(/\[RESENT INQUIRY\]/gi, 'Inquiry Update:')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return clean;
}

// Nodemailer SMTP Transporter (Supports Gmail 16-character App Passwords or Custom SMTP)
export function getEmailTransporter(customUser?: string, customPass?: string) {
  const host = process.env.SMTP_HOST || 'smtp.gmail.com';
  const port = parseInt(process.env.SMTP_PORT || '465', 10);
  const user = (customUser || (db?.settings as any)?.gmailUser || process.env.GMAIL_USER || process.env.SMTP_USER || "techfixpeshawar@gmail.com").trim();
  const rawPass = (customPass || (db?.settings as any)?.gmailAppPassword || process.env.GMAIL_APP_PASSWORD || process.env.SMTP_PASS || "").replace(/['"]/g, '').trim();
  const pass = rawPass ? rawPass.replace(/\s+/g, '') : '';

  if (user && pass && pass.length >= 8) {
    if (host && host !== 'smtp.gmail.com') {
      return nodemailer.createTransport({
        host,
        port,
        secure: port === 465,
        auth: { user, pass },
        connectionTimeout: 10000,
        greetingTimeout: 10000
      });
    } else {
      return nodemailer.createTransport({
        host: 'smtp.gmail.com',
        port: 465,
        secure: true,
        auth: { user, pass },
        connectionTimeout: 10000,
        greetingTimeout: 10000
      });
    }
  }
  return null;
}

// CAN-SPAM & Primary Inbox Deliverability Compliant Footer
function generateEmailFooterHtml(recipientEmail?: string) {
  return `
  <!-- Primary Inbox & Authenticity Verification Footer -->
  <div style="background-color:#090d16; padding:20px 24px; text-align:center; border-top:1px solid #1e293b; font-size:11px; color:#64748b; line-height:1.6;">
    <p style="margin:0 0 6px 0; font-weight:700; color:#cbd5e1; letter-spacing:0.3px;">
      TechFix On-Site Computer Support & Hardware Diagnostics
    </p>
    <p style="margin:0 0 6px 0; color:#94a3b8;">
      University Town, Saddar & Hayatabad, Peshawar, Khyber Pakhtunkhwa, Pakistan • Helpline: +92 327 5526107
    </p>
    <p style="margin:0; font-size:10px; color:#64748b;">
      Authentic transactional service notification${recipientEmail ? ` for ${recipientEmail}` : ''}. To guarantee delivery directly to your Primary Inbox, please mark this message as "Not Spam" or add this sender to your Google Contacts.
    </p>
  </div>
  `;
}

// Branded HTML Email Generator
// Customer auto-reply: sent to the CLIENT (never the admin) after a booking
// or query is received. Says the request is in progress, asks the client to
// wait, and echoes back their submitted Name / Problem / Location so they
// can check we understood them.
function generateCustomerAutoReplyHtml({
  clientName,
  clientEmail,
  referenceId,
  subject,
  service,
  message,
  area,
  phone
}: {
  clientName: string;
  clientEmail?: string;
  referenceId: string;
  subject?: string;
  service?: string;
  message: string;
  area?: string;
  phone?: string;
}) {
  const esc = (v: string) => String(v || '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
  const safeName = esc(clientName || 'Valued Customer');
  const safeRef = esc(referenceId);
  const safeSubject = esc(subject || service || 'Computer Service');
  const safeService = esc(service || subject || 'Computer Service');
  const safeArea = esc(area || 'Peshawar');
  const safePhone = esc(phone || '');
  const safeMessage = esc(message);
  return `
  <!DOCTYPE html>
  <html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="X-UA-Compatible" content="IE=edge">
    <title>We received your request - TechFix Peshawar</title>
    <style type="text/css">
      body, table, td, p, a { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
      table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
      @media only screen and (max-width: 600px) {
        .email-card { width: 100% !important; max-width: 100% !important; border-radius: 0 !important; }
        .email-pad { padding: 16px !important; }
        .header-pad { padding: 20px 16px !important; }
        .row-label { display: block !important; width: 100% !important; padding: 4px 0 2px 0 !important; font-size: 12px; color: #94a3b8 !important; }
        .row-value { display: block !important; width: 100% !important; padding: 0 0 10px 0 !important; font-size: 14px !important; }
        .btn-item { display: block !important; width: 100% !important; margin: 0 0 10px 0 !important; box-sizing: border-box !important; text-align: center !important; padding: 14px 20px !important; }
      }
    </style>
  </head>
  <body style="margin:0; padding:20px 0; background-color:#0b1120; font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color:#f1f5f9;">
    <div class="email-card" style="max-width:600px; margin:0 auto; background-color:#0f172a; border-radius:16px; overflow:hidden; border:1px solid #1e293b; box-shadow:0 20px 25px -5px rgba(0, 0, 0, 0.5);">
      <div class="header-pad" style="background: linear-gradient(135deg, #0284c7, #0f766e); padding: 28px 24px; text-align: center; border-bottom: 2px solid #38bdf8;">
        <div style="display:inline-block; background-color:rgba(15, 23, 42, 0.7); color:#38bdf8; font-size:11px; font-weight:bold; letter-spacing:1.5px; text-transform:uppercase; padding:4px 12px; border-radius:9999px; margin-bottom:10px; border:1px solid rgba(56, 189, 248, 0.4);">
          ✓ REQUEST RECEIVED
        </div>
        <h1 style="margin:0; font-size:22px; font-weight:800; color:#ffffff; letter-spacing:-0.5px;">
          TechFix Peshawar • We've Got Your Request
        </h1>
        <p style="margin:6px 0 0 0; font-size:13px; color:#cbd5e1;">
          Reliable On-Site Computer Support in Peshawar
        </p>
      </div>
      <div class="email-pad" style="padding: 28px 24px;">
        <p style="margin:0 0 16px 0; font-size:15px; color:#e2e8f0; line-height:1.6;">
          Hello <strong>${safeName}</strong>,
        </p>
        <div style="background-color:rgba(56, 189, 248, 0.08); border:1px solid rgba(56, 189, 248, 0.35); border-radius:10px; padding:14px 16px; margin-bottom:20px; font-size:14px; line-height:1.6; color:#bae6fd;">
          <strong>Your request is in progress.</strong> Please wait — we will respond as soon as possible.
        </div>
        <p style="margin:0 0 20px 0; font-size:14px; color:#94a3b8; line-height:1.6;">
          Thank you for contacting TechFix Peshawar. We have received your request and our technician, <strong>Safiullah</strong>, will review it and get back to you shortly. Here is a copy of what you submitted, so you can check we understood you correctly:
        </p>
        <table style="width:100%; border-collapse:collapse; margin-bottom:20px; font-size:14px;">
          <tbody>
            <tr style="border-bottom:1px solid #1e293b;">
              <td class="row-label" style="padding:10px 0; color:#94a3b8; width:140px;">Your Name:</td>
              <td class="row-value" style="padding:10px 0; color:#f8fafc; font-weight:bold;">${safeName}</td>
            </tr>
            <tr style="border-bottom:1px solid #1e293b;">
              <td class="row-label" style="padding:10px 0; color:#94a3b8;">Reference ID:</td>
              <td class="row-value" style="padding:10px 0; color:#38bdf8; font-weight:bold; font-family:monospace;">${safeRef}</td>
            </tr>
            <tr style="border-bottom:1px solid #1e293b;">
              <td class="row-label" style="padding:10px 0; color:#94a3b8;">Service / Topic:</td>
              <td class="row-value" style="padding:10px 0; color:#fbbf24; font-weight:bold;">${safeService}</td>
            </tr>
            <tr>
              <td class="row-label" style="padding:10px 0; color:#94a3b8;">Location / Area:</td>
              <td class="row-value" style="padding:10px 0; color:#f1f5f9; font-weight:bold;">${safeArea} (Peshawar)</td>
            </tr>
          </tbody>
        </table>
        <div style="background-color:#1e293b; border-radius:10px; padding:14px 16px; margin-bottom:24px; border:1px solid #334155;">
          <div style="font-size:11px; font-weight:bold; color:#94a3b8; text-transform:uppercase; margin-bottom:6px;">
            Your Problem / Message
          </div>
          <div style="font-size:13px; color:#e2e8f0; line-height:1.5; white-space:pre-wrap;">${safeMessage}</div>
        </div>
        <div style="background-color:rgba(14, 165, 233, 0.08); border:1px solid rgba(14, 165, 233, 0.3); border-radius:10px; padding:14px 16px; margin-bottom:24px; font-size:13px; line-height:1.6; color:#bae6fd;">
          <strong>What happens next?</strong> Safiullah will call or WhatsApp you at <strong>${safePhone || 'your phone number'}</strong> to discuss the problem and confirm a visit. If you need us sooner, message us on WhatsApp any time.
        </div>
        <div style="text-align:center; padding-top:6px;">
          <a class="btn-item" href="https://wa.me/923275526107?text=${encodeURIComponent(`Hello Safiullah! I submitted a request (${safeRef}) — ${safeSubject}.`)}" style="display:inline-block; background-color:#059669; color:#ffffff; text-decoration:none; padding:12px 24px; font-weight:700; border-radius:10px; font-size:14px; box-shadow:0 4px 14px rgba(5, 150, 105, 0.4);">
            💬 Chat with Us on WhatsApp (0327 5526107)
          </a>
        </div>
      </div>
      ${generateEmailFooterHtml(clientEmail)}
    </div>
  </body>
  </html>
  `;
}

// Branded HTML Email Generator
function generateBrandedEmailHtml({
  clientName,
  fullName,
  title,
  badge,
  email,
  phone,
  whatsapp,
  subject,
  service,
  budget,
  message,
  area,
  urgency
}: {
  clientName?: string;
  fullName?: string;
  title?: string;
  badge?: string;
  email?: string;
  phone: string;
  whatsapp?: string;
  subject?: string;
  service?: string;
  budget?: string;
  message: string;
  area?: string;
  urgency?: string;
  [key: string]: any;
}) {
  const effectiveClientName = clientName || fullName || 'Valued Customer';
  const cleanPhone = (phone || '').replace(/[^0-9]/g, '');
  const waNumber = (whatsapp || cleanPhone).startsWith('0')
    ? '92' + (whatsapp || cleanPhone).slice(1)
    : (whatsapp || cleanPhone).startsWith('+')
    ? (whatsapp || cleanPhone).slice(1)
    : (whatsapp || cleanPhone);
  const waReplyLink = `https://wa.me/${waNumber}?text=${encodeURIComponent(`Hello ${clientName}, this is Safiullah from TechFix Peshawar following up on your inquiry about ${subject || service || 'computer service'}.`)}`;
  const mailtoLink = email ? `mailto:${email}?subject=${encodeURIComponent(`Re: ${subject || service || 'Computer Service Inquiry - TechFix Peshawar'}`)}&body=${encodeURIComponent(`Hello ${clientName},\n\nThank you for contacting TechFix Peshawar regarding your request.\n\n`)}` : '';

  return `
  <!DOCTYPE html>
  <html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="X-UA-Compatible" content="IE=edge">
    <title>Customer Lead Inquiry - TechFix Peshawar</title>
    <style type="text/css">
      body, table, td, p, a { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
      table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
      @media only screen and (max-width: 600px) {
        .email-card { width: 100% !important; max-width: 100% !important; border-radius: 0 !important; }
        .email-pad { padding: 16px !important; }
        .header-pad { padding: 20px 16px !important; }
        .row-label { display: block !important; width: 100% !important; padding: 4px 0 2px 0 !important; font-size: 12px !important; color: #94a3b8 !important; }
        .row-value { display: block !important; width: 100% !important; padding: 0 0 10px 0 !important; font-size: 14px !important; }
        .btn-container { display: block !important; width: 100% !important; }
        .btn-item { display: block !important; width: 100% !important; margin: 0 0 10px 0 !important; box-sizing: border-box !important; text-align: center !important; padding: 14px 20px !important; }
      }
      @media only screen and (min-width: 601px) and (max-width: 768px) {
        .email-card { width: 94% !important; max-width: 620px !important; }
        .email-pad { padding: 22px 20px !important; }
      }
    </style>
  </head>
  <body style="margin:0; padding:20px 0; background-color:#0b1120; font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color:#f1f5f9;">
    <div class="email-card" style="max-width:600px; margin:0 auto; background-color:#0f172a; border-radius:16px; overflow:hidden; border:1px solid #1e293b; box-shadow:0 20px 25px -5px rgba(0, 0, 0, 0.5);">
      
      <!-- Brand Header Badge -->
      <div class="header-pad" style="background: linear-gradient(135deg, #0284c7, #0f766e); padding: 28px 24px; text-align: center; border-bottom: 2px solid #38bdf8;">
        <span style="display:inline-block; background-color:rgba(15, 23, 42, 0.6); color:#38bdf8; font-size:11px; font-weight:bold; letter-spacing:1.5px; text-transform:uppercase; padding:4px 12px; border-radius:9999px; margin-bottom:10px; border:1px solid rgba(56, 189, 248, 0.4);">
          ⚡ TECHFIX PESHAWAR • NEW INQUIRY ALERT
        </span>
        <h1 style="margin:0; font-size:22px; font-weight:800; color:#ffffff; letter-spacing:-0.5px;">
          Customer Lead & Contact Inquiry
        </h1>
        <p style="margin:6px 0 0 0; font-size:13px; color:#cbd5e1;">
          Direct On-Site Support • Peshawar, Khyber Pakhtunkhwa
        </p>
      </div>

      <!-- Main Content -->
      <div class="email-pad" style="padding: 28px 24px;">
        
        <!-- Summary Callout -->
        <div style="background-color:#1e293b; border-radius:12px; padding:16px 20px; margin-bottom:24px; border-left:4px solid #38bdf8;">
          <div style="font-size:11px; font-weight:bold; text-transform:uppercase; letter-spacing:1px; color:#94a3b8; margin-bottom:4px;">
            Subject / Service Requested
          </div>
          <div style="font-size:17px; font-weight:bold; color:#38bdf8;">
            ${subject || service || 'General Computer Repair / Service Query'}
          </div>
        </div>

        <!-- Details Table -->
        <table style="width:100%; border-collapse:collapse; margin-bottom:24px; font-size:14px;">
          <tbody>
            <tr style="border-bottom:1px solid #1e293b;">
              <td class="row-label" style="padding:10px 0; color:#94a3b8; width:150px; font-weight:600;">Client Name:</td>
              <td class="row-value" style="padding:10px 0; color:#ffffff; font-weight:700;">${effectiveClientName}</td>
            </tr>
            <tr style="border-bottom:1px solid #1e293b;">
              <td class="row-label" style="padding:10px 0; color:#94a3b8; font-weight:600;">Email:</td>
              <td class="row-value" style="padding:10px 0;">
                ${email ? `<a href="mailto:${email}" style="color:#38bdf8; text-decoration:none; font-weight:600;">${email}</a>` : '<span style="color:#64748b;">Not provided</span>'}
              </td>
            </tr>
            <tr style="border-bottom:1px solid #1e293b;">
              <td class="row-label" style="padding:10px 0; color:#94a3b8; font-weight:600;">Phone / WhatsApp:</td>
              <td class="row-value" style="padding:10px 0;">
                <a href="tel:${phone}" style="color:#34d399; text-decoration:none; font-weight:bold; margin-right:12px;">${phone}</a>
                <a href="${waReplyLink}" style="display:inline-block; font-size:11px; background-color:#065f46; color:#a7f3d0; padding:2px 8px; border-radius:6px; text-decoration:none; font-weight:bold;">WhatsApp</a>
              </td>
            </tr>
            <tr style="border-bottom:1px solid #1e293b;">
              <td class="row-label" style="padding:10px 0; color:#94a3b8; font-weight:600;">Subject / Service:</td>
              <td class="row-value" style="padding:10px 0; color:#f1f5f9; font-weight:600;">${subject || service || 'Computer Diagnostics & Support'}</td>
            </tr>
            <tr style="border-bottom:1px solid #1e293b;">
              <td class="row-label" style="padding:10px 0; color:#94a3b8; font-weight:600;">Budget / Quote:</td>
              <td class="row-value" style="padding:10px 0; color:#fbbf24; font-weight:bold;">${budget || 'Pending On-Site Inspection (From Rs. 500)'}</td>
            </tr>
            <tr style="border-bottom:1px solid #1e293b;">
              <td class="row-label" style="padding:10px 0; color:#94a3b8; font-weight:600;">Location / Area:</td>
              <td class="row-value" style="padding:10px 0; color:#f1f5f9;">${area || 'Peshawar'}</td>
            </tr>
            <tr>
              <td class="row-label" style="padding:10px 0; color:#94a3b8; font-weight:600;">Submitted Time:</td>
              <td class="row-value" style="padding:10px 0; color:#38bdf8; font-weight:bold;">${getPeshawarDateTimeString()} (PKT, UTC+5)</td>
            </tr>
          </tbody>
        </table>

        <!-- Message / Details Box -->
        <div style="background-color:#1e293b; border-radius:12px; padding:18px 20px; margin-bottom:28px; border:1px solid #334155;">
          <div style="font-size:11px; font-weight:bold; text-transform:uppercase; letter-spacing:1px; color:#94a3b8; margin-bottom:8px;">
            Message & Problem Description
          </div>
          <div style="font-size:14px; line-height:1.6; color:#e2e8f0; white-space:pre-wrap;">${message}</div>
        </div>

        <!-- High Contrast CTA Action Buttons -->
        <div class="btn-container" style="text-align:center; padding:10px 0 10px 0;">
          ${email ? `
            <a class="btn-item" href="${mailtoLink}" style="display:inline-block; background-color:#2563eb; color:#ffffff; text-decoration:none; padding:12px 24px; font-weight:700; border-radius:10px; font-size:14px; margin:6px; box-shadow:0 4px 14px rgba(37, 99, 235, 0.4);">
              ✉️ Reply Directly to Client
            </a>
          ` : ''}
          <a class="btn-item" href="${waReplyLink}" style="display:inline-block; background-color:#059669; color:#ffffff; text-decoration:none; padding:12px 24px; font-weight:700; border-radius:10px; font-size:14px; margin:6px; box-shadow:0 4px 14px rgba(5, 150, 105, 0.4);">
            💬 Chat on WhatsApp
          </a>
        </div>

      </div>

      ${generateEmailFooterHtml(NOTIFICATION_DESTINATION)}

    </div>
  </body>
  </html>
  `;
}

// Plain-Text Email Fallback
function generateBrandedEmailText({
  clientName,
  email,
  phone,
  subject,
  service,
  budget,
  message,
  area
}: any) {
  return `
========================================
⚡ TECHFIX PESHAWAR - NEW LEAD INQUIRY
========================================

Client Name:    ${clientName}
Email:          ${email || 'Not provided'}
Phone/WhatsApp: ${phone}
Area/Location:  ${area || 'Peshawar'}
Subject:        ${subject || service || 'Computer Repair Inquiry'}
Budget:         ${budget || 'Pending Inspection'}
Submitted At:   ${getPeshawarDateTimeString()} (PKT, UTC+5)

MESSAGE / DETAILS:
${message}

Reply via Email:    mailto:${email || ''}
WhatsApp Direct:    https://wa.me/${(phone || '').replace(/[^0-9]/g, '')}
========================================
  `.trim();
}

// Appointment Confirmation Email for Customer
function generateAppointmentConfirmedEmailHtml({
  booking,
  scheduledTime
}: {
  booking: any;
  scheduledTime: string;
}) {
  const techWa = getTechnicianWhatsApp();
  const techPhone = getTechnicianPhone();
  const waTechLink = `https://wa.me/${techWa}?text=${encodeURIComponent(`Hello Safiullah! I received my appointment confirmation (#${booking.id}) for ${scheduledTime}.`)}`;

  return `
  <!DOCTYPE html>
  <html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="X-UA-Compatible" content="IE=edge">
    <title>Appointment Confirmed - TechFix Peshawar</title>
    <style type="text/css">
      body, table, td, p, a { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
      table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
      @media only screen and (max-width: 600px) {
        .email-card { width: 100% !important; max-width: 100% !important; border-radius: 0 !important; }
        .email-pad { padding: 16px !important; }
        .header-pad { padding: 20px 16px !important; }
        .row-label { display: block !important; width: 100% !important; padding: 4px 0 2px 0 !important; font-size: 12px !important; color: #94a3b8 !important; }
        .row-value { display: block !important; width: 100% !important; padding: 0 0 10px 0 !important; font-size: 14px !important; }
        .btn-container { display: block !important; width: 100% !important; }
        .btn-item { display: block !important; width: 100% !important; margin: 0 0 10px 0 !important; box-sizing: border-box !important; text-align: center !important; padding: 14px 20px !important; }
      }
      @media only screen and (min-width: 601px) and (max-width: 768px) {
        .email-card { width: 94% !important; max-width: 620px !important; }
        .email-pad { padding: 22px 20px !important; }
      }
    </style>
  </head>
  <body style="margin:0; padding:20px 0; background-color:#0b1120; font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color:#f1f5f9;">
    <div class="email-card" style="max-width:600px; margin:0 auto; background-color:#0f172a; border-radius:16px; overflow:hidden; border:1px solid #1e293b; box-shadow:0 20px 25px -5px rgba(0, 0, 0, 0.5);">
      
      <!-- Brand Header -->
      <div class="header-pad" style="background: linear-gradient(135deg, #059669, #0284c7); padding: 28px 24px; text-align: center; border-bottom: 2px solid #10b981;">
        <span style="display:inline-block; background-color:rgba(15, 23, 42, 0.7); color:#34d399; font-size:11px; font-weight:bold; letter-spacing:1.5px; text-transform:uppercase; padding:5px 14px; border-radius:9999px; margin-bottom:10px; border:1px solid rgba(52, 211, 153, 0.4);">
          ✓ APPOINTMENT SCHEDULED & CONFIRMED
        </span>
        <h1 style="margin:0; font-size:22px; font-weight:800; color:#ffffff; letter-spacing:-0.5px;">
          TechFix Peshawar • On-Site Service Confirmed
        </h1>
        <p style="margin:6px 0 0 0; font-size:13px; color:#e0e7ff;">
          Computer Science & Hardware Specialist • Direct Doorstep Support
        </p>
      </div>

      <!-- Main Notification Body -->
      <div class="email-pad" style="padding: 28px 24px;">
        <p style="margin:0 0 16px 0; font-size:15px; color:#e2e8f0; line-height:1.6;">
          Hello <strong>${booking.fullName}</strong>,
        </p>
        
        <!-- Big Green Confirmation Banner -->
        <div style="background: linear-gradient(135deg, rgba(5, 150, 105, 0.15), rgba(14, 165, 233, 0.1)); border: 1px solid rgba(52, 211, 153, 0.4); border-radius: 12px; padding: 18px 20px; margin-bottom: 24px;">
          <div style="font-size: 12px; font-weight: bold; text-transform: uppercase; color: #34d399; margin-bottom: 6px;">
            Technician Arrival Confirmation
          </div>
          <div style="font-size: 16px; font-weight: 700; color: #ffffff; line-height: 1.5;">
            Your scheduled appointment is confirmed! Our technician will arrive at:
          </div>
          <div style="font-size: 20px; font-weight: 800; color: #38bdf8; margin-top: 8px; font-family: monospace;">
            📅 ${scheduledTime}
          </div>
          <div style="font-size: 13px; color: #94a3b8; margin-top: 6px;">
            Service Area: <strong style="color: #f1f5f9;">${booking.area} (Peshawar)</strong>
          </div>
        </div>

        <!-- Reference ID Card -->
        <div style="background-color:#1e293b; border-radius:10px; padding:14px 16px; margin-bottom:20px; border-left:4px solid #10b981;">
          <div style="display:flex; justify-content:space-between; align-items:center;">
            <div>
              <div style="font-size:11px; font-weight:bold; text-transform:uppercase; color:#94a3b8;">Booking Reference ID</div>
              <div style="font-size:18px; font-weight:bold; color:#38bdf8; font-family:monospace; margin-top:2px;">${booking.id}</div>
            </div>
            <div style="text-align:right;">
              <span style="background-color:rgba(16, 185, 129, 0.2); color:#34d399; font-size:11px; font-weight:bold; padding:4px 10px; border-radius:6px; border:1px solid rgba(52, 211, 153, 0.3);">CONFIRMED</span>
            </div>
          </div>
        </div>

        <!-- Appointment Full Breakdown Table -->
        <table style="width:100%; border-collapse:collapse; margin-bottom:24px; font-size:14px;">
          <tbody>
            <tr style="border-bottom:1px solid #1e293b;">
              <td class="row-label" style="padding:10px 0; color:#94a3b8; width:150px;">Customer:</td>
              <td class="row-value" style="padding:10px 0; color:#f8fafc; font-weight:bold;">${booking.fullName}</td>
            </tr>
            ${booking.email ? `
            <tr style="border-bottom:1px solid #1e293b;">
              <td class="row-label" style="padding:10px 0; color:#94a3b8;">Customer Email:</td>
              <td class="row-value" style="padding:10px 0; color:#38bdf8; font-weight:600;"><a href="mailto:${booking.email}" style="color:#38bdf8; text-decoration:none;">${booking.email}</a></td>
            </tr>
            ` : ''}
            <tr style="border-bottom:1px solid #1e293b;">
              <td class="row-label" style="padding:10px 0; color:#94a3b8;">Primary Phone:</td>
              <td class="row-value" style="padding:10px 0; color:#38bdf8; font-weight:bold;"><a href="tel:${booking.phone}" style="color:#38bdf8; text-decoration:none;">${booking.phone}</a></td>
            </tr>
            <tr style="border-bottom:1px solid #1e293b;">
              <td class="row-label" style="padding:10px 0; color:#94a3b8;">WhatsApp:</td>
              <td class="row-value" style="padding:10px 0; color:#34d399; font-weight:bold;">${booking.whatsapp || booking.phone}</td>
            </tr>
            <tr style="border-bottom:1px solid #1e293b;">
              <td class="row-label" style="padding:10px 0; color:#94a3b8;">Area / Sector:</td>
              <td class="row-value" style="padding:10px 0; color:#f8fafc; font-weight:bold;">${booking.area} (Peshawar)</td>
            </tr>
            <tr style="border-bottom:1px solid #1e293b;">
              <td class="row-label" style="padding:10px 0; color:#94a3b8;">Service Required:</td>
              <td class="row-value" style="padding:10px 0; color:#fbbf24; font-weight:bold;">${booking.serviceRequired}</td>
            </tr>
            <tr style="border-bottom:1px solid #1e293b;">
              <td class="row-label" style="padding:10px 0; color:#94a3b8;">Device & Model:</td>
              <td class="row-value" style="padding:10px 0; color:#f8fafc;">${booking.deviceType} ${booking.computerBrandModel ? `— ${booking.computerBrandModel}` : ''}</td>
            </tr>
            <tr style="border-bottom:1px solid #1e293b;">
              <td class="row-label" style="padding:10px 0; color:#94a3b8;">Preferred Schedule:</td>
              <td class="row-value" style="padding:10px 0; color:#cbd5e1;">${booking.preferredDate} (${booking.preferredTime})</td>
            </tr>
            <tr style="border-bottom:1px solid #1e293b;">
              <td class="row-label" style="padding:10px 0; color:#94a3b8;">Confirmed Schedule:</td>
              <td class="row-value" style="padding:10px 0; color:#34d399; font-weight:bold;">${scheduledTime}</td>
            </tr>
            <tr style="border-bottom:1px solid #1e293b;">
              <td class="row-label" style="padding:10px 0; color:#94a3b8;">Urgency:</td>
              <td class="row-value" style="padding:10px 0; color:${booking.urgency === 'Urgent' ? '#f87171' : '#f8fafc'}; font-weight:bold;">${(booking.urgency || 'NORMAL').toUpperCase()}</td>
            </tr>
            <tr style="border-bottom:1px solid #1e293b;">
              <td class="row-label" style="padding:10px 0; color:#94a3b8;">Important Data:</td>
              <td class="row-value" style="padding:10px 0; color:#f8fafc;">${booking.containsImportantData || 'NO'}</td>
            </tr>
            <tr>
              <td class="row-label" style="padding:10px 0; color:#94a3b8;">Submitted Time:</td>
              <td class="row-value" style="padding:10px 0; color:#38bdf8; font-weight:bold;">${getPeshawarDateTimeString(booking.createdAt)} (PKT)</td>
            </tr>
          </tbody>
        </table>

        <!-- Problem Description Note -->
        <div style="background-color:#1e293b; border-radius:10px; padding:14px 16px; margin-bottom:24px; border:1px solid #334155;">
          <div style="font-size:11px; font-weight:bold; color:#94a3b8; text-transform:uppercase; margin-bottom:6px;">
            Diagnosed Problem / Job Notes
          </div>
          <div style="font-size:13px; color:#e2e8f0; line-height:1.5; white-space:pre-wrap;">${booking.problemDescription}</div>
        </div>

        <!-- Direct Reply / Action Buttons -->
        <div class="btn-container" style="text-align:center; padding:10px 0;">
          <a class="btn-item" href="${waTechLink}" style="display:inline-block; background-color:#059669; color:#ffffff; text-decoration:none; padding:12px 24px; font-weight:700; border-radius:10px; font-size:14px; margin:6px; box-shadow:0 4px 14px rgba(5, 150, 105, 0.4);">
            💬 Reply on WhatsApp
          </a>
          <a class="btn-item" href="tel:${techPhone.replace(/\s+/g, '')}" style="display:inline-block; background-color:#2563eb; color:#ffffff; text-decoration:none; padding:12px 24px; font-weight:700; border-radius:10px; font-size:14px; margin:6px; box-shadow:0 4px 14px rgba(37, 99, 235, 0.4);">
            📞 Call Technician (${techPhone})
          </a>
        </div>

      </div>

      ${generateEmailFooterHtml(booking.email)}

    </div>
  </body>
  </html>
  `;
}

// Technician Contact Notification Email for Customer
function generateTechnicianContactEmailHtml({
  booking,
  technicianNote
}: {
  booking: any;
  technicianNote?: string;
}) {
  const techWa = getTechnicianWhatsApp();
  const techPhone = getTechnicianPhone();
  const waTechLink = `https://wa.me/${techWa}?text=${encodeURIComponent(`Hello Safiullah! I received your message regarding my service request (#${booking.id}).`)}`;

  return `
  <!DOCTYPE html>
  <html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="X-UA-Compatible" content="IE=edge">
    <title>Technician Contacting You - TechFix Peshawar</title>
    <style type="text/css">
      body, table, td, p, a { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
      table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
      @media only screen and (max-width: 600px) {
        .email-card { width: 100% !important; max-width: 100% !important; border-radius: 0 !important; }
        .email-pad { padding: 16px !important; }
        .header-pad { padding: 20px 16px !important; }
        .row-label { display: block !important; width: 100% !important; padding: 4px 0 2px 0 !important; font-size: 12px !important; color: #94a3b8 !important; }
        .row-value { display: block !important; width: 100% !important; padding: 0 0 10px 0 !important; font-size: 14px !important; }
        .btn-container { display: block !important; width: 100% !important; }
        .btn-item { display: block !important; width: 100% !important; margin: 0 0 10px 0 !important; box-sizing: border-box !important; text-align: center !important; padding: 14px 20px !important; }
      }
      @media only screen and (min-width: 601px) and (max-width: 768px) {
        .email-card { width: 94% !important; max-width: 620px !important; }
        .email-pad { padding: 22px 20px !important; }
      }
    </style>
  </head>
  <body style="margin:0; padding:20px 0; background-color:#0b1120; font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color:#f1f5f9;">
    <div class="email-card" style="max-width:600px; margin:0 auto; background-color:#0f172a; border-radius:16px; overflow:hidden; border:1px solid #1e293b; box-shadow:0 20px 25px -5px rgba(0, 0, 0, 0.5);">
      
      <!-- Header -->
      <div class="header-pad" style="background: linear-gradient(135deg, #2563eb, #0284c7); padding: 28px 24px; text-align: center; border-bottom: 2px solid #38bdf8;">
        <span style="display:inline-block; background-color:rgba(15, 23, 42, 0.7); color:#38bdf8; font-size:11px; font-weight:bold; letter-spacing:1.5px; text-transform:uppercase; padding:5px 14px; border-radius:9999px; margin-bottom:10px; border:1px solid rgba(56, 189, 248, 0.4);">
          ⚡ TECHNICIAN UPDATE • CONTACT INITIATED
        </span>
        <h1 style="margin:0; font-size:22px; font-weight:800; color:#ffffff; letter-spacing:-0.5px;">
          TechFix Peshawar • Service Update
        </h1>
        <p style="margin:6px 0 0 0; font-size:13px; color:#bae6fd;">
          Direct Follow-up on Your Computer Service Request
        </p>
      </div>

      <!-- Body -->
      <div class="email-pad" style="padding: 28px 24px;">
        <p style="margin:0 0 16px 0; font-size:15px; color:#e2e8f0; line-height:1.6;">
          Hello <strong>${booking.fullName}</strong>,
        </p>

        <!-- Message Box -->
        <div style="background: linear-gradient(135deg, rgba(37, 99, 235, 0.15), rgba(14, 165, 233, 0.1)); border: 1px solid rgba(56, 189, 248, 0.4); border-radius: 12px; padding: 18px 20px; margin-bottom: 24px;">
          <div style="font-size: 16px; font-weight: 700; color: #ffffff; line-height: 1.5;">
            Our technician is contacting you! Please check your WhatsApp or incoming calls.
          </div>
          <p style="font-size: 13px; color: #94a3b8; margin: 8px 0 0 0; line-height: 1.6;">
            We have reached out to your phone / WhatsApp number: <strong style="color:#38bdf8;">${booking.phone}</strong>.
          </p>
        </div>

        ${technicianNote ? `
        <!-- Custom Technician Note -->
        <div style="background-color:#1e293b; border-radius:10px; padding:16px; margin-bottom:20px; border-left:4px solid #38bdf8;">
          <div style="font-size:11px; font-weight:bold; text-transform:uppercase; color:#94a3b8; margin-bottom:6px;">
            Note from Head Technician (Safiullah):
          </div>
          <div style="font-size:14px; color:#f1f5f9; line-height:1.6; font-style:italic;">
            "${technicianNote}"
          </div>
        </div>
        ` : ''}

        <!-- Booking Details -->
        <div style="background-color:#0b1120; border-radius:10px; padding:16px; margin-bottom:24px; border:1px solid #1e293b;">
          <table style="width:100%; border-collapse:collapse; font-size:13px;">
            <tbody>
              <tr>
                <td class="row-label" style="padding:6px 0; color:#94a3b8; width:140px;">Booking Ref ID:</td>
                <td class="row-value" style="padding:6px 0; color:#38bdf8; font-weight:bold; font-family:monospace;">${booking.id}</td>
              </tr>
              <tr>
                <td class="row-label" style="padding:6px 0; color:#94a3b8;">Service:</td>
                <td class="row-value" style="padding:6px 0; color:#fbbf24; font-weight:bold;">${booking.serviceRequired}</td>
              </tr>
              <tr>
                <td class="row-label" style="padding:6px 0; color:#94a3b8;">Device:</td>
                <td class="row-value" style="padding:6px 0; color:#f8fafc;">${booking.deviceType} ${booking.computerBrandModel ? `— ${booking.computerBrandModel}` : ''}</td>
              </tr>
              <tr>
                <td class="row-label" style="padding:6px 0; color:#94a3b8;">Location:</td>
                <td class="row-value" style="padding:6px 0; color:#f8fafc;">${booking.area} (Peshawar)</td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- Direct CTA Buttons -->
        <div class="btn-container" style="text-align:center; padding:10px 0;">
          <a class="btn-item" href="${waTechLink}" style="display:inline-block; background-color:#059669; color:#ffffff; text-decoration:none; padding:12px 24px; font-weight:700; border-radius:10px; font-size:14px; margin:6px; box-shadow:0 4px 14px rgba(5, 150, 105, 0.4);">
            💬 Chat on WhatsApp
          </a>
          <a class="btn-item" href="tel:${techPhone.replace(/\s+/g, '')}" style="display:inline-block; background-color:#2563eb; color:#ffffff; text-decoration:none; padding:12px 24px; font-weight:700; border-radius:10px; font-size:14px; margin:6px; box-shadow:0 4px 14px rgba(37, 99, 235, 0.4);">
            📞 Call Technician (${techPhone})
          </a>
        </div>

      </div>

      ${generateEmailFooterHtml(booking.email)}

    </div>
  </body>
  </html>
  `;
}

// Multi-Provider Email Notification Waterfall (True Bidirectional Auto-Failover via unified emailService)
export async function sendNotificationEmail({
  to,
  from,
  apiKey,
  preferredProvider,
  gmailUser,
  gmailAppPassword,
  subject,
  html,
  text,
  lead,
  disableFailover
}: {
  to?: string;
  from?: string;
  apiKey?: string;
  preferredProvider?: 'resend' | 'gmail_smtp' | 'auto';
  gmailUser?: string;
  gmailAppPassword?: string;
  subject: string;
  html?: string;
  text?: string;
  lead?: any;
  leadType?: string;
  leadName?: string;
  disableFailover?: boolean;
  [key: string]: any;
}): Promise<{
  success: boolean;
  status: 'sent' | 'failed' | 'activation_needed' | 'credentials_pending';
  provider: 'resend' | 'smtp' | 'formsubmit' | 'logged';
  sentTo: string;
  sentAt: string;
  messageId?: string;
  error?: string;
  failoverNote?: string;
  smtpError?: string;
  resendError?: string;
}> {
  await ensureFreshEmailSettings();

  const recipient = to || getNotificationDestination();
  const replyTo = (lead && typeof lead.email === 'string' && lead.email.includes('@'))
    ? lead.email.trim()
    : undefined;

  const result = await dispatchUnifiedEmail({
    to: recipient,
    from,
    subject,
    html,
    text,
    replyTo,
    preferredProvider,
    customResendKey: apiKey,
    customGmailUser: gmailUser,
    customGmailPass: gmailAppPassword,
    disableFailover,
    inMemorySettings: db?.settings
  });

  if (!result.success) {
    console.log(`[SAFE LOGGING FALLBACK] Email details preserved in server logs for ${result.sentTo}`);
  }

  return result;
}

// Backward compatibility alias for booking alerts
async function dispatchEmail(options: {
  to?: string;
  subject: string;
  html?: string;
  text: string;
}) {
  const result = await sendNotificationEmail({
    to: options.to,
    subject: options.subject,
    html: options.html,
    text: options.text
  });
  return {
    success: result.success,
    delivered: result.status === 'sent',
    provider: result.provider,
    status: result.status,
    messageId: result.messageId,
    recipient: result.sentTo,
    error: result.error
  };
}

// Helper for atomic file persistence
function ensureDbDirectory() {
  try {
    const dir = path.dirname(DB_FILE);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true });
    }
    if (!fs.existsSync(UPLOADS_DIR)) {
      fs.mkdirSync(UPLOADS_DIR, { recursive: true });
    }
  } catch (err) {
    // Read-only filesystem guard on serverless platforms (e.g. Vercel)
  }
}

const defaultData = {
  settings: {
    whatsappNumber: "923275526107",
    phoneNumber: "+92 327 5526107",
    email: "techfixpeshawar@gmail.com",
    serviceCity: "Peshawar, Khyber Pakhtunkhwa, Pakistan",
    businessHours: "Monday – Saturday: 9:00 AM – 8:30 PM (Urgent On-Site Visits Available)",
    visitFeeStarting: "From Rs. 500",
    bulkQuoteNote: "Custom discounted tier for 5+ PCs with deployment script & hardware imaging",
    technicianName: "Safiullah",
    technicianTitle: "Computer Science & Cybersecurity Specialist",
    technicianInstitution: "University of Agriculture, Peshawar",
    technicianExperience: "5+ Years Practical Windows & Hardware Experience",
    technicianBio: "Hi, I'm Safiullah. I'm a student at the University of Agriculture, Peshawar, currently developing my knowledge in Computer Science and Cybersecurity. I also have around 5 years of practical experience working with computers, Windows systems, troubleshooting, OS installation, migration, and recovery. I started this service because computer problems shouldn't force people to waste an entire day travelling to a repair shop.",
    technicianPhoto: "/uploads/technician-portrait-1789213477063.jpg",
    socialX: "https://x.com/safiullah",
    socialLinkedin: "https://linkedin.com/in/safiullah",
    socialTiktok: "https://tiktok.com/@safiullah_tech",
    socialFacebook: "https://facebook.com/peshawaronlinepc"
  },
  services: [
    {
      id: "srv-win-install",
      key: "windows-installation",
      title: "Fast Windows Installation & Setup",
      shortDesc: "Clean, stable Windows 10 & 11 installation with proper drivers, essential runtimes, and performance tuning.",
      fullDesc: "I install and configure genuine Windows on compatible laptops and desktop computers. Every setup includes partition preparation, correct manufacturer drivers, critical security patches, and full hardware verification.",
      priceStarting: "From Rs. 1,500",
      priceNote: "Depends on SSD/HDD, hardware condition, and required data transfer",
      turnaround: "45 – 90 mins (depends on SSD/USB/Hardware)",
      icon: "Monitor",
      status: "active",
      order: 1,
      workflow: [
        "1. Backup Important Data & User Files",
        "2. Clean Partitioning & Windows Installation",
        "3. Official Hardware Drivers (Chipset, GPU, Audio, Wi-Fi)",
        "4. Critical Windows Security Updates",
        "5. System Configuration & Bloatware Removal",
        "6. Hardware Stability & Temperature Test"
      ]
    },
    {
      id: "srv-os-migration",
      key: "os-migration",
      title: "Make Your Old Computer Feel Faster (HDD → SSD)",
      shortDesc: "Breathe new life into sluggish laptops and PCs by upgrading to high-speed solid-state storage.",
      fullDesc: "Many older computers use traditional hard disk drives (HDDs) that bottleneck every click. Upgrading your system drive to an SSD provides dramatic responsiveness improvements. When appropriate, I migrate your entire existing Windows installation to the SSD without starting from zero.",
      priceStarting: "From Rs. 2,000",
      priceNote: "Excludes SSD cost or customer-supplied SSD; includes cloning/migration & optimization",
      turnaround: "1 – 2 hours",
      icon: "HardDrive",
      status: "active",
      order: 2,
      workflow: [
        "1. Old HDD Health & Sector Integrity Check",
        "2. Clone/Migrate Windows Partition Directly to SSD",
        "3. Align 4K Partitions & Optimize TRIM Support",
        "4. Configure Old HDD as Secondary Storage Drive",
        "5. Fast Startup Benchmark & Boot Verification"
      ]
    },
    {
      id: "srv-data-recovery",
      key: "data-recovery",
      title: "Data Recovery Assistance",
      shortDesc: "Lost files? Stop before you format. Sector-level safety, disk imaging, and non-destructive recovery.",
      fullDesc: "When files or partitions disappear, immediate caution is critical. Writing new data or reinstalling Windows overwrites deleted sectors permanently. We assess drive condition, create sector-by-sector clones, and perform non-destructive recovery from the image.",
      priceStarting: "Diagnostic / Quote",
      priceNote: "No charge if drive is physically unreadable and referred to specialized cleanroom lab",
      turnaround: "Diagnostic within 30 mins",
      icon: "ShieldAlert",
      status: "active",
      order: 3,
      warningNote: "DO NOT FORMAT THE DRIVE. DO NOT INSTALL WINDOWS ON IT. DO NOT COPY NEW FILES. Recovery depends on drive condition and whether data was overwritten.",
      workflow: [
        "1. Stop Drive Usage & Prevent Sector Overwrites",
        "2. Non-Destructive S.M.A.R.T. Health Diagnostic",
        "3. Create Raw Bit-by-Bit Drive Image/Clone",
        "4. Attempt Logical Carving & File Recovery from Clone",
        "5. Safe Export to Verified External Drive"
      ]
    },
    {
      id: "srv-bsod-diagnosis",
      key: "blue-screen",
      title: "Blue Screen / BSOD Real Cause Diagnosis",
      shortDesc: "Stop blindly reformatting. We pinpoint the exact driver, memory error, or hardware failure.",
      fullDesc: "A Blue Screen of Death is a symptom, not a mystery that always requires reformatting. We analyze minidump logs, test RAM sticks for bit-flip faults, check SSD health, and monitor thermals to fix the root cause permanently.",
      priceStarting: "From Rs. 1,500",
      priceNote: "Includes crash dump analysis, RAM stress test, and thermal check",
      turnaround: "45 – 75 mins",
      icon: "Cpu",
      status: "active",
      order: 4,
      diagnosticSteps: [
        "1. Read Stop Error Code & Minidump Crash Stack",
        "2. Isolate Conflicting Drivers or Windows Patches",
        "3. Multi-Pass RAM Memory Stress Test",
        "4. Storage Sector Integrity & Cable Health Check",
        "5. CPU/GPU Thermal Throttling & Thermal Paste Check",
        "6. Target Component Repair & 30-Minute Stress Test"
      ]
    },
    {
      id: "srv-win-repair",
      key: "windows-repair",
      title: "Windows Startup & Boot Repair",
      shortDesc: "Stuck in Automatic Repair loop, corrupted BCD, or failing updates? We repair without losing your files.",
      fullDesc: "Repair first when appropriate; reinstall only when strictly necessary. We fix broken Boot Configuration Data (BCD), repair corrupted system files with DISM/SFC, and resolve update rollback loops.",
      priceStarting: "From Rs. 1,500",
      priceNote: "Priority on preserving customer applications and desktop data",
      turnaround: "40 – 60 mins",
      icon: "Wrench",
      status: "active",
      order: 5,
      workflow: [
        "1. Boot to Recovery Environment & Check BCD",
        "2. Rebuild EFI / Bootloader Partitions",
        "3. Offline DISM & System File Checker (SFC)",
        "4. Registry Hive Restoration from RegBack / VSS",
        "5. Normal Boot Verification & Update Cleanup"
      ]
    },
    {
      id: "srv-slow-computer",
      key: "slow-computer",
      title: "Slow Computer & Thermal Overhaul",
      shortDesc: "In-depth diagnostic to eliminate bottlenecks, startup bloat, malware, and thermal throttling.",
      fullDesc: "Why is your computer crawling? We inspect hardware bottlenecks, analyze storage read/write performance, eliminate background resource hogs, check for stealth malware, and clean out dust/thermal barriers.",
      priceStarting: "From Rs. 1,200",
      priceNote: "Transparent diagnosis: if an SSD is needed, we inform you honestly",
      turnaround: "45 – 60 mins",
      icon: "Gauge",
      status: "active",
      order: 6,
      workflow: [
        "1. Check Storage Health & Real Read/Write Speed",
        "2. RAM Capacity vs. Workload Pagefile Stress",
        "3. Startup Background Tasks & Services Optimization",
        "4. Thermal Throttling & Fan RPM Verification",
        "5. Malware & Unwanted Browser Extension Removal",
        "6. Final Performance Benchmark Report"
      ]
    },
    {
      id: "srv-software-drivers",
      key: "software-setup",
      title: "Software, Drivers & Printer Configuration",
      shortDesc: "Clean setup of essential everyday tools, network printers, OEM drivers, and productivity suites.",
      fullDesc: "Setup your computer right. We install official manufacturer device drivers, configure network or USB printers, configure secure browsers, PDF tools, and legitimate customer software. Strictly no pirated or cracked software.",
      priceStarting: "From Rs. 1,000",
      priceNote: "Per machine or bundled with Windows installation",
      turnaround: "30 – 45 mins",
      icon: "Layers",
      status: "active",
      order: 7
    },
    {
      id: "srv-account-recovery",
      key: "account-access",
      title: "Authorized Windows Account Access Help",
      shortDesc: "Legitimate troubleshooting for forgotten local accounts and BitLocker recovery key guidance.",
      fullDesc: "Locked out of your authorized device? We provide authorized troubleshooting for forgotten local Windows accounts, PIN corruption, and assist with official Microsoft Account / BitLocker recovery portal access. Customer proof of ownership required.",
      priceStarting: "From Rs. 1,500",
      priceNote: "Verification of authorization required. Encrypted drives require your recovery key.",
      turnaround: "30 – 45 mins",
      icon: "KeyRound",
      status: "active",
      order: 8
    },
    {
      id: "srv-bulk-deployment",
      key: "bulk-windows",
      title: "Bulk Windows Deployment (5 to 50+ PCs)",
      shortDesc: "Rapid imaging, driver packages, and standardized Windows deployment for offices, schools & labs.",
      fullDesc: "For small offices, computer academies, school labs, and organizations. Instead of spending days installing PCs one by one, we deploy standardized, clean Windows images with automated driver packs and configured lab profiles.",
      priceStarting: "Custom Quote",
      priceNote: "Volume tier discounts based on machine quantity (5, 10, 20, 50+ PCs)",
      turnaround: "Scheduled by batch / weekend availability",
      icon: "Building2",
      status: "active",
      order: 9
    }
  ],
  serviceAreas: [
    "University Town",
    "Hayatabad (Phases 1 to 7)",
    "Peshawar Cantt & Saddar",
    "Warsak Road & Near Areas",
    "Board Bazar & Jamrud Road",
    "Agriculture University Campus & Hostels",
    "Peshawar University Campus",
    "Ring Road / Charsadda Road",
    "Gulbahar & City Environs",
    "Dalazak Road & Landi Arbab",
    "Kohat Road & Defense Colony",
    "Danishabad & Rahatabad",
    "Tehkal & Pishtakhara"
  ],
  faqs: [
    {
      id: "faq-1",
      question: "Do you come directly to my home or office in Peshawar?",
      answer: "Yes! That is the core foundation of our service: 'We come to you.' You do not need to unplug cables, pack your desktop or laptop into a bag, or navigate busy traffic to drop your PC at a market shop. We bring our diagnostic tools, installation media, and equipment right to your location."
    },
    {
      id: "faq-2",
      question: "How does the on-site computer service work?",
      answer: "It's simple: 1) Contact us via WhatsApp or submit our quick online booking form. 2) Explain your PC issue. 3) We agree on a convenient day and time. 4) The technician visits your location, tests the machine in front of you, diagnoses the root cause, and resolves it after your direct approval."
    },
    {
      id: "faq-3",
      question: "How long does a Windows installation take?",
      answer: "We focus on fast, thorough installations without cutting corners. On modern computers with an SSD and USB 3.0, clean installation, official drivers, and essential software typically take around 45 to 60 minutes. On older mechanical HDDs, slower processors, or systems requiring large data transfers, it may take 75 to 90 minutes."
    },
    {
      id: "faq-4",
      question: "Can you move my existing Windows and files from an HDD to a new SSD?",
      answer: "Yes, this is one of our most popular services! If your current Windows installation and HDD sectors are healthy, we clone your entire operating system, programs, and desktop directly onto the SSD. Your system boots in seconds with all files intact. If the old drive has severe bad sectors or corruption, we advise on safe data backup followed by a clean setup."
    },
    {
      id: "faq-5",
      question: "Can you recover my deleted or lost files?",
      answer: "Recovery is possible in many cases, provided the sectors where the files were stored have not been overwritten by new data. We utilize non-destructive drive imaging and recovery software. However, we are completely transparent: if a hard drive is physically damaged (clicking noises, dropped, burnt PCB, head failure), it requires a specialized cleanroom laboratory."
    },
    {
      id: "faq-6",
      question: "What should I do immediately if I accidentally deleted important files or formatted a drive?",
      answer: "STOP USING THE COMPUTER IMMEDIATELY. Do not copy new files, do not download software onto that drive, and do not reinstall Windows. Any new data written to the drive can permanently overwrite the deleted sectors. Turn off the computer and contact us right away for an on-site assessment."
    },
    {
      id: "faq-7",
      question: "Can you fix Blue Screen (BSOD) errors without deleting all my files?",
      answer: "Absolutely. Many repair shops take the lazy approach of immediately formatting your PC for a Blue Screen. A Blue Screen is merely a symptom. We analyze the Windows minidump crash log, test RAM modules with memtest, inspect drive S.M.A.R.T. health, and update faulty drivers to resolve the actual cause while preserving your data."
    },
    {
      id: "faq-8",
      question: "Do you install pirated or cracked software?",
      answer: "No. As a Computer Science and Cybersecurity learner, I strictly do not install cracked, keygen, or pirated software. Cracked software frequently bundles trojans, cryptocurrency miners, and backdoor rootkits that compromise your personal data, banking credentials, and system stability."
    },
    {
      id: "faq-9",
      question: "Can you help if I forgot my Windows account password?",
      answer: "We provide authorized local account recovery and PIN troubleshooting for verified owners of the computer. For encrypted drives (like BitLocker), access strictly requires the official BitLocker recovery key or authenticated Microsoft Account."
    },
    {
      id: "faq-10",
      question: "Do you provide bulk Windows installation and setup for offices, schools, and labs?",
      answer: "Yes. For organizations with 5, 10, 20, or 50+ computers, we utilize standardized imaging and deployment methods so your entire lab or office is configured uniformly with drivers, networking, and software in a fraction of the time. Request a bulk quote through our form or WhatsApp."
    }
  ],
  caseStudies: [
    {
      id: "case-1",
      title: "University Town: Laptop Boot Loop & Corrupted BCD Fixed Without Data Loss",
      customerType: "Home User",
      deviceInfo: "Dell Inspiron 15 (5000 Series)",
      date: "Feb 2026",
      problem: "Laptop rebooting constantly in Automatic Repair loop after a forced Windows update shutdown.",
      diagnosis: "Damaged EFI partition and corrupted Boot Configuration Data. Drive S.M.A.R.T. health tested 100% healthy.",
      solution: "Rebuilt EFI bootloader via command line recovery environment, repaired corrupted system files with offline SFC & DISM.",
      result: "Windows booted normally within 35 minutes with 100% of customer university thesis files and desktop intact."
    },
    {
      id: "case-2",
      title: "Hayatabad Phase 4: Mechanical HDD to NVMe SSD Upgrade & System Migration",
      customerType: "Business / Home Office",
      deviceInfo: "HP Pavilion Desktop Tower",
      date: "Jan 2026",
      problem: "PC taking 4.5 minutes to boot, 100% disk usage freeze during basic document work.",
      diagnosis: "Aging 1TB mechanical hard drive with slow read/write latency bottlenecking system performance.",
      solution: "Installed 500GB high-speed SSD, cloned existing Windows 11 installation and programs directly, aligned partitions, and formatted old HDD as secondary storage.",
      result: "Boot time dropped from 4.5 minutes down to 11 seconds. Customer maintained all existing software licenses and desktop settings."
    }
  ],
  websiteContent: {
    heroHeadline: "Professional On-Site Computer Support in Peshawar",
    heroSubheadline: "Don't disconnect cables and waste hours in traffic. We come to your home or office with diagnostic tools, Windows setup media, SSD upgrades, and honest solutions.",
    announcementActive: true,
    announcementText: "⚡ Urgent same-day on-site computer diagnostics available across University Town, Hayatabad, Cantt & Saddar.",
    ctaButtonText: "Book On-Site Service",
    metaTitle: "Peshawar On-Site Computer Support | Windows & PC Troubleshooting",
    metaDescription: "Professional on-site computer support, Windows setup, SSD upgrades, BSOD troubleshooting, and data recovery assistance delivered at your home or office in Peshawar.",
    metaKeywords: "computer repair peshawar, windows installation peshawar, ssd upgrade, on-site pc technician hayatabad, university town",
    footerBio: "Independent on-site technical assistance by Safiullah — Computer Science & Cybersecurity practitioner in Peshawar.",
    disclaimerText: "Windows is a registered trademark of Microsoft Corporation. We operate as an independent on-site computer support provider in Peshawar."
  },
  categories: [
    { id: "cat-1", title: "Windows & Boot Issues", serviceCount: 3 },
    { id: "cat-2", title: "Speed & Hardware Upgrades", serviceCount: 2 },
    { id: "cat-3", title: "Data Recovery & Security", serviceCount: 2 },
    { id: "cat-4", title: "Software & Peripherals", serviceCount: 1 },
    { id: "cat-5", title: "Bulk & Institutional Deployment", serviceCount: 1 }
  ],
  media: [
    {
      id: "media-1",
      name: "technician.jpg",
      url: "/uploads/technician-portrait-1789213477063.jpg",
      dataUrl: "",
      size: "245 KB",
      type: "image/jpeg",
      uploadedAt: "2026-02-15T10:00:00.000Z",
      usedIn: "Technician Profile"
    }
  ],
  customers: [
    {
      id: "cust-1",
      name: "Saad Khan",
      email: "saad.khan@gmail.com",
      phone: "0313 4567891",
      whatsapp: "0313 4567891",
      area: "University Town",
      totalBookings: 1,
      totalSpent: "Pending",
      lastServiceDate: "Today",
      notes: "Student at UET Peshawar. Device has critical exam files.",
      devices: ["Dell XPS 15"]
    },
    {
      id: "cust-2",
      name: "Dr. Tariq Mahmood",
      email: "tariq.mahmood@yahoo.com",
      phone: "0333 9123456",
      whatsapp: "0333 9123456",
      area: "Hayatabad Phase 4",
      totalBookings: 1,
      totalSpent: "Pending",
      lastServiceDate: "Today",
      notes: "Wants on-site SSD clone without reinstalling medical records software.",
      devices: ["HP Pavilion Desktop"]
    },
    {
      id: "cust-3",
      name: "Ayesha Rehman",
      phone: "0321 8765432",
      whatsapp: "0321 8765432",
      area: "Peshawar Cantt & Saddar",
      totalBookings: 1,
      totalSpent: "Pending",
      lastServiceDate: "Today",
      notes: "Needs clean genuine Windows 11 with BitLocker key setup.",
      devices: ["Lenovo ThinkPad T480"]
    },
    {
      id: "cust-4",
      name: "Irfan Ullah",
      phone: "0300 5544332",
      whatsapp: "0300 5544332",
      area: "Board Bazar & Jamrud Road",
      totalBookings: 1,
      totalSpent: "Pending",
      lastServiceDate: "Today",
      notes: "Automatic repair loop after update.",
      devices: ["Asus TUF Gaming"]
    },
    {
      id: "cust-5",
      name: "Engr. Bilal Shinwari",
      phone: "0345 9988776",
      whatsapp: "0345 9988776",
      area: "Danishabad & Rahatabad",
      totalBookings: 1,
      totalSpent: "Rs. 1,500 Quoted",
      lastServiceDate: "Yesterday",
      notes: "Thermal throttling during CAD rendering.",
      devices: ["Lenovo Legion 5"]
    },
    {
      id: "cust-6",
      name: "Professor Khalid",
      phone: "0301 2233445",
      whatsapp: "0301 2233445",
      area: "Agriculture University Campus",
      totalBookings: 2,
      totalSpent: "Rs. 3,000",
      lastServiceDate: "Today",
      notes: "Faculty member. Clean Windows installation confirmed for today 2:30 PM.",
      devices: ["HP EliteBook 840 G6"]
    },
    {
      id: "cust-7",
      name: "Zubair Khan",
      phone: "0315 9988112",
      whatsapp: "0315 9988112",
      area: "University Town",
      totalBookings: 1,
      totalSpent: "Rs. 2,500",
      lastServiceDate: "3 days ago",
      notes: "512GB NVMe SSD upgrade completed successfully.",
      devices: ["HP Envy x360"]
    }
  ],
  activityLogs: [
    {
      id: "log-1",
      action: "System Initialized",
      details: "Admin CMS loaded with official Peshawar on-site service catalog",
      timestamp: new Date().toISOString(),
      user: "Safiullah (Admin)"
    },
    {
      id: "log-2",
      action: "Booking Confirmed",
      details: "Confirmed on-site visit for Professor Khalid at Agriculture University (Today 2:30 PM)",
      timestamp: new Date(Date.now() - 3600000).toISOString(),
      user: "Safiullah (Admin)"
    },
    {
      id: "log-3",
      action: "Price Updated",
      details: "Verified standard transparent starting price Rs. 1,500 for Clean Windows Setup",
      timestamp: new Date(Date.now() - 7200000).toISOString(),
      user: "Safiullah (Admin)"
    }
  ],
  bookings: [
    // 4 NEW Requests
    {
      id: "PSH-NEW-101",
      createdAt: new Date().toISOString(),
      fullName: "Saad Khan",
      phone: "0313 4567891",
      whatsapp: "0313 4567891",
      area: "University Town",
      deviceType: "Laptop",
      computerBrandModel: "Dell XPS 15 (9500)",
      serviceRequired: "Blue Screen / BSOD Real Cause Diagnosis",
      problemDescription: "Getting random blue screen crashes with error IRQL_NOT_LESS_OR_EQUAL whenever I launch Chrome or Adobe Premiere. Need urgent help before exam submission.",
      preferredDate: new Date().toISOString().split('T')[0],
      preferredTime: "Morning (10 AM - 1 PM)",
      urgency: "Urgent",
      containsImportantData: "YES",
      status: "NEW",
      adminNotes: "Client called earlier. Needs dump analysis. Recommended not writing new data."
    },
    {
      id: "PSH-NEW-102",
      createdAt: new Date(Date.now() - 1800000).toISOString(),
      fullName: "Dr. Tariq Mahmood",
      phone: "0333 9123456",
      whatsapp: "0333 9123456",
      area: "Hayatabad (Phase 4)",
      deviceType: "Desktop",
      computerBrandModel: "HP Pavilion Desktop Core i5",
      serviceRequired: "Make Your Old Computer Feel Faster (HDD → SSD)",
      problemDescription: "Desktop computer is terribly slow since last month. Takes almost 5 minutes to boot. Want to upgrade to SSD and keep all patient clinic management files intact without reinstalling.",
      preferredDate: new Date().toISOString().split('T')[0],
      preferredTime: "Afternoon (1 PM - 5 PM)",
      urgency: "Normal",
      containsImportantData: "YES",
      status: "NEW",
      adminNotes: "Can clone directly to 500GB SSD on-site. Quoted Rs. 2,000 service fee."
    },
    {
      id: "PSH-NEW-103",
      createdAt: new Date(Date.now() - 3600000).toISOString(),
      fullName: "Ayesha Rehman",
      phone: "0321 8765432",
      whatsapp: "0321 8765432",
      area: "Peshawar Cantt & Saddar",
      deviceType: "Laptop",
      computerBrandModel: "Lenovo ThinkPad T480",
      serviceRequired: "Fast Windows Installation & Setup",
      problemDescription: "Recently purchased used laptop from market. Want clean genuine Windows 11 installation with all official Lenovo Vantage drivers, Wi-Fi drivers, and browser setup.",
      preferredDate: new Date().toISOString().split('T')[0],
      preferredTime: "Evening (5 PM - 8 PM)",
      urgency: "Normal",
      containsImportantData: "NO",
      status: "NEW",
      adminNotes: "Quick clean installation with driver pack. Estimated 50 mins."
    },
    {
      id: "PSH-NEW-104",
      createdAt: new Date(Date.now() - 5400000).toISOString(),
      fullName: "Irfan Ullah",
      phone: "0300 5544332",
      whatsapp: "0300 5544332",
      area: "Board Bazar & Jamrud Road",
      deviceType: "Laptop",
      computerBrandModel: "Asus TUF Gaming FX505",
      serviceRequired: "Windows Startup & Boot Repair",
      problemDescription: "Laptop turned off during Windows update and now displays 'Preparing Automatic Repair' and black screen. Do not want to format my college assignments.",
      preferredDate: new Date().toISOString().split('T')[0],
      preferredTime: "Morning (10 AM - 1 PM)",
      urgency: "Urgent",
      containsImportantData: "YES",
      status: "NEW",
      adminNotes: "Bootloader / EFI repair candidate. Data preserved."
    },

    // 2 PENDING Bookings (Contacted, awaiting time confirmation)
    {
      id: "PSH-PND-201",
      createdAt: new Date(Date.now() - 86400000).toISOString(),
      fullName: "Engr. Bilal Shinwari",
      phone: "0345 9988776",
      whatsapp: "0345 9988776",
      area: "Danishabad & Rahatabad",
      deviceType: "Laptop",
      computerBrandModel: "Lenovo Legion 5 AMD Ryzen 7",
      serviceRequired: "Slow Computer & Thermal Overhaul",
      problemDescription: "Fans running at maximum speed loudly. Laptop gets burning hot when running AutoCAD. Likely needs heatsink dust cleaning and fresh thermal paste application.",
      preferredDate: new Date(Date.now() + 86400000).toISOString().split('T')[0],
      preferredTime: "Morning (10 AM - 1 PM)",
      urgency: "Normal",
      containsImportantData: "NO",
      status: "CONTACTED",
      adminNotes: "Spoke via WhatsApp. He will confirm when his engineering shift ends."
    },
    {
      id: "PSH-PND-202",
      createdAt: new Date(Date.now() - 90000000).toISOString(),
      fullName: "Farooq Shah",
      phone: "0312 3344556",
      whatsapp: "0312 3344556",
      area: "Rahatabad",
      deviceType: "Desktop",
      computerBrandModel: "Custom Core i7 Tower",
      serviceRequired: "Data Recovery Assistance",
      problemDescription: "Accidentally formatted partition D: while trying to create a USB installer. Have not written anything to the drive since. Need recovery assessment.",
      preferredDate: new Date(Date.now() + 86400000).toISOString().split('T')[0],
      preferredTime: "Afternoon (1 PM - 5 PM)",
      urgency: "Urgent",
      containsImportantData: "YES",
      status: "CONTACTED",
      adminNotes: "Instructed customer to leave PC completely powered off until technician visit."
    },

    // 3 CONFIRMED Visits (Scheduled on-site visits)
    {
      id: "PSH-CNF-301",
      createdAt: new Date(Date.now() - 43200000).toISOString(),
      fullName: "Professor Khalid",
      phone: "0301 2233445",
      whatsapp: "0301 2233445",
      area: "Agriculture University Campus & Hostels",
      deviceType: "Laptop",
      computerBrandModel: "HP EliteBook 840 G6",
      serviceRequired: "Fast Windows Installation & Setup",
      problemDescription: "Need clean genuine Windows 10 installation with all academic research software and network printer configured.",
      preferredDate: new Date().toISOString().split('T')[0],
      preferredTime: "Afternoon (1 PM - 5 PM)",
      scheduledTime: "Today at 2:30 PM",
      urgency: "Normal",
      containsImportantData: "YES",
      status: "CONFIRMED",
      adminNotes: "Visit confirmed at Faculty Block A. All backup verified."
    },
    {
      id: "PSH-CNF-302",
      createdAt: new Date(Date.now() - 48000000).toISOString(),
      fullName: "Naveed Ahmed",
      phone: "0314 6677889",
      whatsapp: "0314 6677889",
      area: "Hayatabad (Phase 2)",
      deviceType: "Desktop",
      computerBrandModel: "Custom Gaming Rig (RTX 3060)",
      serviceRequired: "Blue Screen / BSOD Real Cause Diagnosis",
      problemDescription: "Crashing under GPU load with VIDEO_TDR_FAILURE. Need hardware and driver diagnostics.",
      preferredDate: new Date().toISOString().split('T')[0],
      preferredTime: "Evening (5 PM - 8 PM)",
      scheduledTime: "Today at 5:00 PM",
      urgency: "Normal",
      containsImportantData: "NO",
      status: "CONFIRMED",
      adminNotes: "Confirmed home visit. Bringing DDU and clean WHQL driver media."
    },
    {
      id: "PSH-CNF-303",
      createdAt: new Date(Date.now() - 52000000).toISOString(),
      fullName: "Frontier Computer Academy (Director Tariq)",
      phone: "0334 1122334",
      whatsapp: "0334 1122334",
      area: "Warsak Road & Near Areas",
      deviceType: "Desktop",
      computerBrandModel: "12x Dell OptiPlex Desktops",
      serviceRequired: "Bulk Windows Deployment (5 to 50+ PCs)",
      problemDescription: "Need all 12 academy student workstations re-imaged with clean Windows 10, student restrictions, and lab software installed.",
      preferredDate: new Date(Date.now() + 86400000).toISOString().split('T')[0],
      preferredTime: "Morning (10 AM - 1 PM)",
      scheduledTime: "Tomorrow at 10:00 AM",
      urgency: "Normal",
      containsImportantData: "NO",
      status: "CONFIRMED",
      adminNotes: "Bulk quote agreed: Rs. 14,000 for 12 systems. Master flash drive prepared."
    },

    // 5 COMPLETED Jobs
    {
      id: "PSH-CMP-401",
      createdAt: new Date(Date.now() - 172800000).toISOString(),
      fullName: "Zubair Khan",
      phone: "0315 9988112",
      whatsapp: "0315 9988112",
      area: "University Town",
      deviceType: "Laptop",
      computerBrandModel: "HP Envy x360",
      serviceRequired: "Make Your Old Computer Feel Faster (HDD → SSD)",
      problemDescription: "Upgraded mechanical drive to 512GB NVMe SSD with OS cloning.",
      preferredDate: new Date(Date.now() - 172800000).toISOString().split('T')[0],
      preferredTime: "Morning",
      urgency: "Normal",
      containsImportantData: "YES",
      status: "COMPLETED",
      adminNotes: "Job completed in 65 mins. Boot time reduced to 9 seconds. Collected Rs. 2,500."
    },
    {
      id: "PSH-CMP-402",
      createdAt: new Date(Date.now() - 259200000).toISOString(),
      fullName: "M. Usman",
      phone: "0322 4455667",
      whatsapp: "0322 4455667",
      area: "Hayatabad (Phase 6)",
      deviceType: "Desktop",
      computerBrandModel: "Dell Optiplex 7050",
      serviceRequired: "Windows Startup & Boot Repair",
      problemDescription: "BCD corruption repaired, offline SFC pass clean.",
      preferredDate: new Date(Date.now() - 259200000).toISOString().split('T')[0],
      preferredTime: "Afternoon",
      urgency: "Urgent",
      containsImportantData: "YES",
      status: "COMPLETED",
      adminNotes: "Fixed on-site in 40 mins without data wipe. Collected Rs. 1,500."
    },
    {
      id: "PSH-CMP-403",
      createdAt: new Date(Date.now() - 345600000).toISOString(),
      fullName: "Shahida Parveen",
      phone: "0331 7788990",
      whatsapp: "0331 7788990",
      area: "Kohat Road & Defense Colony",
      deviceType: "Laptop",
      computerBrandModel: "Dell Inspiron 15",
      serviceRequired: "Software, Drivers & Printer Configuration",
      problemDescription: "Removed invasive adware popups, configured HP DeskJet Wi-Fi printer.",
      preferredDate: new Date(Date.now() - 345600000).toISOString().split('T')[0],
      preferredTime: "Evening",
      urgency: "Normal",
      containsImportantData: "NO",
      status: "COMPLETED",
      adminNotes: "Cleaned system, verified print spooler, user tested printing. Collected Rs. 1,200."
    },
    {
      id: "PSH-CMP-404",
      createdAt: new Date(Date.now() - 432000000).toISOString(),
      fullName: "Rashid Minhas",
      phone: "0302 8899001",
      whatsapp: "0302 8899001",
      area: "Ring Road / Charsadda Road",
      deviceType: "Laptop",
      computerBrandModel: "Acer Nitro 5",
      serviceRequired: "Fast Windows Installation & Setup",
      problemDescription: "Fresh Windows 11 installation with official Nvidia drivers & temperature tuning.",
      preferredDate: new Date(Date.now() - 432000000).toISOString().split('T')[0],
      preferredTime: "Afternoon",
      urgency: "Normal",
      containsImportantData: "NO",
      status: "COMPLETED",
      adminNotes: "Clean install completed, benchmarks passed. Collected Rs. 1,800."
    },
    {
      id: "PSH-CMP-405",
      createdAt: new Date(Date.now() - 518400000).toISOString(),
      fullName: "Khyber Legal Associates",
      phone: "0346 5566778",
      whatsapp: "0346 5566778",
      area: "Peshawar Cantt & Saddar",
      deviceType: "Desktop",
      computerBrandModel: "8x Core i5 Office Workstations",
      serviceRequired: "Bulk Windows Deployment (5 to 50+ PCs)",
      problemDescription: "Standardized Windows 10 deployment with Urdu phonetic keyboard & scanner drivers.",
      preferredDate: new Date(Date.now() - 518400000).toISOString().split('T')[0],
      preferredTime: "Full Day",
      urgency: "Normal",
      containsImportantData: "YES",
      status: "COMPLETED",
      adminNotes: "Deployed image to 8 PCs in 3.5 hours. Collected Rs. 9,600."
    }
  ],
  inquiries: [
    {
      id: "INQ-101",
      fullName: "Engr. Mansoor Ahmed",
      email: "mansoor.pesh@gmail.com",
      phone: "0314 9876543",
      whatsapp: "0314 9876543",
      area: "University Town",
      subject: "Thermal Overhaul & SolidWorks Throttling Fix",
      service: "Slow Computer & Thermal Overhaul",
      budget: "Rs. 2,000 - 3,000",
      message: "My Dell Precision workstation reaches 95C and shuts down under CAD load. Need on-site heatsink cleaning, Arctic MX-4 thermal paste reapplication, and fan inspection.",
      status: "NEW",
      createdAt: new Date(Date.now() - 7200000).toISOString(),
      emailNotificationStatus: "sent",
      emailNotificationSentTo: NOTIFICATION_DESTINATION,
      emailNotificationSentAt: new Date(Date.now() - 7200000).toISOString(),
      emailNotificationProvider: "smtp"
    },
    {
      id: "INQ-102",
      fullName: "Dr. Fatima Noor",
      email: "fatima.noor.clinic@gmail.com",
      phone: "0333 9123456",
      whatsapp: "0333 9123456",
      area: "Hayatabad (Phase 2)",
      subject: "NVMe SSD Upgrade with Patient DB Migration",
      service: "Make Your Old Computer Feel Faster (HDD → SSD)",
      budget: "Rs. 2,500",
      message: "Need SSD upgrade for our clinic reception desktop without losing patient records or reinstalling specialized software. Available Wednesday afternoon.",
      status: "CONTACTED",
      createdAt: new Date(Date.now() - 86400000).toISOString(),
      emailNotificationStatus: "sent",
      emailNotificationSentTo: NOTIFICATION_DESTINATION,
      emailNotificationSentAt: new Date(Date.now() - 86400000).toISOString(),
      emailNotificationProvider: "smtp"
    }
  ],
  pageSections: {
    pageStatuses: {
      services: 'published',
      'how-it-works': 'published',
      'why-on-site': 'published',
      'who-we-serve': 'published',
      'bulk-windows': 'published',
      technician: 'published',
      faq: 'published',
      contact: 'published'
    },
    services: {
      pageStatus: 'published',
      badge: 'ON-SITE SERVICES & TRANSPARENT PRICING',
      title: 'Professional On-Site Computer Support',
      subtitle: 'Clear, upfront pricing with no hidden charges. Every service includes full on-site diagnosis, live testing, and our standard 14-day warranty.'
    },
    'how-it-works': {
      pageStatus: 'published',
      badge: 'TRANSPARENT ON-SITE PROTOCOL',
      title: 'How Our On-Site Service Works',
      subtitle: 'Simple, honest, and transparent computer assistance delivered right to your home, hostel, or office in Peshawar.',
      steps: [
        {
          id: 'step-1',
          num: 'STEP 01',
          title: 'CONTACT',
          desc: 'Send a quick WhatsApp message or submit our 60-second online service request.',
          status: 'published'
        },
        {
          id: 'step-2',
          num: 'STEP 02',
          title: 'EXPLAIN',
          desc: 'Tell me your computer brand/model (Dell, HP, Lenovo, Custom PC) and what issue you are experiencing.',
          status: 'published'
        },
        {
          id: 'step-3',
          num: 'STEP 03',
          title: 'BOOK',
          desc: 'Choose a suitable appointment time (Morning, Afternoon, Evening) for your home or office.',
          status: 'published'
        },
        {
          id: 'step-4',
          num: 'STEP 04',
          title: 'VISIT & DIAGNOSE',
          desc: 'I come directly to your location in Peshawar with diagnostic gear, inspect the computer, and resolve the problem.',
          status: 'published'
        }
      ],
      toolkit: [
        {
          id: 'tool-1',
          title: 'High-Speed Bootable Diagnostics',
          desc: 'Multiple Sandisk & Samsung 3.2 Gen 2 USB drives preloaded with official Microsoft Windows 10/11 installation images, WinPE recovery suites, and memory test kernels.',
          status: 'published'
        },
        {
          id: 'tool-2',
          title: 'Hardware & Storage Diagnostic Tools',
          desc: 'S.M.A.R.T telemetry analyzers, bad-sector detectors, NVMe-to-USB-C enclosure rigs, and 2.5" SATA docking adapters for safe isolated data testing.',
          status: 'published'
        },
        {
          id: 'tool-3',
          title: 'Precision Screwdrivers & ESD Gear',
          desc: 'iFixit precision bit set, anti-static grounding wristband, non-marring prying spudgers, and premium thermal interface compound (Arctic MX-4).',
          status: 'published'
        },
        {
          id: 'tool-4',
          title: 'Offline Official Driver Cache',
          desc: 'Pre-downloaded official network, chipset, graphics, and audio drivers for Dell, HP, Lenovo, and Asus laptops to ensure instant offline functionality.',
          status: 'published'
        }
      ]
    },
    'why-on-site': {
      pageStatus: 'published',
      badge: 'TRANSPARENCY & PEACE OF MIND',
      title: 'Why Choose On-Site Service Over a Repair Shop?',
      subtitle: 'Taking your computer to a crowded repair shop in Saddar or City Bazaar exposes your private data, consumes hours in traffic, and leaves you without your machine for days. On-site computer repair changes that completely.',
      pillars: [
        {
          id: 'pillar-1',
          title: 'Zero Private Data Snooping',
          desc: 'We never open personal picture galleries, browser history, WhatsApp folders, or financial documents. You sit right beside the computer and observe every diagnostic step.',
          status: 'published'
        },
        {
          id: 'pillar-2',
          title: 'No Risk of Swapped Hardware',
          desc: 'In bazaar shops, unscrupulous helpers occasionally swap original RAM sticks or SSDs with degraded units. With on-site service, your machine never leaves your room or desk.',
          status: 'published'
        },
        {
          id: 'pillar-3',
          title: 'Zero Transit Shock or Hinge Damage',
          desc: 'Carrying desktop towers and fragile laptops through Peshawar traffic, potholes, or rain frequently loosens heat sinks, snaps ribbon cables, or cracks screens. On-site prevents all travel damage.',
          status: 'published'
        },
        {
          id: 'pillar-4',
          title: 'Immediate Real-World Testing',
          desc: 'Test your machine on your exact home or office Wi-Fi, with your specific printer, monitor cables, and sound systems before the technician departs.',
          status: 'published'
        }
      ],
      shopSteps: [
        { id: 'shop-1', step: '01', title: 'PACK COMPUTER', desc: 'Unplug cables, pack heavy tower or delicate laptop into bag', status: 'published' },
        { id: 'shop-2', step: '02', title: 'TRAVEL', desc: 'Drive through Peshawar traffic, Saddar or Board Bazar congestion', status: 'published' },
        { id: 'shop-3', step: '03', title: 'WAIT IN SHOP', desc: 'Stand in line waiting for technician to become free', status: 'published' },
        { id: 'shop-4', step: '04', title: 'EXPLAIN PROBLEM', desc: 'Rush to explain issue to counter clerk, not the technician', status: 'published' },
        { id: 'shop-5', step: '05', title: 'LEAVE COMPUTER', desc: 'Leave your personal computer, sensitive files, and logins behind for days', status: 'published' },
        { id: 'shop-6', step: '06', title: 'RETURN LATER', desc: 'Make a second trip back to pick it up, hoping it was actually fixed', status: 'published' }
      ],
      ourSteps: [
        { id: 'our-1', step: '01', title: 'CONTACT ONLINE', desc: 'Reach out on WhatsApp or fill our simple 60-second form', status: 'published' },
        { id: 'our-2', step: '02', title: 'BOOK A TIME', desc: 'Choose a date and time that fits your exact schedule', status: 'published' },
        { id: 'our-3', step: '03', title: 'WE COME TO YOU', desc: 'Technician arrives at your home, hostel, or office in Peshawar', status: 'published' },
        { id: 'our-4', step: '04', title: 'DIAGNOSE IN FRONT OF YOU', desc: 'Full diagnostic performed right before your eyes with no mystery', status: 'published' },
        { id: 'our-5', step: '05', title: 'SOLVE THE PROBLEM', desc: 'Clean installation, SSD upgrade, or driver repair completed on-site', status: 'published' },
        { id: 'our-6', step: '06', title: 'TEST & VERIFY', desc: 'Verify everything runs smoothly together before you make payment', status: 'published' }
      ]
    },
    'who-we-serve': {
      pageStatus: 'published',
      badge: 'CUSTOMIZED ON-SITE SUPPORT',
      title: 'Who We Serve in Peshawar',
      subtitle: 'Whether you are a university student rushing to meet a project deadline, a family needing a dependable home computer, or an office requiring fast workstation maintenance, our on-site service adapts directly to your requirements.',
      audiences: [
        {
          id: 'aud-students',
          key: 'students',
          title: 'STUDENTS',
          tagline: 'Agriculture University, Peshawar Uni, Medical & Engineering Campuses',
          headline: 'Your laptop is part of your education. Get computer problems handled without wasting your study day.',
          badge: 'STUDENT FRIENDLY',
          status: 'published',
          services: [
            'Clean Windows 10 & 11 setups for semester work',
            'HDD to SSD upgrades for old study laptops',
            'BSOD & overheating diagnostics',
            'Academic software, compilers & development environments',
            'Thesis & lost assignment data recovery assistance',
            'Special student turnaround speed'
          ]
        },
        {
          id: 'aud-home',
          key: 'home-users',
          title: 'HOME USERS',
          tagline: 'Families, Personal Laptops & Home Desktops Across Peshawar',
          headline: 'Computer problems at home? Get practical assistance without carrying your computer around.',
          badge: 'MAXIMUM CONVENIENCE',
          status: 'published',
          services: [
            'Zero travel: no carrying heavy desktop towers in traffic',
            'Full privacy: family photos & accounts stay safe in your home',
            'Home Wi-Fi & wireless printer configuration',
            'Slow PC cleanups & storage expansion',
            'Parental controls & browser safety setups',
            'Transparent in-person diagnosis in your living room'
          ]
        },
        {
          id: 'aud-offices',
          key: 'offices',
          title: 'OFFICES & ACADEMIES',
          tagline: 'Small Businesses, Schools, Academies & Computer Labs',
          headline: "Keep your team's computers working with on-site support and bulk Windows deployment.",
          badge: 'WORKPLACE READY',
          status: 'published',
          services: [
            'Bulk Windows deployment across 5, 10, 20 or 50+ PCs',
            'Standardized workstation software & driver profiles',
            'Network printer sharing & office file sharing',
            'Scheduled weekend maintenance with zero downtime',
            'Computer lab refreshes for schools & colleges',
            'Formal receipts & documented hardware logs'
          ]
        }
      ]
    },
    'bulk-windows': {
      pageStatus: 'published',
      badge: 'INSTITUTIONAL LAB DEPLOYMENT',
      title: 'Bulk Windows Deployment for Institutions & Offices',
      subtitle: 'Standardized operating system deployment, driver automation, and application configuration for 5 to 50+ PCs in Peshawar.',
      pricingTiers: [
        { id: 'tier-1', minPCs: 5, maxPCs: 9, ratePerPc: 700, label: '5 - 9 Computers', desc: 'Small office / clinic batch', status: 'published' },
        { id: 'tier-2', minPCs: 10, maxPCs: 19, ratePerPc: 600, label: '10 - 19 Computers', desc: 'Standard department / academy', status: 'published' },
        { id: 'tier-3', minPCs: 20, maxPCs: 29, ratePerPc: 500, label: '20 - 29 Computers', desc: 'College / School lab wing', status: 'published' },
        { id: 'tier-4', minPCs: 30, maxPCs: 100, ratePerPc: 450, label: '30+ Computers', desc: 'Full campus / enterprise refresh', status: 'published' }
      ],
      labFeatures: [
        {
          id: 'lab-1',
          title: 'Parallel USB 3.2 Deployment',
          desc: 'Deploying multiple computers simultaneously using customized WinPE images cuts total lab downtime by up to 75% compared to single-disc setups.',
          status: 'published'
        },
        {
          id: 'lab-2',
          title: 'Debloated Windows 10 / 11 Enterprise/Pro',
          desc: 'Removal of consumer telemetry, pre-installed promotional games, Cortana bloat, and unwanted background background services for maximum speed on lab hardware.',
          status: 'published'
        },
        {
          id: 'lab-3',
          title: 'Pre-Packaged Academic / Productivity Suites',
          desc: 'Full installation of browsers, PDF readers, media players, WinRAR, and custom programming IDEs (VS Code, Python, C++, Java, Dev-C++) or office software.',
          status: 'published'
        },
        {
          id: 'lab-4',
          title: 'Tamper-Resistant Security Policies',
          desc: 'Configuring local group policies and restricted non-admin student profiles prevents unauthorized system setting changes and persistent malware.',
          status: 'published'
        }
      ]
    },
    technician: {
      pageStatus: 'published',
      badge: 'PRIMARY TECHNICIAN PROFILE',
      title: 'Meet Your Technician: Safiullah',
      subtitle: 'Independent on-site technical assistance by Safiullah — Computer Science & Cybersecurity practitioner in Peshawar.',
      ethicalCodes: [
        {
          id: 'ethic-1',
          title: 'Zero Snooping & Absolute Confidentiality',
          desc: 'Your personal photos, academic projects, browser cookies, and financial documents remain strictly private. I diagnose and service your computer right before your eyes.',
          status: 'published'
        },
        {
          id: 'ethic-2',
          title: 'Technical Honesty: No Fabricated Faults',
          desc: 'If a problem is caused by a loose ribbon cable or outdated driver, I tell you immediately. I never invent nonexistent motherboard or chipset failures to inflate fees.',
          status: 'published'
        },
        {
          id: 'ethic-3',
          title: 'Root-Cause Diagnostics Over Blind Formatting',
          desc: 'Many local technicians blindly format your drive when Windows crashes. I inspect minidump BSOD crash logs, test RAM blocks, and isolate hardware errors to solve the real cause.',
          status: 'published'
        },
        {
          id: 'ethic-4',
          title: 'Clear, Respectful Communication',
          desc: 'Explaining technical concepts in polite, plain Pashto, Urdu, or English so you understand what happened and how to avoid recurring issues.',
          status: 'published'
        }
      ]
    },
    faq: {
      pageStatus: 'published',
      badge: 'FREQUENTLY ASKED QUESTIONS',
      title: 'Frequently Asked Questions',
      subtitle: 'Clear, direct answers about our on-site computer support in Peshawar, pricing, privacy, and procedures.'
    },
    contact: {
      pageStatus: 'published',
      badge: 'DIRECT ON-SITE DISPATCH',
      title: 'Schedule On-Site Support or Consult Directly',
      subtitle: 'Choose the easiest way to reach us. Submit our service booking form or send a WhatsApp message for rapid response in Peshawar.',
      peshawarAreas: [
        { id: 'area-1', name: 'University Town', speed: '20 - 40 Mins', note: 'Fast Dispatch', status: 'published' },
        { id: 'area-2', name: 'Hayatabad (Phases 1 - 7)', speed: '30 - 50 Mins', note: 'Daily Coverage', status: 'published' },
        { id: 'area-3', name: 'Board Bazaar & Tehkal', speed: '20 - 35 Mins', note: 'Fast Dispatch', status: 'published' },
        { id: 'area-4', name: 'UoA / UoP Campus & Hostels', speed: '15 - 30 Mins', note: 'Direct Access', status: 'published' },
        { id: 'area-5', name: 'Saddar & Cantt Areas', speed: '30 - 50 Mins', note: 'Daily Coverage', status: 'published' },
        { id: 'area-6', name: 'Warsak Road & Surrounds', speed: '35 - 55 Mins', note: 'Scheduled Visits', status: 'published' },
        { id: 'area-7', name: 'Ring Road & Gulbahar', speed: '35 - 55 Mins', note: 'Daily Coverage', status: 'published' },
        { id: 'area-8', name: 'Dalazak Road & Kohat Road', speed: '45 - 65 Mins', note: 'Scheduled Visits', status: 'published' }
      ]
    }
  }
};

// In-memory cache + file sync
db = { ...defaultData };

function loadDb() {
  ensureDbDirectory();
  // On serverless cold boot (e.g. Vercel), seed /tmp from repository database.json if not present
  const repoDbFile = path.join(APP_ROOT, 'data', 'database.json');
  if (!fs.existsSync(DB_FILE) && fs.existsSync(repoDbFile)) {
    try {
      const seedContent = fs.readFileSync(repoDbFile, 'utf-8');
      fs.writeFileSync(DB_FILE, seedContent, 'utf-8');
    } catch (seedErr) {
      console.warn('[DB] Cold start /tmp seed note:', (seedErr as any)?.message);
    }
  }

  if (fs.existsSync(DB_FILE)) {
    try {
      const raw = fs.readFileSync(DB_FILE, 'utf-8');
      const parsed = JSON.parse(raw);
      db = {
        settings: { ...defaultData.settings, ...(parsed.settings || {}) },
        services: Array.isArray(parsed.services) ? parsed.services : defaultData.services,
        serviceAreas: Array.isArray(parsed.serviceAreas) ? parsed.serviceAreas : defaultData.serviceAreas,
        faqs: Array.isArray(parsed.faqs) ? parsed.faqs : defaultData.faqs,
        caseStudies: Array.isArray(parsed.caseStudies) ? parsed.caseStudies : defaultData.caseStudies,
        bookings: Array.isArray(parsed.bookings) ? parsed.bookings : defaultData.bookings,
        inquiries: Array.isArray(parsed.inquiries) ? parsed.inquiries : (defaultData.inquiries || []),
        websiteContent: { ...defaultData.websiteContent, ...(parsed.websiteContent || {}) },
        categories: Array.isArray(parsed.categories) ? parsed.categories : defaultData.categories,
        media: Array.isArray(parsed.media) ? parsed.media : defaultData.media,
        customers: Array.isArray(parsed.customers) ? parsed.customers : defaultData.customers,
        activityLogs: Array.isArray(parsed.activityLogs) ? parsed.activityLogs : defaultData.activityLogs,
        pageSections: parsed.pageSections ? { ...defaultData.pageSections, ...parsed.pageSections } : defaultData.pageSections,
        problemSolutions: Array.isArray(parsed.problemSolutions) ? parsed.problemSolutions : [],
        problemLeads: Array.isArray(parsed.problemLeads) ? parsed.problemLeads : []
      };
    } catch (err) {
      console.error("Error reading database file, using defaults:", err);
      db = { ...defaultData };
      saveDb();
    }
  } else {
    db = { ...defaultData };
    saveDb();
  }
}

function saveDb() {
  ensureDbDirectory();
  try {
    fs.writeFileSync(DB_FILE, JSON.stringify(db, null, 2), 'utf-8');
  } catch (err) {
    console.error("Error saving database file:", err);
  }
}

loadDb();
NOTIFICATION_DESTINATION = getNotificationDestination();

// Async Firestore overlay — tracked as a promise so API endpoints can await it.
// This ELIMINATES the flash of wrong data (old phone/email for ~1 sec) on first load.
let _firestoreReadyResolve: () => void;
const firestoreReady: Promise<void> = new Promise(resolve => { _firestoreReadyResolve = resolve; });

(async () => {
  try {
    const firestoreSettings = await loadSettingsFromFirestore();
    if (firestoreSettings && typeof firestoreSettings === 'object' && Object.keys(firestoreSettings).length > 0) {
      db.settings = { ...db.settings, ...firestoreSettings };
      // Areas have ONE source: the Firestore settings list. Without this the
      // server kept serving the seed areas while admin showed the edited list.
      if (Array.isArray(db.settings.serviceAreas) && db.settings.serviceAreas.length > 0) {
        db.serviceAreas = db.settings.serviceAreas;
      }
      NOTIFICATION_DESTINATION = getNotificationDestination();
      if (db.settings.resendApiKey)       process.env.RESEND_API_KEY            = db.settings.resendApiKey;
      if (db.settings.resendFromEmail)    process.env.RESEND_FROM               = db.settings.resendFromEmail;
      if (db.settings.resendTargetEmail)  process.env.NOTIFICATION_TARGET_EMAIL = db.settings.resendTargetEmail;
      if (db.settings.gmailUser)          process.env.GMAIL_USER                = db.settings.gmailUser;
      if (db.settings.gmailAppPassword)   process.env.GMAIL_APP_PASSWORD        = db.settings.gmailAppPassword;
      console.log('[FIRESTORE] ✅ db.settings overlaid from Firestore on startup');
    }

    // Problem Solutions overlay & initial seed. The old code re-seeded from
    // the local list whenever Firestore came back empty — so deleting every
    // solution in admin was undone by the next cold start. Seed ONLY when
    // the Firestore doc does not exist at all (first run); an existing doc
    // with zero items is a deliberate empty list.
    const firestoreSolutions = await loadProblemSolutionsFromFirestore();
    if (firestoreSolutions && firestoreSolutions.exists) {
      db.problemSolutions = firestoreSolutions.items;
      console.log(`[FIRESTORE] ✅ db.problemSolutions overlaid (${firestoreSolutions.items.length} items) from Firestore on startup`);
    } else if (firestoreSolutions && !firestoreSolutions.exists && Array.isArray(db.problemSolutions) && db.problemSolutions.length > 0) {
      // First run only: seed existing repository solutions into Firestore so Firestore becomes authoritative
      await saveProblemSolutionsToFirestore(db.problemSolutions);
      console.log(`[FIRESTORE] ✅ Seeded initial ${db.problemSolutions.length} problem solutions to Firestore`);
    }

    // Problem Leads overlay
    const firestoreLeads = await loadProblemLeadsFromFirestore();
    if (firestoreLeads !== null) {
      db.problemLeads = firestoreLeads;
      console.log(`[FIRESTORE] ✅ db.problemLeads overlaid (${firestoreLeads.length} items) from Firestore on startup`);
    }

    // Inquiries overlay
    const firestoreInquiries = await loadInquiriesFromFirestore();
    if (firestoreInquiries !== null) {
      // Firestore is authoritative: an empty collection really clears
      // the list (the old length>0 guard resurrected seed data instead).
      db.inquiries = firestoreInquiries;
      console.log(`[FIRESTORE] ✅ db.inquiries overlaid (${firestoreInquiries.length} items) from Firestore on startup`);
    }

    // Bookings overlay
    const firestoreBookings = await loadBookingsFromFirestore();
    if (firestoreBookings !== null) {
      // Firestore is authoritative: an empty collection really clears
      // the list (the old length>0 guard resurrected seed data instead).
      db.bookings = firestoreBookings;
      console.log(`[FIRESTORE] ✅ db.bookings overlaid (${firestoreBookings.length} items) from Firestore on startup`);
    }

    // Services overlay
    const firestoreServices = await loadServicesFromFirestore();
    if (firestoreServices !== null) {
      // Firestore is authoritative: an empty collection really clears
      // the list (the old length>0 guard resurrected seed data instead).
      db.services = firestoreServices;
      console.log(`[FIRESTORE] ✅ db.services overlaid (${firestoreServices.length} items) from Firestore on startup`);
    }

    // FAQs overlay
    const firestoreFaqs = await loadFaqsFromFirestore();
    if (firestoreFaqs !== null) {
      // Firestore is authoritative: an empty collection really clears
      // the list (the old length>0 guard resurrected seed data instead).
      db.faqs = firestoreFaqs;
      console.log(`[FIRESTORE] ✅ db.faqs overlaid (${firestoreFaqs.length} items) from Firestore on startup`);
    }

    // Case Studies overlay
    const firestoreCaseStudies = await loadCaseStudiesFromFirestore();
    if (firestoreCaseStudies !== null) {
      // Firestore is authoritative: an empty collection really clears
      // the list (the old length>0 guard resurrected seed data instead).
      db.caseStudies = firestoreCaseStudies;
      console.log(`[FIRESTORE] ✅ db.caseStudies overlaid (${firestoreCaseStudies.length} items) from Firestore on startup`);
    }

    // Customers overlay
    const firestoreCustomers = await loadCustomersFromFirestore();
    if (firestoreCustomers !== null) {
      // Firestore is authoritative: an empty collection really clears
      // the list (the old length>0 guard resurrected seed data instead).
      db.customers = firestoreCustomers;
      console.log(`[FIRESTORE] ✅ db.customers overlaid (${firestoreCustomers.length} items) from Firestore on startup`);
    }

    // Page Sections overlay
    const firestoreSections = await loadPageSectionsFromFirestore();
    if (firestoreSections && typeof firestoreSections === 'object') {
      db.pageSections = { ...db.pageSections, ...firestoreSections };
      console.log('[FIRESTORE] ✅ db.pageSections overlaid from Firestore on startup');
    }
  } catch (err) {
    console.error('[FIRESTORE] Startup overlay error:', err);
  } finally {
    _firestoreReadyResolve!(); // always resolve so requests never hang
  }
})();

// Dynamic file server and auto-recovery for uploaded assets
app.get('/uploads/:filename', (req, res, next) => {
  const filename = req.params.filename;
  const filePath = path.join(UPLOADS_DIR, filename);
  
  if (fs.existsSync(filePath)) {
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.sendFile(filePath);
  }

  // Check public/uploads
  const publicPath = path.join(process.cwd(), 'public', 'uploads', filename);
  if (fs.existsSync(publicPath)) {
    res.setHeader('Cache-Control', 'public, max-age=86400');
    return res.sendFile(publicPath);
  }

  // Auto-recovery: Check if image exists in db.media or db.settings
  const targetUrl = `/uploads/${filename}`;
  const found = db.media?.find((m: any) => m.url === targetUrl || m.url?.endsWith(`/${filename}`));
  const dataUrlCandidate = found?.dataUrl || (db.settings?.technicianPhoto?.startsWith('data:image/') ? db.settings.technicianPhoto : null);
  
  if (dataUrlCandidate && dataUrlCandidate.startsWith('data:image/')) {
    const matches = dataUrlCandidate.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,([\s\S]+)$/);
    if (matches && matches[2]) {
      const mime = `image/${matches[1]}`;
      const buf = Buffer.from(matches[2].replace(/\s+/g, ''), 'base64');
      // Re-create the file in UPLOADS_DIR so future requests are static
      try {
        if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });
        fs.writeFileSync(filePath, buf);
      } catch (e) {
        console.warn('Auto-recreating upload file on disk note:', e);
      }
      res.setHeader('Content-Type', mime);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.send(buf);
    }
  }

  // Fallback for technician portrait to prevent 404
  if (filename.startsWith('technician-portrait-')) {
    const fallbackPortrait = path.join(process.cwd(), 'public', 'uploads', 'technician-portrait-1789213477063.jpg');
    if (fs.existsSync(fallbackPortrait)) {
      res.setHeader('Content-Type', 'image/jpeg');
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.sendFile(fallbackPortrait);
    }
  }

  next();
});

// Serve uploaded files statically
app.use('/uploads', express.static(UPLOADS_DIR));

// Public Data API — awaits the Firestore overlay so no wrong data flash
app.get('/api/data', async (req, res) => {
  // Wait for the full Firestore overlay (no 3s race/fallback): firestoreReady
  // always resolves (the startup overlay resolves it in a finally block), so
  // this cannot hang — and the response is never served from the stale seed
  // copy while Firestore is still loading. Services served here are the
  // Firestore-overlaid ones, i.e. the single source of truth.
  await firestoreReady;
  const publicSettings = { ...db.settings };
  delete (publicSettings as any).resendApiKey;
  delete (publicSettings as any).gmailAppPassword;
  delete (publicSettings as any).adminPassword;
  delete (publicSettings as any).apiSecret;
  delete (publicSettings as any).smtpPassword;
  delete (publicSettings as any).smtpUser;
  delete (publicSettings as any).brevoApiKey;

  res.json({
    // Accept both the canonical 'active' and legacy 'published'/'PUBLISHED'
    // until old Firestore documents are migrated (F11); the overlay already
    // normalizes loaded services, this is belt-and-braces for any other path.
    services: db.services.filter((s: any) =>
      s.status === 'active' || s.status === 'published' || s.status === 'PUBLISHED'
    ),
    faqs: db.faqs,
    settings: publicSettings,
    serviceAreas: db.serviceAreas,
    caseStudies: db.caseStudies,
    websiteContent: db.websiteContent,
    categories: db.categories,
    pageSections: db.pageSections,
    problemSolutions: (db.problemSolutions || []).filter((p: any) => p.status !== 'unpublished')
  });
});

app.get('/api/admin/settings', checkAdminAuth, async (req, res) => {
  await ensureFreshEmailSettings(true);
  res.json({ settings: sanitizeSettingsForClient(db.settings) });
});

app.get('/api/page-sections', (req, res) => {
  res.json(db.pageSections);
});

// ─── Data Integrity & Service Request Validation Helpers ───
function validatePakistaniPhone(rawPhone: any): { valid: boolean; normalized?: string; error?: string } {
  if (!rawPhone || (typeof rawPhone !== 'string' && typeof rawPhone !== 'number')) {
    return { valid: false, error: 'Valid phone number is required.' };
  }
  const str = String(rawPhone).trim();
  if (/[a-zA-Z]/.test(str)) {
    return { valid: false, error: 'Phone number cannot contain letters.' };
  }
  const digits = str.replace(/[^0-9]/g, '');
  let normalized = '';
  if (digits.startsWith('0092')) {
    normalized = '+92' + digits.slice(4);
  } else if (digits.startsWith('92')) {
    normalized = '+' + digits;
  } else if (digits.startsWith('0')) {
    normalized = '+92' + digits.replace(/^0+/, '');
  } else if (digits.startsWith('3') && digits.length === 10) {
    normalized = '+92' + digits;
  } else if (digits.length >= 10 && digits.length <= 13) {
    normalized = '+' + digits;
  } else {
    return { valid: false, error: 'Please provide a valid Pakistani mobile number (e.g. 034409404427 or +9234409404427).' };
  }
  if (normalized.length < 11 || normalized.length > 15) {
    return { valid: false, error: 'Please provide a valid Pakistani mobile number (e.g. 034409404427 or +9234409404427).' };
  }
  return { valid: true, normalized };
}

function validateCustomerName(name: any): { valid: boolean; clean?: string; error?: string } {
  if (!name || typeof name !== 'string') {
    return { valid: false, error: 'Full Name is required.' };
  }
  const clean = name.trim();
  if (clean.length < 2) {
    return { valid: false, error: 'Please enter a valid full name (at least 2 characters).' };
  }
  if (clean.length > 100) {
    return { valid: false, error: 'Name must not exceed 100 characters.' };
  }
  return { valid: true, clean };
}

function validateProblemDescription(desc: any): { valid: boolean; clean?: string; error?: string } {
  if (!desc || typeof desc !== 'string') {
    return { valid: false, error: 'Problem description is required.' };
  }
  const clean = desc.trim();
  if (clean.length < 3) {
    return { valid: false, error: 'Please describe your computer problem in a few words.' };
  }
  if (clean.length > 2000) {
    return { valid: false, error: 'Description must not exceed 2000 characters.' };
  }
  return { valid: true, clean };
}

// Public Service Request Submission
app.post('/api/bookings', publicApiRateLimiter, async (req, res) => {
  const {
    fullName,
    email,
    phone,
    whatsapp,
    area,
    deviceType,
    computerBrandModel,
    serviceRequired,
    problemDescription,
    preferredDate,
    preferredTime,
    urgency,
    containsImportantData
  } = req.body;

  const nameVal = validateCustomerName(fullName);
  if (!nameVal.valid) {
    return res.status(400).json({ error: nameVal.error });
  }

  const phoneVal = validatePakistaniPhone(phone);
  if (!phoneVal.valid) {
    return res.status(400).json({ error: phoneVal.error });
  }

  const descVal = validateProblemDescription(problemDescription);
  if (!descVal.valid) {
    return res.status(400).json({ error: descVal.error });
  }

  const cleanEmail = extractCustomerEmail(req.body);
  if (!cleanEmail) {
    return res.status(400).json({ error: "Please provide a valid Email Address for confirmation." });
  }

  // Idempotency: prevent rapid duplicate submission within 2 minutes or duplicate ID
  const now = Date.now();
  const recentDuplicate = (db.bookings || []).find((b: any) => {
    const age = now - new Date(b.createdAt || 0).getTime();
    return age < 120000 &&
      (b.phone === phoneVal.normalized || b.phone === String(phone).trim()) &&
      b.serviceRequired === (serviceRequired || "General Troubleshooting");
  });
  if (recentDuplicate) {
    return res.json({
      success: true,
      bookingId: recentDuplicate.id,
      booking: recentDuplicate,
      message: "Your request is already received and queued for dispatch.",
      isDuplicate: true
    });
  }

  const fsDb = getFirestoreInstance();
  if (fsDb && req.body.id) {
    try {
      const existingDoc = await fsDb.collection('requests').doc(String(req.body.id).trim()).get();
      if (existingDoc.exists) {
        const existingData = existingDoc.data();
        return res.json({
          success: true,
          bookingId: existingData?.id || req.body.id,
          booking: existingData,
          message: "Your request is already received and queued for dispatch.",
          isDuplicate: true
        });
      }
    } catch (e) {
      console.warn('[FIRESTORE] Idempotency check failed:', e);
    }
  }

  const cleanWhatsapp = whatsapp ? (validatePakistaniPhone(whatsapp).normalized || String(whatsapp).trim()) : phoneVal.normalized;

  const canonicalId = (req.body.id && String(req.body.id).trim()) || `PSH-${Date.now().toString(36).toUpperCase()}-${Math.floor(100 + Math.random() * 900)}`;

  console.log(`[CUSTOMER-EMAIL] Submission received: ID=${canonicalId} | Email=${cleanEmail} | Length=${cleanEmail.length}`);

  const newBooking = {
    id: canonicalId,
    createdAt: req.body.createdAt || new Date().toISOString(),
    fullName: nameVal.clean!,
    email: cleanEmail,
    phone: phoneVal.normalized!,
    whatsapp: cleanWhatsapp,
    area: String(area || "Peshawar").trim(),
    deviceType: deviceType || "Laptop",
    computerBrandModel: String(computerBrandModel || "").trim(),
    serviceRequired: String(serviceRequired || "General Troubleshooting").trim(),
    problemDescription: String(problemDescription).trim(),
    preferredDate: preferredDate || new Date().toISOString().split('T')[0],
    preferredTime: preferredTime || "Morning (10 AM - 1 PM)",
    urgency: urgency === "Urgent" ? "Urgent" : "Normal",
    containsImportantData: containsImportantData === "YES" ? "YES" : "NO",
    status: "NEW",
    adminNotes: ""
  };

  // 1. Insert into Leads (Inquiries) first as required
  const newLead = {
    id: `INQ-${newBooking.id.replace(/^(PSH-|REQ-)/, '')}`,
    bookingId: newBooking.id,
    fullName: newBooking.fullName,
    name: newBooking.fullName,
    email: newBooking.email,
    phone: newBooking.phone,
    whatsapp: newBooking.whatsapp,
    area: newBooking.area,
    subject: `Service Request: ${newBooking.serviceRequired} (${newBooking.deviceType}${newBooking.computerBrandModel ? ' — ' + newBooking.computerBrandModel : ''})`,
    service: newBooking.serviceRequired,
    budget: "Pending On-Site Inspection (From Rs. 500)",
    message: `Problem: ${newBooking.problemDescription}\nDevice: ${newBooking.deviceType} ${newBooking.computerBrandModel || ''}\nSchedule: ${newBooking.preferredDate} (${newBooking.preferredTime})\nUrgency: ${newBooking.urgency}\nCritical Data: ${newBooking.containsImportantData}`,
    status: "NEW",
    emailNotificationStatus: "sent",
    emailNotificationSentTo: NOTIFICATION_DESTINATION,
    emailNotificationSentAt: new Date().toISOString(),
    emailNotificationProvider: "smtp",
    createdAt: newBooking.createdAt,
    preferredDate: newBooking.preferredDate,
    preferredTime: newBooking.preferredTime,
    deviceType: newBooking.deviceType,
    computerBrandModel: newBooking.computerBrandModel,
    urgency: newBooking.urgency,
    containsImportantData: newBooking.containsImportantData
  };

  if (!Array.isArray(db.inquiries)) {
    db.inquiries = [];
  }
  db.inquiries.unshift(newLead);
  (newBooking as any).leadId = newLead.id;

  // 2. Insert into Bookings
  db.bookings.unshift(newBooking);

  // Sync or create customer record
  const existingCust = db.customers.find((c: any) => c.phone.replace(/\s+/g, '') === newBooking.phone.replace(/\s+/g, '')) as any;
  if (existingCust) {
    existingCust.totalBookings += 1;
    existingCust.lastServiceDate = "Just now";
    if (newBooking.email && !existingCust.email) {
      existingCust.email = newBooking.email;
    }
    if (newBooking.computerBrandModel && !existingCust.devices?.includes(newBooking.computerBrandModel)) {
      existingCust.devices = [...(existingCust.devices || []), newBooking.computerBrandModel];
    }
  } else {
    (db.customers as any).unshift({
      id: `cust-${Date.now()}`,
      name: newBooking.fullName,
      email: newBooking.email,
      phone: newBooking.phone,
      whatsapp: newBooking.whatsapp,
      area: newBooking.area,
      totalBookings: 1,
      totalSpent: "Pending",
      lastServiceDate: "Just now",
      notes: "Submitted service request online",
      devices: newBooking.computerBrandModel ? [newBooking.computerBrandModel] : [newBooking.deviceType]
    });
  }

  // Activity log
  db.activityLogs.unshift({
    id: `log-${Date.now()}`,
    action: "New Request Submitted",
    details: `${newBooking.fullName} requested ${newBooking.serviceRequired} (${newBooking.area})`,
    timestamp: new Date().toISOString(),
    user: "Customer (Online)"
  });

  // Trigger technician email notification alert
  const cleanPhone = (newBooking.phone || '').replace(/[^0-9]/g, '');
  const waNumber = cleanPhone.startsWith('0') ? '92' + cleanPhone.slice(1) : cleanPhone.startsWith('+') ? cleanPhone.slice(1) : cleanPhone;
  const waReplyLink = `https://wa.me/${waNumber}?text=${encodeURIComponent(`Hello ${newBooking.fullName}, this is Safiullah from TechFix Peshawar regarding your ${newBooking.serviceRequired} request.`)}`;

  const bookingEmailHtml = `
  <!DOCTYPE html>
  <html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="X-UA-Compatible" content="IE=edge">
    <style type="text/css">
      body, table, td, p, a { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
      table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
      @media only screen and (max-width: 600px) {
        .email-card { width: 100% !important; max-width: 100% !important; border-radius: 0 !important; }
        .email-pad { padding: 16px !important; }
        .header-pad { padding: 20px 16px !important; }
        .row-label { display: block !important; width: 100% !important; padding: 4px 0 2px 0 !important; font-size: 12px !important; color: #94a3b8 !important; }
        .row-value { display: block !important; width: 100% !important; padding: 0 0 10px 0 !important; font-size: 14px !important; }
        .btn-container { display: block !important; width: 100% !important; }
        .btn-item { display: block !important; width: 100% !important; margin: 0 0 10px 0 !important; box-sizing: border-box !important; text-align: center !important; padding: 14px 20px !important; }
      }
      @media only screen and (min-width: 601px) and (max-width: 768px) {
        .email-card { width: 94% !important; max-width: 620px !important; }
        .email-pad { padding: 22px 20px !important; }
      }
    </style>
  </head>
  <body style="margin: 0; padding: 20px 0; background-color: #0b1120; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #f8fafc;">
    <div class="email-card" style="max-width: 600px; margin: 0 auto; background-color: #0f172a; border-radius: 12px; overflow: hidden; border: 1px solid #1e293b; box-shadow: 0 10px 25px rgba(0,0,0,0.5);">
      <div class="header-pad" style="background: linear-gradient(135deg, #1e3a8a, #0284c7); padding: 24px; text-align: center; border-bottom: 2px solid #38bdf8;">
        <h1 style="margin: 0; font-size: 20px; color: #ffffff; letter-spacing: 0.5px;">NEW ON-SITE SERVICE REQUEST</h1>
        <p style="margin: 6px 0 0 0; font-size: 13px; color: #bae6fd;">TechFix Computer Support Peshawar</p>
      </div>
      
      <div class="email-pad" style="padding: 24px;">
        <div style="background-color: #1e293b; border-radius: 8px; padding: 14px 16px; margin-bottom: 20px; border-left: 4px solid #38bdf8;">
          <p style="margin: 0 0 4px 0; font-size: 11px; color: #94a3b8; text-transform: uppercase; font-weight: bold; letter-spacing: 0.5px;">Booking Reference</p>
          <p style="margin: 0; font-size: 17px; font-weight: bold; color: #38bdf8; font-family: monospace;">${newBooking.id}</p>
        </div>

        <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px;">
          <tr>
            <td class="row-label" style="padding: 8px 0; color: #94a3b8; font-size: 14px; width: 140px;">Customer:</td>
            <td class="row-value" style="padding: 8px 0; color: #f8fafc; font-size: 14px; font-weight: bold;">${newBooking.fullName}</td>
          </tr>
          <tr>
            <td class="row-label" style="padding: 8px 0; color: #94a3b8; font-size: 14px;">Customer Email:</td>
            <td class="row-value" style="padding: 8px 0; color: #38bdf8; font-size: 14px; font-weight: bold;"><a href="mailto:${newBooking.email}" style="color: #38bdf8; text-decoration: none;">${newBooking.email || 'Not provided'}</a></td>
          </tr>
          <tr>
            <td class="row-label" style="padding: 8px 0; color: #94a3b8; font-size: 14px;">Primary Phone:</td>
            <td class="row-value" style="padding: 8px 0; color: #38bdf8; font-size: 14px; font-weight: bold;"><a href="tel:${newBooking.phone}" style="color: #38bdf8; text-decoration: none;">${newBooking.phone}</a></td>
          </tr>
          <tr>
            <td class="row-label" style="padding: 8px 0; color: #94a3b8; font-size: 14px;">WhatsApp:</td>
            <td class="row-value" style="padding: 8px 0; color: #34d399; font-size: 14px; font-weight: bold;"><a href="${waReplyLink}" style="color: #34d399; text-decoration: none;">${newBooking.whatsapp}</a></td>
          </tr>
          <tr>
            <td class="row-label" style="padding: 8px 0; color: #94a3b8; font-size: 14px;">Location / Area:</td>
            <td class="row-value" style="padding: 8px 0; color: #f8fafc; font-size: 14px; font-weight: bold;">${newBooking.area} (Peshawar)</td>
          </tr>
          <tr>
            <td class="row-label" style="padding: 8px 0; color: #94a3b8; font-size: 14px;">Service Required:</td>
            <td class="row-value" style="padding: 8px 0; color: #fbbf24; font-size: 14px; font-weight: bold;">${newBooking.serviceRequired}</td>
          </tr>
          <tr>
            <td class="row-label" style="padding: 8px 0; color: #94a3b8; font-size: 14px;">Device & Model:</td>
            <td class="row-value" style="padding: 8px 0; color: #f8fafc; font-size: 14px;">${newBooking.deviceType} ${newBooking.computerBrandModel ? `— ${newBooking.computerBrandModel}` : ''}</td>
          </tr>
          <tr>
            <td class="row-label" style="padding: 8px 0; color: #94a3b8; font-size: 14px;">Preferred Schedule:</td>
            <td class="row-value" style="padding: 8px 0; color: #f8fafc; font-size: 14px;">${newBooking.preferredDate} (${newBooking.preferredTime})</td>
          </tr>
          <tr>
            <td class="row-label" style="padding: 8px 0; color: #94a3b8; font-size: 14px;">Urgency:</td>
            <td class="row-value" style="padding: 8px 0; color: ${newBooking.urgency === 'Urgent' ? '#f87171' : '#f8fafc'}; font-size: 14px; font-weight: bold;">${newBooking.urgency.toUpperCase()}</td>
          </tr>
          <tr>
            <td class="row-label" style="padding: 8px 0; color: #94a3b8; font-size: 14px;">Important Data:</td>
            <td class="row-value" style="padding: 8px 0; color: #f8fafc; font-size: 14px;">${newBooking.containsImportantData}</td>
          </tr>
          <tr>
            <td class="row-label" style="padding: 8px 0; color: #94a3b8; font-size: 14px;">Submitted Time:</td>
            <td class="row-value" style="padding: 8px 0; color: #38bdf8; font-size: 14px; font-weight: bold;">${getPeshawarDateTimeString(newBooking.createdAt)} (PKT)</td>
          </tr>
        </table>

        <div style="background-color: #1e293b; border-radius: 8px; padding: 16px; margin-bottom: 24px;">
          <p style="margin: 0 0 8px 0; font-size: 12px; color: #94a3b8; text-transform: uppercase; font-weight: bold;">Problem Description</p>
          <p style="margin: 0; font-size: 14px; color: #e2e8f0; line-height: 1.5; white-space: pre-wrap;">${newBooking.problemDescription}</p>
        </div>

        <div class="btn-container" style="text-align: center;">
          <a class="btn-item" href="${waReplyLink}" style="display: inline-block; background-color: #10b981; color: #ffffff; text-decoration: none; padding: 12px 24px; font-weight: bold; border-radius: 8px; font-size: 14px; margin: 4px 6px;">Reply on WhatsApp</a>
          <a class="btn-item" href="tel:${newBooking.phone}" style="display: inline-block; background-color: #3b82f6; color: #ffffff; text-decoration: none; padding: 12px 24px; font-weight: bold; border-radius: 8px; font-size: 14px; margin: 4px 6px;">Call Customer</a>
        </div>
      </div>
      
      <div style="background-color: #090d16; padding: 16px; text-align: center; border-top: 1px solid #1e293b; font-size: 12px; color: #64748b;">
        Dispatched automatically to ${NOTIFICATION_DESTINATION} • TechFix On-Site Computer Support Peshawar
      </div>
    </div>
  </body>
  </html>
  `;

  const bookingEmailText = `
🔔 NEW ON-SITE SERVICE REQUEST / BOOKING
ID: ${newBooking.id}
Customer: ${newBooking.fullName}
Email: ${newBooking.email || 'Not provided'}
Phone: ${newBooking.phone}
WhatsApp: ${newBooking.whatsapp}
Area: ${newBooking.area} (Peshawar)
Service: ${newBooking.serviceRequired}
Device: ${newBooking.deviceType} ${newBooking.computerBrandModel || ''}
Urgency: ${newBooking.urgency}
Important Data: ${newBooking.containsImportantData}
Preferred Slot: ${newBooking.preferredDate} - ${newBooking.preferredTime}
Submitted At: ${getPeshawarDateTimeString(newBooking.createdAt)} (PKT)

Problem Description:
${newBooking.problemDescription}

WhatsApp Quick Reply:
${waReplyLink}
`;

  // 1. Dispatch technician alert notification (MUST await in serverless so Vercel doesn't freeze before sending)
  try {
    const techMailRes = await sendNotificationEmail({
      to: NOTIFICATION_DESTINATION,
      subject: `[${newBooking.urgency.toUpperCase()}] New Booking: ${newBooking.fullName} (${newBooking.area}) - ${getPeshawarShortTimeString()}`,
      html: bookingEmailHtml,
      text: bookingEmailText
    });
    console.log(`[BOOKING CREATED] Technician notification email delivered via ${techMailRes.provider} to ${techMailRes.sentTo}`);
  } catch (err) {
    console.error("Technician email dispatch catch:", err);
  }

  // 2. Automated Confirmation Email directly to the Customer (if customer provided an email address)
  // The send result is captured honestly: a failed send must not be logged
  // as dispatched, and the API response reports it so the form can tell the
  // customer whether the confirmation email actually went out.
  let customerEmailResult: { sent: boolean; status: string; provider?: string; error?: string } = { sent: false, status: 'no-email-provided' };
  if (newBooking.email && newBooking.email.includes('@')) {
    const customerConfirmationHtml = `
    <!DOCTYPE html>
    <html>
    <head>
      <meta charset="utf-8">
      <meta name="viewport" content="width=device-width, initial-scale=1.0">
      <meta http-equiv="X-UA-Compatible" content="IE=edge">
      <title>Booking Confirmation - TechFix Peshawar</title>
      <style type="text/css">
        body, table, td, p, a { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
        table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
        @media only screen and (max-width: 600px) {
          .email-card { width: 100% !important; max-width: 100% !important; border-radius: 0 !important; }
          .email-pad { padding: 16px !important; }
          .header-pad { padding: 20px 16px !important; }
          .row-label { display: block !important; width: 100% !important; padding: 4px 0 2px 0 !important; font-size: 12px !important; color: #94a3b8 !important; }
          .row-value { display: block !important; width: 100% !important; padding: 0 0 10px 0 !important; font-size: 14px !important; }
          .btn-container { display: block !important; width: 100% !important; }
          .btn-item { display: block !important; width: 100% !important; margin: 0 0 10px 0 !important; box-sizing: border-box !important; text-align: center !important; padding: 14px 20px !important; }
        }
        @media only screen and (min-width: 601px) and (max-width: 768px) {
          .email-card { width: 94% !important; max-width: 620px !important; }
          .email-pad { padding: 22px 20px !important; }
        }
      </style>
    </head>
    <body style="margin:0; padding:20px 0; background-color:#0b1120; font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color:#f1f5f9;">
      <div class="email-card" style="max-width:600px; margin:0 auto; background-color:#0f172a; border-radius:16px; overflow:hidden; border:1px solid #1e293b; box-shadow:0 20px 25px -5px rgba(0, 0, 0, 0.5);">
        
        <!-- Header -->
        <div class="header-pad" style="background: linear-gradient(135deg, #0284c7, #0f766e); padding: 28px 24px; text-align: center; border-bottom: 2px solid #38bdf8;">
          <div style="display:inline-block; background-color:rgba(15, 23, 42, 0.7); color:#38bdf8; font-size:11px; font-weight:bold; letter-spacing:1.5px; text-transform:uppercase; padding:4px 12px; border-radius:9999px; margin-bottom:10px; border:1px solid rgba(56, 189, 248, 0.4);">
            ✓ REQUEST RECEIVED & LOGGED
          </div>
          <h1 style="margin:0; font-size:22px; font-weight:800; color:#ffffff; letter-spacing:-0.5px;">
            TechFix Peshawar • Booking Confirmation
          </h1>
          <p style="margin:6px 0 0 0; font-size:13px; color:#cbd5e1;">
            Reliable On-Site Computer Support in Peshawar
          </p>
        </div>

        <!-- Body -->
        <div class="email-pad" style="padding: 28px 24px;">
          <p style="margin:0 0 16px 0; font-size:15px; color:#e2e8f0; line-height:1.6;">
            Hello <strong>${newBooking.fullName}</strong>,
          </p>
          <p style="margin:0 0 20px 0; font-size:14px; color:#94a3b8; line-height:1.6;">
            Thank you for booking with TechFix Peshawar! We have successfully received your on-site service request. Our head technician, <strong>Safiullah</strong>, has been alerted and will contact you shortly to review the issue and confirm our technician's arrival time.
          </p>

          <!-- In progress notice: the client asked for this wording -->
          <div style="background-color:rgba(56, 189, 248, 0.08); border:1px solid rgba(56, 189, 248, 0.35); border-radius:10px; padding:14px 16px; margin-bottom:20px; font-size:14px; line-height:1.6; color:#bae6fd;">
            <strong>Your request is in progress.</strong> Please wait — we will respond as soon as possible.
          </div>

          <!-- Tracking Badge -->
          <div style="background-color:#1e293b; border-radius:12px; padding:16px; margin-bottom:20px; border-left:4px solid #38bdf8;">
            <div style="font-size:11px; font-weight:bold; text-transform:uppercase; color:#94a3b8; margin-bottom:4px;">
              Your Reference Tracking ID
            </div>
            <div style="font-size:20px; font-weight:bold; color:#38bdf8; font-family:monospace;">
              ${newBooking.id}
            </div>
          </div>

          <!-- Service Details Table -->
          <table style="width:100%; border-collapse:collapse; margin-bottom:20px; font-size:14px;">
            <tbody>
              <tr style="border-bottom:1px solid #1e293b;">
                <td class="row-label" style="padding:10px 0; color:#94a3b8; width:140px;">Service:</td>
                <td class="row-value" style="padding:10px 0; color:#fbbf24; font-weight:bold;">${newBooking.serviceRequired}</td>
              </tr>
              <tr style="border-bottom:1px solid #1e293b;">
                <td class="row-label" style="padding:10px 0; color:#94a3b8;">Device:</td>
                <td class="row-value" style="padding:10px 0; color:#f1f5f9;">${newBooking.deviceType} ${newBooking.computerBrandModel ? `(${newBooking.computerBrandModel})` : ''}</td>
              </tr>
              <tr style="border-bottom:1px solid #1e293b;">
                <td class="row-label" style="padding:10px 0; color:#94a3b8;">Location / Area:</td>
                <td class="row-value" style="padding:10px 0; color:#f1f5f9;">${newBooking.area} (Peshawar)</td>
              </tr>
              <tr style="border-bottom:1px solid #1e293b;">
                <td class="row-label" style="padding:10px 0; color:#94a3b8;">Preferred Window:</td>
                <td class="row-value" style="padding:10px 0; color:#f1f5f9;">${newBooking.preferredDate} — ${newBooking.preferredTime}</td>
              </tr>
              <tr style="border-bottom:1px solid #1e293b;">
                <td class="row-label" style="padding:10px 0; color:#94a3b8;">Data Safety Alert:</td>
                <td class="row-value" style="padding:10px 0; color:${newBooking.containsImportantData === 'YES' ? '#38bdf8' : '#94a3b8'}; font-weight:bold;">
                  ${newBooking.containsImportantData === 'YES' ? 'PROTECTED (Important Data Flagged)' : 'Standard'}
                </td>
              </tr>
              <tr>
                <td class="row-label" style="padding:10px 0; color:#94a3b8;">Submitted At:</td>
                <td class="row-value" style="padding:10px 0; color:#cbd5e1; font-size:13px;">${getPeshawarDateTimeString(newBooking.createdAt)} (PKT)</td>
              </tr>
            </tbody>
          </table>

          <!-- Problem Note -->
          <div style="background-color:#1e293b; border-radius:10px; padding:14px 16px; margin-bottom:24px; border:1px solid #334155;">
            <div style="font-size:11px; font-weight:bold; color:#94a3b8; text-transform:uppercase; margin-bottom:6px;">
              Reported Computer Issue
            </div>
            <div style="font-size:13px; color:#e2e8f0; line-height:1.5; white-space:pre-wrap;">${newBooking.problemDescription}</div>
          </div>

          <!-- What Happens Next Callout -->
          <div style="background-color:rgba(14, 165, 233, 0.08); border:1px solid rgba(14, 165, 233, 0.3); border-radius:10px; padding:14px 16px; margin-bottom:24px; font-size:13px; line-height:1.6; color:#bae6fd;">
            <strong>What happens next?</strong> Submitting this request allows our technician to prep tools & replacement parts. We will call or WhatsApp you at <strong>${newBooking.phone}</strong> to confirm the exact address and arrival slot before dispatching.
          </div>

          <!-- Direct WhatsApp Contact Button -->
          <div class="btn-container" style="text-align:center; padding-top:6px;">
            <a class="btn-item" href="https://wa.me/923275526107?text=${encodeURIComponent(`Hello Safiullah! I received my booking confirmation (${newBooking.id}) for ${newBooking.serviceRequired}.`)}" style="display:inline-block; background-color:#059669; color:#ffffff; text-decoration:none; padding:12px 24px; font-weight:700; border-radius:10px; font-size:14px; box-shadow:0 4px 14px rgba(5, 150, 105, 0.4);">
              💬 Chat with Technician on WhatsApp (0327 5526107)
            </a>
          </div>

        </div>

        <!-- Footer -->
        <div style="background-color:#090d16; padding:18px 24px; text-align:center; border-top:1px solid #1e293b; font-size:12px; color:#64748b;">
          TechFix On-Site Computer Repair & IT Support • Peshawar, KP • Helpline: +92 327 5526107
        </div>

      </div>
    </body>
    </html>
    `;

    const customerConfirmationText = `
TechFix Peshawar • Booking Confirmation
Tracking ID: ${newBooking.id}

Hello ${newBooking.fullName},
We have received your service request for: ${newBooking.serviceRequired}.

Your request is in progress — please wait, we will respond as soon as possible.

Details:
- Device: ${newBooking.deviceType} ${newBooking.computerBrandModel || ''}
- Area: ${newBooking.area} (Peshawar)
- Preferred Slot: ${newBooking.preferredDate} (${newBooking.preferredTime})
- Data Safety: ${newBooking.containsImportantData}
- Submitted: ${getPeshawarDateTimeString(newBooking.createdAt)} (PKT)

Our technician (Safiullah) will contact you at ${newBooking.phone} shortly to confirm the appointment.
Helpline / WhatsApp: +92 327 5526107
    `.trim();

    // Automated Customer Confirmation Email
    try {
      const custMailRes = await dispatchEmail({
        to: newBooking.email,
        subject: `We Received Your Service Inquiry — TechFix Peshawar (Ref #${newBooking.id})`,
        html: customerConfirmationHtml,
        text: customerConfirmationText
      });
      customerEmailResult = {
        sent: custMailRes.delivered === true,
        status: custMailRes.status,
        provider: custMailRes.provider,
        ...(custMailRes.error ? { error: custMailRes.error } : {})
      };
      if (customerEmailResult.sent) {
        console.log(`[BOOKING CREATED] Automated confirmation email sent to customer ${newBooking.email} via ${custMailRes.provider}`);
      } else {
        console.warn(`[BOOKING CREATED] Automated confirmation email NOT delivered to ${newBooking.email} (${custMailRes.status}${custMailRes.error ? `: ${custMailRes.error}` : ''})`);
      }
    } catch (custMailErr) {
      customerEmailResult = { sent: false, status: 'failed', error: custMailErr instanceof Error ? custMailErr.message : String(custMailErr) };
      console.error(`[BOOKING CREATED] Automated customer email error:`, custMailErr);
    }
  }

  db.activityLogs.unshift({
    id: `log-email-${Date.now()}`,
    action: "Email Notification Sent",
    details: `Immediate notification dispatched to ${NOTIFICATION_DESTINATION} for request ${newBooking.id} (${newBooking.fullName})${newBooking.email ? ` & confirmation sent to customer (${newBooking.email})` : ''}`,
    timestamp: new Date().toISOString(),
    user: "System Notification Trigger"
  });

  saveDb();
  await Promise.all([
    saveBookingToFirestore(newBooking),
    saveInquiryToFirestore(newLead)
  ]).catch(err => console.error("[FIRESTORE] Booking/lead write catch:", err));

  res.status(201).json({
    success: true,
    booking: newBooking,
    confirmationEmail: customerEmailResult,
    message: customerEmailResult.sent
      ? `Your request has been received. A confirmation email is on its way to ${newBooking.email} — your request is in progress and we will respond as soon as possible.`
      : "Your request has been received. We will contact you to discuss the problem and confirm an appointment."
  });
});

// Endpoint to send/relay email notifications to techfixpeshawar@gmail.com
app.post('/api/notify-email', publicApiRateLimiter, async (req, res) => {
  await ensureFreshEmailSettings();
  const { subject, bodyText, payload, html } = req.body;
  // SECURITY: Always lock recipient to the administrator email to prevent open relaying
  const targetEmail = getNotificationDestination();

  let emailHtml = html;
  if (!emailHtml && payload) {
    const safeName = String(payload.customer_name || 'Customer').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const safeEmail = String(payload.customer_email || '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const safeService = String(payload.service_required || 'PC Repair').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const safePhone = String(payload.customer_phone || '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const safeWhatsapp = String(payload.customer_whatsapp || safePhone).replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const safeArea = String(payload.area || 'Peshawar').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const safeModel = String(payload.computer_model || 'Not specified').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const safeDesc = String(payload.problem_description || '').replace(/</g, '&lt;').replace(/>/g, '&gt;');
    const waLink = payload.whatsapp_reply_link || `https://wa.me/${safePhone.replace(/[^0-9]/g, '')}`;

    emailHtml = `
      <!DOCTYPE html>
      <html lang="en">
      <head>
        <meta charset="utf-8">
        <meta name="viewport" content="width=device-width, initial-scale=1.0">
        <meta http-equiv="X-UA-Compatible" content="IE=edge">
        <style type="text/css">
          body, table, td, p, a { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
          table, td { mso-table-lspace: 0pt; mso-table-rspace: 0pt; }
          @media only screen and (max-width: 600px) {
            .email-card { width: 100% !important; max-width: 100% !important; border-radius: 0 !important; }
            .email-pad { padding: 16px !important; }
            .header-pad { padding: 20px 16px !important; }
            .row-label { display: block !important; width: 100% !important; padding: 4px 0 2px 0 !important; font-size: 12px !important; color: #94a3b8 !important; }
            .row-value { display: block !important; width: 100% !important; padding: 0 0 10px 0 !important; font-size: 14px !important; }
            .btn-container { display: block !important; width: 100% !important; }
            .btn-item { display: block !important; width: 100% !important; margin: 0 0 10px 0 !important; box-sizing: border-box !important; text-align: center !important; padding: 14px 20px !important; }
          }
          @media only screen and (min-width: 601px) and (max-width: 768px) {
            .email-card { width: 94% !important; max-width: 620px !important; }
            .email-pad { padding: 22px 20px !important; }
          }
        </style>
      </head>
      <body style="margin: 0; padding: 20px 0; background-color: #0b1120; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif; color: #f8fafc;">
        <div class="email-card" style="max-width: 600px; margin: 0 auto; background-color: #0f172a; border-radius: 12px; overflow: hidden; border: 1px solid #1e293b; box-shadow: 0 10px 25px rgba(0,0,0,0.5);">
          <div class="header-pad" style="background: linear-gradient(135deg, #1e3a8a, #0284c7); padding: 24px; text-align: center; border-bottom: 2px solid #38bdf8;">
            <h1 style="margin: 0; font-size: 20px; color: #ffffff; letter-spacing: 0.5px;">NEW ON-SITE SERVICE REQUEST</h1>
            <p style="margin: 6px 0 0 0; font-size: 13px; color: #bae6fd;">TechFix Computer Support Peshawar</p>
          </div>
          <div class="email-pad" style="padding: 24px;">
            <table style="width: 100%; border-collapse: collapse; margin-bottom: 20px; font-size: 14px;">
              <tr><td class="row-label" style="padding: 8px 0; color: #94a3b8; width: 140px;">Customer:</td><td class="row-value" style="padding: 8px 0; font-weight: bold; color: #f8fafc;">${safeName}</td></tr>
              <tr><td class="row-label" style="padding: 8px 0; color: #94a3b8;">Customer Email:</td><td class="row-value" style="padding: 8px 0; color: #38bdf8; font-weight: bold;"><a href="mailto:${safeEmail}" style="color: #38bdf8; text-decoration: none;">${safeEmail || 'Not provided'}</a></td></tr>
              <tr><td class="row-label" style="padding: 8px 0; color: #94a3b8;">Primary Phone:</td><td class="row-value" style="padding: 8px 0;"><a href="tel:${safePhone}" style="color: #38bdf8; text-decoration: none; font-weight: bold;">${safePhone}</a></td></tr>
              <tr><td class="row-label" style="padding: 8px 0; color: #94a3b8;">WhatsApp:</td><td class="row-value" style="padding: 8px 0;"><a href="${waLink}" style="color: #34d399; text-decoration: none; font-weight: bold;">${safeWhatsapp}</a></td></tr>
              <tr><td class="row-label" style="padding: 8px 0; color: #94a3b8;">Location / Area:</td><td class="row-value" style="padding: 8px 0; color: #f8fafc; font-weight: bold;">${safeArea} (Peshawar)</td></tr>
              <tr><td class="row-label" style="padding: 8px 0; color: #94a3b8;">Service Required:</td><td class="row-value" style="padding: 8px 0; font-weight: bold; color: #fbbf24;">${safeService}</td></tr>
              <tr><td class="row-label" style="padding: 8px 0; color: #94a3b8;">Device / Model:</td><td class="row-value" style="padding: 8px 0; color: #f8fafc;">${safeModel}</td></tr>
              <tr><td class="row-label" style="padding: 8px 0; color: #94a3b8;">Preferred Slot:</td><td class="row-value" style="padding: 8px 0; color: #f8fafc;">${payload.preferred_date || ''} (${payload.preferred_time || ''})</td></tr>
              <tr><td class="row-label" style="padding: 8px 0; color: #94a3b8;">Urgency:</td><td class="row-value" style="padding: 8px 0; font-weight: bold; color: #f87171;">${String(payload.urgency || 'Normal').toUpperCase()}</td></tr>
              <tr><td class="row-label" style="padding: 8px 0; color: #94a3b8;">Important Data:</td><td class="row-value" style="padding: 8px 0; color: #f8fafc;">${payload.contains_important_data || 'NO'}</td></tr>
            </table>
            <div style="background-color: #1e293b; border-radius: 8px; padding: 16px; margin-bottom: 20px;">
              <p style="margin: 0 0 6px 0; font-size: 12px; color: #94a3b8; text-transform: uppercase; font-weight: bold;">Problem Description</p>
              <p style="margin: 0; font-size: 14px; color: #e2e8f0; line-height: 1.5; white-space: pre-wrap;">${safeDesc}</p>
            </div>
            <div class="btn-container" style="text-align: center;">
              <a class="btn-item" href="${waLink}" style="display: inline-block; background-color: #10b981; color: #ffffff; text-decoration: none; padding: 12px 24px; font-weight: bold; border-radius: 8px; font-size: 14px; margin: 4px 6px;">Reply on WhatsApp</a>
              <a class="btn-item" href="tel:${safePhone}" style="display: inline-block; background-color: #3b82f6; color: #ffffff; text-decoration: none; padding: 12px 24px; font-weight: bold; border-radius: 8px; font-size: 14px; margin: 4px 6px;">Call Customer</a>
            </div>
          </div>
          <div style="background-color: #090d16; padding: 16px; text-align: center; border-top: 1px solid #1e293b; font-size: 12px; color: #64748b;">
            Dispatched automatically to ${NOTIFICATION_DESTINATION} • TechFix On-Site Computer Support Peshawar
          </div>
        </div>
      </body>
      </html>
    `;
  }

  const result = await sendNotificationEmail({
    to: targetEmail,
    subject: subject || `New PC Service Alert: ${payload?.customer_name || 'Customer'}`,
    html: emailHtml,
    text: bodyText || JSON.stringify(payload, null, 2),
    lead: payload
  });

  db.activityLogs.unshift({
    id: `log-email-${Date.now()}`,
    action: "Email Notification Dispatched",
    details: `Alert dispatched via ${result.provider} to ${targetEmail} for ${payload?.customer_name || 'Customer'} (${payload?.service_required || 'PC Repair'})`,
    timestamp: new Date().toISOString(),
    user: "Notification Trigger"
  });
  if (db.activityLogs.length > 100) db.activityLogs.pop();
  saveDb();

  res.json({
    success: result.status === 'sent',
    recipient: targetEmail,
    provider: result.provider,
    status: result.status,
    error: result.error,
    failoverNote: result.failoverNote,
    message: result.status === 'sent'
      ? `Notification delivered via ${result.provider.toUpperCase()} to ${targetEmail}`
      : `Notification logged locally; external email delivery failed (${result.error || result.status})`
  });
});

// Public Client Query / Inquiry Submission (supports both /api/inquiries and /api/contact)
async function handleInquirySubmission(req: express.Request, res: express.Response) {
  const { fullName, phone, email, whatsapp, subject, service, budget, message, area } = req.body;

  const nameVal = validateCustomerName(fullName);
  if (!nameVal.valid) {
    return res.status(400).json({ error: nameVal.error });
  }

  const phoneVal = validatePakistaniPhone(phone);
  if (!phoneVal.valid) {
    return res.status(400).json({ error: phoneVal.error });
  }

  const msgVal = validateProblemDescription(message);
  if (!msgVal.valid) {
    return res.status(400).json({ error: msgVal.error });
  }

  // Idempotency: prevent rapid duplicate submission within 2 minutes
  const now = Date.now();
  const recentDuplicate = (db.inquiries || []).find((inq: any) => {
    const age = now - new Date(inq.createdAt || 0).getTime();
    return age < 120000 &&
      (inq.phone === phoneVal.normalized || inq.phone === String(phone).trim()) &&
      inq.message === msgVal.clean;
  });
  if (recentDuplicate) {
    return res.json({
      success: true,
      inquiry: recentDuplicate,
      message: "Your inquiry is already received and queued for response.",
      isDuplicate: true
    });
  }

  const fsDbInq = getFirestoreInstance();
  if (fsDbInq && req.body.id) {
    try {
      const existingDoc = await fsDbInq.collection('inquiries').doc(String(req.body.id).trim()).get();
      if (existingDoc.exists) {
        const existingData = existingDoc.data();
        return res.json({
          success: true,
          inquiry: existingData,
          message: "Your inquiry is already received and queued for response.",
          isDuplicate: true
        });
      }
    } catch (e) {
      console.warn('[FIRESTORE] Idempotency inquiry check failed:', e);
    }
  }

  const cleanPhone = phoneVal.normalized!;
  const cleanFullName = nameVal.clean!;
  const cleanEmail = extractCustomerEmail(req.body);
  const cleanWhatsapp = whatsapp ? (validatePakistaniPhone(whatsapp).normalized || String(whatsapp).trim()) : cleanPhone;
  const cleanArea = area ? String(area).trim() : 'Peshawar';
  const cleanSubject = String(subject || service || 'General Computer Service Inquiry').trim();
  const cleanService = String(service || subject || 'Computer Diagnostics & Repair').trim();
  const cleanBudget = budget ? String(budget).trim() : '';
  const cleanMessage = msgVal.clean!;

  const newInquiry: any = {
    id: `INQ-${Date.now()}-${Math.floor(Math.random() * 1000)}`,
    fullName: cleanFullName,
    phone: cleanPhone,
    email: cleanEmail,
    whatsapp: cleanWhatsapp,
    area: cleanArea,
    subject: cleanSubject,
    service: cleanService,
    budget: cleanBudget,
    message: cleanMessage,
    status: 'NEW',
    createdAt: new Date().toISOString(),
    emailNotificationStatus: 'credentials_pending',
    emailNotificationSentTo: NOTIFICATION_DESTINATION,
    emailNotificationSentAt: new Date().toISOString(),
    emailNotificationProvider: 'logged'
  };

  // Generate branded HTML and text emails
  const html = generateBrandedEmailHtml({
    clientName: newInquiry.fullName,
    email: newInquiry.email,
    phone: newInquiry.phone,
    whatsapp: newInquiry.whatsapp,
    subject: newInquiry.subject,
    service: newInquiry.service,
    budget: newInquiry.budget,
    message: newInquiry.message,
    area: newInquiry.area
  });

  const text = generateBrandedEmailText({
    clientName: newInquiry.fullName,
    email: newInquiry.email,
    phone: newInquiry.phone,
    subject: newInquiry.subject,
    service: newInquiry.service,
    budget: newInquiry.budget,
    message: newInquiry.message,
    area: newInquiry.area
  });

  // Execute Multi-Provider Waterfall
  const emailResult = await sendNotificationEmail({
    to: NOTIFICATION_DESTINATION,
    subject: `[LEAD INQUIRY] ${newInquiry.fullName} - ${newInquiry.subject} (${newInquiry.area}) - ${getPeshawarShortTimeString()}`,
    html,
    text,
    lead: newInquiry
  });

  // Update Telemetry on Inquiry Record
  newInquiry.emailNotificationStatus = emailResult.status;
  newInquiry.emailNotificationSentTo = emailResult.sentTo;
  newInquiry.emailNotificationSentAt = emailResult.sentAt;
  newInquiry.emailNotificationProvider = emailResult.provider;
  if (emailResult.error) {
    newInquiry.emailNotificationError = emailResult.error;
  }

  // Customer auto-reply: "your request is in progress, please wait, we will
  // respond as soon as possible" + echo of the submitted Name / Problem /
  // Location. Sent ONLY when the client gave an email address, through the
  // same dual-engine (SMTP+Resend) sender as the admin email. A failure
  // here never fails the inquiry itself — it is recorded honestly on the
  // record and reported in the response instead. This is separate from the
  // admin notification above (which still goes only to the admin); there is
  // no double-send to the admin.
  let customerReply: { sent: boolean; status: string; provider?: string; error?: string } = { sent: false, status: 'no-email-provided' };
  if (cleanEmail) {
    try {
      const replyResult = await sendNotificationEmail({
        to: cleanEmail,
        subject: `Your TechFix request is in progress — Ref #${newInquiry.id}`,
        html: generateCustomerAutoReplyHtml({
          clientName: newInquiry.fullName,
          clientEmail: cleanEmail,
          referenceId: newInquiry.id,
          subject: newInquiry.subject,
          service: newInquiry.service,
          message: newInquiry.message,
          area: newInquiry.area,
          phone: newInquiry.phone
        }),
        text: [
          `TechFix Peshawar • We received your request (Ref #${newInquiry.id})`,
          ``,
          `Hello ${newInquiry.fullName},`,
          `Your request is in progress — please wait, we will respond as soon as possible.`,
          ``,
          `What you submitted:`,
          `- Name: ${newInquiry.fullName}`,
          `- Service / Topic: ${newInquiry.service}`,
          `- Location / Area: ${newInquiry.area} (Peshawar)`,
          `- Problem / Message: ${newInquiry.message}`,
          ``,
          `Our technician (Safiullah) will contact you at ${newInquiry.phone} shortly to confirm.`,
          `Helpline / WhatsApp: +92 327 5526107`
        ].join('\n')
      });
      customerReply = {
        sent: replyResult.status === 'sent',
        status: replyResult.status,
        provider: replyResult.provider,
        ...(replyResult.error ? { error: replyResult.error } : {})
      };
      if (customerReply.sent) {
        console.log(`[INQUIRY] Customer auto-reply sent to ${cleanEmail} via ${replyResult.provider}`);
      } else {
        console.warn(`[INQUIRY] Customer auto-reply NOT delivered to ${cleanEmail} (${replyResult.status}${replyResult.error ? `: ${replyResult.error}` : ''})`);
      }
    } catch (replyErr) {
      customerReply = { sent: false, status: 'failed', error: replyErr instanceof Error ? replyErr.message : String(replyErr) };
      console.error(`[INQUIRY] Customer auto-reply error:`, replyErr);
    }
  }
  newInquiry.customerReplyStatus = customerReply.status;
  newInquiry.customerReplySentTo = cleanEmail || '';
  newInquiry.customerReplySentAt = new Date().toISOString();
  newInquiry.customerReplyProvider = customerReply.provider || '';
  if (customerReply.error) {
    newInquiry.customerReplyError = customerReply.error;
  }

  // Persist into database
  if (!Array.isArray(db.inquiries)) {
    db.inquiries = [];
  }
  db.inquiries.unshift(newInquiry);

  // Sync customer profile
  const existingCustomer = db.customers.find((c: any) => c.phone === newInquiry.phone);
  if (existingCustomer) {
    if (cleanEmail && !existingCustomer.email) {
      existingCustomer.email = cleanEmail;
    }
  } else {
    db.customers.unshift({
      id: `CUST-${Date.now()}`,
      name: newInquiry.fullName,
      email: cleanEmail || '',
      phone: newInquiry.phone,
      whatsapp: newInquiry.whatsapp,
      area: newInquiry.area,
      totalBookings: 0,
      totalSpent: "Rs. 0",
      lastServiceDate: new Date().toISOString().split('T')[0],
      notes: `Lead Inquiry: ${newInquiry.subject}`,
    });
  }

  // Activity Log
  db.activityLogs.unshift({
    id: `log-inq-${Date.now()}`,
    action: "Lead Inquiry Received",
    details: `${newInquiry.fullName} submitted inquiry ("${newInquiry.subject}"). Email: ${emailResult.status.toUpperCase()} via ${emailResult.provider.toUpperCase()} to ${emailResult.sentTo}`,
    timestamp: new Date().toISOString(),
    user: "Client (Online)"
  });
  if (db.activityLogs.length > 100) db.activityLogs.pop();

  saveDb();
  await saveInquiryToFirestore(newInquiry).catch(err => console.error("[FIRESTORE] Inquiry save catch:", err));

  return res.status(201).json({
    success: true,
    inquiry: newInquiry,
    delivery: emailResult,
    customerReply,
    message: emailResult.status === 'sent'
      ? `Thank you! Your inquiry has been received and emailed to the site administrator at ${emailResult.sentTo}.` + (customerReply.sent
        ? ` A confirmation email is also on its way to ${cleanEmail} — your request is in progress and we will respond as soon as possible.`
        : cleanEmail
          ? ` We could not send a confirmation email to ${cleanEmail} right now, but your inquiry is saved and we will still contact you on WhatsApp/phone.`
          : '')
      : `Thank you! Your inquiry has been recorded and received. We will contact you shortly.` + (customerReply.sent
        ? ` A confirmation email is on its way to ${cleanEmail}.`
        : '')
  });
}

// POST endpoints for contact form
app.post('/api/inquiries', publicApiRateLimiter, handleInquirySubmission);
app.post('/api/contact', publicApiRateLimiter, handleInquirySubmission);

// GET endpoints to list inquiries — ADMIN ONLY. These used to be public and
// returned every inquiry (names, phones, emails, messages) to anyone.
// The admin panel's fetchInquiries() now sends its admin token.
app.get('/api/inquiries', checkAdminAuth, (req, res) => {
  res.json({ inquiries: db.inquiries || [] });
});
app.get('/api/contact', checkAdminAuth, (req, res) => {
  res.json({ inquiries: db.inquiries || [] });
});

// POST endpoint to re-dispatch email notification for an inquiry
async function handleResendInquiryEmail(req: express.Request, res: express.Response) {
  const { id } = req.params;
  let inquiry: any = (db.inquiries || []).find((inq: any) => inq.id === id);
  if (!inquiry) {
    try {
      const fsDb = getFirestoreInstance();
      if (fsDb) {
        const snap = await fsDb.collection('inquiries').doc(String(id)).get();
        if (snap.exists) {
          inquiry = { id: snap.id, ...snap.data() };
        }
      }
    } catch (_) {}
  }
  if (!inquiry) {
    return res.status(404).json({ error: "Inquiry not found" });
  }

  const html = generateBrandedEmailHtml({
    clientName: inquiry.fullName,
    email: inquiry.email,
    phone: inquiry.phone,
    whatsapp: inquiry.whatsapp,
    subject: inquiry.subject,
    service: inquiry.service,
    budget: inquiry.budget,
    message: inquiry.message,
    area: inquiry.area
  });

  const text = generateBrandedEmailText({
    clientName: inquiry.fullName,
    email: inquiry.email,
    phone: inquiry.phone,
    subject: inquiry.subject,
    service: inquiry.service,
    budget: inquiry.budget,
    message: inquiry.message,
    area: inquiry.area
  });

  const emailResult = await sendNotificationEmail({
    to: NOTIFICATION_DESTINATION,
    subject: `[RESENT INQUIRY] ${inquiry.fullName} - ${inquiry.subject} (${inquiry.area}) - ${getPeshawarShortTimeString()}`,
    html,
    text,
    lead: inquiry
  });

  // Update telemetry
  inquiry.emailNotificationStatus = emailResult.status;
  inquiry.emailNotificationSentTo = emailResult.sentTo;
  inquiry.emailNotificationSentAt = emailResult.sentAt;
  inquiry.emailNotificationProvider = emailResult.provider;
  inquiry.emailNotificationError = emailResult.error || undefined;

  db.activityLogs.unshift({
    id: `log-resend-${Date.now()}`,
    action: "Inquiry Email Resent",
    details: `Manual email resend for inquiry ${inquiry.id} (${inquiry.fullName}). Result: ${emailResult.status.toUpperCase()} via ${emailResult.provider.toUpperCase()} to ${emailResult.sentTo}`,
    timestamp: new Date().toISOString(),
    user: "Safiullah (Admin)"
  });
  if (db.activityLogs.length > 100) db.activityLogs.pop();

  saveDb();

  return res.json({
    success: true,
    inquiry,
    delivery: emailResult,
    message: emailResult.status === 'sent'
      ? `Email notification re-sent successfully to ${emailResult.sentTo} via ${emailResult.provider.toUpperCase()}!`
      : `Email dispatch attempted with status: ${emailResult.status} (${emailResult.provider}).`
  });
}

app.post('/api/inquiries/:id/resend-email', checkAdminAuth, handleResendInquiryEmail);
app.post('/api/contact/:id/resend-email', checkAdminAuth, handleResendInquiryEmail);

// PATCH endpoint to update inquiry status
app.patch('/api/inquiries/:id', checkAdminAuth, async (req, res) => {
  const { id } = req.params;
  const { status, notes } = req.body;
  const inquiry: any = (db.inquiries || []).find((inq: any) => inq.id === id);
  if (!inquiry) {
    return res.status(404).json({ error: "Inquiry not found" });
  }

  if (status) inquiry.status = status;
  if (notes !== undefined) inquiry.adminNotes = notes;
  inquiry.updatedAt = new Date().toISOString();

  // The old code only updated the in-memory copy (+ ephemeral /tmp file), so
  // the status change was lost on the next cold start. Persist it; the
  // client also writes Firestore, so a failed server save is reported
  // rather than silently dropped.
  const firestoreSaved = await saveInquiryToFirestore(inquiry);
  saveDb();
  res.json({ success: true, inquiry, firestoreSaved });
});

// DELETE endpoint to remove an inquiry (handles both /api/inquiries and /api/admin/inquiries)
const handleDeleteInquiry = async (req: express.Request, res: express.Response) => {
  const rawId = req.params.id || '';
  const decodedId = decodeURIComponent(rawId).trim();
  const targetIdLower = decodedId.toLowerCase();

  const index = (db.inquiries || []).findIndex((inq: any) => 
    inq.id === rawId || 
    inq.id === decodedId || 
    (inq.id && inq.id.trim().toLowerCase() === targetIdLower)
  );

  let removedItem: any = null;
  if (index !== -1) {
    removedItem = db.inquiries.splice(index, 1)[0];
    db.activityLogs.unshift({
      id: `log-${Date.now()}`,
      action: "Lead Inquiry Deleted",
      details: `Removed lead #${removedItem.id || decodedId} (${removedItem.fullName || 'Lead'})`,
      timestamp: new Date().toISOString(),
      user: "Safiullah (Admin)"
    });
  }

  // Also remove any duplicate or case variations
  db.inquiries = (db.inquiries || []).filter((inq: any) => 
    inq.id !== rawId && 
    inq.id !== decodedId && 
    (!inq.id || inq.id.trim().toLowerCase() !== targetIdLower)
  );

  saveDb();

  // Authoritatively delete from Firestore so it never returns on cold start
  const targetDeleteId = removedItem?.id || decodedId || rawId;
  if (targetDeleteId) {
    await deleteInquiryFromFirestore(targetDeleteId);
  }

  res.json({ 
    success: true, 
    removedId: removedItem?.id || decodedId,
    message: "Lead inquiry deleted successfully from database" 
  });
};

app.delete('/api/inquiries/:id', checkAdminAuth, handleDeleteInquiry);
app.delete('/api/admin/inquiries/:id', checkAdminAuth, handleDeleteInquiry);

// Admin Test Email Dispatch (supports single-engine with failover AND testBoth mode)
app.post('/api/admin/test-email', checkAdminAuth, async (req, res) => {
  await ensureFreshEmailSettings(true);

  const targetEmail = (req.body?.email && req.body.email.trim()) || getNotificationDestination();
  const customApiKey = (req.body?.resendApiKey && req.body.resendApiKey.trim()) || undefined;
  const customFromEmail = (req.body?.resendFromEmail && req.body.resendFromEmail.trim()) || undefined;
  const preferredProvider = req.body?.provider || (db?.settings as any)?.emailProvider || 'auto';
  const gmailUser = (req.body?.gmailUser && req.body.gmailUser.trim()) || (db?.settings as any)?.gmailUser;
  const gmailAppPassword = (req.body?.gmailAppPassword && req.body.gmailAppPassword.trim()) || (db?.settings as any)?.gmailAppPassword;
  const testBoth = req.body?.testBoth === true;

  const effectiveFrom = customFromEmail || getResendFromEmail();
  const effectiveApiKey = customApiKey || getResendApiKey();
  const pktShortTime = getPeshawarShortTimeString();
  const pktDateTime = getPeshawarDateTimeString();

  const testHtml = `
  <!DOCTYPE html>
  <html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1.0">
    <meta http-equiv="X-UA-Compatible" content="IE=edge">
    <title>TechFix Email Delivery Test</title>
    <style type="text/css">
      body, table, td, p, a { -webkit-text-size-adjust: 100%; -ms-text-size-adjust: 100%; }
      @media only screen and (max-width: 600px) {
        .test-card { width: 100% !important; max-width: 100% !important; border-radius: 0 !important; padding: 18px 14px !important; }
      }
      @media only screen and (min-width: 601px) and (max-width: 768px) {
        .test-card { width: 94% !important; max-width: 580px !important; padding: 22px !important; }
      }
    </style>
  </head>
  <body style="margin:0; padding:20px 0; background-color:#0b1120; font-family:-apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif; color:#f8fafc;">
    <div class="test-card" style="max-width:550px; margin:0 auto; background-color:#0f172a; border-radius:12px; overflow:hidden; border:1px solid #1e293b; padding:28px; text-align:center;">
      <div style="display:inline-block; background-color:rgba(56, 189, 248, 0.1); color:#38bdf8; font-size:12px; font-weight:bold; padding:4px 12px; border-radius:9999px; margin-bottom:12px; border:1px solid rgba(56, 189, 248, 0.3);">
        ✓ LIVE TEST DISPATCH
      </div>
      <h2 style="color:#ffffff; margin:0 0 10px 0; font-size:22px;">TechFix Email Delivery Active</h2>
      <p style="color:#94a3b8; font-size:14px; line-height:1.6; margin-bottom:20px;">
        This test confirms that customer inquiries, receipts, and booking notifications will be delivered directly from <strong>${effectiveFrom}</strong> to <strong>${targetEmail}</strong>.
      </p>
      <div style="background-color:#1e293b; border-radius:8px; padding:14px; font-size:13px; color:#cbd5e1; text-align:left; line-height:1.7; margin-bottom:20px;">
        <div><strong>Sender ("From"):</strong> <span style="color:#38bdf8;">${effectiveFrom}</span></div>
        <div><strong>Recipient ("To"):</strong> <span style="color:#4ade80;">${targetEmail}</span></div>
        <div><strong>Active Mode:</strong> <span style="color:#f59e0b; font-weight:bold;">${testBoth ? 'DUAL VERIFY (SMTP + RESEND)' : preferredProvider.toUpperCase()}</span></div>
        <div><strong>Resend Key:</strong> ${effectiveApiKey ? `${effectiveApiKey.substring(0, 8)}...` : '<span style="color:#f87171;">Not configured</span>'}</div>
        <div><strong>Peshawar Time:</strong> <span style="color:#38bdf8; font-weight:bold;">${pktShortTime}</span> (${pktDateTime} PKT)</div>
        <div><strong>Engine:</strong> Dual-Provider Waterfall (Resend REST + Native Google SMTP)</div>
      </div>
      ${generateEmailFooterHtml(targetEmail)}
    </div>
  </body>
  </html>
  `;

  if (testBoth) {
    const dual = await testBothEmailProviders({
      to: targetEmail,
      from: effectiveFrom,
      subject: `TechFix Dual-Engine Test (${pktShortTime})`,
      html: testHtml,
      text: `TechFix Dual-Engine Test at ${pktDateTime} (PKT)`,
      customResendKey: effectiveApiKey,
      customGmailUser: gmailUser,
      customGmailPass: gmailAppPassword,
      inMemorySettings: db?.settings
    });

    const smtpOk = dual.smtp.status === 'sent';
    const resendOk = dual.resend.status === 'sent';
    const anyDelivered = smtpOk || resendOk;
    const bothDelivered = smtpOk && resendOk;

    db.activityLogs.unshift({
      id: `log-${Date.now()}`,
      action: bothDelivered ? "Dual Email Test Passed" : (anyDelivered ? "Partial Email Test" : "Dual Email Test Failed"),
      details: `SMTP: ${dual.smtp.status.toUpperCase()}${dual.smtp.error ? ` (${dual.smtp.error})` : ''} | Resend: ${dual.resend.status.toUpperCase()}${dual.resend.error ? ` (${dual.resend.error})` : ''}`,
      timestamp: new Date().toISOString(),
      user: "Safiullah (Admin)"
    });
    if (db.activityLogs.length > 100) db.activityLogs.pop();
    saveDb();

    return res.json({
      success: bothDelivered,
      delivered: anyDelivered,
      bothDelivered,
      status: bothDelivered ? 'sent' : (anyDelivered ? 'partial' : 'failed'),
      provider: bothDelivered ? 'smtp+resend' : (smtpOk ? 'smtp' : (resendOk ? 'resend' : 'logged')),
      recipient: targetEmail,
      results: dual,
      smtpError: dual.smtp.error,
      resendError: dual.resend.error,
      message: bothDelivered
        ? `Both Google SMTP (ID: ${dual.smtp.messageId || 'ok'}) and Resend API (ID: ${dual.resend.messageId || 'ok'}) delivered successfully!`
        : anyDelivered
        ? `One engine succeeded (${smtpOk ? 'SMTP OK, Resend failed' : 'Resend OK, SMTP failed'}). Check details below.`
        : `Both SMTP and Resend failed. Check your Gmail App Password and Resend API Key.`
    });
  }

  const result = await sendNotificationEmail({
    to: targetEmail,
    from: effectiveFrom,
    apiKey: effectiveApiKey,
    preferredProvider,
    gmailUser,
    gmailAppPassword,
    subject: `TechFix Notification Test: Confirmed Active (${pktShortTime})`,
    html: testHtml,
    text: `TechFix Notification Test: Confirmed active delivery from ${effectiveFrom} to ${targetEmail} at ${pktDateTime} (PKT)`,
    lead: { fullName: "System Test", phone: "0300 0000000", message: "Live email delivery test." }
  });

  // Log in activity logs for admin visibility
  db.activityLogs.unshift({
    id: `log-${Date.now()}`,
    action: result.status === 'sent' ? "Email Test Delivered" : "Email Test Failed",
    details: result.status === 'sent'
      ? `Live verification email sent from "${effectiveFrom}" to ${targetEmail} via ${result.provider.toUpperCase()} (ID: ${result.messageId || 'ok'})`
      : `Test notification status: ${result.status} (${result.provider}). Sender: ${effectiveFrom}. Error: ${result.error || 'none'}`,
    timestamp: new Date().toISOString(),
    user: "Safiullah (Admin)"
  });
  if (db.activityLogs.length > 100) db.activityLogs.pop();
  saveDb();

  res.json({
    success: result.status === 'sent',
    recipient: targetEmail,
    sender: result.provider === 'smtp' ? (gmailUser || 'techfixpeshawar@gmail.com') : effectiveFrom,
    delivered: result.status === 'sent',
    status: result.status,
    provider: result.provider,
    messageId: result.messageId,
    error: result.error,
    failoverNote: result.failoverNote,
    smtpError: result.smtpError,
    resendError: result.resendError,
    message: result.status === 'sent'
      ? `Live test email successfully delivered via ${result.provider.toUpperCase()} (ID: ${result.messageId || 'ok'})!`
      : `Test email failed (${result.provider}). ${result.error || ''}`
  });
});

// Admin Email Delivery Status check
app.get('/api/admin/email-status', checkAdminAuth, async (req, res) => {
  await ensureFreshEmailSettings();
  const full = await getFullEmailSettings(db?.settings);
  const isResend = !!(full.resendApiKey && full.resendApiKey.startsWith('re_'));
  const isGmail = !!(full.smtpUser && full.smtpPassword && full.smtpPassword.length >= 8);
  const isConfigured = isResend || isGmail;

  res.json({
    configured: isConfigured,
    provider: full.provider,
    destinationEmail: full.adminEmail,
    fromEmail: full.senderEmail,
    emailProvider: full.provider,
    gmailUser: full.smtpUser,
    hasGmailAppPassword: !!(full.smtpPassword && full.smtpPassword.length >= 16),
    configuredVars: {
      hasResendKey: isResend,
      hasGmailUser: !!full.smtpUser,
      hasGmailAppPassword: !!(full.smtpPassword && full.smtpPassword.length >= 16),
      hasSmtpUser: !!full.smtpUser,
      hasSmtpPass: !!(full.smtpPassword && full.smtpPassword.length >= 8)
    }
  });
});

// Booking lookup by ID or Phone
app.get('/api/bookings/:id', (req, res) => {
  const param = (req.params.id || '').toLowerCase().trim();
  const cleanPhone = param.replace(/[^0-9]/g, '');
  // Canonicalize a Pakistani phone to its full 12-digit form (92 + 10 digits).
  // A lookup matches ONLY the exact booking id or the exact full phone number.
  // The old code matched on a 7-digit suffix (endsWith either way), so any
  // partial phone number could pull up someone else's full booking record.
  const canonPhone = (raw: string): string => {
    const d = (raw || '').replace(/[^0-9]/g, '');
    if (d.startsWith('92') && d.length === 12) return d;
    if (d.startsWith('0') && d.length === 11) return '92' + d.slice(1);
    return d;
  };
  const wantedPhone = canonPhone(cleanPhone);
  const booking = db.bookings.find((b: any) => {
    if (b.id.toLowerCase() === param) return true;
    if (wantedPhone.length >= 10) {
      const bPhone = canonPhone(b.phone || '');
      const bWa = canonPhone(b.whatsapp || '');
      if (bPhone && bPhone === wantedPhone) return true;
      if (bWa && bWa === wantedPhone) return true;
    }
    return false;
  });
  if (!booking) {
    return res.status(404).json({ error: "Booking request not found." });
  }
  res.json({ booking });
});

// Admin Auth
// F8 security fix: the admin password/secret MUST come from the environment.
// There is deliberately no literal fallback in source. Set ADMIN_SECRET (or
// ADMIN_PASSWORD) in Vercel → Project Settings → Environment Variables (and
// in a local .env for development) before deploying, or the server will
// refuse to start. The old hardcoded fallback password has also been removed
// from the login handler below.
const ADMIN_SECRET = (process.env.ADMIN_SECRET || process.env.ADMIN_PASSWORD || '').trim();
if (!ADMIN_SECRET) {
  throw new Error('[SECURITY] ADMIN_SECRET (or ADMIN_PASSWORD) environment variable is required. Set it in Vercel → Project Settings → Environment Variables before deploying. The server refuses to start without it.');
}
let customAdminPassword: string | null = null;

const AUTHORIZED_ADMIN_EMAILS = new Set([
  'techfixpeshawar@gmail.com',
  'ullahsafiullah117@gmail.com',
  'sullahjan40@gmail.com',
  'admin@peshawar-techsupport.pk'
]);

app.post('/api/admin/login', authRateLimiter, async (req, res) => {
  const { password, idToken, email } = req.body;

  // 1. If Firebase ID Token is passed, verify it natively
  if (idToken && typeof idToken === 'string') {
    const emailFromToken = await verifyFirebaseIdToken(idToken);
    if (emailFromToken && AUTHORIZED_ADMIN_EMAILS.has(emailFromToken.toLowerCase())) {
      const sessionToken = generateAdminSessionToken(emailFromToken);
      return res.json({ success: true, token: sessionToken });
    }

    // ID token was provided but could not be verified — reject early
    return res.status(401).json({ error: "Invalid or expired Firebase session. Please sign in again." });
  }

  // 2. Verify admin credentials against active configuration
  const p = (password || '').toString().trim();
  // The password branch must also respect the allow-list: when the caller
  // supplies an email, it has to be an authorized admin email. (No email
  // supplied = legacy password-only callers such as verifyAdminPassword.)
  const emailLower = (email || '').toString().trim().toLowerCase();
  if (emailLower && !AUTHORIZED_ADMIN_EMAILS.has(emailLower)) {
    return res.status(401).json({ error: "Invalid admin credentials." });
  }
  const currentSavedPassword = (db?.settings as any)?.adminPassword;
  const isValidPassword = 
    (customAdminPassword && p === customAdminPassword) ||
    (currentSavedPassword && p === currentSavedPassword) ||
    (ADMIN_SECRET && p === ADMIN_SECRET);

  if (p && isValidPassword) {
    const sessionToken = generateAdminSessionToken(email || 'admin');
    return res.json({ success: true, token: sessionToken });
  }

  return res.status(401).json({ error: "Invalid admin credentials." });
});

// Lightweight session check used by the admin panel on load: a cached token
// alone must not be trusted — the panel validates it here and clears it on 401.
app.get('/api/admin/me', checkAdminAuth, (req, res) => {
  res.json({ authenticated: true });
});

app.post('/api/admin/change-password', checkAdminAuth, async (req, res) => {
  const { newPassword } = req.body;
  if (!newPassword || typeof newPassword !== 'string' || newPassword.trim().length < 6) {
    return res.status(400).json({ error: "Password must be at least 6 characters long." });
  }
  customAdminPassword = newPassword.trim();
  if (db?.settings) {
    db.settings.adminPassword = customAdminPassword;
    saveDb();
    await saveSettingsToFirestore(db.settings);
  }
  return res.json({ success: true, message: "Admin password updated and synced successfully." });
});

async function checkAdminAuth(req: express.Request, res: express.Response, next: express.NextFunction) {
  const authHeader = req.headers.authorization;
  const token = authHeader && authHeader.startsWith('Bearer ') ? authHeader.substring(7).trim() : null;
  const customHeader = (req.headers['x-admin-token'] as string || '').trim();
  const validToken = token || customHeader;

  if (!validToken) {
    return res.status(401).json({ error: "Unauthorized. Valid admin session token required." });
  }

  // 1. Verify cryptographic HMAC session token
  if (validToken.startsWith('techfix_sess_') && verifyAdminSessionToken(validToken)) {
    return next();
  }

  // 2. Verify Firebase Auth ID Token if passed as Bearer token
  if (validToken.split('.').length === 3) {
    const emailFromToken = await verifyFirebaseIdToken(validToken);
    if (emailFromToken && AUTHORIZED_ADMIN_EMAILS.has(emailFromToken.toLowerCase())) {
      return next();
    }
  }

  return res.status(401).json({ error: "Unauthorized. Valid admin session token required." });
}

// Admin full data — reads Firestore settings first so Vercel always shows latest saved config
app.get('/api/admin/data', checkAdminAuth, async (req, res) => {
  // Always fetch latest data from Firestore (makes admin panel persist across Vercel cold starts)
  try {
    const [firestoreSettings, firestoreInquiries, firestoreBookings] = await Promise.all([
      loadSettingsFromFirestore().catch(() => null),
      loadInquiriesFromFirestore().catch(() => []),
      loadBookingsFromFirestore().catch(() => [])
    ]);
    if (firestoreSettings && typeof firestoreSettings === 'object' && Object.keys(firestoreSettings).length > 0) {
      db.settings = { ...db.settings, ...firestoreSettings };
      NOTIFICATION_DESTINATION = getNotificationDestination();
    }
    if (Array.isArray(firestoreInquiries)) {
      db.inquiries = firestoreInquiries;
    }
    if (Array.isArray(firestoreBookings)) {
      db.bookings = firestoreBookings;
    }
  } catch (err) {
    console.error('[FIRESTORE] Admin data GET overlay error:', err);
  }

  res.json({
    settings: sanitizeSettingsForClient(db.settings),
    services: db.services,
    serviceAreas: db.serviceAreas,
    faqs: db.faqs,
    caseStudies: db.caseStudies,
    bookings: db.bookings,
    inquiries: db.inquiries || [],
    websiteContent: db.websiteContent,
    categories: db.categories,
    media: db.media,
    customers: db.customers,
    activityLogs: db.activityLogs,
    pageSections: db.pageSections,
    problemSolutions: db.problemSolutions || [],
    problemLeads: db.problemLeads || []
  });
});

// ----------------- PAGE SECTIONS & CONTENT CMS API -----------------

// Update whole section or page metadata (title, subtitle, badge)
app.put('/api/admin/page-sections/:sectionKey', checkAdminAuth, async (req, res) => {
  const { sectionKey } = req.params;
  const updates = req.body;
  if (!db.pageSections) {
    db.pageSections = { ...defaultData.pageSections };
  }
  
  const currentSection = (db.pageSections as any)[sectionKey] || {};
  (db.pageSections as any)[sectionKey] = {
    ...currentSection,
    ...updates
  };

  if (updates.pageStatus && db.pageSections.pageStatuses) {
    db.pageSections.pageStatuses[sectionKey] = updates.pageStatus;
  }

  db.activityLogs.unshift({
    id: `log-${Date.now()}`,
    action: "Page Section Updated",
    details: `Updated content metadata for section: ${sectionKey}`,
    timestamp: new Date().toISOString(),
    user: "Safiullah (Admin)"
  });

  saveDb();
  await savePageSectionsToFirestore(db.pageSections);
  res.json({ success: true, section: (db.pageSections as any)[sectionKey], pageSections: db.pageSections });
});

// Toggle page publish status (published / unpublished)
app.put('/api/admin/page-status/:sectionKey', checkAdminAuth, async (req, res) => {
  const { sectionKey } = req.params;
  const { status } = req.body;
  if (!db.pageSections) {
    db.pageSections = { ...defaultData.pageSections };
  }
  if (!db.pageSections.pageStatuses) {
    db.pageSections.pageStatuses = { ...(defaultData.pageSections?.pageStatuses || {}) } as any;
  }

  const newStatus = status === 'unpublished' ? 'unpublished' : 'published';
  db.pageSections.pageStatuses[sectionKey] = newStatus;

  if ((db.pageSections as any)[sectionKey]) {
    (db.pageSections as any)[sectionKey].pageStatus = newStatus;
  }

  db.activityLogs.unshift({
    id: `log-${Date.now()}`,
    action: newStatus === 'published' ? "Page Published" : "Page Unpublished",
    details: `Page [${sectionKey}] is now ${newStatus.toUpperCase()}`,
    timestamp: new Date().toISOString(),
    user: "Safiullah (Admin)"
  });

  saveDb();
  await savePageSectionsToFirestore(db.pageSections);
  res.json({ success: true, sectionKey, status: newStatus, pageStatuses: db.pageSections.pageStatuses });
});

// Add new content item to a section's sub-collection
app.post('/api/admin/page-sections/:sectionKey/:collectionKey', checkAdminAuth, async (req, res) => {
  const { sectionKey, collectionKey } = req.params;
  const itemData = req.body;

  if (!db.pageSections) {
    db.pageSections = { ...defaultData.pageSections };
  }
  const section = (db.pageSections as any)[sectionKey];
  if (!section) {
    return res.status(404).json({ error: `Section ${sectionKey} not found` });
  }

  if (!Array.isArray(section[collectionKey])) {
    section[collectionKey] = [];
  }

  const newItem = {
    id: `${sectionKey}-${Date.now().toString(36)}`,
    ...itemData,
    status: itemData.status === 'unpublished' ? 'unpublished' : 'published'
  };

  section[collectionKey].push(newItem);

  db.activityLogs.unshift({
    id: `log-${Date.now()}`,
    action: "Content Item Created",
    details: `Added new item to ${sectionKey} > ${collectionKey}: "${newItem.title || newItem.name || newItem.id}"`,
    timestamp: new Date().toISOString(),
    user: "Safiullah (Admin)"
  });

  saveDb();
  await savePageSectionsToFirestore(db.pageSections);
  res.status(201).json({ success: true, item: newItem, collection: section[collectionKey] });
});

// Edit existing content item in a section's sub-collection
app.put('/api/admin/page-sections/:sectionKey/:collectionKey/:itemId', checkAdminAuth, async (req, res) => {
  const { sectionKey, collectionKey, itemId } = req.params;
  const updates = req.body;

  if (!db.pageSections) {
    db.pageSections = { ...defaultData.pageSections };
  }
  const section = (db.pageSections as any)[sectionKey];
  if (!section || !Array.isArray(section[collectionKey])) {
    return res.status(404).json({ error: `Collection ${collectionKey} in section ${sectionKey} not found` });
  }

  const index = section[collectionKey].findIndex((i: any) => i.id === itemId);
  if (index === -1) {
    return res.status(404).json({ error: `Item ${itemId} not found` });
  }

  section[collectionKey][index] = {
    ...section[collectionKey][index],
    ...updates,
    id: itemId // preserve ID
  };

  db.activityLogs.unshift({
    id: `log-${Date.now()}`,
    action: "Content Item Updated",
    details: `Updated item in ${sectionKey} > ${collectionKey}: "${section[collectionKey][index].title || itemId}"`,
    timestamp: new Date().toISOString(),
    user: "Safiullah (Admin)"
  });

  saveDb();
  await savePageSectionsToFirestore(db.pageSections);
  res.json({ success: true, item: section[collectionKey][index], collection: section[collectionKey] });
});

// Delete content item from a section's sub-collection
app.delete('/api/admin/page-sections/:sectionKey/:collectionKey/:itemId', checkAdminAuth, async (req, res) => {
  const { sectionKey, collectionKey, itemId } = req.params;

  if (!db.pageSections) {
    db.pageSections = { ...defaultData.pageSections };
  }
  const section = (db.pageSections as any)[sectionKey];
  if (!section || !Array.isArray(section[collectionKey])) {
    return res.status(404).json({ error: `Collection ${collectionKey} in section ${sectionKey} not found` });
  }

  const index = section[collectionKey].findIndex((i: any) => i.id === itemId);
  if (index === -1) {
    return res.status(404).json({ error: `Item ${itemId} not found` });
  }

  const removed = section[collectionKey].splice(index, 1)[0];

  db.activityLogs.unshift({
    id: `log-${Date.now()}`,
    action: "Content Item Deleted",
    details: `Deleted item from ${sectionKey} > ${collectionKey}: "${removed.title || itemId}"`,
    timestamp: new Date().toISOString(),
    user: "Safiullah (Admin)"
  });

  saveDb();
  await savePageSectionsToFirestore(db.pageSections);
  res.json({ success: true, removedId: itemId, collection: section[collectionKey] });
});

// Toggle content item published / unpublished status
app.put('/api/admin/page-sections/:sectionKey/:collectionKey/:itemId/toggle', checkAdminAuth, async (req, res) => {
  const { sectionKey, collectionKey, itemId } = req.params;

  if (!db.pageSections) {
    db.pageSections = { ...defaultData.pageSections };
  }
  const section = (db.pageSections as any)[sectionKey];
  if (!section || !Array.isArray(section[collectionKey])) {
    return res.status(404).json({ error: `Collection ${collectionKey} in section ${sectionKey} not found` });
  }

  const index = section[collectionKey].findIndex((i: any) => i.id === itemId);
  if (index === -1) {
    return res.status(404).json({ error: `Item ${itemId} not found` });
  }

  const currentStatus = section[collectionKey][index].status;
  const newStatus = (currentStatus === 'published' || currentStatus === 'active') ? 'unpublished' : 'published';
  section[collectionKey][index].status = newStatus;

  db.activityLogs.unshift({
    id: `log-${Date.now()}`,
    action: newStatus === 'published' ? "Content Item Published" : "Content Item Unpublished",
    details: `Item "${section[collectionKey][index].title || itemId}" in ${sectionKey} is now ${newStatus.toUpperCase()}`,
    timestamp: new Date().toISOString(),
    user: "Safiullah (Admin)"
  });

  saveDb();
  await savePageSectionsToFirestore(db.pageSections);
  res.json({ success: true, item: section[collectionKey][index], newStatus });
});

// ----------------- SERVICES CRUD -----------------
app.post('/api/admin/services', checkAdminAuth, async (req, res) => {
  const { title, shortDesc, fullDesc, priceStarting, priceNote, turnaround, icon, customIcon, status, workflow, warningNote, diagnosticSteps } = req.body;
  if (!title) {
    return res.status(400).json({ error: "Service title is required" });
  }

  const newService = {
    id: `srv-${Date.now().toString(36)}`,
    key: title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, ''),
    title: String(title).trim(),
    shortDesc: String(shortDesc || '').trim(),
    fullDesc: String(fullDesc || '').trim(),
    priceStarting: String(priceStarting || 'From Rs. 1,000').trim(),
    priceNote: String(priceNote || '').trim(),
    turnaround: String(turnaround || '45 – 60 mins').trim(),
    icon: icon || 'Wrench',
    customIcon: customIcon || undefined,
    // Canonical vocabulary: ARCHIVED/UNPUBLISHED/DRAFT must NOT become
    // 'active' (the old ternary mapped every non-'inactive' value to active).
    status: normalizeServiceStatus(status || 'active'),
    order: db.services.length + 1,
    workflow: Array.isArray(workflow) ? workflow : [],
    warningNote: warningNote || undefined,
    diagnosticSteps: Array.isArray(diagnosticSteps) ? diagnosticSteps : undefined
  };

  // Firestore first: if the durable save fails, do not leave a service
  // that exists only in the ephemeral /tmp copy.
  const saved = await saveServiceToFirestore(newService);
  if (!saved) {
    return res.status(500).json({ error: "Service could not be saved to the database. It was not created." });
  }
  (db.services as any[]).push(newService);
  db.activityLogs.unshift({
    id: `log-${Date.now()}`,
    action: "Service Created",
    details: `Created new service: "${newService.title}" with price ${newService.priceStarting}`,
    timestamp: new Date().toISOString(),
    user: "Safiullah (Admin)"
  });

  saveDb();
  res.status(201).json({ success: true, service: newService });
});

app.put('/api/admin/services/:id', checkAdminAuth, async (req, res) => {
  const { id } = req.params;
  const index = db.services.findIndex((s: any) => s.id === id);
  if (index === -1) {
    return res.status(404).json({ error: "Service not found" });
  }

  // Normalize any legacy status value (PUBLISHED/UNPUBLISHED/…) to the
  // canonical active/inactive vocabulary before persisting (F11).
  if (req.body && typeof req.body.status !== 'undefined') {
    req.body.status = normalizeServiceStatus(req.body.status);
  }

  const updatedService = { ...db.services[index], ...req.body, id };
  // Firestore first: if the durable save fails, the in-memory copy must not
  // diverge from it (the next cold start would silently revert the edit).
  const saved = await saveServiceToFirestore(updatedService);
  if (!saved) {
    return res.status(500).json({ error: "Service could not be saved to the database. No changes were applied." });
  }
  db.services[index] = updatedService;
  db.activityLogs.unshift({
    id: `log-${Date.now()}`,
    action: "Service Updated",
    details: `Updated service details: "${db.services[index].title}"`,
    timestamp: new Date().toISOString(),
    user: "Safiullah (Admin)"
  });

  saveDb();
  res.json({ success: true, service: db.services[index] });
});

app.delete('/api/admin/services/:id', checkAdminAuth, async (req, res) => {
  const { id } = req.params;
  const item = db.services.find((s: any) => s.id === id || s.key === id);
  if (!item) {
    // Not in the server copy — still must remove it from Firestore, which
    // is what the live site actually reads. Do not claim success if that fails.
    const removed = await deleteServiceFromFirestore(id);
    if (!removed) {
      return res.status(500).json({ error: "Service could not be deleted from the database. It is still in Firestore." });
    }
    return res.json({ success: true, message: "Item was already deleted" });
  }

  db.services = db.services.filter((s: any) => s.id !== id && s.key !== id);
  db.activityLogs.unshift({
    id: `log-${Date.now()}`,
    action: "Service Deleted",
    details: `Deleted service: "${item.title}"`,
    timestamp: new Date().toISOString(),
    user: "Safiullah (Admin)"
  });

  saveDb();
  const removedFromFirestore = await deleteServiceFromFirestore(item.id || id);
  if (!removedFromFirestore) {
    // The local /tmp copy is gone, but Firestore still has it — on the next
    // Vercel cold start the Firestore copy is overlaid back in, so the
    // service would come back. Report failure instead of fake success.
    return res.status(500).json({ error: "Service could not be deleted from the database (Firestore). It is still stored there and will reappear on the website." });
  }
  res.json({ success: true, deletedId: id });
});

const handleToggleService = async (req: any, res: any) => {
  const { id } = req.params;
  const index = db.services.findIndex((s: any) => s.id === id || s.key === id);
  if (index === -1) return res.status(404).json({ error: "Service not found" });

  const currentStatus = db.services[index].status;
  const newStatus = (currentStatus === 'active' || currentStatus === 'published') ? 'inactive' : 'active';
  const toggledService = { ...db.services[index], status: newStatus };
  const saved = await saveServiceToFirestore(toggledService);
  if (!saved) {
    return res.status(500).json({ error: "Service status could not be saved to the database. It was not changed." });
  }
  db.services[index] = toggledService;
  db.activityLogs.unshift({
    id: `log-${Date.now()}`,
    action: "Service Status Toggled",
    details: `${db.services[index].title} is now ${newStatus.toUpperCase()}`,
    timestamp: new Date().toISOString(),
    user: "Safiullah (Admin)"
  });

  saveDb();
  res.json({ success: true, service: db.services[index] });
};

app.put('/api/admin/services/:id/toggle', checkAdminAuth, handleToggleService);
app.patch('/api/admin/services/:id/toggle', checkAdminAuth, handleToggleService);

app.post('/api/admin/services/:id/publish', checkAdminAuth, async (req, res) => {
  const { id } = req.params;
  const index = db.services.findIndex((s: any) => s.id === id || s.key === id);
  if (index === -1) return res.status(404).json({ error: "Service not found" });

  const updatedService = { ...db.services[index], status: 'active' };
  const saved = await saveServiceToFirestore(updatedService);
  if (!saved) {
    return res.status(500).json({ error: "Service status could not be saved to the database. It was not changed." });
  }
  db.services[index] = updatedService;
  saveDb();
  res.json({ success: true, service: db.services[index] });
});

app.post('/api/admin/services/:id/unpublish', checkAdminAuth, async (req, res) => {
  const { id } = req.params;
  const index = db.services.findIndex((s: any) => s.id === id || s.key === id);
  if (index === -1) return res.status(404).json({ error: "Service not found" });

  const updatedService = { ...db.services[index], status: 'inactive' };
  const saved = await saveServiceToFirestore(updatedService);
  if (!saved) {
    return res.status(500).json({ error: "Service status could not be saved to the database. It was not changed." });
  }
  db.services[index] = updatedService;
  saveDb();
  res.json({ success: true, service: db.services[index] });
});

app.post('/api/admin/services/reorder', checkAdminAuth, async (req, res) => {
  const { serviceIds } = req.body;
  if (!Array.isArray(serviceIds)) {
    return res.status(400).json({ error: "serviceIds array required" });
  }

  const reordered: any[] = [];
  serviceIds.forEach((id, idx) => {
    const item = db.services.find((s: any) => s.id === id);
    if (item) {
      item.order = idx + 1;
      reordered.push(item);
    }
  });

  // add remaining
  db.services.forEach((s: any) => {
    if (!reordered.some(r => r.id === s.id)) {
      s.order = reordered.length + 1;
      reordered.push(s);
    }
  });

  // Normalize + save first so a failed Firestore write cannot leave the
  // in-memory order diverged from the database.
  const normalizedReorder = reordered.map((s: any) => ({ ...s, status: normalizeServiceStatus(s.status) }));
  const reorderSaves = await Promise.all(normalizedReorder.map((s: any) => saveServiceToFirestore(s)));
  if (reorderSaves.some((ok) => !ok)) {
    return res.status(500).json({ error: "Service order could not be saved to the database. It was not changed." });
  }
  db.services = normalizedReorder;
  saveDb();
  res.json({ success: true, services: db.services });
});

app.put('/api/admin/services', checkAdminAuth, async (req, res) => {
  const { services } = req.body;
  if (Array.isArray(services)) {
    // Validate + normalize every row before touching anything: the old code
    // saved rows with no title and mapped ARCHIVED/UNPUBLISHED/DRAFT to
    // 'active' via saveServiceToFirestore's caller-side assumptions.
    const normalized = services.map((s: any) => ({
      ...s,
      title: String(s?.title || '').trim(),
      status: normalizeServiceStatus(s?.status),
    }));
    const badRow = normalized.find((s: any) => !s.title);
    if (badRow) {
      return res.status(400).json({ error: "Every service needs a title. One row was missing it, so nothing was saved." });
    }
    const bulkSaves = await Promise.all(normalized.map((s: any) => saveServiceToFirestore(s)));
    if (bulkSaves.some((ok) => !ok)) {
      return res.status(500).json({ error: "Services could not be saved to the database. Nothing was changed." });
    }
    db.services = normalized;
    saveDb();
    return res.json({ success: true, services: db.services });
  }
  res.status(400).json({ error: "Invalid services format" });
});

// ----------------- PROBLEM SOLUTIONS CRUD -----------------
app.get('/api/problem-solutions', async (req, res) => {
  await firestoreReady;
  const published = (db.problemSolutions || []).filter((p: any) => p.status !== 'unpublished');
  res.json({ success: true, problemSolutions: published });
});

app.get('/api/admin/problem-solutions', checkAdminAuth, async (req, res) => {
  await firestoreReady;
  res.json({ success: true, problemSolutions: db.problemSolutions || [] });
});

app.post('/api/admin/problem-solutions', checkAdminAuth, async (req, res) => {
  const data = req.body;
  if (!data.title) return res.status(400).json({ error: "Title is required" });

  if (!Array.isArray(db.problemSolutions)) db.problemSolutions = [];

  const newItem = {
    id: `prob-${Date.now().toString(36)}`,
    key: data.key || data.title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, ''),
    badge: data.badge || 'TECHNICAL SOLUTION',
    title: String(data.title).trim(),
    subtitle: data.subtitle || '',
    shortDesc: data.shortDesc || '',
    symptomsWhenNeeded: Array.isArray(data.symptomsWhenNeeded) ? data.symptomsWhenNeeded : [],
    honestAssessment: data.honestAssessment || '',
    turnaroundCriteria: data.turnaroundCriteria || '',
    turnaroundFactors: Array.isArray(data.turnaroundFactors) ? data.turnaroundFactors : [],
    protocolBadge: data.protocolBadge || '',
    protocolTitle: data.protocolTitle || '',
    steps: Array.isArray(data.steps) ? data.steps : [],
    priceStarting: data.priceStarting || 'Contact for diagnosis',
    ctaText: data.ctaText || 'Book Diagnosis',
    serviceKey: data.serviceKey || '',
    warningRules: Array.isArray(data.warningRules) ? data.warningRules : [],
    recoverableScenarios: Array.isArray(data.recoverableScenarios) ? data.recoverableScenarios : [],
    unrecoverableScenarios: Array.isArray(data.unrecoverableScenarios) ? data.unrecoverableScenarios : [],
    benefits: Array.isArray(data.benefits) ? data.benefits : [],
    status: data.status === 'unpublished' ? 'unpublished' : 'published',
    order: db.problemSolutions.length + 1
  };

  db.problemSolutions.push(newItem);
  db.activityLogs.unshift({
    id: `log-${Date.now()}`,
    action: "Problem Solution Created",
    details: `Created problem solution: "${newItem.title}"`,
    timestamp: new Date().toISOString(),
    user: "Safiullah (Admin)"
  });
  saveDb();
  await saveProblemSolutionsToFirestore(db.problemSolutions);
  res.status(201).json({ success: true, item: newItem });
});

app.put('/api/admin/problem-solutions/:id', checkAdminAuth, async (req, res) => {
  const { id } = req.params;
  const index = (db.problemSolutions || []).findIndex((p: any) => p.id === id || p.key === id);
  if (index === -1) return res.status(404).json({ error: "Problem solution not found" });

  db.problemSolutions[index] = {
    ...db.problemSolutions[index],
    ...req.body,
    id: db.problemSolutions[index].id
  };

  db.activityLogs.unshift({
    id: `log-${Date.now()}`,
    action: "Problem Solution Updated",
    details: `Updated problem solution: "${db.problemSolutions[index].title}"`,
    timestamp: new Date().toISOString(),
    user: "Safiullah (Admin)"
  });
  saveDb();
  await saveProblemSolutionsToFirestore(db.problemSolutions);
  res.json({ success: true, item: db.problemSolutions[index] });
});

app.delete('/api/admin/problem-solutions/:id', checkAdminAuth, async (req, res) => {
  const { id } = req.params;
  const index = (db.problemSolutions || []).findIndex((p: any) => p.id === id || p.key === id);
  if (index === -1) return res.status(404).json({ error: "Problem solution not found" });

  const removed = db.problemSolutions.splice(index, 1)[0];
  db.activityLogs.unshift({
    id: `log-${Date.now()}`,
    action: "Problem Solution Deleted",
    details: `Removed problem solution: "${removed.title}"`,
    timestamp: new Date().toISOString(),
    user: "Safiullah (Admin)"
  });
  saveDb();
  await saveProblemSolutionsToFirestore(db.problemSolutions);
  res.json({ success: true, removedId: id });
});

app.patch('/api/admin/problem-solutions/:id/status', checkAdminAuth, async (req, res) => {
  const { id } = req.params;
  const index = (db.problemSolutions || []).findIndex((p: any) => p.id === id || p.key === id);
  if (index === -1) return res.status(404).json({ error: "Problem solution not found" });

  const newStatus = req.body.status || (db.problemSolutions[index].status === 'published' ? 'unpublished' : 'published');
  db.problemSolutions[index].status = newStatus;
  saveDb();
  await saveProblemSolutionsToFirestore(db.problemSolutions);
  res.json({ success: true, item: db.problemSolutions[index], status: newStatus });
});

// ----------------- PROBLEM LEADS CRM -----------------
app.post('/api/problem-leads', publicApiRateLimiter, async (req, res) => {
  const { fullName, phone, whatsapp, email, area, deviceType, problemTitle, problemDescription, urgency } = req.body;
  if (!fullName || !phone || !problemDescription) {
    return res.status(400).json({ error: "Full name, phone, and problem description are required." });
  }

  if (!Array.isArray(db.problemLeads)) db.problemLeads = [];

  const newLead = {
    id: `LEAD-PRB-${Date.now().toString(36).toUpperCase()}`,
    createdAt: new Date().toISOString(),
    fullName: String(fullName).trim(),
    phone: String(phone).trim(),
    whatsapp: String(whatsapp || phone).trim(),
    email: email ? String(email).trim() : undefined,
    area: String(area || 'Peshawar').trim(),
    deviceType: String(deviceType || 'Computer').trim(),
    problemTitle: String(problemTitle || 'Unlisted Computer Problem').trim(),
    problemDescription: String(problemDescription).trim(),
    urgency: urgency === 'urgent' ? 'urgent' : 'normal',
    status: 'NEW',
    technicianNotes: ''
  };

  db.problemLeads.unshift(newLead);
  db.activityLogs.unshift({
    id: `log-${Date.now()}`,
    action: "New Problem Lead",
    details: `Customer [${newLead.fullName}] submitted unlisted problem: "${newLead.problemTitle}" (${newLead.phone})`,
    timestamp: new Date().toISOString(),
    user: "Website Visitor"
  });
  saveDb();
  await saveProblemLeadToFirestore(newLead);

  // Dispatch Email Notification to Admin Destination
  try {
    const adminDest = getNotificationDestination();
    const subject = sanitizeEmailSubject(`[LEAD INQUIRY] Problem Research Request: ${newLead.problemTitle} (${newLead.fullName})`);
    const emailHtml = generateBrandedEmailHtml({
      title: "New Problem Research & Diagnosis Request",
      badge: "RESEARCH LEAD",
      fullName: newLead.fullName,
      phone: newLead.phone,
      whatsapp: newLead.whatsapp,
      email: newLead.email,
      area: newLead.area,
      service: `Problem: ${newLead.problemTitle}`,
      message: `Device: ${newLead.deviceType}\nUrgency: ${newLead.urgency.toUpperCase()}\nRef: ${newLead.id}\n\nProblem Description:\n${newLead.problemDescription}`,
      urgency: newLead.urgency
    });

    sendNotificationEmail({
      to: adminDest,
      subject,
      html: emailHtml,
      leadType: "Problem Research Lead",
      leadName: newLead.fullName
    }).catch(e => console.warn('Problem lead email dispatch error:', e));
  } catch (err) {
    console.warn('Problem lead email notification handled:', err);
  }

  res.status(201).json({
    success: true,
    lead: newLead,
    message: "Thank you! Your computer problem has been received. Safiullah will research your symptom and contact you shortly."
  });
});

app.get('/api/admin/problem-leads', checkAdminAuth, async (req, res) => {
  await firestoreReady;
  const fsLeads = await loadProblemLeadsFromFirestore();
  // Firestore is authoritative: assign even when empty (the old length>0
  // guard kept showing leads the admin had already deleted).
  if (fsLeads !== null) {
    db.problemLeads = fsLeads;
  }
  res.json({ success: true, problemLeads: db.problemLeads || [] });
});

app.patch('/api/admin/problem-leads/:id/status', checkAdminAuth, async (req, res) => {
  const { id } = req.params;
  const { status } = req.body;
  let lead = (db.problemLeads || []).find((l: any) => l.id === id);
  if (!lead) {
    // The lead may exist only in Firestore (in-memory copy is stale
    // after a cold start). Reload before giving up.
    const fsLeads = await loadProblemLeadsFromFirestore();
    if (fsLeads !== null) db.problemLeads = fsLeads;
    lead = (db.problemLeads || []).find((l: any) => l.id === id);
  }
  if (!lead) return res.status(404).json({ error: "Lead not found" });

  lead.status = status;
  lead.updatedAt = new Date().toISOString();
  saveDb();
  await saveProblemLeadToFirestore(lead);
  res.json({ success: true, lead });
});

app.post('/api/admin/problem-leads/:id/notes', checkAdminAuth, async (req, res) => {
  const { id } = req.params;
  const { notes } = req.body;
  let lead = (db.problemLeads || []).find((l: any) => l.id === id);
  if (!lead) {
    // The lead may exist only in Firestore (in-memory copy is stale
    // after a cold start). Reload before giving up.
    const fsLeads = await loadProblemLeadsFromFirestore();
    if (fsLeads !== null) db.problemLeads = fsLeads;
    lead = (db.problemLeads || []).find((l: any) => l.id === id);
  }
  if (!lead) return res.status(404).json({ error: "Lead not found" });

  lead.technicianNotes = notes;
  lead.updatedAt = new Date().toISOString();
  saveDb();
  await saveProblemLeadToFirestore(lead);
  res.json({ success: true, lead });
});

app.delete('/api/admin/problem-leads/:id', checkAdminAuth, async (req, res) => {
  const { id } = req.params;
  let index = (db.problemLeads || []).findIndex((l: any) => l.id === id);
  if (index === -1) {
    const fsLeads = await loadProblemLeadsFromFirestore();
    if (fsLeads !== null) db.problemLeads = fsLeads;
    index = (db.problemLeads || []).findIndex((l: any) => l.id === id);
  }
  if (index === -1) {
    // Not in memory even after reload — still try the Firestore delete so a
    // Firestore-only lead is not left behind; report honestly if it fails.
    const removedFromFirestore = await deleteProblemLeadFromFirestore(id);
    if (!removedFromFirestore) {
      return res.status(404).json({ error: "Lead not found" });
    }
    return res.json({ success: true, removedId: id });
  }

  const removed = db.problemLeads.splice(index, 1)[0];
  saveDb();
  const removedFromFirestore = await deleteProblemLeadFromFirestore(id);
  if (!removedFromFirestore) {
    return res.status(500).json({ error: "Lead could not be deleted from the database. It is still stored there and may reappear." });
  }
  res.json({ success: true, removedId: id });
});

// ----------------- CUSTOM ICON UPLOAD -----------------
app.post('/api/admin/upload-icon', checkAdminAuth, (req, res) => {
  const { filename, dataUrl } = req.body;
  if (!dataUrl || !dataUrl.startsWith('data:image/')) {
    return res.status(400).json({ error: "Valid base64 image dataUrl required." });
  }

  ensureDbDirectory();
  if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  }

  const matches = dataUrl.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,([\s\S]+)$/);
  if (!matches || !matches[2]) {
    return res.status(400).json({ error: "Malformed base64 image data." });
  }

  // The old code trusted the MIME type for the extension (including svg+xml)
  // and never checked the bytes — an SVG upload is a stored-XSS vector and a
  // renamed non-image passes as an icon. Reject SVG outright and verify the
  // real format from the magic bytes before writing anything to disk.
  const claimedExt = matches[1].toLowerCase();
  if (claimedExt === 'svg+xml' || claimedExt === 'svg') {
    return res.status(400).json({ error: "SVG icons are not allowed. Upload a JPEG, PNG, WebP or GIF image." });
  }
  const buf = Buffer.from(matches[2].replace(/\s+/g, ''), 'base64');
  const { valid, ext: realExt } = validateImageMagicBytes(buf);
  if (!valid) {
    return res.status(400).json({ error: "Invalid image format. Only authentic JPEG, PNG, WebP, and GIF images are permitted." });
  }
  const ext = realExt;
  const safeBase = (filename || 'service-icon')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/(^-|-$)/g, '');
  const outFilename = `icon-${safeBase}-${Date.now().toString(36)}.${ext}`;
  const outPath = path.join(UPLOADS_DIR, outFilename);

  fs.writeFileSync(outPath, buf);

  const finalUrl = `/uploads/${outFilename}`;
  if (!Array.isArray(db.media)) db.media = [];
  db.media.unshift({
    id: `media-icon-${Date.now().toString(36)}`,
    name: outFilename,
    url: finalUrl,
    dataUrl: dataUrl.length < 500000 ? dataUrl : undefined,
    size: `${(buf.length / 1024).toFixed(1)} KB`,
    type: `image/${ext}`,
    uploadedAt: new Date().toISOString(),
    usedIn: 'Service Custom Icon'
  });
  saveDb();

  res.json({ success: true, url: finalUrl, filename: outFilename });
});

// ----------------- BOOKINGS / REQUESTS CRUD -----------------
app.post('/api/admin/bookings', checkAdminAuth, (req, res) => {
  const {
    fullName,
    phone,
    whatsapp,
    area,
    deviceType,
    computerBrandModel,
    serviceRequired,
    problemDescription,
    preferredDate,
    preferredTime,
    urgency,
    containsImportantData,
    status,
    adminNotes,
    scheduledTime
  } = req.body;

  if (!fullName || !phone) {
    return res.status(400).json({ error: "Full Name and Phone Number are required" });
  }

  const newBooking = {
    id: `PSH-ADM-${Date.now().toString(36).toUpperCase()}`,
    createdAt: new Date().toISOString(),
    fullName: String(fullName).trim(),
    phone: String(phone).trim(),
    whatsapp: String(whatsapp || phone).trim(),
    area: String(area || "Peshawar").trim(),
    deviceType: deviceType || "Laptop",
    computerBrandModel: String(computerBrandModel || "").trim(),
    serviceRequired: String(serviceRequired || "General Troubleshooting").trim(),
    problemDescription: String(problemDescription || "").trim(),
    preferredDate: preferredDate || new Date().toISOString().split('T')[0],
    preferredTime: preferredTime || "Morning (10 AM - 1 PM)",
    urgency: urgency === "Urgent" ? "Urgent" : "Normal",
    containsImportantData: containsImportantData === "YES" ? "YES" : "NO",
    status: status || "NEW",
    adminNotes: adminNotes || "",
    scheduledTime: scheduledTime || ""
  };

  db.bookings.unshift(newBooking);

  db.activityLogs.unshift({
    id: `log-${Date.now()}`,
    action: "Booking Created Manually",
    details: `Admin booked on-site visit for ${newBooking.fullName} (${newBooking.area})`,
    timestamp: new Date().toISOString(),
    user: "Safiullah (Admin)"
  });

  saveDb();
  res.status(201).json({ success: true, booking: newBooking });
});

app.put('/api/admin/bookings/:id', checkAdminAuth, async (req, res) => {
  const rawId = req.params.id || '';
  const decodedId = decodeURIComponent(rawId).trim();
  const targetIdLower = decodedId.toLowerCase();

  const index = db.bookings.findIndex((b: any) => 
    (b.id && b.id.trim().toLowerCase() === targetIdLower) ||
    ((b as any).trackingId && (b as any).trackingId.trim().toLowerCase() === targetIdLower) ||
    b.id === rawId ||
    b.id === decodedId
  );

  if (index === -1) {
    // Look up in Firestore first to avoid overwriting or creating blank records
    const fsDb = getFirestoreInstance();
    let fsBooking: any = null;
    if (fsDb) {
      try {
        const snap = await fsDb.collection('requests').doc(decodedId).get();
        if (snap.exists) {
          fsBooking = { id: snap.id, ...snap.data() };
        } else {
          const srvSnap = await fsDb.collection('serviceRequests').doc(decodedId).get();
          if (srvSnap.exists) {
            fsBooking = { id: srvSnap.id, ...srvSnap.data() };
          }
        }
      } catch (e) {
        console.error('[FIRESTORE] Lookup failed in PUT booking:', e);
      }
    }

    if (!fsBooking) {
      return res.status(404).json({ error: `Booking not found: ${decodedId}` });
    }

    const incomingEmail = extractCustomerEmail(req.body);
    const existingEmail = extractCustomerEmail(fsBooking);
    const finalEmail = incomingEmail || existingEmail;

    const updated = { ...fsBooking, ...req.body, id: fsBooking.id || decodedId };
    if (finalEmail) {
      updated.email = finalEmail;
    } else {
      delete updated.email;
    }
    db.bookings.unshift(updated);
    saveDb();
    await saveBookingToFirestore(updated);
    return res.json({ success: true, booking: updated });
  }

  const incomingEmail = extractCustomerEmail(req.body);
  const existingEmail = extractCustomerEmail(db.bookings[index]);
  const finalEmail = incomingEmail || existingEmail;

  const prevStatus = db.bookings[index].status;
  db.bookings[index] = { ...db.bookings[index], ...req.body, id: db.bookings[index].id };
  if (finalEmail) {
    db.bookings[index].email = finalEmail;
  } else {
    delete db.bookings[index].email;
  }

  if (req.body.status && req.body.status !== prevStatus) {
    db.activityLogs.unshift({
      id: `log-${Date.now()}`,
      action: "Booking Status Changed",
      details: `Request #${db.bookings[index].id} status changed from ${prevStatus} to ${req.body.status} (${db.bookings[index].fullName})`,
      timestamp: new Date().toISOString(),
      user: "Safiullah (Admin)"
    });
  }

  saveDb();
  await saveBookingToFirestore(db.bookings[index]);
  res.json({ success: true, booking: db.bookings[index] });
});

// Admin Action 1: Confirm Appointment (Triggers Customer Confirmation Email)
app.post('/api/admin/bookings/:id/confirm', checkAdminAuth, async (req, res) => {
  const rawId = req.params.id || '';
  const decodedId = decodeURIComponent(rawId).trim();
  const targetIdLower = decodedId.toLowerCase();

  let booking = db.bookings.find((b: any) => 
    (b.id && b.id.trim().toLowerCase() === targetIdLower) ||
    ((b as any).trackingId && (b as any).trackingId.trim().toLowerCase() === targetIdLower) ||
    b.id === rawId ||
    b.id === decodedId
  );

  if (!booking) {
    const fsDb = getFirestoreInstance();
    if (fsDb) {
      try {
        const snap = await fsDb.collection('requests').doc(decodedId).get();
        if (snap.exists) {
          booking = { id: snap.id, ...snap.data() };
          db.bookings.unshift(booking);
        } else {
          const srvSnap = await fsDb.collection('serviceRequests').doc(decodedId).get();
          if (srvSnap.exists) {
            booking = { id: srvSnap.id, ...srvSnap.data() };
            db.bookings.unshift(booking);
          }
        }
      } catch (e) {
        console.error('[FIRESTORE] Lookup failed in confirm booking:', e);
      }
    }
  }

  if (!booking) {
    return res.status(404).json({ error: "Booking not found" });
  }

  const scheduledTime = req.body.scheduledTime || booking.scheduledTime || `${booking.preferredDate} (${booking.preferredTime})`;
  booking.status = "CONFIRMED";
  booking.scheduledTime = scheduledTime;
  if (req.body.adminNotes !== undefined) {
    booking.adminNotes = req.body.adminNotes;
  }
  const incomingEmail = extractCustomerEmail(req.body);
  if (incomingEmail) {
    booking.email = incomingEmail;
  } else {
    // Preserve existing normalized email
    const norm = extractCustomerEmail(booking);
    if (norm) booking.email = norm;
  }

  // Also update linked Lead/Inquiry if exists
  const lead = (db.inquiries || []).find((inq: any) => 
    inq.bookingId === booking.id || 
    ((booking as any).leadId && inq.id === (booking as any).leadId) ||
    (inq.phone && inq.phone === booking.phone)
  );
  if (lead) {
    lead.status = "CONVERTED";
    (lead as any).scheduledTime = scheduledTime;
  }

  // Activity Log
  db.activityLogs.unshift({
    id: `log-confirm-${Date.now()}`,
    action: "Appointment Confirmed",
    details: `Appointment confirmed for ${booking.fullName} (${booking.area}). Scheduled Time: ${scheduledTime}`,
    timestamp: new Date().toISOString(),
    user: "Safiullah (Admin)"
  });

  saveDb();
  await saveBookingToFirestore(booking);
  if (lead) await saveInquiryToFirestore(lead);

  // Customer email is only sent if explicitly requested by admin (manual dispatch mode)
  let emailDelivery: any = { status: "not_attempted" };
  const targetEmail = (booking as any).email || (lead ? (lead as any).email : '');
  if (req.body.sendEmail === true && targetEmail && targetEmail.includes('@')) {
    const html = generateAppointmentConfirmedEmailHtml({
      booking,
      scheduledTime
    });
    const techPhone = getTechnicianPhone();
    const text = `
APPOINTMENT CONFIRMED - TECHFIX PESHAWAR
Booking Reference ID: ${booking.id}
Customer: ${booking.fullName}
Primary Phone: ${booking.phone}
WhatsApp: ${booking.whatsapp || booking.phone}
Area / Sector: ${booking.area} (Peshawar)
Service Required: ${booking.serviceRequired}
Device & Model: ${booking.deviceType} ${booking.computerBrandModel || ''}
Confirmed Arrival Slot: ${scheduledTime}
Urgency: ${(booking.urgency || 'NORMAL').toUpperCase()}
Important Data: ${booking.containsImportantData || 'NO'}

Your scheduled appointment is confirmed! Our technician will arrive at the scheduled time: ${scheduledTime}.
If you need to reschedule or have urgent queries, please call ${techPhone} or message on WhatsApp.
    `.trim();

    try {
      emailDelivery = await sendNotificationEmail({
        to: targetEmail,
        subject: `[CONFIRMED] Appointment Scheduled - TechFix Peshawar (Ref #${booking.id})`,
        html,
        text,
        lead: booking
      });
      console.log(`✅ Appointment confirmation email dispatched to ${targetEmail}: status=${emailDelivery.status}`);
    } catch (err: any) {
      console.error("Failed to send customer confirmation email:", err);
      emailDelivery = { status: "failed", error: err.message };
    }
  }

  res.json({
    success: true,
    booking,
    emailDelivery,
    message: req.body.sendEmail && targetEmail 
      ? (emailDelivery.status === 'sent' 
          ? `Appointment confirmed and email delivered to ${targetEmail}.` 
          : `Appointment confirmed, but email delivery status: ${emailDelivery.status}. (${emailDelivery.error || 'Check email configuration'})`)
      : `Appointment confirmed! (Schedule: ${scheduledTime}). Ready for WhatsApp confirmation or manual email dispatch.`
  });
});

// Dedicated Manual Endpoint: Send Confirmation Email for Booking
app.post('/api/admin/bookings/:id/send-confirmation-email', checkAdminAuth, async (req, res) => {
  const rawId = req.params.id || '';
  const decodedId = decodeURIComponent(rawId).trim();
  const targetIdLower = decodedId.toLowerCase();

  console.log(`[CONFIRM-EMAIL] Lookup requested for id="${decodedId}"`);

  let booking: any = db.bookings.find((b: any) => 
    (b.id && b.id.trim().toLowerCase() === targetIdLower) ||
    b.id === rawId ||
    b.id === decodedId
  );

  // Firestore fallback: on cold-start serverless instances the in-memory store
  // may not yet contain every document — look in requests and serviceRequests.
  if (!booking) {
    const fsDb = getFirestoreInstance();
    if (fsDb) {
      try {
        const collections = ['requests', 'serviceRequests', 'bookings'];
        for (const col of collections) {
          const snap = await fsDb.collection(col).doc(decodedId).get();
          if (snap.exists) {
            booking = { id: snap.id, ...snap.data() };
            db.bookings.unshift(booking); // cache in memory for this instance
            console.log(`[CONFIRM-EMAIL] Found "${decodedId}" in Firestore/${col}`);
            break;
          }
        }
      } catch (e) {
        console.error('[CONFIRM-EMAIL] Firestore fallback error:', (e as Error).message);
      }
    }
  }

  if (!booking) {
    console.warn(`[CONFIRM-EMAIL] 404 – id="${decodedId}" not found in memory or Firestore`);
    return res.status(404).json({ error: `Booking not found (id: ${decodedId}). The record may have been deleted or the ID is incorrect.` });
  }

  // Allow admin to override/correct customer email if provided
  const incoming = extractCustomerEmail({ email: req.body?.customerEmail });
  const onFile = extractCustomerEmail(booking);
  let targetEmail = incoming || onFile;
  if (!targetEmail) {
    return res.status(400).json({ error: "No valid customer email address on file for this booking. Please specify a valid customer email." });
  }

  // Detect common domain typos (e.g. @gamil.com, @gmil.com -> @gmail.com)
  const typoCheck = detectEmailDomainTypo(targetEmail);
  if (typoCheck.hasTypo) {
    return res.status(400).json({ 
      error: `Invalid email domain detected in "${targetEmail}". Did you mean "${typoCheck.suggestedEmail}"? Please correct the email before dispatching.` 
    });
  }

  // If customerEmail was supplied or corrected by admin, persist it to the booking record
  if (incoming && incoming !== (booking as any).email) {
    (booking as any).email = incoming;
    saveDb();
    await saveBookingToFirestore(booking);
  }

  const scheduledTime = req.body.scheduledTime || booking.scheduledTime || `${booking.preferredDate || 'Tomorrow'} (${booking.preferredTime || 'Morning'})`;
  const html = generateAppointmentConfirmedEmailHtml({
    booking,
    scheduledTime
  });
  const techPhone = getTechnicianPhone();
  const text = `
APPOINTMENT CONFIRMED - TECHFIX PESHAWAR
Booking Reference ID: ${booking.id}
Customer: ${booking.fullName}
Primary Phone: ${booking.phone}
WhatsApp: ${booking.whatsapp || booking.phone}
Area / Sector: ${booking.area} (Peshawar)
Service Required: ${booking.serviceRequired}
Device & Model: ${booking.deviceType} ${booking.computerBrandModel || ''}
Confirmed Arrival Slot: ${scheduledTime}

Your scheduled appointment is confirmed! Our technician will arrive at the scheduled time: ${scheduledTime}.
If you need assistance, please call ${techPhone}.
  `.trim();

  try {
    const emailDelivery = await sendNotificationEmail({
      to: targetEmail,
      subject: `[CONFIRMED] Appointment Scheduled - TechFix Peshawar (Ref #${booking.id})`,
      html,
      text,
      lead: booking
    });

    const isDelivered = emailDelivery.status === 'sent';
    if (!isDelivered) {
      return res.status(422).json({
        success: false,
        delivered: false,
        status: emailDelivery.status,
        provider: emailDelivery.provider,
        error: emailDelivery.error || `Email delivery failed (${emailDelivery.status}). Check email settings or SMTP password.`
      });
    }

    // Persist confirmed state to Firestore
    booking.status = "CONFIRMED";
    booking.scheduledTime = scheduledTime;
    saveDb();
    await saveBookingToFirestore(booking);

    return res.json({
      success: true,
      delivered: true,
      status: emailDelivery.status,
      provider: emailDelivery.provider,
      messageId: emailDelivery.messageId,
      message: `Confirmation email successfully delivered to ${targetEmail} via ${emailDelivery.provider.toUpperCase()}!`
    });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      error: err.message || "Failed to dispatch confirmation email."
    });
  }
});

// Admin Action 2: Contact Customer / Technician Note (Triggers Customer Contact Email)
app.post('/api/admin/bookings/:id/contact', checkAdminAuth, async (req, res) => {
  const rawId = req.params.id || '';
  const decodedId = decodeURIComponent(rawId).trim();
  const targetIdLower = decodedId.toLowerCase();

  let booking = db.bookings.find((b: any) => 
    (b.id && b.id.trim().toLowerCase() === targetIdLower) ||
    ((b as any).trackingId && (b as any).trackingId.trim().toLowerCase() === targetIdLower) ||
    b.id === rawId ||
    b.id === decodedId
  );

  if (!booking) {
    const fsDb = getFirestoreInstance();
    if (fsDb) {
      try {
        for (const col of ['requests', 'serviceRequests', 'bookings']) {
          const snap = await fsDb.collection(col).doc(decodedId).get();
          if (snap.exists) {
            booking = { id: snap.id, ...snap.data() };
            db.bookings.unshift(booking);
            console.log(`[CONTACT] Found "${decodedId}" in Firestore/${col}`);
            break;
          }
        }
      } catch (e) {
        console.error('[CONTACT] Firestore fallback error:', (e as Error).message);
      }
    }
  }

  if (!booking) {
    console.warn(`[CONTACT] 404 – id="${decodedId}" not found`);
    return res.status(404).json({ error: `Booking not found (id: ${decodedId}). The record may have been deleted.` });
  }


  booking.status = "CONTACTED";
  const technicianNote = req.body.technicianNote || req.body.adminNotes || "Our technician has reviewed your request and is reaching out to coordinate diagnostic details.";
  if (req.body.adminNotes !== undefined) {
    booking.adminNotes = req.body.adminNotes;
  }

  // Also update linked Lead/Inquiry
  const lead = (db.inquiries || []).find((inq: any) => 
    inq.bookingId === booking.id || 
    ((booking as any).leadId && inq.id === (booking as any).leadId) ||
    (inq.phone && inq.phone === booking.phone)
  );
  if (lead) {
    lead.status = "CONTACTED";
  }

  // Activity Log
  db.activityLogs.unshift({
    id: `log-contact-${Date.now()}`,
    action: "Customer Contacted",
    details: `Technician contacted ${booking.fullName} for Service #${booking.id} (${booking.serviceRequired})`,
    timestamp: new Date().toISOString(),
    user: "Safiullah (Admin)"
  });

  saveDb();
  await saveBookingToFirestore(booking);
  if (lead) await saveInquiryToFirestore(lead);

  // Trigger Contact Email to Customer only if explicitly requested
  let emailDelivery: any = { status: "not_attempted" };
  const targetEmail = (booking as any).email || (lead ? (lead as any).email : '');
  if (req.body.sendEmail === true && targetEmail && targetEmail.includes('@')) {
    const html = generateTechnicianContactEmailHtml({
      booking,
      technicianNote
    });
    const text = `
TECHNICIAN UPDATE - TECHFIX PESHAWAR
Service Request Ref ID: ${booking.id}
Customer: ${booking.fullName}
Service: ${booking.serviceRequired}
Device: ${booking.deviceType} ${booking.computerBrandModel || ''}

Our technician is contacting you regarding your computer service request!
Please check your WhatsApp or incoming calls (${booking.phone}).

Technician Note:
${technicianNote}

Direct WhatsApp: https://wa.me/${getTechnicianWhatsApp()}
Phone: ${getTechnicianPhone()}
    `.trim();

    try {
      emailDelivery = await sendNotificationEmail({
        to: targetEmail,
        subject: `Technician Update regarding your Service Request #${booking.id} - TechFix Peshawar`,
        html,
        text,
        lead: booking
      });
      console.log(`✅ Technician contact email dispatched to ${targetEmail}: status=${emailDelivery.status}`);
    } catch (err: any) {
      console.error("Failed to send customer contact email:", err);
      emailDelivery = { status: "failed", error: err.message };
    }
  }

  res.json({
    success: true,
    booking,
    emailDelivery,
    message: req.body.sendEmail && targetEmail 
      ? `Contact email sent to customer at ${targetEmail}.`
      : `Marked as contacted. Ready for WhatsApp dispatch.`
  });
});

// Admin Inquiries Actions: Confirm Appointment and Contact
app.post('/api/admin/inquiries/:id/confirm', checkAdminAuth, async (req, res) => {
  const { id } = req.params;
  const inquiry = (db.inquiries || []).find((inq: any) => inq.id === id);
  if (!inquiry) {
    return res.status(404).json({ error: "Inquiry not found" });
  }

  const scheduledTime = req.body.scheduledTime || `${(inquiry as any).preferredDate || new Date().toISOString().split('T')[0]} (${(inquiry as any).preferredTime || 'Morning (10 AM - 1 PM)'})`;
  inquiry.status = "CONVERTED";

  const incomingEmail = extractCustomerEmail(req.body);
  if (incomingEmail) {
    inquiry.email = incomingEmail;
  }

  // Find or create linked booking
  let booking = db.bookings.find((b: any) => b.id === (inquiry as any).bookingId || (inquiry.phone && b.phone === inquiry.phone));
  if (!booking) {
    booking = {
      id: (inquiry as any).bookingId || `PSH-${Date.now().toString(36).toUpperCase()}-${Math.floor(100 + Math.random() * 900)}`,
      createdAt: new Date().toISOString(),
      fullName: inquiry.fullName,
      email: incomingEmail || inquiry.email,
      phone: inquiry.phone,
      whatsapp: inquiry.whatsapp || inquiry.phone,
      area: inquiry.area || "Peshawar",
      deviceType: (inquiry as any).deviceType || "Laptop",
      computerBrandModel: (inquiry as any).computerBrandModel || "",
      serviceRequired: inquiry.service || inquiry.subject || "General Troubleshooting",
      problemDescription: inquiry.message,
      preferredDate: (inquiry as any).preferredDate || new Date().toISOString().split('T')[0],
      preferredTime: (inquiry as any).preferredTime || "Morning (10 AM - 1 PM)",
      urgency: (inquiry as any).urgency || "Normal",
      containsImportantData: (inquiry as any).containsImportantData || "NO",
      status: "CONFIRMED",
      adminNotes: req.body.adminNotes || "",
      scheduledTime
    } as any;
    db.bookings.unshift(booking);
    (inquiry as any).bookingId = booking.id;
  } else {
    booking.status = "CONFIRMED";
    booking.scheduledTime = scheduledTime;
    if (incomingEmail) booking.email = incomingEmail;
    if (req.body.adminNotes) booking.adminNotes = req.body.adminNotes;
  }

  saveDb();
  await saveInquiryToFirestore(inquiry);
  await saveBookingToFirestore(booking);

  // Customer email is only sent if explicitly requested by admin (manual dispatch mode)
  let emailDelivery: any = { status: "not_attempted" };
  const targetEmail = (req.body?.customerEmail && req.body.customerEmail.trim()) || inquiry.email || (booking as any).email;
  if (req.body.sendEmail === true && targetEmail && targetEmail.includes('@')) {
    const html = generateAppointmentConfirmedEmailHtml({
      booking,
      scheduledTime
    });
    const techPhone = getTechnicianPhone();
    const text = `
APPOINTMENT CONFIRMED - TECHFIX PESHAWAR
Booking Reference ID: ${booking.id}
Customer: ${booking.fullName}
Primary Phone: ${booking.phone}
WhatsApp: ${booking.whatsapp || booking.phone}
Area / Sector: ${booking.area} (Peshawar)
Service Required: ${booking.serviceRequired}
Device & Model: ${booking.deviceType} ${booking.computerBrandModel || ''}
Confirmed Arrival Slot: ${scheduledTime}

Your scheduled appointment is confirmed! Our technician will arrive at the scheduled time: ${scheduledTime}.
If you have any questions or need to reschedule, please call ${techPhone} or message on WhatsApp.
    `.trim();

    try {
      emailDelivery = await sendNotificationEmail({
        to: targetEmail,
        subject: `[CONFIRMED] Appointment Scheduled - TechFix Peshawar (Ref #${booking.id})`,
        html,
        text,
        lead: booking
      });
      console.log(`✅ Appointment confirmation email dispatched to ${targetEmail}: status=${emailDelivery.status}`);
    } catch (err: any) {
      console.error("Failed to send customer confirmation email:", err);
      emailDelivery = { status: "failed", error: err.message };
    }
  }

  res.json({
    success: true,
    inquiry,
    booking,
    emailDelivery,
    message: req.body.sendEmail && targetEmail
      ? (emailDelivery.status === 'sent'
          ? `Appointment confirmed! Confirmation email delivered to ${targetEmail}.`
          : `Appointment confirmed, but email status: ${emailDelivery.status}. (${emailDelivery.error || 'Check email configuration'})`)
      : `Lead converted to confirmed appointment! (Schedule: ${scheduledTime}). Ready for WhatsApp confirmation or manual email dispatch.`
  });
});

// Dedicated Manual Endpoint: Send Confirmation Email for Inquiry / Converted Lead
app.post('/api/admin/inquiries/:id/send-confirmation-email', checkAdminAuth, async (req, res) => {
  const { id } = req.params;
  const inquiry = (db.inquiries || []).find((inq: any) => inq.id === id);
  if (!inquiry) {
    return res.status(404).json({ error: "Inquiry not found" });
  }

  const booking = db.bookings.find((b: any) => b.id === (inquiry as any).bookingId || (inquiry.phone && b.phone === inquiry.phone)) || {
    id: (inquiry as any).bookingId || `PSH-${Date.now().toString(36).toUpperCase()}-${Math.floor(100 + Math.random() * 900)}`,
    fullName: inquiry.fullName,
    email: inquiry.email,
    phone: inquiry.phone,
    whatsapp: inquiry.whatsapp || inquiry.phone,
    area: inquiry.area || "Peshawar",
    deviceType: (inquiry as any).deviceType || "Laptop",
    computerBrandModel: (inquiry as any).computerBrandModel || "",
    serviceRequired: inquiry.service || inquiry.subject || "General Troubleshooting",
    problemDescription: inquiry.message,
    status: "CONFIRMED"
  };

  const incoming = extractCustomerEmail({ email: req.body?.customerEmail });
  const onFile = extractCustomerEmail(inquiry) || extractCustomerEmail(booking);
  let targetEmail = incoming || onFile;
  if (!targetEmail) {
    return res.status(400).json({ error: "No valid customer email address on file for this inquiry. Please provide a valid email." });
  }

  const typoCheck = detectEmailDomainTypo(targetEmail);
  if (typoCheck.hasTypo) {
    return res.status(400).json({
      error: `Invalid email domain detected in "${targetEmail}". Did you mean "${typoCheck.suggestedEmail}"? Please correct before sending.`
    });
  }

  if (incoming && incoming !== inquiry.email) {
    inquiry.email = incoming;
    if (booking) (booking as any).email = incoming;
    saveDb();
    await saveInquiryToFirestore(inquiry);
    if (booking && (booking as any).id) await saveBookingToFirestore(booking);
  }

  const scheduledTime = req.body.scheduledTime || (booking as any).scheduledTime || `${(inquiry as any).preferredDate || 'Tomorrow'} (${(inquiry as any).preferredTime || 'Morning'})`;
  const html = generateAppointmentConfirmedEmailHtml({
    booking,
    scheduledTime
  });
  const techPhone = getTechnicianPhone();
  const text = `
APPOINTMENT CONFIRMED - TECHFIX PESHAWAR
Booking Reference ID: ${booking.id}
Customer: ${booking.fullName}
Primary Phone: ${booking.phone}
WhatsApp: ${booking.whatsapp || booking.phone}
Area / Sector: ${booking.area} (Peshawar)
Service Required: ${booking.serviceRequired}
Device & Model: ${booking.deviceType} ${booking.computerBrandModel || ''}
Confirmed Arrival Slot: ${scheduledTime}

Your scheduled appointment is confirmed! Our technician will arrive at the scheduled time: ${scheduledTime}.
If you need assistance, please call ${techPhone}.
  `.trim();

  try {
    const emailDelivery = await sendNotificationEmail({
      to: targetEmail,
      subject: `[CONFIRMED] Appointment Scheduled - TechFix Peshawar (Ref #${booking.id})`,
      html,
      text,
      lead: booking
    });

    const isDelivered = emailDelivery.status === 'sent';
    if (!isDelivered) {
      return res.status(422).json({
        success: false,
        delivered: false,
        status: emailDelivery.status,
        provider: emailDelivery.provider,
        error: emailDelivery.error || `Email delivery failed (${emailDelivery.status}). Check email settings or SMTP password.`
      });
    }

    return res.json({
      success: true,
      delivered: true,
      status: emailDelivery.status,
      provider: emailDelivery.provider,
      messageId: emailDelivery.messageId,
      message: `Confirmation email successfully delivered to ${targetEmail} via ${emailDelivery.provider.toUpperCase()}!`
    });
  } catch (err: any) {
    return res.status(500).json({
      success: false,
      error: err.message || "Failed to dispatch confirmation email."
    });
  }
});

app.post('/api/admin/inquiries/:id/contact', checkAdminAuth, async (req, res) => {
  const { id } = req.params;
  const inquiry = (db.inquiries || []).find((inq: any) => inq.id === id);
  if (!inquiry) {
    return res.status(404).json({ error: "Inquiry not found" });
  }

  inquiry.status = "CONTACTED";
  const technicianNote = req.body.technicianNote || req.body.adminNotes || "Our technician has reviewed your inquiry and is reaching out via WhatsApp.";

  // Find linked booking if any
  let booking = db.bookings.find((b: any) => b.id === (inquiry as any).bookingId || (inquiry.phone && b.phone === inquiry.phone));
  if (booking) {
    booking.status = "CONTACTED";
  } else {
    booking = {
      id: inquiry.id,
      fullName: inquiry.fullName,
      email: inquiry.email,
      phone: inquiry.phone,
      whatsapp: inquiry.whatsapp || inquiry.phone,
      area: inquiry.area || "Peshawar",
      deviceType: (inquiry as any).deviceType || "Computer",
      computerBrandModel: (inquiry as any).computerBrandModel || "",
      serviceRequired: inquiry.service || inquiry.subject || "General Support",
      problemDescription: inquiry.message,
      status: "CONTACTED"
    } as any;
  }

  saveDb();
  await saveInquiryToFirestore(inquiry);
  if (booking && (booking as any).id) await saveBookingToFirestore(booking);

  // Send contact notification email only if explicitly requested
  let emailDelivery: any = { status: "not_attempted" };
  const targetEmail = inquiry.email;
  if (req.body.sendEmail === true && targetEmail && targetEmail.includes('@')) {
    const html = generateTechnicianContactEmailHtml({
      booking,
      technicianNote
    });
    const text = `
TECHNICIAN UPDATE - TECHFIX PESHAWAR
Inquiry Ref ID: ${inquiry.id}
Customer: ${inquiry.fullName}

Our technician is contacting you regarding your computer inquiry!
Please check your WhatsApp or phone messages (${inquiry.phone}).

Technician Note:
${technicianNote}
    `.trim();

    try {
      emailDelivery = await sendNotificationEmail({
        to: targetEmail,
        subject: `Technician Update regarding your Inquiry #${inquiry.id} - TechFix Peshawar`,
        html,
        text,
        lead: inquiry
      });
    } catch (err: any) {
      emailDelivery = { status: "failed", error: err.message };
    }
  }

  res.json({
    success: true,
    inquiry,
    emailDelivery,
    message: req.body.sendEmail && targetEmail
      ? `Contact email sent to ${targetEmail}.`
      : `Marked as contacted. Ready for WhatsApp follow-up.`
  });
});

app.delete('/api/admin/bookings/:id', checkAdminAuth, async (req, res) => {
  const rawId = req.params.id || '';
  const decodedId = decodeURIComponent(rawId).trim();
  const targetIdLower = decodedId.toLowerCase();

  // Find matching item leniently (by id or trackingId, case-insensitive)
  const index = db.bookings.findIndex((b: any) => 
    (b.id && b.id.trim().toLowerCase() === targetIdLower) ||
    ((b as any).trackingId && (b as any).trackingId.trim().toLowerCase() === targetIdLower) ||
    b.id === rawId ||
    b.id === decodedId
  );

  let removedItem: any = null;
  if (index !== -1) {
    removedItem = db.bookings[index];
    db.bookings.splice(index, 1);
    db.activityLogs.unshift({
      id: `log-${Date.now()}`,
      action: "Booking Deleted",
      details: `Removed request #${removedItem.id || decodedId} for ${removedItem.fullName || 'Customer'}`,
      timestamp: new Date().toISOString(),
      user: "Safiullah (Admin)"
    });
  }

  // Also remove any duplicate or related matches
  const beforeLen = db.bookings.length;
  db.bookings = db.bookings.filter((b: any) => 
    b.id !== rawId && 
    b.id !== decodedId &&
    (!b.id || b.id.trim().toLowerCase() !== targetIdLower) &&
    (!(b as any).trackingId || (b as any).trackingId.trim().toLowerCase() !== targetIdLower)
  );

  // The old code only touched Firestore when the booking was found in the
  // in-memory copy — a Firestore-only booking returned success:true without
  // deleting anything and resurrected on the next load. Always attempt the
  // Firestore delete; a Firestore delete of a missing doc is a no-op.
  const targetDeleteId = removedItem?.id || decodedId || rawId;
  let firestoreDeleted = true;
  if (targetDeleteId) {
    firestoreDeleted = await deleteBookingFromFirestore(targetDeleteId);
  }
  if (removedItem || db.bookings.length !== beforeLen) {
    saveDb();
  }
  if (!firestoreDeleted) {
    return res.status(500).json({ error: "Booking could not be deleted from the database. It is still stored there and may reappear." });
  }

  res.json({
    success: true,
    message: removedItem ? `Booking ${removedItem.id} deleted successfully.` : `Booking removed.`,
    deletedId: removedItem?.id || decodedId
  });
});

// ----------------- CUSTOMERS CRUD -----------------
app.post('/api/admin/customers', checkAdminAuth, async (req, res) => {
  const { name, phone, whatsapp, area, notes, devices, totalSpent } = req.body;
  if (!name || !phone) {
    return res.status(400).json({ error: "Name and Phone are required" });
  }

  const newCust = {
    id: `cust-${Date.now()}`,
    name: String(name).trim(),
    phone: String(phone).trim(),
    whatsapp: String(whatsapp || phone).trim(),
    area: String(area || "Peshawar").trim(),
    totalBookings: 0,
    totalSpent: totalSpent || "Rs. 0",
    lastServiceDate: "Never",
    notes: notes || "",
    devices: Array.isArray(devices) ? devices : []
  };

  db.customers.unshift(newCust);
  db.activityLogs.unshift({
    id: `log-${Date.now()}`,
    action: "Customer Profile Created",
    details: `Added new client: ${newCust.name} (${newCust.phone})`,
    timestamp: new Date().toISOString(),
    user: "Safiullah (Admin)"
  });

  saveDb();
  await saveCustomerToFirestore(newCust);
  res.status(201).json({ success: true, customer: newCust });
});

app.put('/api/admin/customers/:id', checkAdminAuth, async (req, res) => {
  const { id } = req.params;
  const index = db.customers.findIndex((c: any) => c.id === id);
  if (index === -1) return res.status(404).json({ error: "Customer not found" });

  db.customers[index] = { ...db.customers[index], ...req.body, id };
  saveDb();
  await saveCustomerToFirestore(db.customers[index]);
  res.json({ success: true, customer: db.customers[index] });
});

app.delete('/api/admin/customers/:id', checkAdminAuth, async (req, res) => {
  const { id } = req.params;
  const existsInMemory = (db.customers || []).some((c: any) => c.id === id);
  if (!existsInMemory) {
    // Not in the server copy — check Firestore before claiming anything.
    // The old code returned success:true for an id that existed nowhere.
    const fsDb = getFirestoreInstance();
    let existsInFirestore = false;
    if (fsDb) {
      try {
        const snap = await fsDb.collection('customers').doc(String(id)).get();
        existsInFirestore = snap.exists;
      } catch { existsInFirestore = false; }
    }
    if (!existsInFirestore) {
      return res.status(404).json({ error: "Customer not found" });
    }
  }
  db.customers = db.customers.filter((c: any) => c.id !== id);
  saveDb();
  await deleteCustomerFromFirestore(id);
  res.json({ success: true });
});

// ----------------- FAQS CRUD -----------------
app.post('/api/admin/faqs', checkAdminAuth, async (req, res) => {
  const { question, answer, category } = req.body;
  if (!question || !answer) {
    return res.status(400).json({ error: "Question and Answer are required" });
  }

  const newFaq = {
    id: `faq-${Date.now()}`,
    question: String(question).trim(),
    answer: String(answer).trim(),
    category: category || "General",
    // The old code never set a status, so a new FAQ had no status at all and
    // the public filters (which exclude 'unpublished'/'inactive') behaved
    // inconsistently for it.
    status: normalizeServiceStatus((req.body as any).status || 'active')
  };

  db.faqs.push(newFaq);
  db.activityLogs.unshift({
    id: `log-${Date.now()}`,
    action: "FAQ Added",
    details: `Added new FAQ: "${newFaq.question.slice(0, 45)}..."`,
    timestamp: new Date().toISOString(),
    user: "Safiullah (Admin)"
  });

  saveDb();
  await saveFaqToFirestore(newFaq);
  res.status(201).json({ success: true, faq: newFaq });
});

app.put('/api/admin/faqs/:id', checkAdminAuth, async (req, res) => {
  const { id } = req.params;
  const index = db.faqs.findIndex((f: any) => f.id === id);
  if (index === -1) return res.status(404).json({ error: "FAQ not found" });

  db.faqs[index] = { ...db.faqs[index], ...req.body, id };
  saveDb();
  await saveFaqToFirestore(db.faqs[index]);
  res.json({ success: true, faq: db.faqs[index] });
});

app.delete('/api/admin/faqs/:id', checkAdminAuth, async (req, res) => {
  const { id } = req.params;
  db.faqs = db.faqs.filter((f: any) => f.id !== id);
  saveDb();
  await deleteFaqFromFirestore(id);
  res.json({ success: true });
});

app.put('/api/admin/faqs', checkAdminAuth, async (req, res) => {
  const { faqs } = req.body;
  if (Array.isArray(faqs)) {
    db.faqs = faqs;
    saveDb();
    await Promise.all(db.faqs.map((f: any) => saveFaqToFirestore(f)));
    return res.json({ success: true, faqs: db.faqs });
  }
  res.status(400).json({ error: "Invalid faqs format" });
});

// ----------------- CASE STUDIES CRUD -----------------
app.post('/api/admin/case-studies', checkAdminAuth, async (req, res) => {
  const { title, customerType, problem, diagnosis, solution, result, deviceInfo, device, category } = req.body;
  if (!problem || !solution) {
    return res.status(400).json({ error: "Problem and solution are required" });
  }
  const newCase = {
    id: `case-${Date.now()}`,
    title: title || "On-Site Repair Case",
    customerType: customerType || "Home User",
    // The old code dropped `category` and `device` (it read `deviceInfo`
    // only), so a new case study lost its category filter value.
    category: category || "General",
    device: device || deviceInfo || "Laptop",
    date: new Date().toLocaleDateString('en-US', { month: 'short', year: 'numeric' }),
    problem,
    diagnosis: diagnosis || "",
    solution,
    result: result || "",
    deviceInfo: deviceInfo || device || "Laptop",
    status: normalizeServiceStatus((req.body as any).status || 'active')
  };
  db.caseStudies.unshift(newCase);
  db.activityLogs.unshift({
    id: `log-${Date.now()}`,
    action: "Real Service Case Published",
    details: `Published case: "${newCase.title}"`,
    timestamp: new Date().toISOString(),
    user: "Safiullah (Admin)"
  });
  saveDb();
  await saveCaseStudyToFirestore(newCase);
  res.json({ success: true, caseStudy: newCase });
});

app.put('/api/admin/case-studies/:id', checkAdminAuth, async (req, res) => {
  const { id } = req.params;
  const index = db.caseStudies.findIndex((c: any) => c.id === id);
  if (index === -1) return res.status(404).json({ error: "Case study not found" });

  db.caseStudies[index] = { ...db.caseStudies[index], ...req.body, id };
  saveDb();
  await saveCaseStudyToFirestore(db.caseStudies[index]);
  res.json({ success: true, caseStudy: db.caseStudies[index] });
});

app.delete('/api/admin/case-studies/:id', checkAdminAuth, async (req, res) => {
  const { id } = req.params;
  db.caseStudies = db.caseStudies.filter((c: any) => c.id !== id);
  saveDb();
  await deleteCaseStudyFromFirestore(id);
  res.json({ success: true });
});

// ----------------- MEDIA UPLOAD & MANAGEMENT -----------------
app.post('/api/admin/media/upload', uploadRateLimiter, checkAdminAuth, (req, res) => {
  const { name, dataUrl, usedIn } = req.body;
  if (!dataUrl) {
    return res.status(400).json({ error: "No image data provided" });
  }

  try {
    let finalUrl = dataUrl;

    // Check if it's base64, validate magic bytes, and write file to UPLOADS_DIR
    if (dataUrl.startsWith('data:image/')) {
      const matches = dataUrl.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,([\s\S]+)$/);
      if (matches && matches[2]) {
        const cleanBase64 = matches[2].replace(/\s+/g, '');
        const buffer = Buffer.from(cleanBase64, 'base64');
        const { valid, ext } = validateImageMagicBytes(buffer);
        if (!valid) {
          return res.status(400).json({ error: "Invalid image format. Only authentic JPEG, PNG, WebP, and GIF images are permitted." });
        }

        const safeRandomName = `img-${Date.now()}-${crypto.randomBytes(8).toString('hex')}.${ext}`;
        const filePath = path.join(UPLOADS_DIR, safeRandomName);
        try {
          if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });
          fs.writeFileSync(filePath, buffer);
          finalUrl = `/uploads/${safeRandomName}`;
        } catch (fsErr) {
          // Read-only filesystem in serverless environments (Vercel)
          finalUrl = dataUrl;
        }
      }
    }

    const newMedia = {
      id: `media-${Date.now()}`,
      name: name || 'Uploaded Image',
      url: finalUrl,
      dataUrl: dataUrl,
      size: `${Math.round(dataUrl.length / 1370)} KB`,
      type: 'image',
      uploadedAt: new Date().toISOString(),
      usedIn: usedIn || 'General Media'
    };

    db.media.unshift(newMedia);

    // If marked for technician photo, update settings
    if (usedIn === 'Technician Profile' || usedIn === 'technicianPhoto') {
      db.settings.technicianPhoto = finalUrl;
    }

    db.activityLogs.unshift({
      id: `log-${Date.now()}`,
      action: "Image Uploaded",
      details: `Uploaded image asset "${newMedia.name}" for ${newMedia.usedIn}`,
      timestamp: new Date().toISOString(),
      user: "Safiullah (Admin)"
    });

    saveDb();
    res.status(201).json({ success: true, item: newMedia, photoUrl: finalUrl });
  } catch (err: any) {
    console.error("Upload error:", err);
    res.status(500).json({ error: "The uploaded file could not be processed. Please try again." });
  }
});

// Dedicated Profile Photo upload endpoint
app.post('/api/admin/profile-photo', uploadRateLimiter, checkAdminAuth, async (req, res) => {
  const { dataUrl, filename } = req.body;
  if (!dataUrl) {
    return res.status(400).json({ error: "No profile photo data provided" });
  }

  try {
    let finalUrl = dataUrl;
    if (dataUrl.startsWith('data:image/')) {
      const matches = dataUrl.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,([\s\S]+)$/);
      if (matches && matches[2]) {
        const cleanBase64 = matches[2].replace(/\s+/g, '');
        const buffer = Buffer.from(cleanBase64, 'base64');
        const { valid, ext } = validateImageMagicBytes(buffer);
        if (!valid) {
          return res.status(400).json({ error: "Invalid image format. Only authentic JPEG, PNG, WebP, and GIF images are permitted." });
        }

        const safeRandomName = `technician-portrait-${Date.now()}-${crypto.randomBytes(8).toString('hex')}.${ext}`;
        const filePath = path.join(UPLOADS_DIR, safeRandomName);
        try {
          if (!fs.existsSync(UPLOADS_DIR)) fs.mkdirSync(UPLOADS_DIR, { recursive: true });
          fs.writeFileSync(filePath, buffer);
          finalUrl = `/uploads/${safeRandomName}`;
        } catch (fsErr) {
          // Read-only filesystem in serverless environments (Vercel)
          finalUrl = dataUrl;
        }
      }
    }

    db.settings.technicianPhoto = finalUrl;

    const mediaItem = {
      id: `media-profile-${Date.now()}`,
      name: filename || 'Technician Profile Photo',
      url: finalUrl,
      dataUrl: dataUrl,
      size: `${Math.round(dataUrl.length / 1370)} KB`,
      type: 'image',
      uploadedAt: new Date().toISOString(),
      usedIn: 'Technician Profile'
    };
    db.media.unshift(mediaItem);

    db.activityLogs.unshift({
      id: `log-${Date.now()}`,
      action: "Profile Picture Updated",
      details: "Technician profile portrait photo updated successfully",
      timestamp: new Date().toISOString(),
      user: "Safiullah (Admin)"
    });

    saveDb();
    // The old code only saveDb()'d (ephemeral /tmp on Vercel), so the new
    // portrait was lost on the next cold start and the old photo came back.
    await saveSettingsToFirestore(db.settings);
    res.json({ success: true, photoUrl: finalUrl, settings: db.settings });
  } catch (err: any) {
    console.error("Profile photo upload error:", err);
    res.status(500).json({ error: "The uploaded file could not be processed. Please try again." });
  }
});

// Serve direct media item by ID
app.get('/api/media/image/:id', (req, res) => {
  const item: any = db.media.find((m: any) => m.id === req.params.id);
  if (!item) return res.status(404).send('Image not found');
  if (item.dataUrl && item.dataUrl.startsWith('data:image/')) {
    const matches = item.dataUrl.match(/^data:image\/([a-zA-Z0-9+.-]+);base64,([\s\S]+)$/);
    if (matches && matches[2]) {
      const mime = `image/${matches[1]}`;
      const buf = Buffer.from(matches[2].replace(/\s+/g, ''), 'base64');
      res.setHeader('Content-Type', mime);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      return res.send(buf);
    }
  }
  if (item.url && item.url.startsWith('/uploads/')) {
    const filePath = path.join(UPLOADS_DIR, path.basename(item.url));
    if (fs.existsSync(filePath)) return res.sendFile(filePath);
  }
  res.redirect('/uploads/technician-portrait-1789213477063.jpg');
});

app.delete('/api/admin/media/:id', checkAdminAuth, (req, res) => {
  const { id } = req.params;
  db.media = db.media.filter((m: any) => m.id !== id);
  saveDb();
  res.json({ success: true });
});

// ----------------- SETTINGS & WEBSITE CONTENT -----------------
app.put('/api/admin/settings', checkAdminAuth, async (req, res) => {
  await ensureFreshEmailSettings();
  const { settings } = req.body;
  if (settings && typeof settings === 'object') {
    const incoming = { ...settings };

    // Preserve saved Resend API Key if form left it blank (unless explicit clear flag)
    if (incoming.clearResendApiKey) {
      incoming.resendApiKey = '';
      incoming.resendApiKeyCleared = true;
    } else if (typeof incoming.resendApiKey === 'string' && incoming.resendApiKey.trim().length > 0) {
      incoming.resendApiKey = incoming.resendApiKey.trim();
      incoming.resendApiKeyCleared = false;
    } else {
      delete incoming.resendApiKey;
    }

    // Preserve saved Gmail App Password if form left it blank (unless explicit clear flag)
    if (incoming.clearGmailAppPassword || incoming.clearSmtpPassword) {
      incoming.gmailAppPassword = '';
      incoming.smtpPasswordCleared = true;
    } else if (typeof incoming.gmailAppPassword === 'string' && incoming.gmailAppPassword.replace(/\s+/g, '').length > 0) {
      incoming.gmailAppPassword = incoming.gmailAppPassword.replace(/['"]/g, '').replace(/\s+/g, '').trim();
      incoming.smtpPasswordCleared = false;
    } else {
      delete incoming.gmailAppPassword;
    }

    delete incoming.clearResendApiKey;
    delete incoming.clearGmailAppPassword;
    delete incoming.clearSmtpPassword;

    db.settings = { ...db.settings, ...incoming };

    // Synchronize runtime in-memory credentials & process.env immediately
    if (typeof incoming.emailProvider === 'string') {
      db.settings.emailProvider = incoming.emailProvider;
      process.env.EMAIL_PROVIDER = incoming.emailProvider;
    }
    if (incoming.resendApiKey) process.env.RESEND_API_KEY = incoming.resendApiKey;
    if (incoming.resendFromEmail) process.env.RESEND_FROM = incoming.resendFromEmail;
    if (incoming.resendTargetEmail) process.env.NOTIFICATION_TARGET_EMAIL = incoming.resendTargetEmail;
    if (incoming.gmailUser) process.env.GMAIL_USER = incoming.gmailUser;
    if (incoming.gmailAppPassword) process.env.GMAIL_APP_PASSWORD = incoming.gmailAppPassword;

    NOTIFICATION_DESTINATION = getNotificationDestination();
    lastSettingsSyncMs = Date.now();

    const emailConfigLog: string[] = [];
    if (incoming.emailProvider) emailConfigLog.push(`Engine: ${incoming.emailProvider.toUpperCase()}`);
    if (incoming.resendApiKey) emailConfigLog.push(`Resend Key: [CONFIGURED]`);
    if (incoming.resendFromEmail) emailConfigLog.push(`Sender: "${incoming.resendFromEmail}"`);
    if (incoming.resendTargetEmail) emailConfigLog.push(`Destination: "${incoming.resendTargetEmail}"`);
    if (incoming.gmailUser) emailConfigLog.push(`Google User: "${incoming.gmailUser}"`);
    if (incoming.gmailAppPassword) emailConfigLog.push(`Google App Password: [CONFIGURED]`);

    const logDetails = emailConfigLog.length > 0
      ? `Updated settings & active email dispatch config (${emailConfigLog.join(', ')})`
      : `Updated core contact & business configurations`;

    db.activityLogs.unshift({
      id: `log-${Date.now()}`,
      action: "Settings Saved",
      details: logDetails,
      timestamp: new Date().toISOString(),
      user: "Safiullah (Admin)"
    });
    if (db.activityLogs.length > 100) db.activityLogs.pop();
    saveDb(); // local file (works in dev / self-hosted)
    await Promise.all([
      saveSettingsToFirestore(db.settings), // Firestore admin & sanitized site_config
      persistEmailConfigToFirestore({
        provider: db.settings.emailProvider,
        senderEmail: db.settings.resendFromEmail,
        adminEmail: NOTIFICATION_DESTINATION,
        resendApiKey: incoming.resendApiKey,
        smtpUser: db.settings.gmailUser,
        gmailAppPassword: incoming.gmailAppPassword,
        clearResendApiKey: Boolean(db.settings.resendApiKeyCleared && !db.settings.resendApiKey),
        clearSmtpPassword: Boolean(db.settings.smtpPasswordCleared && !db.settings.gmailAppPassword)
      }, db.settings)
    ]);

    console.log(`[SETTINGS SAVED] Active Sender: "${getResendFromEmail()}" | Active Target: "${NOTIFICATION_DESTINATION}" | Mode: "${db.settings.emailProvider || 'auto'}"`);

    const safeSettings = sanitizeSettingsForClient(db.settings);
    return res.json({ 
      success: true, 
      settings: safeSettings,
      activeEmailConfig: {
        target: NOTIFICATION_DESTINATION,
        from: getResendFromEmail(),
        hasApiKey: safeSettings.resendApiKeyConfigured,
        hasGmailPassword: safeSettings.gmailAppPasswordConfigured
      },
      message: "Settings saved successfully! New email configuration is active immediately." 
    });
  }
  res.status(400).json({ error: "Invalid settings format" });
});

app.put('/api/admin/website-content', checkAdminAuth, (req, res) => {
  const { websiteContent } = req.body;
  if (websiteContent && typeof websiteContent === 'object') {
    db.websiteContent = { ...db.websiteContent, ...websiteContent };
    db.activityLogs.unshift({
      id: `log-${Date.now()}`,
      action: "Website Content Updated",
      details: `Updated homepage headline, announcements, and SEO meta tags`,
      timestamp: new Date().toISOString(),
      user: "Safiullah (Admin)"
    });
    saveDb();
    return res.json({ success: true, websiteContent: db.websiteContent });
  }
  res.status(400).json({ error: "Invalid websiteContent format" });
});

app.put('/api/admin/categories', checkAdminAuth, (req, res) => {
  const { categories } = req.body;
  if (Array.isArray(categories)) {
    db.categories = categories;
    saveDb();
    return res.json({ success: true, categories: db.categories });
  }
  res.status(400).json({ error: "Invalid categories format" });
});

app.put('/api/admin/areas', checkAdminAuth, async (req, res) => {
  const { serviceAreas } = req.body;
  if (Array.isArray(serviceAreas)) {
    db.serviceAreas = serviceAreas;
    // The old code only set the in-memory list (+ ephemeral saveDb), so the
    // edited areas were lost on the next cold start and the public site kept
    // showing the seed list. Persist via settings/site_config, which the
    // startup overlay reads back (see S14 above).
    db.settings.serviceAreas = serviceAreas;
    await saveSettingsToFirestore(db.settings);
    db.activityLogs.unshift({
      id: `log-${Date.now()}`,
      action: "Service Areas Updated",
      details: `Coverage list updated (${serviceAreas.length} active Peshawar neighborhoods)`,
      timestamp: new Date().toISOString(),
      user: "Safiullah (Admin)"
    });
    saveDb();
    return res.json({ success: true, serviceAreas: db.serviceAreas });
  }
  res.status(400).json({ error: "Invalid areas format" });
});

app.post('/api/admin/activity-logs', checkAdminAuth, (req, res) => {
  const { action, details } = req.body;
  if (action) {
    db.activityLogs.unshift({
      id: `log-${Date.now()}`,
      action,
      details: details || "",
      timestamp: new Date().toISOString(),
      user: "Safiullah (Admin)"
    });
    if (db.activityLogs.length > 100) db.activityLogs.pop();
    saveDb();
  }
  res.json({ success: true });
});

// Reset demo data helper
app.post('/api/admin/reset-defaults', checkAdminAuth, (req, res) => {
  db = JSON.parse(JSON.stringify(defaultData));
  saveDb();
  res.json({ success: true, message: "Database reset to official defaults" });
});

async function startServer() {
  if (process.env.NODE_ENV !== "production") {
    try {
      const { createServer } = await import('vite');
      const vite = await createServer({
        root: APP_ROOT,
        server: { middlewareMode: true },
        appType: "spa",
      });
      app.use(vite.middlewares);
    } catch {
      const distPath = path.join(APP_ROOT, 'dist');
      if (fs.existsSync(distPath)) {
        app.use(express.static(distPath));
        app.get('*', (req, res) => {
          res.sendFile(path.join(distPath, 'index.html'));
        });
      }
    }
  } else {
    const distPath = path.join(APP_ROOT, 'dist');
    app.use(express.static(distPath));
    app.get('*', (req, res) => {
      res.sendFile(path.join(distPath, 'index.html'));
    });
  }

  if (!process.env.VERCEL) {
    app.listen(PORT, "0.0.0.0", () => {
      console.log(`Server running on http://localhost:${PORT}`);
    });
  }
}

// BUG-ROUTE-001: Block the old /admin path at the Express level unconditionally.
// This applies on Vercel (startServer skipped) AND on local/self-hosted.
// The secret route /techfixpeshawar007007/admin is handled by React Router via index.html.
// API routes /api/admin/* are registered earlier and are completely unaffected.
app.get('/admin', (_req, res) => {
  res.status(404).send('Not Found');
});

// On Vercel: skip startServer() entirely — Vercel handles requests via exported app.
// On local dev and self-hosted environments: run startServer().
if (!process.env.VERCEL) {
  startServer();
}

export default app;

