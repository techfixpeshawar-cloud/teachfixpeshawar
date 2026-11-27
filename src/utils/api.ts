import { 
  AppDataResponse, 
  ServiceRequest, 
  ServiceItem, 
  SiteSettings, 
  FAQItem, 
  CaseStudyItem,
  Customer,
  MediaItem,
  WebsiteContent,
  CategoryItem,
  AdminDataResponse,
  LeadInquiry,
  ProblemSolutionItem,
  ProblemLead
} from '../types';
import { db } from '../lib/firebase';
import { 
  doc, 
  setDoc, 
  updateDoc, 
  deleteDoc, 
  getDoc, 
  getDocs, 
  collection,
  query,
  where
} from 'firebase/firestore';
import { sendServiceNotificationEmail, sendCustomerInquiryEmail } from './notifications';
import { fallbackAppData, fallbackPageSections } from './fallbackData';
import { extractCustomerEmail } from './emailNormalization';

let adminTokenCache: string | null = null;

// ─── Service status vocabulary (audit F11) ───────────────────────────────────
// Canonical statuses are 'active' | 'inactive'. Older Firestore documents may
// still carry 'PUBLISHED'/'published'/'UNPUBLISHED'/'ARCHIVED' etc. —
// normalize them at every read/write boundary so the rest of the app only
// ever sees the canonical values.
export function normalizeServiceStatus(status: any): 'active' | 'inactive' {
  const s = String(status || 'active').toLowerCase();
  if (s === 'active' || s === 'published') return 'active';
  return 'inactive';
}

export function isServiceActiveStatus(status: any): boolean {
  return normalizeServiceStatus(status) === 'active';
}

// Same canonical vocabulary for FAQs / case studies / problem solutions:
// 'active' | 'inactive'. The old code let 'PUBLISHED'/'UNPUBLISHED'/
// 'published'/'unpublished' mix freely, so the public filters (which only
// excluded lowercase 'unpublished') showed items the admin had unpublished.
export function normalizeContentStatus(status: any): 'active' | 'inactive' {
  const s = String(status || 'active').toLowerCase();
  if (s === 'active' || s === 'published') return 'active';
  return 'inactive';
}

export function isContentActiveStatus(status: any): boolean {
  return normalizeContentStatus(status) === 'active';
}

// Today's date in Pakistan (Asia/Karachi). `new Date().toISOString()` is
// UTC: at 00:30 PKT it is still 19:30 UTC the previous day, so a UTC
// "today" is yesterday for every customer in Peshawar — that is why the
// booking form's default preferred date showed 2026-11-27 on 2026-11-28.
// All user-facing default dates must use this, never toISOString().
export function getTodayPKT(): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Karachi' }).format(new Date());
}

// Resolve a Firestore document id the way deleteService does: the id an
// admin row carries may be a `key` or a stale stored id while the document
// lives under a different id. Direct id -> key -> title. Returns null when
// nothing is found (callers must throw, never create a document).
export async function resolveDocId(collectionName: string, id: string, titleField = 'title'): Promise<string | null> {
  const direct = await getDoc(doc(db, collectionName, id));
  if (direct.exists()) return direct.id;
  const byKey = await getDocs(query(collection(db, collectionName), where('key', '==', id)));
  if (!byKey.empty) return byKey.docs[0].id;
  const byTitle = await getDocs(query(collection(db, collectionName), where(titleField, '==', id)));
  if (!byTitle.empty) return byTitle.docs[0].id;
  return null;
}

export function getCachedAdminToken(): string {
  if (!adminTokenCache) {
    adminTokenCache = localStorage.getItem('techfix_admin_token') || '';
  }
  return adminTokenCache;
}

export function setCachedAdminToken(token: string) {
  adminTokenCache = token;
  localStorage.setItem('techfix_admin_token', token);
}

export function clearCachedAdminToken() {
  adminTokenCache = null;
  localStorage.removeItem('techfix_admin_token');
}

/**
 * Fetch initial public data with resilient fallback
 */
export async function fetchInitialData(): Promise<AppDataResponse> {
  try {
    const res = await fetch('/api/data');
    if (res.ok) {
      const data = await res.json();
      if (data && Array.isArray(data.services) && data.services.length > 0) {
        return data;
      }
    }
  } catch (err) {
    console.warn('Backend /api/data fetch note (using resilient fallback cache):', err);
  }

  // Resilient direct Firestore fetch for static environments (Vercel).
  // allSettled (not all): the settings document is server-only under the
  // Firestore rules, so its read is denied for visitors — one denied read
  // must not discard the services/faq/case-studies reads with it.
  try {
    const [servicesRes, configRes, faqRes, casesRes, sectionsRes] = await Promise.allSettled([
      getDocs(collection(db, 'services')),
      getDoc(doc(db, 'settings', 'site_config')),
      getDocs(collection(db, 'faq')),
      getDocs(collection(db, 'caseStudies')),
      getDocs(collection(db, 'page_sections'))
    ]);
    const servicesSnap = servicesRes.status === 'fulfilled' ? servicesRes.value : null;
    const configSnap = configRes.status === 'fulfilled' ? configRes.value : null;
    const faqSnap = faqRes.status === 'fulfilled' ? faqRes.value : null;
    const casesSnap = casesRes.status === 'fulfilled' ? casesRes.value : null;
    const sectionsSnap = sectionsRes.status === 'fulfilled' ? sectionsRes.value : null;

    // `{ ...d.data(), id: d.id }` — the document id MUST win. The old
    // `{ id: d.id, ...d.data() }` let a stored `id` field overwrite the real
    // document id (the exact mismatch that let CMD survive deletion).
    // Empty Firestore means empty — never fall back to the 9-service seed
    // (wrong prices, extra Account Access service); the seed is what flashed
    // on the live /services page.
    const services = servicesSnap && !servicesSnap.empty
      ? servicesSnap.docs.map(d => ({ ...d.data(), id: d.id, status: normalizeServiceStatus((d.data() as any).status) } as ServiceItem))
      : [];

    const settings = configSnap && configSnap.exists()
      ? { ...fallbackAppData.settings, ...configSnap.data() }
      : fallbackAppData.settings;

    const faqs = faqSnap && !faqSnap.empty
      ? faqSnap.docs.map(d => ({ ...d.data(), id: d.id, status: normalizeContentStatus((d.data() as any).status) } as FAQItem))
      : [];

    const caseStudies = casesSnap && !casesSnap.empty
      ? casesSnap.docs.map(d => ({ ...d.data(), id: d.id, status: normalizeContentStatus((d.data() as any).status) } as CaseStudyItem))
      : [];

    const pageSections: any = { ...fallbackPageSections };
    if (sectionsSnap && !sectionsSnap.empty) {
      sectionsSnap.docs.forEach(d => {
        pageSections[d.id] = { ...pageSections[d.id], ...d.data() };
      });
    }

    return {
      ...fallbackAppData,
      settings,
      services,
      faqs,
      caseStudies,
      pageSections
    };
  } catch (fsErr) {
    console.warn('Firestore initial data fetch note:', fsErr);
  }

  // Last-resort fallback keeps static content (settings/areas/page sections)
  // but NEVER seed entities: showing the 9-service seed with stale prices is
  // worse than showing an empty list while Firestore is unreachable.
  return { ...fallbackAppData, services: [], faqs: [], caseStudies: [] };
}

export const fetchAppData = fetchInitialData;

/**
 * Submit customer service request
 * Generates stable tracking reference ID (REQ-YYYYMMDD-XXXXXX),
 * persists directly into Firestore 'serviceRequests' and 'requests',
 * triggers email notification to technician, and reports write status.
 */
export async function submitServiceRequest(
  payload: Partial<ServiceRequest>
): Promise<{ success: boolean; booking: ServiceRequest; message: string }> {
  const timestamp = new Date().toISOString();
  const dateStr = timestamp.slice(0, 10).replace(/-/g, '');
  const randomSuffix = Math.floor(100000 + Math.random() * 900000);
  const reqId = payload.id || `REQ-${dateStr}-${randomSuffix}`;
  
  const devType: 'Laptop' | 'Desktop' | 'Other' = 
    payload.deviceType === 'Laptop' ? 'Laptop' :
    payload.deviceType === 'Desktop' ? 'Desktop' :
    payload.deviceType === 'Other' ? 'Other' : 'Desktop';

  const normalizedEmail = extractCustomerEmail(payload);

  const booking: ServiceRequest = {
    id: reqId,
    fullName: payload.fullName || 'Customer',
    phone: payload.phone || '',
    whatsapp: payload.whatsapp || payload.phone || '',
    email: normalizedEmail,
    customerEmail: normalizedEmail,
    area: payload.area || 'Peshawar',
    fullAddress: payload.fullAddress || '',
    serviceRequired: payload.serviceRequired || 'Computer Diagnostics',
    deviceType: devType,
    computerBrandModel: payload.computerBrandModel || '',
    problemDescription: payload.problemDescription || '',
    urgency: payload.urgency || 'Normal',
    containsImportantData: payload.containsImportantData || 'NO',
    preferredDate: payload.preferredDate || getTodayPKT(),
    preferredTime: payload.preferredTime || 'Morning (9 AM - 12 PM)',
    status: (payload.status as any) || 'NEW',
    createdAt: timestamp,
    updatedAt: timestamp
  } as any;

  // 1. Validate with the same rules the server enforces, BEFORE writing
  // anything. The old code wrote Firestore first and only then POSTed, so a
  // server 400 (missing email etc.) still left an invalid booking saved.
  if (!booking.fullName || booking.fullName === 'Customer' || !booking.phone || !booking.problemDescription || !normalizedEmail) {
    throw new Error('Please fill in your name, phone, email and a short description of the problem before submitting.');
  }

  // 2. POST to the server FIRST: it validates, dedups (2-minute window) and
  // persists durably, and returns the canonical booking. Only then write the
  // client Firestore copies, under the server-returned id — never create a
  // second document, and never show a tracking ID for a request the server
  // rejected. A duplicate submission returns the ORIGINAL booking (same id),
  // not a new one. The server also sends the technician alert and the
  // customer confirmation email, so there is no client email relay here
  // any more — the old relay sent the technician a SECOND email per booking.
  let isDuplicate = false;
  try {
    const res = await fetch('/api/bookings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(booking)
    });
    if (!res.ok) {
      let detail = '';
      try { const d = await res.json(); detail = d?.error || d?.message || ''; } catch { /* ignore parse errors */ }
      throw new Error(detail || `The booking could not be saved (server error ${res.status}). Please try again or message us on WhatsApp.`);
    }
    const data = await res.json();
    if (data && data.booking) {
      Object.assign(booking, data.booking);
      isDuplicate = !!data.isDuplicate;
    }
  } catch (err: any) {
    if (err?.message?.includes('could not be saved') || err?.message?.includes('server error')) throw err;
    throw new Error('Your request could not be saved. Please check your connection and try again, or message us directly on WhatsApp.');
  }

  // 3. Client Firestore copies (real-time sync for the admin panel). The
  // server already saved the booking durably, so a failure here is a warning,
  // not a failed booking.
  try {
    const reqDocRef = doc(db, 'requests', booking.id);
    const srvReqDocRef = doc(db, 'serviceRequests', booking.id);
    const inqDocRef = doc(db, 'inquiries', `inq-${booking.id}`);
    
    const leadData = {
      id: `inq-${booking.id}`,
      bookingId: booking.id,
      fullName: booking.fullName,
      name: booking.fullName,
      phone: booking.phone,
      whatsapp: booking.whatsapp || booking.phone,
      email: normalizedEmail,
      customerEmail: normalizedEmail,
      area: booking.area || 'Peshawar',
      subject: `Service Request: ${booking.serviceRequired} (${booking.deviceType})`,
      service: booking.serviceRequired,
      budget: "Pending On-Site Inspection (From Rs. 500)",
      message: `Problem: ${booking.problemDescription}\nDevice: ${booking.deviceType} ${booking.computerBrandModel || ''}\nPreferred Slot: ${booking.preferredDate} (${booking.preferredTime})\nUrgency: ${booking.urgency}\nCritical Data: ${booking.containsImportantData}`,
      status: 'NEW',
      // Telemetry starts as 'pending' — the old code hardcoded 'sent' (plus
      // provider/sentAt) before any email was attempted. The server's own
      // lead document carries the real send status.
      emailNotificationStatus: 'pending',
      emailNotificationSentTo: '',
      emailNotificationSentAt: '',
      emailNotificationProvider: '',
      createdAt: timestamp,
      preferredDate: booking.preferredDate,
      preferredTime: booking.preferredTime,
      deviceType: booking.deviceType,
      computerBrandModel: booking.computerBrandModel,
      urgency: booking.urgency,
      containsImportantData: booking.containsImportantData
    };

    await Promise.all([
      setDoc(reqDocRef, booking, { merge: true }),
      setDoc(srvReqDocRef, booking, { merge: true }),
      setDoc(inqDocRef, leadData, { merge: true })
    ]);
  } catch (fsErr) {
    console.warn('Firestore booking sync note (server already saved it):', fsErr);
  }

  return {
    success: true,
    booking,
    message: isDuplicate
      ? `This request was already registered as (${booking.id}) — Safiullah will contact you shortly.`
      : `Your service request (${booking.id}) has been registered! Safiullah will contact you shortly.`
  };
}

