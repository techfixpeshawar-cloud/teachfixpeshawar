/**
 * src/App.tsx
 * Main application — React Router + DataContext.
 * Bridges the DataContext to existing prop-based components.
 */

import { BrowserRouter, Routes, Route, Navigate, useLocation } from 'react-router-dom';
import { lazy, Suspense, useEffect } from 'react';
import { DataProvider, useData } from './context/DataContext';
import { Navbar } from './components/Navbar';
import { Footer } from './components/Footer';
import { FloatingContactBar } from './components/FloatingContactBar';

// Public pages
import { HomePage } from './pages/HomePage';
import { ServicesPage } from './pages/ServicesPage';
import { HowItWorksPage } from './pages/HowItWorksPage';
import { WhyOnSitePage } from './pages/WhyOnSitePage';
import { WhoWeServePage } from './pages/WhoWeServePage';
import { BulkWindowsPage } from './pages/BulkWindowsPage';
import { AboutPage } from './pages/AboutPage';
import { ProblemsSolutionsPage } from './pages/ProblemsSolutionsPage';
import { FAQPage } from './pages/FAQPage';
import { ContactPage } from './pages/ContactPage';
import { TrackRequestPage } from './pages/TrackRequestPage';

// Admin — lazy loaded
const AdminProtectedRoute = lazy(() =>
  import('./components/admin/AdminProtectedRoute').then((m) => ({
    default: m.AdminProtectedRoute,
  }))
);

function AdminLoadingFallback() {
  return (
    <div className="min-h-screen bg-[#090b10] flex items-center justify-center">
      <div className="text-amber-400 text-sm animate-pulse">Loading admin panel…</div>
    </div>
  );
}

// ─── Active page name from path ───────────────────────────────────────────────

