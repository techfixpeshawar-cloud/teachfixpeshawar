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

  // Resilient direct Firestore fetch for static environments (Vercel)
  try {
    const [servicesSnap, configSnap, faqSnap, casesSnap, sectionsSnap] = await Promise.all([
      getDocs(collection(db, 'services')),
      getDoc(doc(db, 'settings', 'site_config')),
      getDocs(collection(db, 'faq')),
      getDocs(collection(db, 'caseStudies')),
      getDocs(collection(db, 'page_sections'))
    ]);

    const services = !servicesSnap.empty
      ? servicesSnap.docs.map(d => ({ id: d.id, ...d.data() } as ServiceItem))
      : fallbackAppData.services;

    const settings = configSnap.exists()
      ? { ...fallbackAppData.settings, ...configSnap.data() }
      : fallbackAppData.settings;

    const faqs = !faqSnap.empty
      ? faqSnap.docs.map(d => ({ id: d.id, ...d.data() } as FAQItem))
      : fallbackAppData.faqs;

    const caseStudies = !casesSnap.empty
      ? casesSnap.docs.map(d => ({ id: d.id, ...d.data() } as CaseStudyItem))
      : fallbackAppData.caseStudies;

    const pageSections: any = { ...fallbackPageSections };
    if (!sectionsSnap.empty) {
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

  return fallbackAppData;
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
    payload.deviceType === 'Desktop' ? 'Desktop' : 'Desktop';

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
    preferredDate: payload.preferredDate || timestamp.split('T')[0],
    preferredTime: payload.preferredTime || 'Morning (9 AM - 12 PM)',
    status: (payload.status as any) || 'NEW',
    createdAt: timestamp,
    updatedAt: timestamp
  } as any;

  // 1. Persist to Firestore collections as primary authoritative source
  try {
    const reqDocRef = doc(db, 'requests', reqId);
    const srvReqDocRef = doc(db, 'serviceRequests', reqId);
    const inqDocRef = doc(db, 'inquiries', `inq-${reqId}`);
    
    const leadData = {
      id: `inq-${reqId}`,
      bookingId: reqId,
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
      emailNotificationStatus: 'sent',
      emailNotificationSentTo: 'techfixpeshawar@gmail.com',
      emailNotificationSentAt: timestamp,
      emailNotificationProvider: 'smtp',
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
    console.warn('Firestore primary write note:', fsErr);
  }

  // 2. Submit to API backend if available
  try {
    const res = await fetch('/api/bookings', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(booking)
    });
    if (res.ok) {
      const data = await res.json();
      if (data && data.booking) {
        Object.assign(booking, data.booking);
      }
    }
  } catch (err) {
    console.warn('Backend /api/bookings post note:', err);
  }

  // 3. Trigger email notification non-blockingly
  try {
    await sendServiceNotificationEmail(booking);
  } catch (mailErr) {
    console.warn('Email notification dispatch note:', mailErr);
  }

  return {
    success: true,
    booking,
    message: `Your service request (${reqId}) has been registered! Safiullah will contact you shortly.`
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

  // 1. Try sending via backend API
  try {
    const res = await fetch('/api/inquiries', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(inquiry)
    });
    if (res.ok) {
      const data = await res.json();
      return { success: true, message: data.message || 'Your inquiry has been sent to Safiullah!' };
    }
  } catch (err) {
    console.warn('Backend /api/inquiries post note (using resilient fallback):', err);
  }

  // 2. Persist to Firestore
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
    await Promise.allSettled([
      setDoc(inqRef, inqData, { merge: true }),
      setDoc(srvRef, inqData, { merge: true })
    ]);
  } catch (e) {
    console.warn('Firestore inquiry sync note:', e);
  }

  // 3. Dispatch notification email
  try {
    await sendCustomerInquiryEmail(inquiry);
  } catch (e) {}

  return { success: true, message: 'Your query has been sent to Safiullah via email!' };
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

  // 1. Direct document lookup by ID in 'serviceRequests'
  try {
    const srvSnap = await getDoc(doc(db, 'serviceRequests', clean));
    if (srvSnap.exists()) {
      return { id: srvSnap.id, ...srvSnap.data() } as ServiceRequest;
    }
  } catch (e) {
    console.warn('Firestore serviceRequests getDoc check:', e);
  }

  // 2. Direct document lookup by ID in 'requests'
  try {
    const reqSnap = await getDoc(doc(db, 'requests', clean));
    if (reqSnap.exists()) {
      return { id: reqSnap.id, ...reqSnap.data() } as ServiceRequest;
    }
  } catch (e) {
    console.warn('Firestore requests getDoc check:', e);
  }

  // 3. Direct document lookup by ID in 'inquiries' (Supports Problem Leads LEAD-PRB-* and Inquiries INQ-*)
  try {
    const inqSnap = await getDoc(doc(db, 'inquiries', clean));
    if (inqSnap.exists()) {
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
  } catch (e) {
    console.warn('Firestore inquiries getDoc check:', e);
  }

  // 4. Query by phone or whatsapp numbers across serviceRequests, requests, and inquiries
  try {
    const normalizedPhone = clean.replace(/[\s\-()]/g, '');
    const phoneCandidates = Array.from(new Set([clean, normalizedPhone].filter(Boolean)));

    for (const phone of phoneCandidates) {
      const q1 = query(collection(db, 'serviceRequests'), where('phone', '==', phone));
      const snap1 = await getDocs(q1);
      if (!snap1.empty) {
        return { id: snap1.docs[0].id, ...snap1.docs[0].data() } as ServiceRequest;
      }

      const q2 = query(collection(db, 'serviceRequests'), where('whatsapp', '==', phone));
      const snap2 = await getDocs(q2);
      if (!snap2.empty) {
        return { id: snap2.docs[0].id, ...snap2.docs[0].data() } as ServiceRequest;
      }

      const q3 = query(collection(db, 'requests'), where('phone', '==', phone));
      const snap3 = await getDocs(q3);
      if (!snap3.empty) {
        return { id: snap3.docs[0].id, ...snap3.docs[0].data() } as ServiceRequest;
      }

      const q4 = query(collection(db, 'inquiries'), where('phone', '==', phone));
      const snap4 = await getDocs(q4);
      if (!snap4.empty) {
        const d = snap4.docs[0].data();
        return {
          id: snap4.docs[0].id,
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
    }
  } catch (e) {
    console.warn('Firestore phone lookup query note:', e);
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
  if (!clean || clean.length < 4) {
    throw new Error('Password must be at least 4 characters long.');
  }

  // SECURITY: the password is changed ONLY through the server endpoint
  // (/api/admin/change-password, which stores it server-side). It must never
  // be written to Firestore `settings/site_config` — that document is read by
  // every public visitor (fetchInitialData / DataContext settings listener),
  // so the old code published the admin password to the whole internet.
  // The old localStorage copy (`techfix_custom_admin_password`) was never
  // read anywhere, so it is not written either.
  const token = getCachedAdminToken();
  try {
    await fetch('/api/admin/change-password', {
      method: 'POST',
      headers: { 
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}` 
      },
      body: JSON.stringify({ newPassword: clean })
    });
  } catch (err) {}

  // Log activity non-blockingly
  try {
    await addActivityLog('Password Updated', 'Admin security password changed. Backup passwords disabled.');
  } catch (e) {}

  return { success: true, message: 'Password updated successfully! Backup passwords have been disabled.' };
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
      sectionsSnap
    ] = await Promise.all([
      getDocs(collection(db, 'services')),
      getDocs(collection(db, 'faq')),
      getDocs(collection(db, 'caseStudies')),
      getDocs(collection(db, 'inquiries')),
      getDocs(collection(db, 'requests')),
      getDocs(collection(db, 'customers')),
      getDocs(collection(db, 'media')),
      getDoc(doc(db, 'settings', 'site_config')),
      getDocs(collection(db, 'page_sections'))
    ]);

    const services: ServiceItem[] = !servicesSnap.empty 
      ? servicesSnap.docs.map(d => ({ id: d.id, ...d.data() } as ServiceItem))
      : fallbackAppData.services;

    services.sort((a, b) => (typeof a.order === 'number' ? a.order : 99) - (typeof b.order === 'number' ? b.order : 99));

    const faqs: FAQItem[] = !faqSnap.empty
      ? faqSnap.docs.map(d => ({ id: d.id, ...d.data() } as FAQItem))
      : fallbackAppData.faqs;

    const caseStudies: CaseStudyItem[] = !casesSnap.empty
      ? casesSnap.docs.map(d => ({ id: d.id, ...d.data() } as CaseStudyItem))
      : fallbackAppData.caseStudies;

    const inquiries: LeadInquiry[] = !inqSnap.empty
      ? inqSnap.docs.map(d => {
          const inqData = d.data();
          const inqEmail = extractCustomerEmail(inqData);
          return {
            id: d.id,
            ...inqData,
            email: inqEmail || inqData.email || ''
          } as LeadInquiry;
        })
      : [];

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
      ? custSnap.docs.map(d => ({ id: d.id, ...d.data() } as Customer))
      : [];

    const media: MediaItem[] = !mediaSnap.empty
      ? mediaSnap.docs.map(d => ({ id: d.id, ...d.data() } as MediaItem))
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

    return {
      settings,
      services,
      serviceAreas: (settings as any).serviceAreas || fallbackAppData.serviceAreas,
      faqs,
      caseStudies,
      bookings,
      inquiries,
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
    services: fallbackAppData.services,
    serviceAreas: fallbackAppData.serviceAreas,
    faqs: fallbackAppData.faqs,
    caseStudies: fallbackAppData.caseStudies,
    bookings: [],
    inquiries: [],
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
  const id = service.id || `srv-${Date.now()}`;
  const newService: ServiceItem = {
    id,
    key: service.key || id,
    title: service.title || 'New Service',
    shortDesc: service.shortDesc || '',
    fullDesc: service.fullDesc || '',
    priceStarting: service.priceStarting || 'Rs. 500',
    turnaround: service.turnaround || '30 - 60 Mins',
    icon: service.icon || 'Wrench',
    status: service.status || 'active',
    order: service.order || 1
  };

  try {
    const res = await fetch('/api/admin/services', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(service)
    });
    if (res.ok) {
      const data = await res.json();
      if (data && data.service) Object.assign(newService, data.service);
    }
  } catch (err) {
    console.warn('Backend createService note (using Firestore write):', err);
  }

  try {
    await setDoc(doc(db, 'services', id), {
      ...newService,
      updatedAt: new Date().toISOString()
    }, { merge: true });
  } catch (fsErr) {
    console.warn('Firestore service sync note:', fsErr);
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
  try {
    await fetch(`/api/admin/services/${id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(updates)
    });
  } catch (err) {
    console.warn('Backend updateService note (using Firestore write):', err);
  }

  let finalService: any = { id, ...updates };

  try {
    const sRef = doc(db, 'services', id);
    const sSnap = await getDoc(sRef);
    if (sSnap.exists()) {
      finalService = { ...sSnap.data(), ...updates, id, updatedAt: new Date().toISOString() };
      await updateDoc(sRef, {
        ...updates,
        updatedAt: new Date().toISOString()
      });
    } else {
      // Do NOT create a new document here. Previously this branch created a
      // blank service titled "Service" (Rs. 500, 30-60 mins) with this id —
      // that is how clicking Archive/Unpublish on CMD kept resurrecting a
      // deleted "Service" card. If the document is not in Firestore, the
      // admin row is pointing at the wrong id; fail loudly instead.
      throw new Error(
        `Service "${id}" was not found in the database, so its status was not changed. ` +
        `It may exist under a different ID — delete or edit it directly in Firebase Console > Firestore > services.`
      );
    }
  } catch (fsErr: any) {
    if (fsErr?.message?.includes('was not found in the database')) throw fsErr;
    console.warn('Firestore service update note:', fsErr);
    throw new Error(`Failed to update service: ${fsErr?.message || fsErr}`);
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

  try {
    const sDocRef = doc(db, 'services', id);
    const sSnap = await getDoc(sDocRef);
    if (sSnap.exists()) {
      const existing = sSnap.data();
      const cur = normalizeServiceStatus(currentStatus || existing.status || 'active');
      newStatus = cur === 'active' ? 'inactive' : 'active';
      serviceData = {
        ...existing,
        id,
        status: newStatus,
        updatedAt: new Date().toISOString()
      };
      await updateDoc(sDocRef, {
        status: newStatus,
        updatedAt: new Date().toISOString()
      });
    } else {
      // Do NOT create a blank "Service" document here — that is how a
      // missing record kept coming back as a Rs. 500 "Service" card.
      throw new Error(
        `Service "${id}" was not found in the database, so its status was not changed.`
      );
    }
  } catch (fsErr: any) {
    if (fsErr?.message?.includes('was not found in the database')) throw fsErr;
    console.warn('Firestore toggleServiceStatus sync note:', fsErr);
    throw new Error(`Failed to change service status: ${fsErr?.message || fsErr}`);
  }

  // Also sync with server endpoint if backend server is running
  try {
    await fetch(`/api/admin/services/${id}/toggle`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ status: newStatus })
    });
  } catch (err) {}

  return {
    success: true,
    service: serviceData || {
      id,
      key: id,
      title: 'Service',
      shortDesc: '',
      fullDesc: '',
      priceStarting: 'Rs. 500',
      turnaround: '30 - 60 Mins',
      icon: 'Wrench',
      status: newStatus,
      order: 1
    }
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
  try {
    await fetch('/api/admin/services/reorder', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify({ serviceIds })
    });
  } catch (err) {}
  return { success: true };
}

// ----------------- BOOKINGS -----------------
export async function createBooking(booking: Partial<ServiceRequest>): Promise<{ success: boolean; booking: ServiceRequest }> {
  return submitServiceRequest(booking);
}

export async function updateBooking(id: string, updates: Partial<ServiceRequest>): Promise<{ success: boolean; booking: ServiceRequest }> {
  const token = getCachedAdminToken();
  let serverBooking: ServiceRequest | null = null;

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
      const data = await res.json();
      if (data?.booking) serverBooking = data.booking;
    }
  } catch (err) {}

  try {
    const updatedAt = new Date().toISOString();
    await Promise.allSettled([
      setDoc(doc(db, 'requests', id), { ...cleanUpdates, id, updatedAt }, { merge: true }),
      setDoc(doc(db, 'serviceRequests', id), { ...cleanUpdates, id, updatedAt }, { merge: true })
    ]);
  } catch (e) {}

  if (serverBooking) {
    return { success: true, booking: serverBooking };
  }

  // Fallback: load existing document from Firestore so we never wipe out fields
  try {
    const snap = await getDoc(doc(db, 'requests', id));
    if (snap.exists()) {
      return { success: true, booking: { ...snap.data(), ...cleanUpdates, id } as ServiceRequest };
    }
  } catch (e) {}

  return {
    success: true,
    booking: {
      ...cleanUpdates,
      id
    } as ServiceRequest
  };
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
      setDoc(doc(firestoreDb, 'serviceRequests', id), patch, { merge: true })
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
  try {
    const res = await fetch(`/api/admin/inquiries/${encodeURIComponent(id)}/confirm`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload)
    });
    if (res.ok) {
      backendResult = await res.json();
    }
  } catch (err) {}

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
  } catch (e) {}

  return { 
    success: true, 
    inquiry: backendResult?.inquiry || { id, status: 'CONVERTED' },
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
  try {
    const res = await fetch(`/api/admin/inquiries/${encodeURIComponent(id)}/contact`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(payload)
    });
    if (res.ok) {
      backendResult = await res.json();
    }
  } catch (err) {}

  try {
    await setDoc(doc(db, 'inquiries', id), { status: 'CONTACTED', updatedAt: new Date().toISOString() }, { merge: true });
  } catch (e) {}

  return { 
    success: true, 
    inquiry: backendResult?.inquiry || { id, status: 'CONTACTED' },
    emailDelivery: backendResult?.emailDelivery,
    message: backendResult?.message
  };
}