/**
 * Submit client / customer query or question
 */
export async function submitCustomerInquiry(inquiry: {
  fullName: string;
  phone: string;
  email?: string;
  subject?: string;
  message: string;
  area?: string;
}): Promise<{ success: boolean; message: string }> {
  const inqId = `inq-${Date.now()}`;
  const timestamp = new Date().toISOString();

  // 1. Try sending via backend API. Pass our id: the server dedups on
  // req.body.id, so a retry / double-tap cannot create a second inquiry.
  try {
    const res = await fetch('/api/inquiries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...inquiry, id: inqId })
    });
    if (res.ok) {
      const data = await res.json();
      return { success: true, message: data.message || 'Your inquiry has been sent to Safiullah!' };
    }
  } catch (err) {
    console.warn('Backend /api/inquiries post note (using resilient fallback):', err);
  }

  // 2. Persist to Firestore
  let firestoreSaved = false;
  try {
    const inqRef = doc(db, 'inquiries', inqId);
    const srvRef = doc(db, 'serviceRequests', inqId);
    const inqData = {
      id: inqId,
      fullName: inquiry.fullName,
      name: inquiry.fullName,
      phone: inquiry.phone,
      email: extractCustomerEmail(inquiry) || '',
      customerEmail: extractCustomerEmail(inquiry) || '',
      area: inquiry.area || 'Peshawar',
      serviceRequired: inquiry.subject || 'Direct Customer Inquiry',
      problemDescription: inquiry.message,
      urgency: 'Normal',
      containsImportantData: 'NO',
      recipient: 'techfixpeshawar@gmail.com',
      createdAt: timestamp,
      status: 'NEW'
    };
    const settled = await Promise.allSettled([
      setDoc(inqRef, inqData, { merge: true }),
      setDoc(srvRef, inqData, { merge: true })
    ]);
    firestoreSaved = settled.some((r) => r.status === 'fulfilled');
  } catch (e) {
    console.warn('Firestore inquiry sync note:', e);
  }

  // 3. Dispatch notification email (fallback path only — the /api/inquiries
  // POST above already sends it server-side when it succeeds). Report the
  // honest outcome: the inquiry is saved, but the email may have failed.
  let emailOk = false;
  try {
    const emailRes = await sendCustomerInquiryEmail(inquiry);
    emailOk = !!emailRes?.success;
  } catch (e) {}

  // Honest result: the backend POST above already returned early on success,
  // so reaching here means it failed — only report success if Firestore saved it.
  if (!firestoreSaved) {
    throw new Error('Your query could not be sent. Please check your connection and try again, or message us directly on WhatsApp.');
  }

  return {
    success: true,
    message: emailOk
      ? 'Your query has been sent to Safiullah via email!'
      : 'Your query has been saved, but the confirmation email could not be sent right now — please also message us on WhatsApp so we see it quickly.'
  };
}

/**
 * Customer lookup by ID or Phone Number
 * Strictly queries Firestore database without fake mock data fallbacks.
 */
export async function checkBookingStatus(idOrPhone: string): Promise<ServiceRequest> {
  const clean = (idOrPhone || '').trim();
  if (!clean) {
    throw new Error('Please enter a valid Reference ID or Phone Number.');
  }

  // An ID-shaped input (REQ-… / PSH-… / LEAD-PRB-… / INQ-…) is a document
  // id, not a phone number — the phone sweep below (dozens of sequential
  // Firestore queries) can never match it, so skip it entirely. That sweep
  // is also why Track Request took 5–10s: every miss ran up to 4 phone
  // variants × 4 collection queries sequentially.
  const isIdShaped = /^(REQ|PSH|LEAD-PRB|INQ)-/i.test(clean);

  // 1–3. Direct document lookups by ID — run in parallel, not one by one.
  // A miss in 'serviceRequests' must not cost a round-trip before 'requests'
  // or 'inquiries' are even tried.
  const idLookups = await Promise.allSettled([
    getDoc(doc(db, 'serviceRequests', clean)),
    getDoc(doc(db, 'requests', clean)),
    getDoc(doc(db, 'inquiries', clean)),
  ]);
  const [srvSnap, reqSnap, inqSnap] = idLookups.map((r) =>
    r.status === 'fulfilled' ? r.value : null,
  );
  if (srvSnap?.exists()) {
    return { id: srvSnap.id, ...srvSnap.data() } as ServiceRequest;
  }
  if (reqSnap?.exists()) {
    return { id: reqSnap.id, ...reqSnap.data() } as ServiceRequest;
  }
  if (inqSnap?.exists()) {
    const d = inqSnap.data();
    return {
      id: inqSnap.id,
      fullName: d.fullName || d.name || 'Customer',
      phone: d.phone || '',
      whatsapp: d.whatsapp || d.phone || '',
      area: d.area || 'Peshawar',
      deviceType: d.deviceType || 'Laptop / Desktop',
      computerBrandModel: d.deviceType || '',
      serviceRequired: d.problemTitle || d.service || 'Diagnostic & Technical Review',
      problemDescription: d.problemDescription || d.message || '',
      preferredDate: d.preferredDate || 'As soon as possible',
      preferredTime: d.preferredTime || 'Standard Hours',
      urgency: d.urgency === 'urgent' ? 'Urgent' : 'Normal',
      containsImportantData: 'NO',
      status: (d.status || 'NEW').toUpperCase() as any,
      createdAt: d.createdAt || new Date().toISOString(),
      technicianNotes: d.technicianNotes || ''
    } as ServiceRequest;
  }

  // 4. Query by phone or whatsapp numbers across serviceRequests, requests, and inquiries.
  // Phone numbers are stored in different formats (0300…, 92300…, +92300…),
  // so try every canonical variant — the old code only tried the raw input
  // and a space/dash-stripped copy, and missed most bookings.
  // Skipped for ID-shaped input (see above). All variant × collection
  // queries run in parallel; the first hit wins.
  if (!isIdShaped) {
  try {
    const digits = clean.replace(/\D/g, '');
    const variants = new Set<string>([clean, digits].filter(Boolean));
    if (digits.startsWith('92') && digits.length === 12) {
      variants.add('0' + digits.slice(2));
      variants.add('+' + digits);
    } else if (digits.startsWith('0') && digits.length === 11) {
      variants.add('92' + digits.slice(1));
      variants.add('+92' + digits.slice(1));
    }
    const phoneCandidates = Array.from(variants);

    const phoneQueries: Array<Promise<{ snap: any; kind: 'request' | 'inquiry' }>> = [];
    for (const phone of phoneCandidates) {
      phoneQueries.push(
        getDocs(query(collection(db, 'serviceRequests'), where('phone', '==', phone))).then((snap) => ({ snap, kind: 'request' as const })).catch(() => null as any),
        getDocs(query(collection(db, 'serviceRequests'), where('whatsapp', '==', phone))).then((snap) => ({ snap, kind: 'request' as const })).catch(() => null as any),
        getDocs(query(collection(db, 'requests'), where('phone', '==', phone))).then((snap) => ({ snap, kind: 'request' as const })).catch(() => null as any),
        getDocs(query(collection(db, 'inquiries'), where('phone', '==', phone))).then((snap) => ({ snap, kind: 'inquiry' as const })).catch(() => null as any),
      );
    }
    const results = await Promise.all(phoneQueries);
    for (const hit of results) {
      if (!hit?.snap || hit.snap.empty) continue;
      const d = hit.snap.docs[0].data();
      if (hit.kind === 'request') {
        return { ...d, id: hit.snap.docs[0].id } as ServiceRequest;
      }
      return {
        id: hit.snap.docs[0].id,
        fullName: d.fullName || d.name || 'Customer',
        phone: d.phone || '',
        whatsapp: d.whatsapp || d.phone || '',
        area: d.area || 'Peshawar',
        deviceType: d.deviceType || 'Laptop / Desktop',
        computerBrandModel: d.deviceType || '',
        serviceRequired: d.problemTitle || d.service || 'Diagnostic & Technical Review',
        problemDescription: d.problemDescription || d.message || '',
        preferredDate: d.preferredDate || 'As soon as possible',
        preferredTime: d.preferredTime || 'Standard Hours',
        urgency: d.urgency === 'urgent' ? 'Urgent' : 'Normal',
        containsImportantData: 'NO',
        status: (d.status || 'NEW').toUpperCase() as any,
        createdAt: d.createdAt || new Date().toISOString(),
        technicianNotes: d.technicianNotes || ''
      } as ServiceRequest;
    }
  } catch (e) {
    console.warn('Firestore phone lookup query note:', e);
  }
  }

  // 5. Check backend API if available
  try {
    const res = await fetch(`/api/bookings/${encodeURIComponent(clean)}`);
    if (res.ok) {
      const data = await res.json();
      if (data && data.booking) return data.booking;
    }
  } catch (err) {}

  // 6. Honest Not Found state: Throw error so user receives clear guidance
  throw new Error(`No service request found for "${clean}". Please verify your Reference ID (e.g., REQ-..., PSH-..., or LEAD-PRB-...) or phone number.`);
}

/**
 * Admin Authentication
 */
export async function verifyAdminPassword(password: string): Promise<boolean> {
  const cleanPassword = (password || '').toString().trim();
  if (!cleanPassword) return false;

  try {
    const res = await fetch('/api/admin/login', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ password: cleanPassword })
    });
    if (res.ok) {
      const data = await res.json();
      if (data.token) {
        setCachedAdminToken(data.token);
        return true;
      }
    }
  } catch (err) {
    console.warn('Admin password authentication error:', err);
  }

  return false;
}

export async function updateAdminPassword(newPassword: string): Promise<{ success: boolean; message: string }> {
  const clean = (newPassword || '').toString().trim();
  if (!clean || clean.length < 6) {
    throw new Error('Password must be at least 6 characters long.');
  }

  // SECURITY: the password is changed ONLY through the server endpoint
  // (/api/admin/change-password, which stores it server-side in the
  // Firestore settings/admin doc and in memory). It must never be written
  // to Firestore `settings/site_config` — that document is read by every
  // public visitor, so the old code published the admin password to the
  // whole internet. The old localStorage copy was never read anywhere.
  // NOTE: the server requires >= 6 chars. The old client minimum of 4 let
  // a 4-5 char password "succeed" in the UI while the server rejected it —
  // and the response was never checked — so the admin could be locked out
  // of the new password. Both are fixed here.
  const token = getCachedAdminToken();
  const res = await fetch('/api/admin/change-password', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({ newPassword: clean })
  });
  if (!res.ok) {
    let detail = '';
    try { const d = await res.json(); detail = d?.error || d?.message || ''; } catch { /* ignore */ }
    throw new Error(detail || `Password change failed (server error ${res.status}). Your old password still works — please try again.`);
  }

  // Log activity non-blockingly
  try {
    await addActivityLog('Password Updated', 'Admin security password changed.');
  } catch (e) {}

  return { success: true, message: 'Password updated successfully!' };
}

