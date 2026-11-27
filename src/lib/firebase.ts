/**
 * src/lib/firebase.ts — Client Firebase setup for TechFix Peshawar.
 *
 * RECREATED (2026-11-27, audit fix F1): this file was missing from git
 * (.gitignore used to ignore the whole `lib/` directory), so every importer
 * (`src/utils/api.ts`, `src/context/DataContext.tsx`,
 * `src/components/admin/AdminProtectedRoute.tsx`, `src/utils/fallbackData.ts`)
 * failed to resolve and `tsc` reported missing-module errors.
 *
 * The real Firebase project is gen-lang-client-0759593306 with the NAMED
 * Firestore database `ai-studio-peshawaronsitete-70e75457-6a23-4284-84ee-9bd0ef9c4555`
 * (see firebase-applet-config.json / firebase.json). The old fallback project
 * `techfixpeshawar-01023` is wrong and must not be used. Firestore is opened
 * explicitly against the named database id — never the `(default)` database,
 * which is where the client used to read/write while the data lived elsewhere.
 *
 * Config values below come from firebase-applet-config.json; environment
 * variables (VITE_FIREBASE_*) take precedence when set (e.g. on Vercel).
 * The web apiKey is a public client identifier, not a server secret.
 */

import { initializeApp, getApps, getApp, type FirebaseApp } from 'firebase/app';
import {
  getFirestore,
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  type Firestore,
  type CollectionReference,
} from 'firebase/firestore';
import { getAuth, type Auth } from 'firebase/auth';
import type { ServiceItem } from '../types';
import type { Settings } from '../types/firestore';

// Vite exposes env vars on import.meta.env; tsc has no vite/client types
// configured here, so read them through a safe cast.
const viteEnv = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};

export const FIREBASE_PROJECT_ID =
  viteEnv.VITE_FIREBASE_PROJECT_ID || 'gen-lang-client-0759593306';

/** Named Firestore database id — the data lives here, not in `(default)`. */
export const FIRESTORE_DATABASE_ID =
  viteEnv.VITE_FIREBASE_DATABASE_ID ||
  'ai-studio-peshawaronsitete-70e75457-6a23-4284-84ee-9bd0ef9c4555';

const firebaseConfig = {
  apiKey: viteEnv.VITE_FIREBASE_API_KEY || 'AIzaSyAG6kKK0MH4-XtKfSgnY2IQcavdMJk6uoA',
  authDomain: viteEnv.VITE_FIREBASE_AUTH_DOMAIN || 'gen-lang-client-0759593306.firebaseapp.com',
  projectId: FIREBASE_PROJECT_ID,
  storageBucket:
    viteEnv.VITE_FIREBASE_STORAGE_BUCKET || 'gen-lang-client-0759593306.firebasestorage.app',
  messagingSenderId: viteEnv.VITE_FIREBASE_MESSAGING_SENDER_ID || '928616012414',
  appId:
    viteEnv.VITE_FIREBASE_APP_ID || '1:928616012414:web:fac720e8fce7562f4b962f',
};

const app: FirebaseApp = getApps().length ? getApp() : initializeApp(firebaseConfig);

/** Firestore opened explicitly against the named database. */
export const db: Firestore = getFirestore(app, FIRESTORE_DATABASE_ID);
export const auth: Auth = getAuth(app);

export const servicesCol: CollectionReference = collection(db, 'services');
export const usersCol: CollectionReference = collection(db, 'users');

// ─── Seed data (single source of truth for first-run seeding) ───────────────
// These are the 9 real services from data/database.json. No test / blank
// entries (no "Test 1", no "Custom Audit", no bare "Service" card).