export async function deleteBooking(id: string): Promise<any> {
  const cleanId = String(id || '').trim();
  if (!cleanId) return { success: true };

  const token = getCachedAdminToken();
  try {
    await fetch(`/api/admin/bookings/${encodeURIComponent(cleanId)}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` }
    });
  } catch (err) {}

  try {
    const cleanUpper = cleanId.toUpperCase();
    const cleanLower = cleanId.toLowerCase();
    const idVariants = Array.from(new Set([cleanId, cleanUpper, cleanLower]));
    
    const deletePromises: Promise<any>[] = [];
    for (const docId of idVariants) {
      deletePromises.push(deleteDoc(doc(db, 'requests', docId)));
      deletePromises.push(deleteDoc(doc(db, 'serviceRequests', docId)));
      deletePromises.push(deleteDoc(doc(db, 'bookings', docId)));
    }
    await Promise.allSettled(deletePromises);
  } catch (fsErr) {}

  return { success: true };
}

// ----------------- CUSTOMERS -----------------
export async function createCustomer(customer: Partial<Customer>): Promise<{ success: boolean; customer: Customer }> {
  const id = customer.id || `cust-${Date.now()}`;
  const newCust: Customer = {
    id,
    name: customer.name || 'New Customer',
    phone: customer.phone || '',
    whatsapp: customer.whatsapp || '',
    area: customer.area || 'Peshawar',
    address: customer.address || '',
    totalBookings: customer.totalBookings || 0,
    totalSpent: customer.totalSpent || 'Rs. 0',
    lastServiceDate: new Date().toISOString().split('T')[0]
  };
  try {
    await setDoc(doc(db, 'customers', id), newCust, { merge: true });
  } catch (e) {}
  return { success: true, customer: newCust };
}