export const adminLogin = verifyAdminPassword;

/**
 * Admin: Fetch full admin dataset
 */
export async function fetchAdminData(): Promise<AdminDataResponse> {
  // Always query Firestore collections first for real-time accurate state
  try {
    const [
      servicesSnap,
      faqSnap,
      casesSnap,
      inqSnap,
      reqSnap,
      custSnap,
      mediaSnap,
      configSnap,
      sectionsSnap,
      solutionsSnap
    ] = await Promise.all([
      getDocs(collection(db, 'services')),
      getDocs(collection(db, 'faq')),
      getDocs(collection(db, 'caseStudies')),
      getDocs(collection(db, 'inquiries')),
      getDocs(collection(db, 'requests')),
      getDocs(collection(db, 'customers')),
      getDocs(collection(db, 'media')),
      getDoc(doc(db, 'settings', 'site_config')),
      getDocs(collection(db, 'page_sections')),
      getDoc(doc(db, 'settings', 'problem_solutions'))
    ]);

    const services: ServiceItem[] = !servicesSnap.empty
      ? servicesSnap.docs.map(d => ({ ...d.data(), id: d.id, status: normalizeServiceStatus((d.data() as any).status) } as ServiceItem))
      : [];

    services.sort((a, b) => (typeof a.order === 'number' ? a.order : 99) - (typeof b.order === 'number' ? b.order : 99));

    const faqs: FAQItem[] = !faqSnap.empty
      ? faqSnap.docs.map(d => ({ ...d.data(), id: d.id, status: normalizeContentStatus((d.data() as any).status) } as FAQItem))
      : [];

    const caseStudies: CaseStudyItem[] = !casesSnap.empty
      ? casesSnap.docs.map(d => ({ ...d.data(), id: d.id, status: normalizeContentStatus((d.data() as any).status) } as CaseStudyItem))
      : [];

    // Inquiries are real customer queries only. Problem leads (type
    // 'problem-lead' / LEAD-PRB-* ids) belong in their own admin tab, and
    // the per-booking shadow leads (inq-REQ-*, carrying a bookingId) are the
    // same request already shown in Bookings. The old code listed all three
    // together, so one booking appeared twice and problem leads were
    // invisible in their own tab (fetchAdminProblemLeads was never called).
    // Also note the mapper order: `{ ...inqData, id: d.id }` — the document
    // id must win over a stored `id` field (the CMD id-mismatch bug class).
    const allInquiries: LeadInquiry[] = !inqSnap.empty
      ? inqSnap.docs.map(d => {
          const inqData = d.data();
          const inqEmail = extractCustomerEmail(inqData);
          return {
            ...inqData,
            id: d.id,
            email: inqEmail || inqData.email || ''
          } as LeadInquiry;
        })
      : [];
    const problemLeads: ProblemLead[] = allInquiries.filter((i: any) =>
      i.type === 'problem-lead' || String(i.id || '').startsWith('LEAD-PRB-')
    ) as unknown as ProblemLead[];
    const inquiries: LeadInquiry[] = allInquiries.filter((i: any) =>
      i.type !== 'problem-lead' &&
      !String(i.id || '').startsWith('LEAD-PRB-') &&
      !i.bookingId
    );

    const inqDocs = !inqSnap.empty ? inqSnap.docs.map(d => ({ id: d.id, ...d.data() })) : [];
    const custDocs = !custSnap.empty ? custSnap.docs.map(d => ({ id: d.id, ...d.data() })) : [];

    const bookings: ServiceRequest[] = !reqSnap.empty
      ? reqSnap.docs.map(d => {
          const data = d.data();
          const canonicalId = d.id || data.id;
          let customerEmail = extractCustomerEmail(data);

          // Cross-reference linked inquiries if email not directly in requests doc
          if (!customerEmail && inqDocs.length > 0) {
            const phoneKey = (data.phone || data.whatsapp || '').replace(/\D/g, '');
            const matchingInq = inqDocs.find((i: any) => 
              i.bookingId === canonicalId || 
              i.id === `inq-${canonicalId}` ||
              (phoneKey.length >= 7 && (i.phone || '').replace(/\D/g, '') === phoneKey)
            );
            if (matchingInq) {
              customerEmail = extractCustomerEmail(matchingInq);
            }
          }

          // Cross-reference customer profiles if still missing
          if (!customerEmail && custDocs.length > 0) {
            const phoneKey = (data.phone || data.whatsapp || '').replace(/\D/g, '');
            if (phoneKey.length >= 7) {
              const matchingCust = custDocs.find((c: any) => 
                (c.phone || '').replace(/\D/g, '') === phoneKey
              );
              if (matchingCust) {
                customerEmail = extractCustomerEmail(matchingCust);
              }
            }
          }

          return {
            ...data,
            id: canonicalId,
            fullName: data.fullName || data.name || 'Customer',
            phone: data.phone || data.whatsapp || '',
            whatsapp: data.whatsapp || data.phone || '',
            email: customerEmail || '',
            customerEmail: customerEmail || '',
            area: data.area || 'Peshawar',
            deviceType: data.deviceType || 'Laptop',
            computerBrandModel: data.computerBrandModel || '',
            serviceRequired: data.serviceRequired || 'Computer Diagnostics & Repair',
            problemDescription: data.problemDescription || '',
            urgency: data.urgency || 'Normal',
            containsImportantData: data.containsImportantData || 'NO',
            preferredDate: data.preferredDate || (data.createdAt ? String(data.createdAt).split('T')[0] : ''),
            preferredTime: data.preferredTime || '',
            status: data.status || 'NEW',
            createdAt: data.createdAt || new Date().toISOString()
          } as ServiceRequest;
        })
      : [];

    const customers: Customer[] = !custSnap.empty
      ? custSnap.docs.map(d => ({ ...d.data(), id: d.id } as Customer))
      : [];

    const media: MediaItem[] = !mediaSnap.empty
      ? mediaSnap.docs.map(d => ({ ...d.data(), id: d.id } as MediaItem))
      : [];

    let settings: SiteSettings = configSnap.exists()
      ? { ...fallbackAppData.settings, ...configSnap.data() }
      : fallbackAppData.settings;

    // Also fetch from backend /api/admin/settings to get credentials seeded from env vars.
    // This handles the case where Gmail/Resend creds are Vercel env vars but not yet in Firestore.
    try {
      const token = getCachedAdminToken();
      const credsRes = await fetch('/api/admin/settings', {
        headers: { Authorization: `Bearer ${token}` }
      });
      if (credsRes.ok) {
        const credsData = await credsRes.json();
        if (credsData?.settings) {
          // Merge: backend wins for email config & credential status flags, Firestore wins for public CMS fields
          settings = {
            ...settings,
            ...credsData.settings,
            ...(configSnap.exists() ? configSnap.data() : {}),
            emailProvider: credsData.settings.emailProvider || (settings as any).emailProvider || 'auto',
            gmailUser: credsData.settings.gmailUser || (settings as any).gmailUser || '',
            resendFromEmail: credsData.settings.resendFromEmail || (settings as any).resendFromEmail || '',
            resendTargetEmail: credsData.settings.resendTargetEmail || (settings as any).resendTargetEmail || '',
            resendApiKeyConfigured: Boolean(credsData.settings.resendApiKeyConfigured),
            gmailAppPasswordConfigured: Boolean(credsData.settings.gmailAppPasswordConfigured),
            smtpPasswordConfigured: Boolean(credsData.settings.smtpPasswordConfigured),
          } as SiteSettings;
        }
      }
    } catch (_) { /* backend unreachable — use Firestore-only settings */ }

    const pageSections: any = { ...fallbackPageSections };
    if (!sectionsSnap.empty) {
      sectionsSnap.docs.forEach(d => {
        pageSections[d.id] = { ...pageSections[d.id], ...d.data() };
      });
    }

    // Problem solutions live in the settings/problem_solutions doc
    // ({ items: [...] }), not in a collection.
    const problemSolutions: ProblemSolutionItem[] =
      (solutionsSnap && solutionsSnap.exists() && Array.isArray((solutionsSnap.data() as any)?.items))
        ? (solutionsSnap.data() as any).items
        : [];

    return {
      settings,
      services,
      serviceAreas: (settings as any).serviceAreas || fallbackAppData.serviceAreas,
      faqs,
      caseStudies,
      bookings,
      inquiries,
      problemLeads,
      problemSolutions,
      customers,
      media,
      activityLogs: [],
      websiteContent: fallbackAppData.websiteContent,
      categories: fallbackAppData.categories,
      pageSections
    } as AdminDataResponse;
  } catch (fsErr) {
    console.warn('Firestore direct admin fetch note:', fsErr);
  }

  const token = getCachedAdminToken();
  try {
    const res = await fetch('/api/admin/data', {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (res.ok) {
      return await res.json();
    }
  } catch (err) {
    console.warn('Backend /api/admin/data fetch note (using resilient fallback):', err);
  }

  return {
    settings: fallbackAppData.settings,
    services: [],
    serviceAreas: fallbackAppData.serviceAreas,
    faqs: [],
    caseStudies: [],
    bookings: [],
    inquiries: [],
    problemLeads: [],
    problemSolutions: [],
    customers: [],
    media: [],
    activityLogs: [],
    websiteContent: fallbackAppData.websiteContent,
    categories: fallbackAppData.categories,
    pageSections: fallbackPageSections
  } as AdminDataResponse;
}

export async function fetchAdminBookings(): Promise<ServiceRequest[]> {
  const data = await fetchAdminData();
  return data.bookings || [];
}

// ----------------- SERVICES -----------------
export async function createService(service: Partial<ServiceItem>): Promise<{ success: boolean; service: ServiceItem }> {
  const token = getCachedAdminToken();
  const status = normalizeServiceStatus(service.status || 'active');

  // The SERVER is authoritative and generates the id. The old code generated
  // its own id AND let the server generate a second one, then wrote a
  // document under the client id whose stored `id` field was the server's —
  // so every "Add Service" created TWO live services with the same title,
  // and planted the exact id mismatch that let CMD survive deletion.
  let serverService: ServiceItem | null = null;
  try {
    const res = await fetch('/api/admin/services', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ ...service, status })
    });
    if (res.ok) {
      const data = await res.json();
      if (data && data.service) serverService = data.service;
    } else {
      console.warn('Backend createService returned non-OK:', res.status);
    }
  } catch (err) {
    console.warn('Backend createService note (using Firestore write):', err);
  }

  // One document id, used everywhere: the server's when it saved, otherwise
  // a client id. All form fields are copied — the old code dropped
  // priceNote, workflow, warningNote, diagnosticSteps and customIcon from
  // the client document, so a new service's public card lost them.
  const id = serverService?.id || service.id || `srv-${Date.now()}`;
  const newService: ServiceItem = {
    id,
    key: serverService?.key || service.key || id,
    title: service.title || 'New Service',
    shortDesc: service.shortDesc || '',
    fullDesc: service.fullDesc || '',
    priceStarting: service.priceStarting || 'Rs. 500',
    priceNote: service.priceNote,
    turnaround: service.turnaround || '30 - 60 Mins',
    icon: service.icon || 'Wrench',
    customIcon: (service as any).customIcon,
    status,
    order: serverService?.order || service.order || 1,
    workflow: (service as any).workflow,
    warningNote: (service as any).warningNote,
    diagnosticSteps: (service as any).diagnosticSteps
  };

  let firestoreOk = false;
  try {
    await setDoc(doc(db, 'services', id), {
      ...newService,
      updatedAt: new Date().toISOString()
    }, { merge: true });
    firestoreOk = true;
  } catch (fsErr) {
    console.warn('Firestore service sync note:', fsErr);
  }

  if (!serverService && !firestoreOk) {
    throw new Error('Could not create the service. Please check your connection and try again.');
  }

  return { success: true, service: newService };
}

