/**
 * Canonical Customer Email Normalization Utility
 * 
 * Normalizes customer emails across all legacy and current field variants:
 * - email
 * - customerEmail
 * - emailAddress
 * - customer_email
 * - clientEmail
 * - contactEmail
 * - userEmail
 * 
 * Enforces valid format, excludes placeholder/dummy strings, and
 * prevents accidental fallback to administrator emails as customer email.
 */

export const KNOWN_ADMIN_EMAILS = [
  'techfixpeshawar@gmail.com'
];

const EMAIL_DOMAIN_TYPOS: Record<string, string> = {
  'gamil.com': 'gmail.com',
  'gmil.com': 'gmail.com',
  'gmai.com': 'gmail.com',
  'gmial.com': 'gmail.com',
  'gmali.com': 'gmail.com',
  'gnail.com': 'gmail.com',
  'gmaill.com': 'gmail.com',
  'gmal.com': 'gmail.com',
  'gmaul.com': 'gmail.com',
  'gmail.co': 'gmail.com',
  'yaho.com': 'yahoo.com',
  'yahooo.com': 'yahoo.com',
  'yhoo.com': 'yahoo.com',
  'yahho.com': 'yahoo.com',
  'hotmal.com': 'hotmail.com',
  'hotmai.com': 'hotmail.com',
  'hotmial.com': 'hotmail.com',
  'hotmil.com': 'hotmail.com',
  'outlok.com': 'outlook.com',
  'outllok.com': 'outlook.com',
  'outloo.com': 'outlook.com'
};

/**
 * Detects common domain typos (e.g. @gamil.com -> @gmail.com) before dispatching email.
 */
export function detectEmailDomainTypo(email: unknown): {
  hasTypo: boolean;
  domain?: string;
  suggestedDomain?: string;
  suggestedEmail?: string;
} {
  if (typeof email !== 'string') return { hasTypo: false };
  const trimmed = email.trim();
  const atIdx = trimmed.lastIndexOf('@');
  if (atIdx <= 0) return { hasTypo: false };

  const localPart = trimmed.slice(0, atIdx);
  const domain = trimmed.slice(atIdx + 1).toLowerCase();
  const suggestedDomain = EMAIL_DOMAIN_TYPOS[domain];
  if (suggestedDomain) {
    return {
      hasTypo: true,
      domain,
      suggestedDomain,
      suggestedEmail: `${localPart}@${suggestedDomain}`
    };
  }
  return { hasTypo: false };
}

/**
 * Validates whether a string is a structurally sound email address
 */
export function isValidEmailFormat(email: unknown): boolean {
  if (typeof email !== 'string') return false;
  const trimmed = email.trim();
  if (trimmed.length < 5 || trimmed.length > 254) return false;
  const regex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
  if (!regex.test(trimmed)) return false;
  
  const lower = trimmed.toLowerCase();
  const invalidPlaceholders = [
    'not provided',
    'no email',
    'none',
    'null',
    'undefined',
    'n/a',
    'na@',
    '@test.',
    '@example.'
  ];
  if (invalidPlaceholders.some(p => lower.includes(p))) return false;

  return true;
}

/**
 * Extracts and normalizes customer email from any supported record or payload.
 * Returns a trimmed valid email string, or an empty string '' if not provided.
 * Never invents an address or falls back to admin email as a default.
 */
export function extractCustomerEmail(record: any): string {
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

  for (const candidate of candidates) {
    if (typeof candidate === 'string') {
      const trimmed = candidate.trim();
      if (isValidEmailFormat(trimmed)) {
        return trimmed;
      }
    }
  }

  return '';
}

/**
 * Resolves customer email across linked entities (request, serviceRequest, inquiry, customer profile)
 */
export function resolveCustomerEmail(
  primaryRecord: any,
  linkedSources?: {
    serviceRequest?: any;
    inquiry?: any;
    customer?: any;
    booking?: any;
  }
): { email: string; source: string } {
  // 1. Check primary record first
  const primaryEmail = extractCustomerEmail(primaryRecord);
  if (primaryEmail) {
    return { email: primaryEmail, source: 'primary' };
  }

  if (linkedSources) {
    // 2. Check linked serviceRequest or booking doc
    if (linkedSources.serviceRequest) {
      const srvEmail = extractCustomerEmail(linkedSources.serviceRequest);
      if (srvEmail) return { email: srvEmail, source: 'serviceRequests' };
    }
    if (linkedSources.booking) {
      const bookEmail = extractCustomerEmail(linkedSources.booking);
      if (bookEmail) return { email: bookEmail, source: 'bookings' };
    }

    // 3. Check linked inquiry
    if (linkedSources.inquiry) {
      const inqEmail = extractCustomerEmail(linkedSources.inquiry);
      if (inqEmail) return { email: inqEmail, source: 'inquiries' };
    }

    // 4. Check linked customer profile
    if (linkedSources.customer) {
      const custEmail = extractCustomerEmail(linkedSources.customer);
      if (custEmail) return { email: custEmail, source: 'customers' };
    }
  }

  return { email: '', source: 'none' };
}