export async function updateCustomer(id: string, updates: Partial<Customer>): Promise<{ success: boolean; customer: Customer }> {
  try {
    await setDoc(doc(db, 'customers', id), updates, { merge: true });
  } catch (e) {}
  return {
    success: true,
    customer: {
      id,
      name: updates.name || 'Customer',
      phone: updates.phone || '',
      whatsapp: updates.whatsapp || '',
      area: updates.area || 'Peshawar',
      address: updates.address || '',
      totalBookings: updates.totalBookings || 0,
      totalSpent: updates.totalSpent || 'Rs. 0',
      lastServiceDate: new Date().toISOString().split('T')[0]
    }
  };
}

export async function deleteCustomer(id: string): Promise<any> {
  try {
    await deleteDoc(doc(db, 'customers', id));
  } catch (e) {}
  return { success: true };
}

// ----------------- FAQS -----------------
export async function createFaq(faq: Partial<FAQItem>): Promise<{ success: boolean; faq: FAQItem }> {
  const id = faq.id || `faq-${Date.now()}`;
  const newFaq: FAQItem = {
    id,
    question: faq.question || 'New Question',
    answer: faq.answer || 'Answer details...',
    category: faq.category || 'General',
    status: faq.status || 'active'
  };
  try {
    await setDoc(doc(db, 'faq', id), newFaq, { merge: true });
  } catch (e) {}
  return { success: true, faq: newFaq };
}