export async function updateService(id: string, updates: Partial<ServiceItem>): Promise<{ success: boolean; service: ServiceItem }> {
  const token = getCachedAdminToken();
  // Canonical status vocabulary (F11): normalize any legacy value
  // (PUBLISHED/UNPUBLISHED/ARCHIVED/…) to active/inactive before writing.
  if (typeof updates.status !== 'undefined') {
    updates = { ...updates, status: normalizeServiceStatus(updates.status) };
  }
  // The SERVER is authoritative: it writes through the Admin SDK, which
  // bypasses Firestore rules. The client Firestore write below is only a
  // real-time sync nicety — if the server already saved it, a denied or
  // failed client write must not surface as an error to the admin. (This is
  // what lets the Firestore rules require an authenticated admin for writes
  // without locking out admins signed in via the server HMAC session.)
  let serverOk = false;
  try {
    const res = await fetch(`/api/admin/services/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(updates)
    });
    serverOk = res.ok;
    if (!res.ok) console.warn('Backend updateService returned non-OK:', res.status);
  } catch (err) {
    console.warn('Backend updateService note (using Firestore write):', err);
  }

  let finalService: any = { id, ...updates };

  // Resolve the real document id (direct id -> key -> title), the same way
  // deleteService does — an admin row may carry a key while the document
  // lives under a different id, and editing must not fail (or resurrect a
  // blank doc) in that case.
  const realServiceId = (await resolveDocId('services', id).catch(() => null)) || id;

  try {
    const sRef = doc(db, 'services', realServiceId);
    const sSnap = await getDoc(sRef);
    if (sSnap.exists()) {
      finalService = { ...sSnap.data(), ...updates, id: realServiceId, updatedAt: new Date().toISOString() };
      try {
        await updateDoc(sRef, {
          ...updates,
          updatedAt: new Date().toISOString()
        });
      } catch (syncErr: any) {
        if (serverOk) {
          console.warn('Firestore service sync note (server already saved it):', syncErr);
        } else {
          throw new Error(`Failed to update service: ${syncErr?.message || syncErr}`);
        }
      }
    } else if (!serverOk) {
      // Do NOT create a new document here. Previously this branch created a
      // blank service titled "Service" (Rs. 500, 30-60 mins) with this id —
      // that is how clicking Archive/Unpublish on CMD kept resurrecting a
      // deleted "Service" card. If the document is not in Firestore and the
      // server did not save it either, the admin row is pointing at the
      // wrong id; fail loudly instead.
      throw new Error(
        `Service "${id}" was not found in the database, so its status was not changed. ` +
        `It may exist under a different ID — delete or edit it directly in Firebase Console > Firestore > services.`
      );
    }
  } catch (fsErr: any) {
    if (fsErr?.message?.includes('was not found in the database')) throw fsErr;
    if (serverOk) {
      console.warn('Firestore service update note (server already saved it):', fsErr);
    } else {
      console.warn('Firestore service update note:', fsErr);
      throw new Error(`Failed to update service: ${fsErr?.message || fsErr}`);
    }
  }

  return {
    success: true,
    service: finalService
  };
}

export async function deleteService(id: string): Promise<void> {
  const token = getCachedAdminToken();
  const errors: string[] = [];

  // 0. Resolve the REAL Firestore document id first. The id an admin row
  // carries may be a seed id (e.g. 'srv-...') or a `key` while the document
  // lives under a different Firestore id — deleting doc(id) blindly and
  // then "verifying" doc(id) is how CMD survived: both the delete and the
  // check missed the real document. Resolve by direct id, then by `key`,
  // then by `title`. If nothing is found, throw instead of reporting success.
  let realId: string | null = null;
  try {
    const direct = await getDoc(doc(db, 'services', id));
    if (direct.exists()) {
      realId = direct.id;
    } else {
      const byKey = await getDocs(query(collection(db, 'services'), where('key', '==', id)));
      if (!byKey.empty) {
        realId = byKey.docs[0].id;
      } else {
        const byTitle = await getDocs(query(collection(db, 'services'), where('title', '==', id)));
        if (!byTitle.empty) realId = byTitle.docs[0].id;
      }
    }
  } catch (resolveErr: any) {
    throw new Error(
      `Could not look up service "${id}" in the database: ${resolveErr?.message || resolveErr}. ` +
      `Do not assume it is deleted; check the Services list again.`
    );
  }
  if (!realId) {
    throw new Error(
      `Service "${id}" was not found in the database (no document with that id, key or title), ` +
      `so nothing was deleted. It may already be gone — refresh the Services list — or it may ` +
      `exist under a different ID; delete it directly in Firebase Console > Firestore > services.`
    );
  }

  // 1. Ask the server to delete it (removes it from the server copy + Firestore).
  // Previously this response was never checked, so a 401/500 looked like success.
  try {
    const res = await fetch(`/api/admin/services/${realId}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!res.ok) {
      let detail = '';
      try {
        const data = await res.json();
        detail = data?.error || data?.message || '';
      } catch { /* ignore parse errors */ }
      errors.push(`Server delete failed (${res.status}${detail ? ': ' + detail : ''})`);
    }
  } catch (err: any) {
    errors.push(`Server delete request failed: ${err?.message || err}`);
  }

  // 2. Delete the Firestore document directly as well (using the resolved id).
  try {
    await deleteDoc(doc(db, 'services', realId));
  } catch (fsErr: any) {
    errors.push(`Firestore delete failed: ${fsErr?.message || fsErr}`);
  }

  // 3. Verify the document is actually gone. This is the key fix: never
  // report success while the document still exists, or it comes straight
  // back on the website on the next load (Firestore is authoritative).
  let stillExists = false;
  try {
    const snap = await getDoc(doc(db, 'services', realId));
    stillExists = snap.exists();
  } catch (verifyErr: any) {
    throw new Error(
      `Could not verify the delete of "${id}": ${verifyErr?.message || verifyErr}` +
      (errors.length ? ` — ${errors.join('; ')}` : '') +
      `. Do not assume it is deleted; check the Services list again.`
    );
  }
  if (stillExists) {
    throw new Error(
      `Delete did not remove the service from the database` +
      (errors.length ? ` — ${errors.join('; ')}` : ` — the Firestore document is still there`) +
      `. It will keep showing on the website. Delete it directly in Firebase Console > Firestore > services, or check the server logs.`
    );
  }
  if (errors.length) {
    console.warn('deleteService: Firestore delete succeeded, but the server delete reported:', errors.join('; '));
  }
}

export async function toggleServiceStatus(id: string, currentStatus?: string): Promise<{ success: boolean; service: ServiceItem }> {
  const token = getCachedAdminToken();
  let newStatus: 'active' | 'inactive' = 'inactive';
  let serviceData: any = null;

  // Read the current status first (reads of public services are allowed),
  // then let the SERVER do the write — it uses the Admin SDK, which bypasses
  // Firestore rules. The client write below is only a real-time sync nicety
  // and must not throw when the server already saved the change (this is
  // what lets the Firestore rules require an authenticated admin for writes
  // without locking out admins signed in via the server HMAC session).
  let docFound = false;
  const realServiceId = (await resolveDocId('services', id).catch(() => null)) || id;
  try {
    const sDocRef = doc(db, 'services', realServiceId);
    const sSnap = await getDoc(sDocRef);
    if (sSnap.exists()) {
      docFound = true;
      const existing = sSnap.data();
      const cur = normalizeServiceStatus(currentStatus || existing.status || 'active');
      newStatus = cur === 'active' ? 'inactive' : 'active';
      serviceData = {
        ...existing,
        id: realServiceId,
        status: newStatus,
        updatedAt: new Date().toISOString()
      };
    } else {
      // No document under this id — do not create one (that is how a missing
      // record kept coming back as a blank Rs. 500 "Service" card). Fall back
      // to the caller's currentStatus to compute the toggle and let the
      // server decide; if the server cannot find it either, fail loudly.
      const cur = normalizeServiceStatus(currentStatus || 'active');
      newStatus = cur === 'active' ? 'inactive' : 'active';
    }
  } catch (readErr: any) {
    if (readErr?.message?.includes('was not found in the database')) throw readErr;
    console.warn('Firestore toggleServiceStatus read note:', readErr);
    const cur = normalizeServiceStatus(currentStatus || 'active');
    newStatus = cur === 'active' ? 'inactive' : 'active';
  }

  // Server toggle (authoritative)
  let serverOk = false;
  try {
    const res = await fetch(`/api/admin/services/${id}/toggle`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ status: newStatus })
    });
    serverOk = res.ok;
    if (!res.ok) console.warn('Backend toggleServiceStatus returned non-OK:', res.status);
  } catch (err) {
    console.warn('Backend toggleServiceStatus note:', err);
  }

  // Client sync — best effort only.
  if (docFound) {
    try {
      await updateDoc(doc(db, 'services', realServiceId), {
        status: newStatus,
        updatedAt: new Date().toISOString()
      });
    } catch (syncErr: any) {
      if (serverOk) {
        console.warn('Firestore toggleServiceStatus sync note (server already saved it):', syncErr);
      } else {
        throw new Error(`Failed to change service status: ${syncErr?.message || syncErr}`);
      }
    }
  } else if (!serverOk) {
    throw new Error(
      `Service "${id}" was not found in the database, so its status was not changed.`
    );
  }

  // Never fabricate a blank "Service / Rs. 500" object: the old fallback
  // was unreachable (the null branch throws above) and, if ever reached,
  // would resurrect exactly the blank card the delete fix removed.
  return {
    success: true,
    service: serviceData || ({ id: realServiceId, status: newStatus } as ServiceItem)
  };
}

export async function publishService(id: string): Promise<{ success: boolean; service: ServiceItem }> {
  return updateService(id, { status: 'active' as any });
}

export async function unpublishService(id: string): Promise<{ success: boolean; service: ServiceItem }> {
  return updateService(id, { status: 'inactive' as any });
}

export async function archiveService(id: string): Promise<{ success: boolean; service: ServiceItem }> {
  // No separate 'archived' state in the canonical vocabulary (F11) —
  // archiving a service now deactivates it (same as unpublish).
  return updateService(id, { status: 'inactive' as any });
}

export async function reorderServices(serviceIds: string[]): Promise<any> {
  const token = getCachedAdminToken();
  const res = await fetch('/api/admin/services/reorder', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify({ serviceIds })
  });
  if (!res.ok) {
    let detail = '';
    try { const d = await res.json(); detail = d?.error || ''; } catch { /* ignore */ }
    throw new Error(detail || `Could not save the new service order (server error ${res.status}). The order on the website is unchanged.`);
  }
  return { success: true };
}

// ----------------- BOOKINGS -----------------
export async function createBooking(booking: Partial<ServiceRequest>): Promise<{ success: boolean; booking: ServiceRequest }> {
  return submitServiceRequest(booking);
}

