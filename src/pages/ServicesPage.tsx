import React, { useState, useEffect } from 'react';
import { Breadcrumb } from '../components/Breadcrumb';
import { PageConnector } from '../components/PageConnector';
import { ServicesList } from '../components/ServicesList';
import { DeepDiveWindows } from '../components/DeepDiveWindows';
import { DeepDiveSSD } from '../components/DeepDiveSSD';
import { DeepDiveDataRecovery } from '../components/DeepDiveDataRecovery';
import { DeepDiveBSOD } from '../components/DeepDiveBSOD';
import { ServiceItem, SiteSettings, PageSectionsData } from '../types';
import { PageUnpublishedNotice } from '../components/PageUnpublishedNotice';
import { Wrench, CheckCircle, ShieldAlert, Sparkles, Filter } from 'lucide-react';

interface ServicesPageProps {
  services: ServiceItem[];
  settings: SiteSettings;
  // True once the Firestore services listener has fired. While false the
  // list is still loading — show a loading state, never "All Services (0)".
  servicesLoaded?: boolean;
  pageSections?: PageSectionsData;
  onNavigate: (page: string, params?: any) => void;
  // Service key to scroll to after mount (from /services?service=<key>,
  // used by the home page "Process & Details" buttons).
  deepDiveKey?: string;
}