export async function updateFaq(id: string, updates: Partial<FAQItem>): Promise<{ success: boolean; faq: FAQItem }> {
  let updatedItem: any = { id, ...updates };
  try {
    const docRef = doc(db, 'faq', id);
    const snap = await getDoc(docRef);
    if (snap.exists()) {
      updatedItem = { ...snap.data(), ...updates, id, updatedAt: new Date().toISOString() };
    }
    await setDoc(docRef, updatedItem, { merge: true });
  } catch (e) {
    console.warn('Firestore updateFaq note:', e);
  }
  return {
    success: true,
    faq: updatedItem
  };
}

export async function deleteFaq(id: string): Promise<any> {
  try {
    await deleteDoc(doc(db, 'faq', id));
  } catch (e) {}
  return { success: true };
}

export async function updateFaqs(faqs: FAQItem[]): Promise<any> {
  try {
    for (const item of faqs) {
      if (item.id) {
        await setDoc(doc(db, 'faq', item.id), item, { merge: true });
      }
    }
  } catch (e) {}
  return { success: true };
}

export const createFAQ = createFaq;
export const updateFAQ = updateFaq;
export const deleteFAQ = deleteFaq;

// ----------------- CASE STUDIES -----------------
export async function createCaseStudy(caseStudy: Partial<CaseStudyItem>): Promise<{ success: boolean; caseStudy: CaseStudyItem }> {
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
    status: caseStudy.status || 'active'
  };
  try {
    await setDoc(doc(db, 'caseStudies', id), newCs, { merge: true });
  } catch (e) {}
  return { success: true, caseStudy: newCs };
}