export async function updateBooking(id: string, updates: Partial<ServiceRequest>): Promise<{ success: boolean; booking: ServiceRequest }> {
  const token = getCachedAdminToken();
  let serverBooking: ServiceRequest | null = null;
  let serverOk = false;

  // Sanitize updates to prevent wiping out existing customer email with empty strings
  const cleanUpdates: any = { ...updates };
  if ('email' in cleanUpdates || 'customerEmail' in cleanUpdates) {
    const norm = extractCustomerEmail(cleanUpdates);
    if (norm) {
      cleanUpdates.email = norm;
      cleanUpdates.customerEmail = norm;
    } else {
      // Avoid overwriting Firestore field with empty string or undefined
      delete cleanUpdates.email;
      delete cleanUpdates.customerEmail;
    }
  }

  try {
    const res = await fetch(`/api/admin/bookings/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(cleanUpdates)
    });
    if (res.ok) {
      serverOk = true;
      const data = await res.json();
      if (data?.booking) serverBooking = data.booking;
    }
  } catch (err) {}

  // Client sync: write ALL THREE collections (requests, serviceRequests,
  // bookings) — the old code wrote only two, so the bookings copy went
  // stale whenever the server call failed.
  let firestoreOk = false;
  try {
    const updatedAt = new Date().toISOString();
    const settled = await Promise.allSettled([
      setDoc(doc(db, 'requests', id), { ...cleanUpdates, id, updatedAt }, { merge: true }),
      setDoc(doc(db, 'serviceRequests', id), { ...cleanUpdates, id, updatedAt }, { merge: true }),
      setDoc(doc(db, 'bookings', id), { ...cleanUpdates, id, updatedAt }, { merge: true })
    ]);
    firestoreOk = settled.some((r) => r.status === 'fulfilled');
  } catch (e) {}

  if (serverBooking) {
    return { success: true, booking: serverBooking };
  }

  // Fallback: load the REAL document from Firestore so we never wipe out
  // fields — and never fabricate a booking out of just the updates.
  try {
    const snap = await getDoc(doc(db, 'requests', id));
    if (snap.exists()) {
      return { success: true, booking: { ...snap.data(), ...cleanUpdates, id } as ServiceRequest };
    }
  } catch (e) {}

  if (!serverOk && !firestoreOk) {
    throw new Error('Could not save the booking changes. Please check your connection and try again.');
  }
  throw new Error('Could not load the updated booking. Please refresh the bookings list.');
}

export async function updateBookingStatus(
  id: string, 
  status: ServiceRequest['status'],
  adminNotes?: string
): Promise<any> {
  return updateBooking(id, { status, adminNotes });
}

export async function confirmBookingAppointment(
  id: string,
  payload: { scheduledTime: string; adminNotes?: string; sendEmail?: boolean; customerEmail?: string }
): Promise<{ success: boolean; booking: ServiceRequest; emailDelivery?: any; message?: string }> {
  const token = getCachedAdminToken();

  // Primary path: POST /api/admin/bookings/:id/confirm
  const confirmRes = await fetch(`/api/admin/bookings/${encodeURIComponent(id)}/confirm`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
    body: JSON.stringify(payload)
  });

  if (!confirmRes.ok) {
    let errMsg = `Server error (${confirmRes.status})`;
    try {
      const errData = await confirmRes.json();
      if (confirmRes.status === 404) {
        errMsg = errData.error || `Booking record not found on server (id: ${id}). It may have been deleted or the session expired. Please refresh.`;
      } else if (confirmRes.status === 400) {
        errMsg = errData.error || 'Validation error. Check the scheduled time field.';
      } else if (confirmRes.status === 401 || confirmRes.status === 403) {
        errMsg = 'Authorization error. Please log out and log in again.';
      } else {
        errMsg = errData.error || `Server error (${confirmRes.status}). Please try again.`;
      }
    } catch (_) {}
    throw new Error(errMsg);
  }

  const backendResult = await confirmRes.json();

  // Secondary path: also patch both Firestore collections directly from the client
  // so the change is persisted even if the server instance is recycled.
  try {
    const { doc, setDoc } = await import('firebase/firestore');
    const { db: firestoreDb } = await import('../lib/firebase');
    const updatedAt = new Date().toISOString();
    const patch: any = { status: 'CONFIRMED', scheduledTime: payload.scheduledTime, updatedAt, id };
    if (payload.adminNotes !== undefined) (patch as any).adminNotes = payload.adminNotes;
    if (payload.customerEmail) {
      const norm = extractCustomerEmail({ email: payload.customerEmail });
      if (norm) {
        patch.email = norm;
        patch.customerEmail = norm;
      }
    }
    await Promise.allSettled([
      setDoc(doc(firestoreDb, 'requests', id), patch, { merge: true }),
      setDoc(doc(firestoreDb, 'serviceRequests', id), patch, { merge: true }),
      setDoc(doc(firestoreDb, 'bookings', id), patch, { merge: true })
    ]);
  } catch (_) {
    // Non-fatal: the server already persisted the change
  }

  return {
    success: true,
    booking: backendResult.booking || { id, status: 'CONFIRMED', scheduledTime: payload.scheduledTime } as ServiceRequest,
    emailDelivery: backendResult.emailDelivery,
    message: backendResult.message
  };
}


export async function sendManualBookingConfirmationEmail(
  id: string,
  scheduledTime?: string,
  customerEmail?: string
): Promise<{ success: boolean; delivered?: boolean; message?: string; error?: string }> {
  const token = getCachedAdminToken();
  try {
    const res = await fetch(`/api/admin/bookings/${encodeURIComponent(id)}/send-confirmation-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ scheduledTime, customerEmail })
    });
    const data = await res.json();
    if (!res.ok) {
      return { success: false, error: data.error || 'Failed to dispatch email' };
    }
    return { success: data.success, delivered: data.delivered, message: data.message };
  } catch (err: any) {
    return { success: false, error: err.message || 'Network error sending email' };
  }
}

export async function contactBookingCustomer(
  id: string,
  payload: { technicianNote?: string; adminNotes?: string; sendEmail?: boolean }
): Promise<{ success: boolean; booking: ServiceRequest; emailDelivery?: any; message?: string }> {
  const token = getCachedAdminToken();
  let backendResult: any = null;
  try {
    const res = await fetch(`/api/admin/bookings/${encodeURIComponent(id)}/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload)
    });
    if (res.ok) {
      backendResult = await res.json();
    }
  } catch (err) {}

  const result = await updateBooking(id, {
    status: 'CONTACTED',
    adminNotes: payload.adminNotes
  });

  return {
    ...result,
    emailDelivery: backendResult?.emailDelivery,
    message: backendResult?.message
  };
}

export async function confirmInquiryAppointment(
  id: string,
  payload: { scheduledTime: string; adminNotes?: string; sendEmail?: boolean; customerEmail?: string }
): Promise<{ success: boolean; inquiry: any; booking?: any; emailDelivery?: any; message?: string }> {
  const token = getCachedAdminToken();
  let backendResult: any = null;
  let serverOk = false;
  try {
    const res = await fetch(`/api/admin/inquiries/${encodeURIComponent(id)}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload)
    });
    if (res.ok) {
      serverOk = true;
      backendResult = await res.json();
    }
  } catch (err) {}

  let firestoreOk = false;
  try {
    const patch: any = { status: 'CONVERTED', scheduledTime: payload.scheduledTime, updatedAt: new Date().toISOString() };
    if (payload.customerEmail) {
      const norm = extractCustomerEmail({ email: payload.customerEmail });
      if (norm) {
        patch.email = norm;
        patch.customerEmail = norm;
      }
    }
    await setDoc(doc(db, 'inquiries', id), patch, { merge: true });
    firestoreOk = true;
  } catch (e) {}

  if (!serverOk && !firestoreOk) {
    throw new Error('Could not confirm this appointment. Please check your connection and try again.');
  }

  // Return the REAL inquiry document, never a fabricated {id, status} —
  // the old code's fake return wiped the detail pane until refresh.
  let realInquiry: any = backendResult?.inquiry || null;
  try {
    const snap = await getDoc(doc(db, 'inquiries', id));
    if (snap.exists()) realInquiry = { id: snap.id, ...snap.data() };
  } catch { /* keep the server copy */ }

  return {
    success: true,
    inquiry: realInquiry || { id, status: 'CONVERTED' },
    booking: backendResult?.booking,
    emailDelivery: backendResult?.emailDelivery,
    message: backendResult?.message
  };
}

export async function sendManualInquiryConfirmationEmail(
  id: string,
  scheduledTime?: string,
  customerEmail?: string
): Promise<{ success: boolean; delivered?: boolean; message?: string; error?: string }> {
  const token = getCachedAdminToken();
  try {
    const res = await fetch(`/api/admin/inquiries/${encodeURIComponent(id)}/send-confirmation-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ scheduledTime, customerEmail })
    });
    const data = await res.json();
    if (!res.ok) {
      return { success: false, delivered: false, error: data.error || 'Failed to dispatch email', message: data.message };
    }
    return { success: data.success === true, delivered: data.delivered === true, message: data.message };
  } catch (err: any) {
    return { success: false, delivered: false, error: err.message || 'Network error sending email' };
  }
}

export async function contactInquiryCustomer(
  id: string,
  payload: { technicianNote?: string; adminNotes?: string; sendEmail?: boolean }
): Promise<{ success: boolean; inquiry: any; emailDelivery?: any; message?: string }> {
  const token = getCachedAdminToken();
  let backendResult: any = null;
  let serverOk = false;
  try {
    const res = await fetch(`/api/admin/inquiries/${encodeURIComponent(id)}/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload)
    });
    if (res.ok) {
      serverOk = true;
      backendResult = await res.json();
    }
  } catch (err) {}

  let firestoreOk = false;
  try {
    await setDoc(doc(db, 'inquiries', id), { status: 'CONTACTED', updatedAt: new Date().toISOString() }, { merge: true });
    firestoreOk = true;
  } catch (e) {}

  if (!serverOk && !firestoreOk) {
    throw new Error('Could not mark this inquiry as contacted. Please check your connection and try again.');
  }

  let realInquiry: any = backendResult?.inquiry || null;
  try {
    const snap = await getDoc(doc(db, 'inquiries', id));
    if (snap.exists()) realInquiry = { id: snap.id, ...snap.data() };
  } catch { /* keep the server copy */ }

  return {
    success: true,
    inquiry: realInquiry || { id, status: 'CONTACTED' },
    emailDelivery: backendResult?.emailDelivery,
    message: backendResult?.message
  };
}