export const initialMockServices: ServiceItem[] = [
  {
    id: 'srv-win-install',
    key: 'windows-installation',
    title: 'Fast Windows Installation & Setup',
    shortDesc:
      'Clean, stable Windows 10 & 11 installation with proper drivers, essential runtimes, and performance tuning.',
    fullDesc:
      'I install and configure genuine Windows on compatible laptops and desktop computers. Every setup includes partition preparation, correct manufacturer drivers, critical security patches, and full hardware verification.',
    priceStarting: 'From Rs. 1,500',
    priceNote: 'Depends on SSD/HDD, hardware condition, and required data transfer',
    turnaround: '45 – 90 mins (depends on SSD/USB/Hardware)',
    icon: 'Monitor',
    status: 'active',
    order: 1,
    workflow: [
      '1. Backup Important Data & User Files',
      '2. Clean Partitioning & Windows Installation',
      '3. Official Hardware Drivers (Chipset, GPU, Audio, Wi-Fi)',
      '4. Critical Windows Security Updates',
      '5. System Configuration & Bloatware Removal',
      '6. Hardware Stability & Temperature Test',
    ],
  },
  {
    id: 'srv-os-migration',
    key: 'os-migration',
    title: 'Make Your Old Computer Feel Faster (HDD → SSD)',
    shortDesc:
      'Breathe new life into sluggish laptops and PCs by upgrading to high-speed solid-state storage.',
    fullDesc:
      'Many older computers use traditional hard disk drives (HDDs) that bottleneck every click. Upgrading your system drive to an SSD provides dramatic responsiveness improvements. When appropriate, I migrate your entire existing Windows installation to the SSD without starting from zero.',
    priceStarting: 'From Rs. 2,000',
    priceNote: 'Excludes SSD cost or customer-supplied SSD; includes cloning/migration & optimization',
    turnaround: '1 – 2 hours',
    icon: 'HardDrive',
    status: 'active',
    order: 2,
    workflow: [
      '1. Old HDD Health & Sector Integrity Check',
      '2. Clone/Migrate Windows Partition Directly to SSD',
      '3. Align 4K Partitions & Optimize TRIM Support',
      '4. Configure Old HDD as Secondary Storage Drive',
      '5. Fast Startup Benchmark & Boot Verification',
    ],
  },
  {
    id: 'srv-data-recovery',
    key: 'data-recovery',
    title: 'Data Recovery Assistance',
    shortDesc:
      'Lost files? Stop before you format. Sector-level safety, disk imaging, and non-destructive recovery.',
    fullDesc:
      'When files or partitions disappear, immediate caution is critical. Writing new data or reinstalling Windows overwrites deleted sectors permanently. We assess drive condition, create sector-by-sector clones, and perform non-destructive recovery from the image.',
    priceStarting: 'Diagnostic / Quote',
    priceNote: 'No charge if drive is physically unreadable and referred to specialized cleanroom lab',
    turnaround: 'Diagnostic within 30 mins',
    icon: 'ShieldAlert',
    status: 'active',
    order: 3,
    warningNote:
      'DO NOT FORMAT THE DRIVE. DO NOT INSTALL WINDOWS ON IT. DO NOT COPY NEW FILES. Recovery depends on drive condition and whether data was overwritten.',
    workflow: [
      '1. Stop Drive Usage & Prevent Sector Overwrites',
      '2. Non-Destructive S.M.A.R.T. Health Diagnostic',
      '3. Create Raw Bit-by-Bit Drive Image/Clone',
      '4. Attempt Logical Carving & File Recovery from Clone',
      '5. Safe Export to Verified External Drive',
    ],
  },
  {
    id: 'srv-bsod-diagnosis',
    key: 'blue-screen',
    title: 'Blue Screen / BSOD Real Cause Diagnosis',
    shortDesc:
      'Stop blindly reformatting. We pinpoint the exact driver, memory error, or hardware failure.',
    fullDesc:
      'A Blue Screen of Death is a symptom, not a mystery that always requires reformatting. We analyze minidump logs, test RAM sticks for bit-flip faults, check SSD health, and monitor thermals to fix the root cause permanently.',
    priceStarting: 'From Rs. 1,500',
    priceNote: 'Includes crash dump analysis, RAM stress test, and thermal check',
    turnaround: '45 – 75 mins',
    icon: 'Cpu',
    status: 'active',
    order: 4,
    diagnosticSteps: [
      '1. Read Stop Error Code & Minidump Crash Stack',
      '2. Isolate Conflicting Drivers or Windows Patches',
      '3. Multi-Pass RAM Memory Stress Test',
      '4. Storage Sector Integrity & Cable Health Check',
      '5. CPU/GPU Thermal Throttling & Thermal Paste Check',
      '6. Target Component Repair & 30-Minute Stress Test',
    ],
  },
  {
    id: 'srv-win-repair',
    key: 'windows-repair',
    title: 'Windows Startup & Boot Repair',
    shortDesc:
      'Stuck in Automatic Repair loop, corrupted BCD, or failing updates? We repair without losing your files.',
    fullDesc:
      'Repair first when appropriate; reinstall only when strictly necessary. We fix broken Boot Configuration Data (BCD), repair corrupted system files with DISM/SFC, and resolve update rollback loops.',
    priceStarting: 'From Rs. 1,000',
    priceNote: 'Priority on preserving customer applications and desktop data',
    turnaround: '40 – 60 mins',
    icon: 'Wrench',
    status: 'active',
    order: 5,
    workflow: [
      '1. Boot to Recovery Environment & Check BCD',
      '2. Rebuild EFI / Bootloader Partitions',
      '3. Offline DISM & System File Checker (SFC)',
      '4. Registry Hive Restoration from RegBack / VSS',
      '5. Normal Boot Verification & Update Cleanup',
    ],
  },
  {
    id: 'srv-slow-computer',
    key: 'slow-computer',
    title: 'Slow Computer & Thermal Overhaul',
    shortDesc:
      'In-depth diagnostic to eliminate bottlenecks, startup bloat, malware, and thermal throttling.',
    fullDesc:
      'Why is your computer crawling? We inspect hardware bottlenecks, analyze storage read/write performance, eliminate background resource hogs, check for stealth malware, and clean out dust/thermal barriers.',
    priceStarting: 'From Rs. 1,200',
    priceNote: 'Transparent diagnosis: if an SSD is needed, we inform you honestly',
    turnaround: '45 – 60 mins',
    icon: 'Gauge',
    status: 'active',
    order: 6,
    workflow: [
      '1. Check Storage Health & Real Read/Write Speed',
      '2. RAM Capacity vs. Workload Pagefile Stress',
      '3. Startup Background Tasks & Services Optimization',
      '4. Thermal Throttling & Fan RPM Verification',
      '5. Malware & Unwanted Browser Extension Removal',
      '6. Final Performance Benchmark Report',
    ],
  },
  {
    id: 'srv-software-drivers',
    key: 'software-setup',
    title: 'Software, Drivers & Printer Configuration',
    shortDesc:
      'Clean setup of essential everyday tools, network printers, OEM drivers, and productivity suites.',
    fullDesc:
      'Setup your computer right. We install official manufacturer device drivers, configure network or USB printers, configure secure browsers, PDF tools, and legitimate customer software. Strictly no pirated or cracked software.',
    priceStarting: 'From Rs. 1,000',
    priceNote: 'Per machine or bundled with Windows installation',
    turnaround: '30 – 45 mins',
    icon: 'Layers',
    status: 'active',
    order: 7,
  },
  {
    id: 'srv-account-recovery',
    key: 'account-access',
    title: 'Authorized Windows Account Access Help',
    shortDesc:
      'Legitimate troubleshooting for forgotten local accounts and BitLocker recovery key guidance.',
    fullDesc:
      'Locked out of your authorized device? We provide authorized troubleshooting for forgotten local Windows accounts, PIN corruption, and assist with official Microsoft Account / BitLocker recovery portal access. Customer proof of ownership required.',
    priceStarting: 'From Rs. 1,500',
    priceNote: 'Verification of authorization required. Encrypted drives require your recovery key.',
    turnaround: '30 – 45 mins',
    icon: 'KeyRound',
    status: 'active',
    order: 8,
  },
  {
    id: 'srv-bulk-deployment',
    key: 'bulk-windows',
    title: 'Bulk Windows Deployment (5 to 50+ PCs)',
    shortDesc:
      'Rapid imaging, driver packages, and standardized Windows deployment for offices, schools & labs.',
    fullDesc:
      'For small offices, computer academies, school labs, and organizations. Instead of spending days installing PCs one by one, we deploy standardized, clean Windows images with automated driver packs and configured lab profiles.',
    priceStarting: 'Custom Quote',
    priceNote: 'Volume tier discounts based on machine quantity (5, 10, 20, 50+ PCs)',
    turnaround: 'Scheduled by batch / weekend availability',
    icon: 'Building2',
    status: 'active',
    order: 9,
  },
];