function getActivePage(pathname: string): string {
  if (pathname === '/' || pathname === '') return 'home';
  const clean = pathname.replace(/^\//, '').toLowerCase();
  if (clean.includes('admin')) return 'admin';
  if (clean === 'services') return 'services';
  if (clean === 'how-it-works') return 'how-it-works';
  if (clean === 'why-on-site') return 'why-on-site';
  if (clean === 'who-we-serve') return 'who-we-serve';
  if (clean === 'bulk-windows') return 'bulk-windows';
  if (clean === 'technician' || clean === 'about') return 'about';
  if (clean === 'problems-solutions') return 'problems-solutions';
  if (clean === 'faq') return 'faq';
  if (clean === 'contact') return 'contact';
  if (clean === 'track-request') return 'track-request';
  return 'home';
}

// ─── Layout wrapper — reads from DataContext, passes props to legacy components ──

function AppShell({ children }: { children: React.ReactNode }) {
  const { settings, services, serviceAreas, navigate, setSelectedServiceForBooking, setScrollToBookingForm } = useData();
  const { pathname } = useLocation();
  const activePage = getActivePage(pathname);

  const handleOpenBooking = (serviceName?: string) => {
    // Every Book button must land on the booking form itself, not at the
    // top of the contact page (live bug, 2026-11-28).
    setScrollToBookingForm(true);
    if (serviceName) setSelectedServiceForBooking(serviceName);
    navigate('contact');
  };

  const handleOpenTracking = () => navigate('track-request');

  return (
    <div className="min-h-screen bg-[#090b10] text-slate-100 flex flex-col">
      <Navbar
        settings={settings}
        activePage={activePage}
        onNavigate={navigate}
        onOpenBooking={handleOpenBooking}
        onOpenTracking={handleOpenTracking}
      />
      <main className="flex-1">{children}</main>
      <Footer
        settings={settings}
        onNavigate={navigate}
        onOpenBooking={handleOpenBooking}
      />
      {/* Floating Call / WhatsApp bar — the live audit found no sticky
          contact bar on desktop or mobile. Always visible on public pages. */}
      <FloatingContactBar settings={settings} />
      {/* Spacer so the fixed bar never covers footer content. */}
      <div className="h-16 sm:h-14" aria-hidden="true" />
    </div>
  );
}

// ─── Individual page wrappers — each pulls what it needs from DataContext ─────

function HomePageWrapper() {
  const { settings, activeServices, problemCategories, faqs, websiteContent, servicesLoaded, faqsLoaded, navigate } = useData();
  return (
    <HomePage
      settings={settings}
      services={activeServices}
      problemCategories={problemCategories}
      faqs={faqs}
      websiteContent={websiteContent}
      servicesLoaded={servicesLoaded}
      faqsLoaded={faqsLoaded}
      onNavigate={navigate}
    />
  );
}

function ServicesPageWrapper() {
  const { activeServices, settings, servicesLoaded, navigate } = useData();
  const { search } = useLocation();
  // Deep-dive links (e.g. from the home page "Process & Details" button)
  // arrive as /services?service=<key>; the page scrolls to that section.
  const deepDiveKey = new URLSearchParams(search).get('service') || undefined;
  return <ServicesPage services={activeServices} settings={settings} servicesLoaded={servicesLoaded} onNavigate={navigate} deepDiveKey={deepDiveKey} />;
}

function HowItWorksPageWrapper() {
  const { settings, caseStudies, pageSections, navigate } = useData();
  return <HowItWorksPage settings={settings} caseStudies={caseStudies} pageSections={pageSections} onNavigate={navigate} />;
}

function WhyOnSitePageWrapper() {
  const { settings, navigate } = useData();
  return <WhyOnSitePage settings={settings} onNavigate={navigate} />;
}

function WhoWeServePageWrapper() {
  const { settings, navigate } = useData();
  return <WhoWeServePage settings={settings} onNavigate={navigate} />;
}

function BulkWindowsPageWrapper() {
  const { settings, navigate } = useData();
  return <BulkWindowsPage settings={settings} onNavigate={navigate} />;
}

function AboutPageWrapper() {
  const { settings, navigate } = useData();
  return <AboutPage settings={settings} onNavigate={navigate} />;
}

function ProblemsSolutionsPageWrapper() {
  const { settings, pageSections, navigate } = useData();
  return (
    <ProblemsSolutionsPage
      settings={settings}
      pageSections={pageSections}
      onNavigate={navigate}
    />
  );
}

function FAQPageWrapper() {
  const { faqs, settings, pageSections, faqsLoaded, navigate } = useData();
  return <FAQPage faqs={faqs} settings={settings} pageSections={pageSections} faqsLoaded={faqsLoaded} onNavigate={navigate} />;
}

function ContactPageWrapper() {
  const { settings, activeServices, serviceAreas, servicesLoaded, navigate, selectedServiceForBooking, selectedProblemForBooking, scrollToBookingForm, setScrollToBookingForm } = useData();
  const { search } = useLocation();
  // Read ?service= / ?problem= from the URL as well as from context state:
  // a direct link, refresh or bookmarked /contact?service=blue-screen has
  // no context state, and the booking form used to silently fall back to
  // the first service. URL params win when present.
  const urlParams = new URLSearchParams(search);
  const urlService = urlParams.get('service') || undefined;
  const urlProblem = urlParams.get('problem') || undefined;
  return (
    <ContactPage
      settings={settings}
      services={activeServices}
      serviceAreas={serviceAreas}
      servicesLoaded={servicesLoaded}
      onNavigate={navigate}
      initialService={urlService || selectedServiceForBooking}
      initialProblem={urlProblem || selectedProblemForBooking}
      scrollToFormOnMount={scrollToBookingForm}
      onScrolledToForm={() => setScrollToBookingForm(false)}
    />
  );
}

function TrackRequestPageWrapper() {
  const { settings, navigate } = useData();
  return <TrackRequestPage settings={settings} onNavigate={navigate} />;
}

function AdminPageWrapper() {
  const { settings, services, loadData, navigate } = useData();
  return (
    <Suspense fallback={<AdminLoadingFallback />}>
      <AdminProtectedRoute
        isOpen={true}
        onClose={() => navigate('home')}
        onNavigateHome={() => navigate('home')}
        services={services}
        settings={settings}
        onRefreshData={loadData}
        isFullScreenPage={true}
      />
    </Suspense>
  );
}

// ─── SEO: per-route title / description / canonical ──────────────────────────
// Single-page app: without this, every route shares the index.html title and
// Google sees all pages as identical. This keeps the title, description and
// canonical URL in sync with the current route.
const SITE_URL = 'https://teachfixpeshawar.vercel.app';
const ROUTE_SEO: Record<string, { title: string; description: string }> = {
  '/': {
    title: 'Peshawar On-Site Computer Support | Windows & PC Troubleshooting',
    description: 'Professional on-site computer support, Windows setup, SSD upgrades, BSOD troubleshooting, and data recovery assistance delivered at your home or office in Peshawar.',
  },
  '/services': {
    title: 'Computer Repair Services in Peshawar | TechFix On-Site',
    description: 'Windows installation, SSD upgrades, BSOD repair, data recovery, slow PC and thermal repair — on-site computer services across Peshawar from Rs. 500.',
  },
  '/how-it-works': {
    title: 'How It Works | On-Site Computer Repair in Peshawar — TechFix',
    description: 'Book online, we come to your home, hostel or office, and fix your computer in front of you. See how a TechFix on-site visit works.',
  },
  '/why-on-site': {
    title: 'Why On-Site Computer Repair? | TechFix Peshawar',
    description: 'No need to carry your PC to a shop. TechFix repairs your computer at your place in Peshawar — live, in front of you, with full data privacy.',
  },
  '/who-we-serve': {
    title: 'Who We Serve | Students, Homes & Offices — TechFix Peshawar',
    description: 'On-site computer support for university students, home users, offices, schools, academies and call centers across Peshawar.',
  },
  '/bulk-windows': {
    title: 'Bulk Windows Installation for Offices & Labs | TechFix Peshawar',
    description: 'Windows deployment for 5–50+ PCs — offices, schools, academies and computer labs in Peshawar. One visit, every PC set up.',
  },
  '/technician': {
    title: 'Meet Safiullah — Your On-Site Computer Technician in Peshawar | TechFix',
    description: 'Safiullah, TechFix lead technician — 5+ years of on-site computer repair in Peshawar, Windows setup, SSD upgrades and data recovery.',
  },
  '/problems-solutions': {
    title: 'Computer Problems & Solutions | TechFix Peshawar',
    description: 'Blue screen, slow PC, CMD not opening, forgotten password, Windows not booting, data loss — find the fix, or book an on-site visit in Peshawar.',
  },
  '/faq': {
    title: 'FAQs | Computer Repair in Peshawar — TechFix',
    description: 'Prices, areas, timing and booking questions about TechFix on-site computer repair in Peshawar, answered.',
  },
  '/contact': {
    title: 'Contact TechFix Peshawar | Book an On-Site Computer Repair',
    description: 'Book an on-site computer repair in Peshawar. Call or WhatsApp +92 327 5526107, Mon–Sat 9:00 AM–8:30 PM.',
  },
  '/track-request': {
    title: 'Track Your Repair Request | TechFix Peshawar',
    description: 'Check the status of your TechFix repair request in Peshawar.',
  },
};

function SeoManager() {
  const { pathname } = useLocation();
  useEffect(() => {
    const seo = ROUTE_SEO[pathname] ?? ROUTE_SEO['/'];
    document.title = seo.title;
    const desc = document.querySelector('meta[name="description"]');
    if (desc) desc.setAttribute('content', seo.description);
    let canonical = document.querySelector('link[rel="canonical"]') as HTMLLinkElement | null;
    if (!canonical) {
      canonical = document.createElement('link');
      canonical.rel = 'canonical';
      document.head.appendChild(canonical);
    }
    canonical.href = `${SITE_URL}${pathname === '/' ? '/' : pathname}`;
  }, [pathname]);
  return null;
}

// ─── Router ───────────────────────────────────────────────────────────────────

function AppRoutes() {
  return (
    <>
      <SeoManager />
    <Routes>
      <Route path="/" element={<AppShell><HomePageWrapper /></AppShell>} />
      <Route path="/services" element={<AppShell><ServicesPageWrapper /></AppShell>} />
      <Route path="/how-it-works" element={<AppShell><HowItWorksPageWrapper /></AppShell>} />
      <Route path="/why-on-site" element={<AppShell><WhyOnSitePageWrapper /></AppShell>} />
      <Route path="/who-we-serve" element={<AppShell><WhoWeServePageWrapper /></AppShell>} />
      <Route path="/bulk-windows" element={<AppShell><BulkWindowsPageWrapper /></AppShell>} />
      <Route path="/technician" element={<AppShell><AboutPageWrapper /></AppShell>} />
      <Route path="/about" element={<Navigate to="/technician" replace />} />
      <Route path="/problems-solutions" element={<AppShell><ProblemsSolutionsPageWrapper /></AppShell>} />
      <Route path="/faq" element={<AppShell><FAQPageWrapper /></AppShell>} />
      <Route path="/contact" element={<AppShell><ContactPageWrapper /></AppShell>} />
      <Route path="/track-request" element={<AppShell><TrackRequestPageWrapper /></AppShell>} />
      <Route path="/techfixpeshawar007007/admin" element={<AdminPageWrapper />} />
      <Route path="*" element={<Navigate to="/" replace />} />
    </Routes>
    </>
  );
}

export default function App() {
  return (
    <BrowserRouter>
      <DataProvider>
        <AppRoutes />
      </DataProvider>
    </BrowserRouter>
  );
}