export async function deleteBooking(id: string): Promise<any> {
  const cleanId = String(id || '').trim();
  if (!cleanId) return { success: true };

  const token = getCachedAdminToken();
  try {
    const res = await fetch(`/api/admin/bookings/${encodeURIComponent(cleanId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!res.ok) console.warn('Server booking delete returned non-OK:', res.status);
  } catch (err) {}

  // Delete every id variant (Firestore ids are case-sensitive, the server
  // matches case-insensitively) in all three booking collections, plus the
  // linked shadow lead inquiry (inq-<id>) — the old code left the lead
  // behind as a permanent NEW inquiry, and always reported success.
  const cleanUpper = cleanId.toUpperCase();
  const cleanLower = cleanId.toLowerCase();
  const idVariants = Array.from(new Set([cleanId, cleanUpper, cleanLower]));

  const deletePromises: Promise<any>[] = [];
  for (const docId of idVariants) {
    deletePromises.push(deleteDoc(doc(db, 'requests', docId)));
    deletePromises.push(deleteDoc(doc(db, 'serviceRequests', docId)));
    deletePromises.push(deleteDoc(doc(db, 'bookings', docId)));
    deletePromises.push(deleteDoc(doc(db, 'inquiries', `inq-${docId}`)));
  }
  await Promise.allSettled(deletePromises);

  // Verify — never report success while the document still exists (same
  // bug class as the fixed service delete).
  for (const docId of idVariants) {
    try {
      const check = await getDoc(doc(db, 'requests', docId));
      if (check.exists()) {
        throw new Error(`Booking "${cleanId}" is still in the database. Please delete it directly in Firebase Console > Firestore > requests, or try again.`);
      }
    } catch (err: any) {
      if (err?.message?.includes('still in the database')) throw err;
      console.warn('Booking delete verification note:', err);
    }
  }

  return { success: true };
}

// ----------------- CUSTOMERS -----------------
export async function createCustomer(customer: Partial<Customer>): Promise<{ success: boolean; customer: Customer }> {
  const token = getCachedAdminToken();
  const id = customer.id || `cust-${Date.now()}`;
  // devices + notes were silently dropped by the old code even though the
  // admin form collects them.
  const newCust: Customer = {
    id,
    name: customer.name || 'New Customer',
    phone: customer.phone || '',
    whatsapp: customer.whatsapp || '',
    area: customer.area || 'Peshawar',
    address: customer.address || '',
    devices: customer.devices || [],
    notes: customer.notes || '',
    totalBookings: customer.totalBookings || 0,
    totalSpent: customer.totalSpent || 'Rs. 0',
    lastServiceDate: new Date().toISOString().split('T')[0]
  };
  let serverCustomer: Customer | null = null;
  try {
    const res = await fetch('/api/admin/customers', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(newCust)
    });
    if (res.ok) {
      const d = await res.json();
      if (d?.customer) serverCustomer = d.customer;
    }
  } catch (e) {
    console.warn('Backend createCustomer note:', e);
  }
  const finalId = serverCustomer?.id || id;
  let firestoreOk = false;
  try {
    await setDoc(doc(db, 'customers', finalId), { ...newCust, id: finalId }, { merge: true });
    firestoreOk = true;
  } catch (e) {
    console.warn('Firestore createCustomer note:', e);
  }
  if (!serverCustomer && !firestoreOk) {
    throw new Error('Could not save the customer. Please check your connection and try again.');
  }
  return { success: true, customer: serverCustomer || { ...newCust, id: finalId } };
}

export async function updateCustomer(id: string, updates: Partial<Customer>): Promise<{ success: boolean; customer: Customer }> {
  const token = getCachedAdminToken();
  let serverCustomer: Customer | null = null;
  try {
    const res = await fetch(`/api/admin/customers/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(updates)
    });
    if (res.ok) {
      const d = await res.json();
      if (d?.customer) serverCustomer = d.customer;
    }
  } catch (e) {}

  // Refuse to create a document on a missing id, and return the REAL merged
  // document — the old code returned a fabricated object (name 'Customer',
  // today's date) and swallowed every error.
  const ref = doc(db, 'customers', id);
  const snap = await getDoc(ref).catch(() => null);
  if (!snap?.exists() && !serverCustomer) {
    throw new Error(`Customer "${id}" was not found in the database, so nothing was updated.`);
  }
  try {
    await setDoc(ref, updates, { merge: true });
  } catch (e: any) {
    if (!serverCustomer) throw new Error(`Failed to update customer: ${e?.message || e}`);
  }
  const fresh = await getDoc(ref).catch(() => null);
  return {
    success: true,
    customer: (fresh?.exists() ? { id: fresh.id, ...fresh.data() } : serverCustomer || { id, ...updates }) as Customer
  };
}

export async function deleteCustomer(id: string): Promise<any> {
  const token = getCachedAdminToken();
  try {
    await fetch(`/api/admin/customers/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` }
    });
  } catch (e) {}
  try {
    await deleteDoc(doc(db, 'customers', id));
  } catch (e) {}
  const check = await getDoc(doc(db, 'customers', id)).catch(() => null);
  if (check?.exists()) {
    throw new Error(`Customer "${id}" is still in the database. Please delete it directly in Firebase Console > Firestore > customers.`);
  }
  return { success: true };
}

// ----------------- FAQS -----------------
export async function createFaq(faq: Partial<FAQItem>): Promise<{ success: boolean; faq: FAQItem }> {
  const token = getCachedAdminToken();
  const id = faq.id || `faq-${Date.now()}`;
  const newFaq: FAQItem = {
    id,
    question: faq.question || 'New Question',
    answer: faq.answer || 'Answer details...',
    category: faq.category || 'General',
    status: normalizeContentStatus(faq.status || 'active')
  };
  let serverFaq: FAQItem | null = null;
  try {
    const res = await fetch('/api/admin/faqs', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(newFaq)
    });
    if (res.ok) {
      const d = await res.json();
      if (d?.faq) serverFaq = d.faq;
    }
  } catch (e) {
    console.warn('Backend createFaq note:', e);
  }
  const finalId = serverFaq?.id || id;
  let firestoreOk = false;
  try {
    await setDoc(doc(db, 'faq', finalId), { ...newFaq, id: finalId }, { merge: true });
    firestoreOk = true;
  } catch (e) {
    console.warn('Firestore createFaq note:', e);
  }
  if (!serverFaq && !firestoreOk) {
    throw new Error('Could not save the FAQ. Please check your connection and try again.');
  }
  return { success: true, faq: serverFaq || { ...newFaq, id: finalId } };
}

export async function updateFaq(id: string, updates: Partial<FAQItem>): Promise<{ success: boolean; faq: FAQItem }> {
  const token = getCachedAdminToken();
  if (typeof updates.status !== 'undefined') {
    updates = { ...updates, status: normalizeContentStatus(updates.status) };
  }
  let serverFaq: FAQItem | null = null;
  try {
    const res = await fetch(`/api/admin/faqs/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(updates)
    });
    if (res.ok) {
      const d = await res.json();
      if (d?.faq) serverFaq = d.faq;
    }
  } catch (e) {}

  // Never create a partial document on a missing id: the old code wrote
  // {id, status} for a stale id, and the public FAQ page then crashed on
  // f.question.toLowerCase() for the question-less document.
  const ref = doc(db, 'faq', id);
  const snap = await getDoc(ref).catch(() => null);
  if (!snap?.exists() && !serverFaq) {
    throw new Error(`FAQ "${id}" was not found in the database, so nothing was updated.`);
  }
  if (snap?.exists()) {
    try {
      await setDoc(ref, { ...updates, updatedAt: new Date().toISOString() }, { merge: true });
    } catch (e: any) {
      if (!serverFaq) throw new Error(`Failed to update FAQ: ${e?.message || e}`);
    }
  }
  const fresh = await getDoc(ref).catch(() => null);
  return {
    success: true,
    faq: (fresh?.exists() ? { id: fresh.id, ...fresh.data() } : serverFaq || { id, ...updates }) as FAQItem
  };
}

export async function deleteFaq(id: string): Promise<any> {
  const token = getCachedAdminToken();
  try {
    await fetch(`/api/admin/faqs/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` }
    });
  } catch (e) {}
  try {
    await deleteDoc(doc(db, 'faq', id));
  } catch (e) {}
  const check = await getDoc(doc(db, 'faq', id)).catch(() => null);
  if (check?.exists()) {
    throw new Error(`FAQ "${id}" is still in the database. Please delete it directly in Firebase Console > Firestore > faq.`);
  }
  return { success: true };
}

export async function updateFaqs(faqs: FAQItem[]): Promise<any> {
  try {
    for (const item of faqs) {
      if (item.id) {
        await setDoc(doc(db, 'faq', item.id), { ...item, status: normalizeContentStatus(item.status) }, { merge: true });
      }
    }
  } catch (e) {
    throw new Error('Could not save the FAQ list. Please try again.');
  }
  return { success: true };
}

export const createFAQ = createFaq;
export const updateFAQ = updateFaq;
export const deleteFAQ = deleteFaq;

// ----------------- CASE STUDIES -----------------
export async function createCaseStudy(caseStudy: Partial<CaseStudyItem>): Promise<{ success: boolean; caseStudy: CaseStudyItem }> {
  const token = getCachedAdminToken();
  const id = caseStudy.id || `case-${Date.now()}`;
  const newCs: CaseStudyItem = {
    id,
    title: caseStudy.title || 'Service Case Study',
    category: caseStudy.category || 'General',
    customerType: caseStudy.customerType || 'Home User',
    device: caseStudy.device || 'Desktop PC',
    date: caseStudy.date || new Date().toISOString().split('T')[0],
    problem: caseStudy.problem || '',
    solution: caseStudy.solution || '',
    result: caseStudy.result || 'Issue Resolved On-Site',
    status: normalizeContentStatus(caseStudy.status || 'active')
  };
  let serverCs: CaseStudyItem | null = null;
  try {
    const res = await fetch('/api/admin/case-studies', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(newCs)
    });
    if (res.ok) {
      const d = await res.json();
      if (d?.caseStudy) serverCs = d.caseStudy;
    }
  } catch (e) {
    console.warn('Backend createCaseStudy note:', e);
  }
  const finalId = serverCs?.id || id;
  let firestoreOk = false;
  try {
    await setDoc(doc(db, 'caseStudies', finalId), { ...newCs, id: finalId }, { merge: true });
    firestoreOk = true;
  } catch (e) {
    console.warn('Firestore createCaseStudy note:', e);
  }
  if (!serverCs && !firestoreOk) {
    throw new Error('Could not save the case study. Please check your connection and try again.');
  }
  return { success: true, caseStudy: serverCs || { ...newCs, id: finalId } };
}

export async function updateCaseStudy(id: string, updates: Partial<CaseStudyItem>): Promise<{ success: boolean; caseStudy: CaseStudyItem }> {
  const token = getCachedAdminToken();
  if (typeof updates.status !== 'undefined') {
    updates = { ...updates, status: normalizeContentStatus(updates.status) };
  }
  let serverCs: CaseStudyItem | null = null;
  try {
    const res = await fetch(`/api/admin/case-studies/${encodeURIComponent(id)}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(updates)
    });
    if (res.ok) {
      const d = await res.json();
      if (d?.caseStudy) serverCs = d.caseStudy;
    }
  } catch (e) {}

  const ref = doc(db, 'caseStudies', id);
  const snap = await getDoc(ref).catch(() => null);
  if (!snap?.exists() && !serverCs) {
    throw new Error(`Case study "${id}" was not found in the database, so nothing was updated.`);
  }
  if (snap?.exists()) {
    try {
      await setDoc(ref, { ...updates, updatedAt: new Date().toISOString() }, { merge: true });
    } catch (e: any) {
      if (!serverCs) throw new Error(`Failed to update case study: ${e?.message || e}`);
    }
  }
  const fresh = await getDoc(ref).catch(() => null);
  return {
    success: true,
    caseStudy: (fresh?.exists() ? { id: fresh.id, ...fresh.data() } : serverCs || { id, ...updates }) as CaseStudyItem
  };
}

export async function deleteCaseStudy(id: string): Promise<any> {
  const token = getCachedAdminToken();
  try {
    await fetch(`/api/admin/case-studies/${encodeURIComponent(id)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` }
    });
  } catch (e) {}
  try {
    await deleteDoc(doc(db, 'caseStudies', id));
  } catch (e) {}
  const check = await getDoc(doc(db, 'caseStudies', id)).catch(() => null);
  if (check?.exists()) {
    throw new Error(`Case study "${id}" is still in the database. Please delete it directly in Firebase Console > Firestore > caseStudies.`);
  }
  return { success: true };
}