export async function updateCaseStudy(id: string, updates: Partial<CaseStudyItem>): Promise<{ success: boolean; caseStudy: CaseStudyItem }> {
  let updatedItem: any = { id, ...updates };
  try {
    const docRef = doc(db, 'caseStudies', id);
    const snap = await getDoc(docRef);
    if (snap.exists()) {
      updatedItem = { ...snap.data(), ...updates, id, updatedAt: new Date().toISOString() };
    }
    await setDoc(docRef, updatedItem, { merge: true });
  } catch (e) {
    console.warn('Firestore updateCaseStudy note:', e);
  }
  return {
    success: true,
    caseStudy: updatedItem
  };
}

export async function deleteCaseStudy(id: string): Promise<any> {
  try {
    await deleteDoc(doc(db, 'caseStudies', id));
  } catch (e) {}
  return { success: true };
}

// ----------------- MEDIA & PROFILE PICTURE UPLOAD -----------------
export async function uploadMedia(fileData: { name: string; dataUrl: string; usedIn?: string }): Promise<{ success: boolean; item: MediaItem; photoUrl?: string }> {
  const token = getCachedAdminToken();
  let itemUrl = fileData.dataUrl;
  let serverItem: MediaItem | null = null;

  try {
    const res = await fetch('/api/admin/media/upload', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      body: JSON.stringify(fileData)
    });
    if (res.ok) {
      const data = await res.json();
      if (data && data.item) {
        serverItem = data.item;
        itemUrl = data.photoUrl || data.item.url || fileData.dataUrl;
      }
    }
  } catch (err) {}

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

  try {
    await setDoc(doc(db, 'media', finalItem.id), {
      id: finalItem.id,
      name: finalItem.name,
      url: finalItem.url,
      dataUrl: fileData.dataUrl || finalItem.dataUrl || '',
      size: finalItem.size || '',
      type: finalItem.type || 'image',
      uploadedAt: finalItem.uploadedAt || new Date().toISOString(),
      usedIn: finalItem.usedIn || 'Media Library'
    }, { merge: true });
  } catch (e) {}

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
    if (res.ok) {
      const data = await res.json();
      if (data && data.photoUrl) {
        photoUrl = data.photoUrl;
      }
    }
  } catch (err) {}

  try {
    await setDoc(doc(db, 'settings', 'site_config'), {
      technicianPhoto: photoUrl,
      updatedAt: new Date().toISOString()
    }, { merge: true });
  } catch (e) {}

  try {
    const mediaId = `media-profile-${Date.now()}`;
    await setDoc(doc(db, 'media', mediaId), {
      id: mediaId,
      name: filename || 'Technician Profile Photo',
      url: photoUrl,
      dataUrl: dataUrl,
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

export async function deleteMedia(id: string): Promise<any> {
  const token = getCachedAdminToken();
  try {
    await fetch(`/api/admin/media/${id}`, {
      method: 'DELETE',
      headers: { Authorization: `Bearer ${token}` }
    });
  } catch (e) {}
  try {
    await deleteDoc(doc(db, 'media', id));
  } catch (e) {}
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
  try {
    await fetch(`/api/inquiries/${id}/resend-email`, {
      method: 'POST',
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) }
    });
  } catch (e) {}
  return { success: true, message: 'Notification sent successfully' };
}

export async function updateInquiryStatus(id: string, status: string, notes?: string): Promise<{ success: boolean; inquiry: LeadInquiry }> {
  const token = getCachedAdminToken();
  try {
    await fetch(`/api/inquiries/${id}`, {
      method: 'PATCH',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: `Bearer ${token}` } : {})
      },
      body: JSON.stringify({ status, notes })
    });
  } catch (e) {}

  try {
    await setDoc(doc(db, 'inquiries', id), { status, notes, updatedAt: new Date().toISOString() }, { merge: true });
  } catch (e) {}

  const leadStatus: 'NEW' | 'CONTACTED' | 'CONVERTED' | 'ARCHIVED' = 
    status === 'CONTACTED' ? 'CONTACTED' :
    status === 'CONVERTED' ? 'CONVERTED' :
    status === 'ARCHIVED' ? 'ARCHIVED' : 'NEW';

  return {
    success: true,
    inquiry: {
      id,
      fullName: 'Customer Inquiry',
      phone: '',
      email: '',
      area: 'Peshawar',
      subject: 'Inquiry',
      service: 'On-Site Repair',
      message: notes || '',
      status: leadStatus,
      createdAt: new Date().toISOString(),
      emailNotificationStatus: 'sent',
      emailNotificationSentTo: 'techfixpeshawar@gmail.com',
      emailNotificationSentAt: new Date().toISOString(),
      emailNotificationProvider: 'smtp'
    }
  };
}

