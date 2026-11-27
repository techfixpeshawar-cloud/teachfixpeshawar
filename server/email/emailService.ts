import nodemailer from 'nodemailer';
import { getAdminFirestore } from '../firebaseAdmin';

export interface EmailSettings {
  provider: 'auto' | 'resend' | 'gmail_smtp' | 'smtp';
  senderEmail: string;
  adminEmail: string;
  resendApiKey?: string;
  smtpHost?: string;
  smtpPort?: number;
  smtpUser?: string;
  smtpPassword?: string;
  resendApiKeyCleared?: boolean;
  smtpPasswordCleared?: boolean;
  updatedAt?: string;
}

export interface SafeEmailSettings {
  provider: 'auto' | 'resend' | 'gmail_smtp' | 'smtp';
  senderEmail: string;
  adminEmail: string;
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
  resendApiKeyConfigured: boolean;
  smtpPasswordConfigured: boolean;
  gmailAppPasswordConfigured: boolean;
}

export interface SendEmailOptions {
  to?: string;
  from?: string;
  subject: string;
  html?: string;
  text?: string;
  replyTo?: string;
  preferredProvider?: 'auto' | 'resend' | 'gmail_smtp' | 'smtp';
  customResendKey?: string;
  customGmailUser?: string;
  customGmailPass?: string;
  disableFailover?: boolean;
  inMemorySettings?: Record<string, any> | null;
}

export interface SendEmailResult {
  success: boolean;
  status: 'sent' | 'failed' | 'credentials_pending';
  provider: 'resend' | 'smtp' | 'logged';
  messageId?: string;
  error?: string;
  failoverNote?: string;
  smtpError?: string;
  resendError?: string;
  sentTo: string;
  sentAt: string;
}

export interface DualTestResult {
  smtp: SendEmailResult;
  resend: SendEmailResult;
}

const SETTINGS_EMAIL_DOC = 'email';
const SETTINGS_ADMIN_DOC = 'admin';

function nonEmpty(val: unknown): string {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : '';
}