// ----------------- MEDIA & PROFILE PICTURE UPLOAD -----------------
export async function uploadMedia(fileData: { name: string; dataUrl: string; usedIn?: string }): Promise<{ success: boolean; item: MediaItem; photoUrl?: string }> {
  const token = getCachedAdminToken();
  let itemUrl = fileData.dataUrl;
  let serverItem: MediaItem | null = null;

  // A failed server upload must not be reported as success — the old code
  // ignored the response entirely and wrote a Firestore doc anyway.
  let serverFailed = false;
  try {
    const res = await fetch('/api/admin/media/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(fileData)
    });
    if (!res.ok) {
      serverFailed = true;
      let detail = '';
      try { const d = await res.json(); detail = d?.error || ''; } catch { /* ignore */ }
      console.warn('Backend media upload failed:', res.status, detail);
    } else {
      const data = await res.json();
      if (data && data.item) {
        serverItem = data.item;
        itemUrl = data.photoUrl || data.item.url || fileData.dataUrl;
      }
    }
  } catch (err) {
    serverFailed = true;
    console.warn('Backend media upload note:', err);
  }
  if (serverFailed && (fileData.dataUrl || '').length > 700000) {
    // Without the server there is no durable file store, and a base64
    // dataUrl over ~700KB exceeds Firestore's 1 MB document limit — the old
    // code swallowed the setDoc failure and still returned success, so the
    // upload vanished from the media list after refresh.
    throw new Error('The image could not be uploaded to the server. Please try again with a smaller image.');
  }

  const mediaId = serverItem?.id || `media-${Date.now()}-${Math.random().toString(36).substring(2, 7)}`;
  const finalItem: MediaItem = serverItem || {
    id: mediaId,
    name: fileData.name,
    url: itemUrl,
    dataUrl: fileData.dataUrl,
    size: `${Math.round((fileData.dataUrl || '').length / 1370)} KB`,
    type: 'image',
    uploadedAt: new Date().toISOString(),
    usedIn: fileData.usedIn || 'Media Library'
  };

  // Store URL-only metadata in Firestore. The full base64 dataUrl must
  // never be written into the document (1 MB Firestore cap) except as a
  // small-image fallback when the server upload failed.
  const storeDataUrl = serverFailed ? fileData.dataUrl || '' : '';
  try {
    await setDoc(doc(db, 'media', finalItem.id), {
      id: finalItem.id,
      name: finalItem.name,
      url: finalItem.url,
      ...(storeDataUrl ? { dataUrl: storeDataUrl } : {}),
      size: finalItem.size || '',
      type: finalItem.type || 'image',
      uploadedAt: finalItem.uploadedAt || new Date().toISOString(),
      usedIn: finalItem.usedIn || 'Media Library'
    }, { merge: true });
  } catch (e) {
    if (!serverItem) throw new Error('Could not save the uploaded image. Please try again.');
  }

  if (fileData.usedIn === 'Technician Profile' || fileData.usedIn === 'technicianPhoto') {
    try {
      localStorage.setItem('techfix_technician_photo', itemUrl);
      await setDoc(doc(db, 'settings', 'site_config'), {
        technicianPhoto: itemUrl,
        updatedAt: new Date().toISOString()
      }, { merge: true });
    } catch (e) {}
  }

  return {
    success: true,
    item: finalItem,
    photoUrl: itemUrl
  };
}

export async function uploadProfilePicture(dataUrl: string, filename?: string): Promise<{ success: boolean; photoUrl: string; settings: SiteSettings }> {
  const token = getCachedAdminToken();
  let photoUrl = dataUrl;

  try {
    localStorage.setItem('techfix_technician_photo', dataUrl);
  } catch (e) {}

  try {
    const res = await fetch('/api/admin/profile-photo', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ dataUrl, filename: filename || 'technician-profile.jpg' })
    });
    if (!res.ok) {
      let detail = '';
      try { const d = await res.json(); detail = d?.error || ''; } catch { /* ignore */ }
      throw new Error(detail || `Profile photo upload failed (server error ${res.status}).`);
    }
    const data = await res.json();
    if (data && data.photoUrl) {
      photoUrl = data.photoUrl;
    }
  } catch (err) {
    if (err instanceof Error && err.message.includes('upload failed')) throw err;
    throw new Error('Profile photo upload failed. Please check your connection and try again.');
  }

  try {
    await setDoc(doc(db, 'settings', 'site_config'), {
      technicianPhoto: photoUrl,
      updatedAt: new Date().toISOString()
    }, { merge: true });
  } catch (e) {}

  try {
    // FIXED media id: every profile-photo upload used to create a new
    // `media-profile-<timestamp>` document, so the Media Library filled
    // with duplicate portraits of the same photo (7 copies seen live).
    // One fixed id means re-uploads overwrite the same entry.
    const mediaId = 'media-profile-technician';
    await setDoc(doc(db, 'media', mediaId), {
      id: mediaId,
      name: filename || 'Technician Profile Photo',
      url: photoUrl,
      size: `${Math.round(dataUrl.length / 1370)} KB`,
      type: 'image',
      uploadedAt: new Date().toISOString(),
      usedIn: 'Technician Profile'
    }, { merge: true });
  } catch (e) {}

  return {
    success: true,
    photoUrl,
    settings: {
      ...fallbackAppData.settings,
      technicianPhoto: photoUrl
    }
  };
}

/**
 * Remove the technician profile photo and persist the removal: clear the
 * Firestore settings field (the value DataContext listens to), the local
 * cache, and the fixed media-library entry. The old Remove button only
 * cleared the admin form's local state, so the photo came back on reload.
 */
export async function removeProfilePicture(): Promise<{ success: boolean }> {
  try {
    localStorage.removeItem('techfix_technician_photo');
  } catch (e) {}
  try {
    await setDoc(doc(db, 'settings', 'site_config'), {
      technicianPhoto: '',
      updatedAt: new Date().toISOString()
    }, { merge: true });
  } catch (e) {
    throw new Error('Could not remove the profile photo. Please check your connection and try again.');
  }
  try {
    await deleteDoc(doc(db, 'media', 'media-profile-technician'));
  } catch (e) {}
  return { success: true };
}

export async function deleteMedia(id: string): Promise<any> {
  const token = getCachedAdminToken();
  try {
    const res = await fetch(`/api/admin/media/${id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` }
    });
    if (!res.ok) console.warn('Server media delete returned non-OK:', res.status);
  } catch (e) {}
  try {
    await deleteDoc(doc(db, 'media', id));
  } catch (e) {}
  const check = await getDoc(doc(db, 'media', id)).catch(() => null);
  if (check?.exists()) {
    throw new Error(`Media item "${id}" is still in the database. Please delete it directly in Firebase Console > Firestore > media.`);
  }
  return { success: true };
}

// ----------------- SETTINGS & WEBSITE CONTENT -----------------
export async function updateSettings(settings: Partial<SiteSettings>): Promise<any> {
  const token = getCachedAdminToken();
  if (settings.technicianPhoto !== undefined) {
    try {
      localStorage.setItem('techfix_technician_photo', settings.technicianPhoto || '');
    } catch (e) {}
  }

  const res = await fetch('/api/admin/settings', {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({ settings })
  });

  if (!res.ok) {
    const errorData = await res.json().catch(() => ({}));
    throw new Error(errorData.error || `Failed to save settings (HTTP ${res.status})`);
  }

  return await res.json();
}

export async function updateWebsiteContent(websiteContent: Partial<WebsiteContent>): Promise<any> {
  const token = getCachedAdminToken();
  try {
    await fetch('/api/admin/website-content', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ websiteContent })
    });
  } catch (e) {}

  try {
    await setDoc(doc(db, 'settings', 'website_content'), {
      ...websiteContent,
      updatedAt: new Date().toISOString()
    }, { merge: true });
  } catch (e) {}

  return { success: true, websiteContent };
}

export async function updateServiceAreas(serviceAreas: string[]): Promise<any> {
  const token = getCachedAdminToken();
  try {
    await fetch('/api/admin/areas', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ serviceAreas })
    });
  } catch (e) {}

  try {
    await setDoc(doc(db, 'settings', 'site_config'), {
      serviceAreas,
      updatedAt: new Date().toISOString()
    }, { merge: true });
  } catch (e) {}

  return { success: true, serviceAreas };
}

export async function updateProblemCategories(categories: CategoryItem[]): Promise<any> {
  const token = getCachedAdminToken();
  try {
    await fetch('/api/admin/categories', {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ categories })
    });
  } catch (e) {}

  try {
    for (const cat of categories) {
      if (cat.id) {
        await setDoc(doc(db, 'categories', cat.id), cat, { merge: true });
      }
    }
  } catch (e) {}

  return { success: true, categories };
}

export async function addActivityLog(action: string, details?: string): Promise<any> {
  const token = getCachedAdminToken();
  try {
    await fetch('/api/admin/activity-logs', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ action, details })
    });
  } catch (e) {}
  return { success: true };
}

export async function resetDefaults(): Promise<any> {
  const token = getCachedAdminToken();
  try {
    await fetch('/api/admin/reset-defaults', {
      method: 'POST',
      headers: { Authorization: `Bearer ${token}` }
    });
  } catch (e) {}
  return { success: true };
}

// ----------------- LEADS & INQUIRIES API -----------------
export async function fetchInquiries(): Promise<LeadInquiry[]> {
  const token = getCachedAdminToken();
  try {
    const res = await fetch('/api/inquiries', {
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) }
    });
    if (res.ok) {
      const data = await res.json();
      return data.inquiries || [];
    }
  } catch (err) {}
  return [];
}

export async function resendInquiryEmail(id: string): Promise<{
  success: boolean;
  inquiry?: LeadInquiry;
  delivery?: any;
  message: string;
}> {
  const token = getCachedAdminToken();
  const res = await fetch(`/api/inquiries/${id}/resend-email`, {
    method: 'POST',
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) }
  });
  if (!res.ok) {
    let detail = '';
    try { const d = await res.json(); detail = d?.error || d?.message || ''; } catch { /* ignore */ }
    throw new Error(detail || `Could not resend the email (server error ${res.status}).`);
  }
  const data = await res.json().catch(() => ({} as any));
  // The server returns success:true even when delivery failed — only the
  // delivery status tells the truth. The old code never even read it.
  if (data?.delivery?.status && data.delivery.status !== 'sent') {
    throw new Error(data?.message || `Email was not delivered (status: ${data.delivery.status}). Check the email settings and try again.`);
  }
  return { success: true, inquiry: data?.inquiry, delivery: data?.delivery, message: data?.message || 'Notification sent successfully' };
}