/** Public (non-secret) site settings used as the first-run seed. No credentials. */
export const initialMockSettings: Settings = {
  businessName: 'TechFix Peshawar',
  tagline: 'We Come to You — On-Site Computer Services in Peshawar',
  phoneNumber: '+92 327 5526107',
  whatsappNumber: '+92 327 5526107',
  email: 'techfixpeshawar@gmail.com',
  serviceCity: 'Peshawar, Khyber Pakhtunkhwa, Pakistan',
  serviceAreaCity: 'Peshawar, Khyber Pakhtunkhwa',
  businessHours: 'Monday – Saturday: 9:00 AM – 8:30 PM (Urgent On-Site Visits Available)',
  visitFeeStarting: 'Rs. 500',
  bulkQuoteNote: 'Custom discounted tier for 5+ PCs with deployment script & hardware imaging',
  technicianName: 'Safiullah',
  technicianTitle: 'Computer Science & Cybersecurity Specialist',
  technicianInstitution: 'University of Agriculture, Peshawar',
  technicianExperience: '5+ Years Practical Windows & Hardware Experience',
  technicianBio:
    "Hi, I'm Safiullah. I'm a student at the University of Agriculture, Peshawar, currently developing my knowledge in Computer Science and Cybersecurity. I also have around 5 years of practical experience working with computers, Windows systems, troubleshooting, OS installation, migration, and recovery. I started this service because computer problems shouldn't force people to waste an entire day travelling to a repair shop.",
  technicianQuote:
    'My goal is simple: solve computer problems efficiently while saving customers the time and inconvenience of taking their computer to a repair shop.',
  technicianPhoto: '/uploads/technician-portrait-1791302429231.jpg',
  supportResponseSla: 'Fast response within 15–30 minutes during active hours',
  serviceAreas: [
    'University Town',
    'Hayatabad Phases 1–7',
    'Saddar',
    'Cantt',
    'Warsak Road',
    'Board Bazar',
    'Ring Road',
    'Gulbahar',
    'Kohat Road',
    'Tehkal',
  ],
  socialX: 'https://x.com/safiullah',
  socialLinkedin: 'https://linkedin.com/in/safiullah',
  socialTiktok: 'https://tiktok.com/@safiullah_tech',
  socialFacebook: 'https://facebook.com/peshawaronlinepc',
  socialInstagram: '',
  socialYoutube: '',
  siteStatus: 'ONLINE',
  isSitePublished: true,
  status: 'active',
};