export function ServicesPage({ services, settings, servicesLoaded = true, pageSections, onNavigate, deepDiveKey }: ServicesPageProps) {
  const [filterCategory, setFilterCategory] = useState<string>('all');

  // Check if entire Services page is unpublished
  if (pageSections?.pageStatuses?.services === 'unpublished') {
    return (
      <PageUnpublishedNotice
        pageTitle="Services & Pricing"
        pageKey="services"
        onNavigate={onNavigate}
      />
    );
  }

  const pageMeta = pageSections?.services;
  const pageTitle = pageMeta?.title || "Computer Diagnostic & On-Site Repair Services";
  const pageSubtitle = pageMeta?.subtitle || "Professional computer diagnostics, clean operating system deployments, storage upgrades, and data recovery assistance delivered directly to your home, university hostel, or office in Peshawar.";
  const pageBadge = pageMeta?.badge || "ON-SITE SERVICE DIRECTORY";

  // Show only complete, active services — hide blank, test and
  // half-saved entries (no title, no description or no price).
  // Statuses are normalized to the canonical active/inactive vocabulary
  // in the DataContext onSnapshot listener (F11).
  const publishedServices = services.filter(
    (s) =>
      s.status === 'active' &&
      s.title?.trim() &&
      s.shortDesc?.trim() &&
      s.priceStarting?.trim(),
  );

  const scrollToDeepDive = (serviceKey: string) => {
    const el = document.getElementById(serviceKey);
    if (el) {
      el.scrollIntoView({ behavior: 'smooth' });
    }
  };

  // Arriving from a deep-dive link: scroll to that service's section once
  // the page has rendered.
  useEffect(() => {
    if (deepDiveKey) {
      const t = window.setTimeout(() => scrollToDeepDive(deepDiveKey), 150);
      return () => window.clearTimeout(t);
    }
  }, [deepDiveKey]);

  const handleBook = (serviceName: string) => {
    onNavigate('contact', { service: serviceName });
  };

  // Explicit key → category map. The old filter matched key substrings
  // ('ssd', 'hardware', …) that no service key contains, so the Hardware
  // filter returned 0 services and several filters matched nothing.
  const CATEGORY_KEYS: Record<string, string[]> = {
    os: ['windows-installation', 'windows-repair', 'os-migration', 'software-setup'],
    hardware: ['os-migration', 'slow-computer'],
    diagnostics: ['data-recovery', 'blue-screen', 'account-access'],
    commercial: ['bulk-windows'],
  };

  const filteredServices = publishedServices.filter((s) => {
    if (filterCategory === 'all') return true;
    return (CATEGORY_KEYS[filterCategory] || []).includes(s.key);
  });

  const connectorLinks = [
    {
      page: 'how-it-works',
      title: 'How It Works',
      description: 'Review our 4-step on-site protocol: from online contact and fixed quote to live repair and verification.',
      badge: 'Step-by-Step'
    },
    {
      page: 'why-on-site',
      title: 'Why On-Site vs Local Shops',
      description: 'Discover why avoiding computer bazaar shops protects your confidential files and saves 2-3 days of downtime.',
      badge: '100% Privacy'
    },
    {
      page: 'technician',
      title: 'Meet Your Technician',
      description: 'Learn about Safiullah, a Computer Science & Cybersecurity student with 5+ years of practical diagnostics.',
      badge: 'CS & Cyber'
    },
    {
      page: 'faq',
      title: 'Services FAQ',
      description: 'Answers about base visit fees (Rs. 500), hardware procurement, SSD warranties, and emergency visits.',
      badge: 'Help & Rates'
    },
    {
      page: 'bulk-windows',
      title: 'Bulk Deployment for Labs',
      description: 'Need Windows 10/11 installed on 5 to 50+ PCs for a school, academy, or office? See dedicated bulk service.',
      badge: 'Institutions'
    },
    {
      page: 'contact',
      title: 'Book an Appointment',
      description: 'Ready for service? Send your device details and address for fast scheduling across Peshawar.',
      badge: 'Schedule Now'
    }
  ];

  return (
    <div className="py-6">
      <div className="mx-auto max-w-7xl px-4 sm:px-6">
        {/* Breadcrumb */}
        <Breadcrumb
          items={[{ label: 'Services', active: true }]}
          onNavigate={onNavigate}
        />

        {/* Page Header */}
        <div className="mt-4 mb-12 max-w-3xl">
          <div className="inline-flex items-center gap-2 rounded-full border border-blue-500/30 bg-blue-950/40 px-3 py-1 text-xs font-mono font-medium text-blue-300 mb-3">
            <Wrench className="h-3 w-3 text-blue-400" />
            <span>{pageBadge}</span>
          </div>
          <h1 className="text-3xl sm:text-4xl lg:text-5xl font-extrabold text-white tracking-tight">
            {pageTitle}
          </h1>
          <p className="mt-4 text-sm sm:text-base text-slate-400 leading-relaxed">
            {pageSubtitle}
          </p>

          {/* Filter Pills */}
          <div className="mt-6 flex flex-wrap items-center gap-2">
            <span className="text-xs font-mono text-slate-500 mr-2 flex items-center gap-1">
              <Filter className="h-3 w-3" /> Filter:
            </span>
            <button
              onClick={() => setFilterCategory('all')}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                filterCategory === 'all'
                  ? 'bg-blue-600 text-white font-semibold'
                  : 'bg-slate-900 text-slate-400 border border-slate-800 hover:text-slate-200'
              }`}
            >
              {servicesLoaded ? `All Services (${publishedServices.length})` : 'Loading services…'}
            </button>
            <button
              onClick={() => setFilterCategory('os')}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                filterCategory === 'os'
                  ? 'bg-blue-600 text-white font-semibold'
                  : 'bg-slate-900 text-slate-400 border border-slate-800 hover:text-slate-200'
              }`}
            >
              Windows & OS
            </button>
            <button
              onClick={() => setFilterCategory('hardware')}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                filterCategory === 'hardware'
                  ? 'bg-blue-600 text-white font-semibold'
                  : 'bg-slate-900 text-slate-400 border border-slate-800 hover:text-slate-200'
              }`}
            >
              SSD & Upgrades
            </button>
            <button
              onClick={() => setFilterCategory('diagnostics')}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                filterCategory === 'diagnostics'
                  ? 'bg-blue-600 text-white font-semibold'
                  : 'bg-slate-900 text-slate-400 border border-slate-800 hover:text-slate-200'
              }`}
            >
              BSOD & Recovery
            </button>
            <button
              onClick={() => setFilterCategory('commercial')}
              className={`rounded-lg px-3 py-1.5 text-xs font-medium transition-colors cursor-pointer ${
                filterCategory === 'commercial'
                  ? 'bg-blue-600 text-white font-semibold'
                  : 'bg-slate-900 text-slate-400 border border-slate-800 hover:text-slate-200'
              }`}
            >
              Offices & Labs
            </button>
          </div>
        </div>
      </div>

      {/* Services Grid — show the filtered list as-is; the old code silently
          fell back to the unfiltered list when a filter matched nothing,
          which hid broken filters instead of showing an empty state.
          While loading, show skeleton cards — never the "no services" text,
          which is what flashed "All Services (0)" on every visit. */}
      {!servicesLoaded ? (
        <ServicesList
          services={[]}
          loading
          onBookService={handleBook}
          onViewDeepDive={scrollToDeepDive}
          onViewAllServices={() => onNavigate('services')}
        />
      ) : filteredServices.length === 0 ? (
        <p className="text-center text-sm text-slate-400 py-10">
          No services in this category yet.
        </p>
      ) : (
        <ServicesList
          services={filteredServices}
          onBookService={handleBook}
          onViewDeepDive={scrollToDeepDive}
          onViewAllServices={() => onNavigate('services')}
        />
      )}

      {/* Technical Deep Dives */}
      <div className="space-y-12 mt-12">
        <div id="windows-installation">
          <DeepDiveWindows onBookThis={() => handleBook('windows-installation')} />
        </div>

        <div id="os-migration">
          <DeepDiveSSD onUpgradeToSSD={() => handleBook('os-migration')} />
        </div>

        <div id="data-recovery">
          <DeepDiveDataRecovery
            settings={settings}
            onBookRecovery={() => handleBook('data-recovery')}
          />
        </div>

        <div id="blue-screen">
          <DeepDiveBSOD onBookBSOD={() => handleBook('blue-screen')} />
        </div>
      </div>

      {/* Cross-Page Connection Hub */}
      <PageConnector
        currentPageTitle="Services"
        links={connectorLinks}
        onNavigate={onNavigate}
        whatsappNumber={settings.whatsappNumber}
      />
    </div>
  );
}