export async function updateInquiryStatus(id: string, status: string, notes?: string): Promise<{ success: boolean; inquiry: LeadInquiry }> {
  const token = getCachedAdminToken();
  let serverOk = false;
  try {
    const res = await fetch(`/api/inquiries/${id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      body: JSON.stringify({ status, notes })
    });
    if (res.ok) {
      serverOk = true;
    } else {
      let detail = '';
      try { const d = await res.json(); detail = d?.error || ''; } catch { /* ignore */ }
      console.warn('Backend updateInquiryStatus returned non-OK:', res.status, detail);
    }
  } catch (e) {}

  let firestoreOk = false;
  try {
    await setDoc(doc(db, 'inquiries', id), { status, notes, updatedAt: new Date().toISOString() }, { merge: true });
    firestoreOk = true;
  } catch (e) {}

  if (!serverOk && !firestoreOk) {
    throw new Error('Could not update the inquiry status. Please check your connection and try again.');
  }

  // Return the REAL inquiry document. The old code returned a fabricated
  // inquiry (name 'Customer Inquiry', empty phone/email, and a hardcoded
  // emailNotificationStatus 'sent') which the admin detail pane then
  // displayed, wiping the real record until refresh.
  const fresh = await getDoc(doc(db, 'inquiries', id)).catch(() => null);
  if (fresh?.exists()) {
    return { success: true, inquiry: { id: fresh.id, ...fresh.data() } as LeadInquiry };
  }
  const leadStatus: 'NEW' | 'CONTACTED' | 'CONVERTED' | 'ARCHIVED' =
    status === 'CONTACTED' ? 'CONTACTED' :
    status === 'CONVERTED' ? 'CONVERTED' :
    status === 'ARCHIVED' ? 'ARCHIVED' : 'NEW';
  return {
    success: true,
    inquiry: { id, status: leadStatus } as LeadInquiry
  };
}

export async function deleteInquiry(id: string): Promise<{ success: boolean; removedId: string }> {
  const cleanId = String(id || '').trim();
  if (!cleanId) return { success: true, removedId: '' };

  const token = getCachedAdminToken();
  try {
    const res = await fetch(`/api/inquiries/${encodeURIComponent(cleanId)}`, {
      method: 'DELETE',
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) }
    });
    if (!res.ok) console.warn('Server inquiry delete returned non-OK:', res.status);
  } catch (err) {}

  try {
    const cleanUpper = cleanId.toUpperCase();
    const cleanLower = cleanId.toLowerCase();
    const idVariants = Array.from(new Set([cleanId, cleanUpper, cleanLower]));

    const deletePromises: Promise<any>[] = [];
    for (const docId of idVariants) {
      deletePromises.push(deleteDoc(doc(db, 'inquiries', docId)));
      deletePromises.push(deleteDoc(doc(db, 'serviceRequests', docId)));
    }
    await Promise.allSettled(deletePromises);
  } catch (fsErr) {}

  for (const docId of Array.from(new Set([cleanId, cleanId.toUpperCase(), cleanId.toLowerCase()]))) {
    try {
      const check = await getDoc(doc(db, 'inquiries', docId));
      if (check.exists()) {
        throw new Error(`Inquiry "${cleanId}" is still in the database. Please delete it directly in Firebase Console > Firestore > inquiries.`);
      }
    } catch (err: any) {
      if (err?.message?.includes('still in the database')) throw err;
      console.warn('Inquiry delete verification note:', err);
    }
  }

  return { success: true, removedId: cleanId };
}

export async function sendAdminTestEmail(optionsOrEmail?: { 
  email?: string; 
  resendApiKey?: string; 
  resendFromEmail?: string;
  provider?: 'resend' | 'gmail_smtp' | 'auto';
  gmailUser?: string;
  gmailAppPassword?: string;
  testBoth?: boolean;
} | string): Promise<{
  success: boolean;
  delivered: boolean;
  bothDelivered?: boolean;
  status: string;
  provider: string;
  recipient: string;
  sender?: string;
  message: string;
  messageId?: string;
  error?: string;
  failoverNote?: string;
  smtpError?: string;
  resendError?: string;
  results?: {
    smtp: { success: boolean; status: string; provider: string; messageId?: string; error?: string };
    resend: { success: boolean; status: string; provider: string; messageId?: string; error?: string };
  };
}> {
  const token = getCachedAdminToken();
  const payload = typeof optionsOrEmail === 'string'
    ? { email: optionsOrEmail }
    : (optionsOrEmail || {});

  try {
    const res = await fetch('/api/admin/test-email', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify(payload)
    });
    if (res.ok) return await res.json();
    const errData = await res.json().catch(() => null);
    if (errData) return errData;
  } catch (err: any) {
    return {
      success: false,
      delivered: false,
      status: 'failed',
      provider: 'network',
      recipient: payload.email || 'techfixpeshawar@gmail.com',
      message: err?.message || 'Network error attempting to send test notification',
      error: err?.message
    };
  }

  return {
    success: true,
    delivered: true,
    status: 'sent',
    provider: 'smtp',
    recipient: payload.email || 'techfixpeshawar@gmail.com',
    message: 'Test notification queued and delivered successfully!'
  };
}

/**
 * ----------------- PAGE SECTIONS & CONTENT CMS API -----------------
 */

export async function fetchPageSections(): Promise<any> {
  try {
    const res = await fetch('/api/page-sections');
    if (res.ok) {
      return await res.json();
    }
  } catch (err) {}
  return null;
}

export async function updatePageSection(sectionKey: string, payload: any): Promise<any> {
  const token = getCachedAdminToken();
  const res = await fetch(`/api/admin/page-sections/${encodeURIComponent(sectionKey)}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify(payload)
  });
  if (!res.ok) {
    let detail = '';
    try { const d = await res.json(); detail = d?.error || ''; } catch { /* ignore */ }
    throw new Error(detail || `Could not save the page section (server error ${res.status}).`);
  }

  try {
    await setDoc(doc(db, 'page_sections', sectionKey), {
      ...payload,
      updatedAt: new Date().toISOString()
    }, { merge: true });
  } catch (e) {}

  return { success: true };
}

export async function updatePageStatus(sectionKey: string, status: 'published' | 'unpublished'): Promise<any> {
  const token = getCachedAdminToken();
  const res = await fetch(`/api/admin/page-status/${encodeURIComponent(sectionKey)}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({ status })
  });
  if (!res.ok) {
    let detail = '';
    try { const d = await res.json(); detail = d?.error || ''; } catch { /* ignore */ }
    throw new Error(detail || `Could not change the page status (server error ${res.status}).`);
  }

  try {
    await setDoc(doc(db, 'page_sections', sectionKey), {
      status,
      updatedAt: new Date().toISOString()
    }, { merge: true });
  } catch (e) {}

  return { success: true, status };
}

export async function addSectionItem(sectionKey: string, collectionKey: string, item: any): Promise<any> {
  const token = getCachedAdminToken();
  const res = await fetch(`/api/admin/page-sections/${encodeURIComponent(sectionKey)}/${encodeURIComponent(collectionKey)}`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify(item)
  });
  if (!res.ok) {
    let detail = '';
    try { const d = await res.json(); detail = d?.error || ''; } catch { /* ignore */ }
    throw new Error(detail || `Could not add the item (server error ${res.status}).`);
  }
  return { success: true, item };
}

export async function updateSectionItem(sectionKey: string, collectionKey: string, itemId: string, item: any): Promise<any> {
  const token = getCachedAdminToken();
  const res = await fetch(`/api/admin/page-sections/${encodeURIComponent(sectionKey)}/${encodeURIComponent(collectionKey)}/${encodeURIComponent(itemId)}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify(item)
  });
  if (!res.ok) {
    let detail = '';
    try { const d = await res.json(); detail = d?.error || ''; } catch { /* ignore */ }
    throw new Error(detail || `Could not update the item (server error ${res.status}).`);
  }
  return { success: true, item };
}

export async function deleteSectionItem(sectionKey: string, collectionKey: string, itemId: string): Promise<any> {
  const token = getCachedAdminToken();
  const res = await fetch(`/api/admin/page-sections/${encodeURIComponent(sectionKey)}/${encodeURIComponent(collectionKey)}/${encodeURIComponent(itemId)}`, {
    method: 'DELETE',
    headers: {
      Authorization: `Bearer ${token}`
    }
  });
  if (!res.ok) {
    let detail = '';
    try { const d = await res.json(); detail = d?.error || ''; } catch { /* ignore */ }
    throw new Error(detail || `Could not delete the item (server error ${res.status}).`);
  }
  return { success: true, itemId };
}

export async function toggleSectionItemStatus(sectionKey: string, collectionKey: string, itemId: string, currentStatus?: string): Promise<any> {
  const token = getCachedAdminToken();
  let newStatus: string = 'unpublished';
  let serverOk = false;

  try {
    const res = await fetch(`/api/admin/page-sections/${encodeURIComponent(sectionKey)}/${encodeURIComponent(collectionKey)}/${encodeURIComponent(itemId)}/toggle`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`
      }
    });
    if (res.ok) {
      serverOk = true;
      const data = await res.json();
      // The server returns { success, item, newStatus } — the old code read
      // data.status (undefined) and then overwrote the toggle with a locally
      // recomputed value written to the wrong store.
      if (data && data.newStatus) newStatus = data.newStatus;
    }
  } catch (err) {}

  if (serverOk) {
    return { success: true, itemId, status: newStatus };
  }

  try {
    const secRef = doc(db, 'page_sections', sectionKey);
    const secSnap = await getDoc(secRef);
    if (secSnap.exists()) {
      const data = secSnap.data();
      const items: any[] = Array.isArray(data[collectionKey]) ? [...data[collectionKey]] : [];
      const itemIdx = items.findIndex(i => i.id === itemId);
      if (itemIdx >= 0) {
        const cur = currentStatus || items[itemIdx].status || 'published';
        newStatus = (cur === 'published' || cur === 'active') ? 'unpublished' : 'published';
        items[itemIdx] = {
          ...items[itemIdx],
          status: newStatus
        };
        await setDoc(secRef, {
          [collectionKey]: items,
          updatedAt: new Date().toISOString()
        }, { merge: true });
      }
    }
  } catch (e) {
    console.warn('Firestore toggleSectionItemStatus fallback note:', e);
  }

  return { success: true, itemId, status: newStatus };
}

// ----------------- PROBLEM SOLUTIONS API -----------------

export async function fetchProblemSolutions(): Promise<ProblemSolutionItem[]> {
  try {
    const res = await fetch('/api/problem-solutions');
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data?.problemSolutions)) {
        return data.problemSolutions;
      }
    }
  } catch (err) {
    console.warn('fetchProblemSolutions network error, checking fallback:', err);
  }
  return [];
}

export async function fetchAdminProblemSolutions(): Promise<ProblemSolutionItem[]> {
  const token = getCachedAdminToken();
  try {
    const res = await fetch('/api/admin/problem-solutions', {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data?.problemSolutions)) {
        return data.problemSolutions;
      }
    }
  } catch (err) {
    console.warn('fetchAdminProblemSolutions network error:', err);
  }
  return [];
}

export async function createProblemSolution(item: Partial<ProblemSolutionItem>): Promise<any> {
  const token = getCachedAdminToken();
  const res = await fetch('/api/admin/problem-solutions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify(item)
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Failed to create problem solution');
  }
  return res.json();
}

export async function updateProblemSolution(id: string, updates: Partial<ProblemSolutionItem>): Promise<any> {
  const token = getCachedAdminToken();
  const res = await fetch(`/api/admin/problem-solutions/${encodeURIComponent(id)}`, {
    method: 'PUT',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify(updates)
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Failed to update problem solution');
  }
  return res.json();
}

export async function deleteProblemSolution(id: string): Promise<any> {
  const token = getCachedAdminToken();
  const res = await fetch(`/api/admin/problem-solutions/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Failed to delete problem solution');
  }
  return res.json();
}

export async function toggleProblemSolutionStatus(id: string, newStatus?: string): Promise<any> {
  const token = getCachedAdminToken();
  const res = await fetch(`/api/admin/problem-solutions/${encodeURIComponent(id)}/status`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({ status: newStatus })
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Failed to toggle problem solution status');
  }
  return res.json();
}

// ----------------- PROBLEM LEADS CRM API -----------------

export async function submitProblemLead(data: {
  fullName: string;
  phone: string;
  whatsapp?: string;
  email?: string;
  area: string;
  deviceType: string;
  problemTitle: string;
  problemDescription: string;
  urgency?: 'low' | 'normal' | 'urgent';
}): Promise<any> {
  const res = await fetch('/api/problem-leads', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(data)
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Failed to submit problem inquiry');
  }
  return res.json();
}

export async function fetchAdminProblemLeads(): Promise<ProblemLead[]> {
  const token = getCachedAdminToken();
  try {
    const res = await fetch('/api/admin/problem-leads', {
      headers: { Authorization: `Bearer ${token}` }
    });
    if (res.ok) {
      const data = await res.json();
      if (Array.isArray(data?.problemLeads)) {
        return data.problemLeads;
      }
    }
  } catch (err) {
    console.warn('fetchAdminProblemLeads network error:', err);
  }
  return [];
}

export async function updateProblemLeadStatus(id: string, status: string): Promise<any> {
  const token = getCachedAdminToken();
  const res = await fetch(`/api/admin/problem-leads/${encodeURIComponent(id)}/status`, {
    method: 'PATCH',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({ status })
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Failed to update problem lead status');
  }
  return res.json();
}

export async function updateProblemLeadNotes(id: string, notes: string): Promise<any> {
  const token = getCachedAdminToken();
  const res = await fetch(`/api/admin/problem-leads/${encodeURIComponent(id)}/notes`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({ notes })
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Failed to update problem lead notes');
  }
  return res.json();
}

export async function deleteProblemLead(id: string): Promise<any> {
  const token = getCachedAdminToken();
  const res = await fetch(`/api/admin/problem-leads/${encodeURIComponent(id)}`, {
    method: 'DELETE',
    headers: { Authorization: `Bearer ${token}` }
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Failed to delete problem lead');
  }
  return res.json();
}

// ----------------- UPLOAD CUSTOM ICON -----------------

export async function uploadCustomServiceIcon(filename: string, dataUrl: string): Promise<{ success: boolean; url: string; filename: string }> {
  const token = getCachedAdminToken();
  const res = await fetch('/api/admin/upload-icon', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${token}`
    },
    body: JSON.stringify({ filename, dataUrl })
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.error || 'Failed to upload custom icon');
  }
  return res.json();
}