function cleanPassword(val: unknown): string {
  if (typeof val !== 'string') return '';
  return val.replace(/['"]/g, '').replace(/\s+/g, '').trim();
}

/**
 * Clean & sanitize subject line to avoid heuristic spam triggers
 */
export function sanitizeEmailSubject(rawSubject: string): string {
  if (!rawSubject) return 'TechFix Peshawar On-Site Service Notification';
  return rawSubject
    .replace(/\[VERIFIED TEST\]/gi, 'TechFix Verification Test:')
    .replace(/\[TEST\]/gi, 'TechFix Test:')
    .replace(/\[URGENT\]/gi, 'Priority Notice:')
    .replace(/\[CONFIRMED\]/gi, 'Appointment Confirmed:')
    .replace(/\[LEAD INQUIRY\]/gi, 'Customer Inquiry:')
    .replace(/\[RESENT INQUIRY\]/gi, 'Inquiry Update:')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

/**
 * Standard CAN-SPAM deliverability footer
 */
export function generateEmailFooterHtml(recipientEmail?: string): string {
  return `
  <!-- Deliverability & Authenticity Footer -->
  <div style="background-color:#090d16; padding:20px 24px; text-align:center; border-top:1px solid #1e293b; font-size:11px; color:#64748b; line-height:1.6;">
    <p style="margin:0 0 6px 0; font-weight:700; color:#cbd5e1; letter-spacing:0.3px;">
      TechFix On-Site Computer Support & Hardware Diagnostics
    </p>
    <p style="margin:0 0 6px 0; color:#94a3b8;">
      University Town, Saddar & Hayatabad, Peshawar, Khyber Pakhtunkhwa, Pakistan • Helpline: +92 327 5526107
    </p>
    <p style="margin:0; font-size:10px; color:#64748b;">
      Authentic transactional service notification${recipientEmail ? ` for ${recipientEmail}` : ''}.
    </p>
  </div>
  `;
}

/**
 * Load complete email settings (Server-side privileged only)
 * Precedence: Firestore ('settings/email' > 'settings/admin') -> In-memory settings -> Environment variables -> Defaults
 */
export async function getFullEmailSettings(inMemorySettings?: Record<string, any> | null): Promise<EmailSettings> {
  let fsEmailData: Record<string, any> = {};
  let fsAdminData: Record<string, any> = {};

  try {
    const db = getAdminFirestore();
    const [emailSnap, adminSnap] = await Promise.all([
      db.collection('settings').doc(SETTINGS_EMAIL_DOC).get(),
      db.collection('settings').doc(SETTINGS_ADMIN_DOC).get()
    ]);
    if (emailSnap.exists) fsEmailData = emailSnap.data() || {};
    if (adminSnap.exists) fsAdminData = adminSnap.data() || {};
  } catch (err: any) {
    console.warn('[EMAIL SERVICE] Firestore settings load note:', err?.message || err);
  }

  const mem = inMemorySettings || {};

  const provider = (
    nonEmpty(fsEmailData.provider) ||
    nonEmpty(fsAdminData.emailProvider) ||
    nonEmpty(mem.emailProvider) ||
    nonEmpty(mem.provider) ||
    nonEmpty(process.env.EMAIL_PROVIDER) ||
    'auto'
  ) as 'auto' | 'resend' | 'gmail_smtp' | 'smtp';

  const resendCleared = Boolean(fsEmailData.resendApiKeyCleared || fsAdminData.resendApiKeyCleared || mem.resendApiKeyCleared);
  const smtpCleared = Boolean(fsEmailData.smtpPasswordCleared || fsAdminData.smtpPasswordCleared || mem.smtpPasswordCleared);

  const resendApiKey = resendCleared
    ? (nonEmpty(fsEmailData.resendApiKey) || nonEmpty(fsAdminData.resendApiKey) || nonEmpty(mem.resendApiKey))
    : (
        nonEmpty(fsEmailData.resendApiKey) ||
        nonEmpty(fsAdminData.resendApiKey) ||
        nonEmpty(mem.resendApiKey) ||
        nonEmpty(process.env.RESEND_API_KEY)
      );

  const senderEmail = (
    nonEmpty(fsEmailData.senderEmail) ||
    nonEmpty(fsAdminData.resendFromEmail) ||
    nonEmpty(mem.resendFromEmail) ||
    nonEmpty(process.env.RESEND_FROM) ||
    nonEmpty(process.env.FROM_EMAIL) ||
    'TechFix Support <onboarding@resend.dev>'
  );

  const adminEmail = (
    nonEmpty(fsEmailData.adminEmail) ||
    nonEmpty(fsAdminData.resendTargetEmail) ||
    nonEmpty(fsAdminData.email) ||
    nonEmpty(mem.resendTargetEmail) ||
    nonEmpty(mem.email) ||
    nonEmpty(process.env.TARGET_EMAIL) ||
    nonEmpty(process.env.ADMIN_EMAIL) ||
    nonEmpty(process.env.NOTIFICATION_TARGET_EMAIL) ||
    nonEmpty(process.env.NOTIFICATION_EMAIL) ||
    'techfixpeshawar@gmail.com'
  );

  let smtpHost = (
    nonEmpty(fsEmailData.smtpHost) ||
    nonEmpty(fsAdminData.smtpHost) ||
    nonEmpty(mem.smtpHost) ||
    nonEmpty(process.env.SMTP_HOST) ||
    'smtp.gmail.com'
  ).replace(/^[a-zA-Z]+:\/\//, '').replace(/\/+$/, '');
  if (!smtpHost || smtpHost === 'gmail.com') smtpHost = 'smtp.gmail.com';

  const rawPort =
    fsEmailData.smtpPort ||
    fsAdminData.smtpPort ||
    mem.smtpPort ||
    process.env.SMTP_PORT ||
    '465';
  const smtpPort = parseInt(String(rawPort), 10) || 465;

  const smtpUser = (
    nonEmpty(fsEmailData.smtpUser) ||
    nonEmpty(fsAdminData.gmailUser) ||
    nonEmpty(fsAdminData.smtpUser) ||
    nonEmpty(mem.gmailUser) ||
    nonEmpty(mem.smtpUser) ||
    nonEmpty(process.env.GMAIL_USER) ||
    nonEmpty(process.env.GMAIL_ADDRESS) ||
    nonEmpty(process.env.SMTP_USER) ||
    'techfixpeshawar@gmail.com'
  );

  const smtpPassword = smtpCleared
    ? (
        cleanPassword(fsEmailData.smtpPassword) ||
        cleanPassword(fsAdminData.gmailAppPassword) ||
        cleanPassword(fsAdminData.smtpPassword) ||
        cleanPassword(mem.gmailAppPassword)
      )
    : (
        cleanPassword(fsEmailData.smtpPassword) ||
        cleanPassword(fsAdminData.gmailAppPassword) ||
        cleanPassword(fsAdminData.smtpPassword) ||
        cleanPassword(mem.gmailAppPassword) ||
        cleanPassword(mem.smtpPassword) ||
        cleanPassword(process.env.GMAIL_APP_PASSWORD) ||
        cleanPassword(process.env.GOOGLE_APP_PASSWORD) ||
        cleanPassword(process.env.SMTP_PASSWORD) ||
        cleanPassword(process.env.SMTP_PASS)
      );

  return {
    provider,
    senderEmail,
    adminEmail,
    resendApiKey,
    smtpHost,
    smtpPort,
    smtpUser,
    smtpPassword,
    resendApiKeyCleared: resendCleared && !resendApiKey,
    smtpPasswordCleared: smtpCleared && !smtpPassword,
    updatedAt: fsEmailData.updatedAt || fsAdminData._updatedAt
  };
}

/**
 * Returns safe metadata for Admin Panel UI — NEVER leaks actual keys or passwords!
 */
export async function getSafeEmailSettings(inMemorySettings?: Record<string, any> | null): Promise<SafeEmailSettings> {
  const full = await getFullEmailSettings(inMemorySettings);
  return {
    provider: full.provider,
    senderEmail: full.senderEmail,
    adminEmail: full.adminEmail,
    smtpHost: full.smtpHost || 'smtp.gmail.com',
    smtpPort: full.smtpPort || 465,
    smtpUser: full.smtpUser || 'techfixpeshawar@gmail.com',
    resendApiKeyConfigured: !!(full.resendApiKey && full.resendApiKey.length >= 10),
    smtpPasswordConfigured: !!(full.smtpPassword && full.smtpPassword.length >= 8),
    gmailAppPasswordConfigured: !!(full.smtpPassword && full.smtpPassword.length >= 16),
  };
}

/**
 * Save email settings to Firestore 'settings/email'.
 * Blank credential fields preserve existing saved values unless clear flags are passed.
 */
export async function saveEmailSettings(incoming: {
  provider?: 'auto' | 'resend' | 'gmail_smtp' | 'smtp';
  senderEmail?: string;
  adminEmail?: string;
  resendApiKey?: string;
  smtpHost?: string;
  smtpPort?: number;
  smtpUser?: string;
  smtpPassword?: string;
  gmailAppPassword?: string;
  clearResendApiKey?: boolean;
  clearSmtpPassword?: boolean;
}, inMemorySettings?: Record<string, any> | null): Promise<SafeEmailSettings> {
  const current = await getFullEmailSettings(inMemorySettings);

  const updated: Partial<EmailSettings> = {
    provider: incoming.provider || current.provider,
    senderEmail: nonEmpty(incoming.senderEmail) || current.senderEmail,
    adminEmail: nonEmpty(incoming.adminEmail) || current.adminEmail,
    smtpHost: nonEmpty(incoming.smtpHost) || current.smtpHost,
    smtpPort: incoming.smtpPort ? Number(incoming.smtpPort) : current.smtpPort,
    smtpUser: nonEmpty(incoming.smtpUser) || current.smtpUser,
    updatedAt: new Date().toISOString()
  };

  if (incoming.clearResendApiKey) {
    updated.resendApiKey = '';
    updated.resendApiKeyCleared = true;
  } else if (nonEmpty(incoming.resendApiKey)) {
    updated.resendApiKey = incoming.resendApiKey!.trim();
    updated.resendApiKeyCleared = false;
  } else {
    updated.resendApiKey = current.resendApiKey;
    updated.resendApiKeyCleared = current.resendApiKeyCleared;
  }

  const incomingPassword = cleanPassword(incoming.smtpPassword || incoming.gmailAppPassword || '');
  if (incoming.clearSmtpPassword) {
    updated.smtpPassword = '';
    updated.smtpPasswordCleared = true;
  } else if (incomingPassword.length > 0) {
    updated.smtpPassword = incomingPassword;
    updated.smtpPasswordCleared = false;
  } else {
    updated.smtpPassword = current.smtpPassword;
    updated.smtpPasswordCleared = current.smtpPasswordCleared;
  }

  try {
    const db = getAdminFirestore();
    await db.collection('settings').doc(SETTINGS_EMAIL_DOC).set(updated, { merge: true });
    console.log(`[EMAIL SERVICE] Settings saved to Firestore (settings/email). Provider: ${updated.provider} | Resend Key Configured: ${!!updated.resendApiKey} | SMTP Pass Configured: ${!!updated.smtpPassword}`);
  } catch (err: any) {
    console.warn(`[EMAIL SERVICE] Firestore settings save note:`, err?.message || err);
  }

  return getSafeEmailSettings(inMemorySettings);
}

/**
 * Creates Nodemailer Transporter for SMTP
 */
function createSmtpTransporter(host: string, port: number, user: string, pass: string) {
  const secure = port === 465;
  return nodemailer.createTransport({
    host,
    port,
    secure,
    auth: { user, pass },
    connectionTimeout: 10000,
    greetingTimeout: 10000
  });
}

function classifySmtpError(rawError: string): string {
  const lower = rawError.toLowerCase();
  if (lower.includes('535') || lower.includes('badcredentials') || lower.includes('username and password not accepted') || lower.includes('invalid login')) {
    return `Google SMTP authentication rejected (535-5.7.8). Your 16-character Gmail App Password is invalid or revoked, or 2-Step Verification is not active on this Gmail account. (${rawError})`;
  }
  if (lower.includes('econnrefused') || lower.includes('etimedout') || lower.includes('timeout')) {
    return `SMTP connection timed out or refused by host. (${rawError})`;
  }
  return rawError;
}

function classifyResendError(status: number, rawMessage: string): string {
  const lower = rawMessage.toLowerCase();
  if (status === 401 || lower.includes('api key is invalid')) {
    return `Resend API key is invalid or revoked. Generate a fresh key (re_...) at resend.com/api-keys. (${rawMessage})`;
  }
  if (status === 403 && (lower.includes('only send testing emails') || lower.includes('verify a domain'))) {
    return `Resend sandbox restriction: "onboarding@resend.dev" can only deliver to your Resend account email. Verify a custom domain in Resend or use Google SMTP for customer emails. (${rawMessage})`;
  }
  return rawMessage || `Resend returned HTTP ${status}`;
}

export function isSandboxResendSender(fromAddress: string): boolean {
  return fromAddress.toLowerCase().includes('onboarding@resend.dev');
}

async function deliverViaSmtp(params: {
  smtpHost: string;
  smtpPort: number;
  smtpUser: string;
  smtpPass: string;
  recipient: string;
  replyTo: string;
  subject: string;
  plainText: string;
  html?: string;
}): Promise<{ ok: boolean; messageId?: string; error?: string }> {
  if (!params.smtpUser || !params.smtpPass) {
    return { ok: false, error: 'Google SMTP username or 16-character App Password is not configured' };
  }
  try {
    const transporter = createSmtpTransporter(params.smtpHost, params.smtpPort, params.smtpUser, params.smtpPass);
    const info = await transporter.sendMail({
      from: `"TechFix Peshawar Support" <${params.smtpUser}>`,
      to: params.recipient,
      replyTo: params.replyTo,
      subject: params.subject,
      text: params.plainText,
      html: params.html || `<div style="font-family: sans-serif; line-height: 1.6;">${params.plainText.replace(/\n/g, '<br/>')}</div>`,
      headers: {
        'X-Entity-Ref-ID': `techfix-${Date.now()}`,
        'X-Priority': '3',
        'Importance': 'normal'
      }
    });
    console.log(`[GOOGLE SMTP SUCCESS] Delivered directly to ${params.recipient}. Message ID: ${info.messageId}`);
    return { ok: true, messageId: info.messageId };
  } catch (err: any) {
    const rawMsg = err?.message || 'SMTP delivery rejected by host';
    console.warn(`[GOOGLE SMTP FAILED] ${rawMsg}`);
    return { ok: false, error: classifySmtpError(rawMsg) };
  }
}

async function deliverViaResend(params: {
  resendKey: string;
  fromAddress: string;
  recipient: string;
  replyTo: string;
  subject: string;
  plainText: string;
  html?: string;
}): Promise<{ ok: boolean; messageId?: string; error?: string }> {
  if (!params.resendKey || !params.resendKey.startsWith('re_')) {
    return { ok: false, error: 'Resend API Key missing or invalid format (must start with re_)' };
  }
  try {
    const res = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        'Authorization': `Bearer ${params.resendKey}`,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({
        from: params.fromAddress,
        to: [params.recipient],
        subject: params.subject,
        reply_to: params.replyTo,
        html: params.html || `<div style="font-family: sans-serif; line-height: 1.6;">${params.plainText.replace(/\n/g, '<br/>')}</div>`,
        text: params.plainText,
        headers: {
          'X-Entity-Ref-ID': `techfix-${Date.now()}`,
          'X-Priority': '3',
          'Importance': 'normal'
        }
      })
    });

    const rawBody = await res.text();
    let data: any = null;
    try {
      data = rawBody ? JSON.parse(rawBody) : null;
    } catch {
      data = null;
    }

    if (res.ok && data?.id) {
      console.log(`[RESEND API SUCCESS] Delivered to ${params.recipient} from "${params.fromAddress}". Message ID: ${data.id}`);
      return { ok: true, messageId: data.id };
    }

    const rawMsg = data?.message || data?.error || (rawBody && rawBody.length < 200 ? rawBody : `Resend returned HTTP ${res.status}`);
    const classified = classifyResendError(res.status, rawMsg);
    console.warn(`[RESEND API FAILED] ${rawMsg}`);
    return { ok: false, error: classified };
  } catch (err: any) {
    const rawMsg = err?.message || 'Network error reaching Resend API';
    console.warn(`[RESEND API NETWORK ERROR] ${rawMsg}`);
    return { ok: false, error: rawMsg };
  }
}

/**
 * Core sendEmail function.
 * Supports Resend REST API and Nodemailer SMTP with bidirectional auto-failover.
 * Never calls FormSubmit or parses unverified third-party HTML responses.
 */
export async function sendEmail(options: SendEmailOptions): Promise<SendEmailResult> {
  const config = await getFullEmailSettings(options.inMemorySettings);
  const sentAt = new Date().toISOString();
  const recipient = (options.to || config.adminEmail).trim();
  const cleanSubject = sanitizeEmailSubject(options.subject);
  const plainText = options.text || (options.html ? options.html.replace(/<[^>]+>/g, ' ') : '');
  const replyTo = options.replyTo || config.adminEmail;

  const resendKey = (options.customResendKey?.trim()) || config.resendApiKey || '';
  const smtpUser = (options.customGmailUser?.trim()) || config.smtpUser || '';
  const smtpPass = cleanPassword(options.customGmailPass) || config.smtpPassword || '';
  const smtpHost = config.smtpHost || 'smtp.gmail.com';
  const smtpPort = config.smtpPort || 465;
  const fromAddress = (options.from && options.from.trim()) || config.senderEmail || 'TechFix Support <onboarding@resend.dev>';

  const requestedProvider = options.preferredProvider || config.provider || 'auto';

  console.log(`[EMAIL DISPATCH] Mode: ${requestedProvider.toUpperCase()} | Target: ${recipient} | Resend From: "${fromAddress}" | Gmail From: "${smtpUser}" | Subject: "${cleanSubject}"`);

  const smtpParams = { smtpHost, smtpPort, smtpUser, smtpPass, recipient, replyTo, subject: cleanSubject, plainText, html: options.html };
  const resendParams = { resendKey, fromAddress, recipient, replyTo, subject: cleanSubject, plainText, html: options.html };

  let primaryType: 'resend' | 'smtp';
  let backupType: 'resend' | 'smtp';

  if (requestedProvider === 'gmail_smtp' || requestedProvider === 'smtp') {
    primaryType = 'smtp';
    backupType = 'resend';
  } else if (requestedProvider === 'resend') {
    primaryType = 'resend';
    backupType = 'smtp';
  } else {
    // AUTO mode:
    // If sending to an external customer while Resend uses unverified onboarding@resend.dev,
    // prefer SMTP first if configured (Resend sandbox rejects external recipients).
    const isExternalRecipient = recipient.toLowerCase() !== config.adminEmail.toLowerCase();
    if (isExternalRecipient && isSandboxResendSender(fromAddress) && smtpUser && smtpPass) {
      primaryType = 'smtp';
      backupType = 'resend';
    } else if (resendKey && resendKey.startsWith('re_')) {
      primaryType = 'resend';
      backupType = 'smtp';
    } else if (smtpUser && smtpPass) {
      primaryType = 'smtp';
      backupType = 'resend';
    } else {
      primaryType = 'resend';
      backupType = 'smtp';
    }
  }

  const primaryRes = primaryType === 'smtp'
    ? await deliverViaSmtp(smtpParams)
    : await deliverViaResend(resendParams);

  if (primaryRes.ok) {
    return {
      success: true,
      status: 'sent',
      provider: primaryType,
      messageId: primaryRes.messageId,
      sentTo: recipient,
      sentAt
    };
  }

  if (options.disableFailover) {
    return {
      success: false,
      status: !resendKey && !smtpPass ? 'credentials_pending' : 'failed',
      provider: primaryType,
      error: primaryRes.error,
      smtpError: primaryType === 'smtp' ? primaryRes.error : undefined,
      resendError: primaryType === 'resend' ? primaryRes.error : undefined,
      sentTo: recipient,
      sentAt
    };
  }

  const failoverNote = `Primary (${primaryType.toUpperCase()}) failed: ${primaryRes.error}. Switched to Backup (${backupType.toUpperCase()}).`;
  console.warn(`[AUTO-FAILOVER TRIGGERED] ${failoverNote}`);

  const backupRes = backupType === 'smtp'
    ? await deliverViaSmtp(smtpParams)
    : await deliverViaResend(resendParams);

  if (backupRes.ok) {
    console.log(`[AUTO-FAILOVER SUCCESS] Delivered via ${backupType.toUpperCase()} after ${primaryType.toUpperCase()} failed.`);
    return {
      success: true,
      status: 'sent',
      provider: backupType,
      messageId: backupRes.messageId,
      failoverNote,
      sentTo: recipient,
      sentAt
    };
  }

  const smtpError = primaryType === 'smtp' ? primaryRes.error : backupRes.error;
  const resendError = primaryType === 'resend' ? primaryRes.error : backupRes.error;
  const neitherConfigured = !resendKey && !smtpPass;
  const finalError = `Both providers failed. Primary (${primaryType.toUpperCase()}): ${primaryRes.error} | Backup (${backupType.toUpperCase()}): ${backupRes.error}`;
  console.error(`[EMAIL DISPATCH FAILURE] ${finalError}`);

  return {
    success: false,
    status: neitherConfigured ? 'credentials_pending' : 'failed',
    provider: 'logged',
    error: finalError,
    failoverNote,
    smtpError,
    resendError,
    sentTo: recipient,
    sentAt
  };
}

/**
 * Tests BOTH Google SMTP and Resend API independently (without failover masking failures)
 * so the Admin Panel can verify both providers send reliably.
 */
export async function testBothEmailProviders(options: Omit<SendEmailOptions, 'preferredProvider' | 'disableFailover'>): Promise<DualTestResult> {
  const [smtp, resend] = await Promise.all([
    sendEmail({ ...options, preferredProvider: 'gmail_smtp', disableFailover: true }),
    sendEmail({ ...options, preferredProvider: 'resend', disableFailover: true })
  ]);
  return { smtp, resend };
}