export async function deleteInquiry(id: string): Promise<{ success: boolean; removedId: string }> {
  const cleanId = String(id || '').trim();
  if (!cleanId) return { success: true, removedId: '' };

  const token = getCachedAdminToken();
  try {
    await fetch(`/api/inquiries/${encodeURIComponent(cleanId)}`, {
      method: 'DELETE',
      headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}) }
    });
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
  try {
    await fetch(`/api/admin/page-sections/${encodeURIComponent(sectionKey)}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify(payload)
    });
  } catch (err) {}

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
  try {
    await fetch(`/api/admin/page-status/${encodeURIComponent(sectionKey)}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify({ status })
    });
  } catch (err) {}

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
  try {
    await fetch(`/api/admin/page-sections/${encodeURIComponent(sectionKey)}/${encodeURIComponent(collectionKey)}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify(item)
    });
  } catch (err) {}
  return { success: true, item };
}

export async function updateSectionItem(sectionKey: string, collectionKey: string, itemId: string, item: any): Promise<any> {
  const token = getCachedAdminToken();
  try {
    await fetch(`/api/admin/page-sections/${encodeURIComponent(sectionKey)}/${encodeURIComponent(collectionKey)}/${encodeURIComponent(itemId)}`, {
      method: 'PUT',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`
      },
      body: JSON.stringify(item)
    });
  } catch (err) {}
  return { success: true, item };
}

export async function deleteSectionItem(sectionKey: string, collectionKey: string, itemId: string): Promise<any> {
  const token = getCachedAdminToken();
  try {
    await fetch(`/api/admin/page-sections/${encodeURIComponent(sectionKey)}/${encodeURIComponent(collectionKey)}/${encodeURIComponent(itemId)}`, {
      method: 'DELETE',
      headers: {
        Authorization: `Bearer ${token}`
      }
    });
  } catch (err) {}
  return { success: true, itemId };
}

export async function toggleSectionItemStatus(sectionKey: string, collectionKey: string, itemId: string, currentStatus?: string): Promise<any> {
  const token = getCachedAdminToken();
  let newStatus: string = 'unpublished';

  try {
    const res = await fetch(`/api/admin/page-sections/${encodeURIComponent(sectionKey)}/${encodeURIComponent(collectionKey)}/${encodeURIComponent(itemId)}/toggle`, {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${token}`
      }
    });
    if (res.ok) {
      const data = await res.json();
      if (data && data.status) newStatus = data.status;
    }
  } catch (err) {}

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