/**
 * First-run seed: copies the 9 real services + public settings into the
 * NAMED Firestore database — but ONLY when the target collection is empty.
 *
 * Idempotent and safe to call on every admin login (DataContext and
 * AdminProtectedRoute both do): if `services` already has documents it
 * writes nothing, so it can never duplicate seed data or resurrect deleted
 * entries (e.g. the blank "Service" / CMD cards). Each service is written
 * with setDoc under its fixed seed id (`srv-*`), so a re-run after a manual
 * wipe restores the same documents instead of creating new ones.
 */
export async function migrateMockDataToFirestore(): Promise<{
  success: boolean;
  message: string;
}> {
  const now = new Date().toISOString();

  // Services: seed only into an EMPTY collection in the correct database.
  const servicesSnap = await getDocs(servicesCol);
  let seededServices = 0;
  if (servicesSnap.empty) {
    for (const svc of initialMockServices) {
      await setDoc(doc(db, 'services', svc.id), {
        ...svc,
        createdAt: now,
        updatedAt: now,
      });
      seededServices++;
    }
  }

  // Settings: seed only when the site_config document does not exist yet.
  const settingsRef = doc(db, 'settings', 'site_config');
  const settingsSnap = await getDoc(settingsRef);
  let seededSettings = false;
  if (!settingsSnap.exists()) {
    await setDoc(settingsRef, {
      ...initialMockSettings,
      createdAt: now,
      updatedAt: now,
    });
    seededSettings = true;
  }

  const parts: string[] = [];
  if (servicesSnap.empty) {
    parts.push(`Seeded ${seededServices} services into Firestore`);
  } else {
    parts.push(
      `Services already present in Firestore (${servicesSnap.size} documents) — seeding skipped, nothing was overwritten`,
    );
  }
  parts.push(
    seededSettings
      ? 'site settings seeded'
      : 'site settings already present — seeding skipped',
  );

  return { success: true, message: parts.join('; ') + '.' };
}
