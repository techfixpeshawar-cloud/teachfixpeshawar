import { MessageSquare, PhoneCall, Clock } from 'lucide-react';
import { SiteSettings } from '../types';
import { getWhatsAppLink } from '../utils/whatsapp';

interface FloatingContactBarProps {
  settings: SiteSettings;
}

/**
 * Fixed Call / WhatsApp bar at the bottom of every public page.
 * The live audit (2026-11-28) found no sticky contact bar on desktop or
 * mobile, so visitors who scrolled past the hero had no one-tap way to
 * reach Safiullah. Rendered inside AppShell only — never on admin pages.
 */
export function FloatingContactBar({ settings }: FloatingContactBarProps) {
  const whatsappUrl = getWhatsAppLink(
    settings.whatsappNumber,
    "Hello Safiullah! I have a computer problem and would like to ask about your on-site service in Peshawar."
  );
  const telHref = `tel:${(settings.phoneNumber || '').replace(/\s+/g, '')}`;

  return (
    <div
      className="fixed bottom-0 inset-x-0 z-50 border-t border-slate-800 bg-[#0b0f16]/95 backdrop-blur-md"
      role="navigation"
      aria-label="Quick contact"
    >
      <div className="mx-auto max-w-7xl px-3 sm:px-6 py-2.5 flex items-center gap-2 sm:gap-3">
        <span className="hidden md:flex items-center gap-1.5 text-[11px] font-mono text-slate-400 shrink-0">
          <Clock className="h-3.5 w-3.5 text-amber-400" />
          Mon–Sat 9:00 AM – 8:30 PM
        </span>
        <span className="hidden md:block text-[11px] font-mono text-slate-500 shrink-0">
          Need help now?
        </span>
        <div className="flex-1" />
        <a
          href={telHref}
          className="inline-flex items-center justify-center gap-2 rounded-xl bg-blue-600 hover:bg-blue-500 px-4 sm:px-5 py-2.5 text-xs font-bold text-white shadow-lg transition-colors"
        >
          <PhoneCall className="h-4 w-4" />
          <span>Call {settings.phoneNumber}</span>
        </a>
        <a
          href={whatsappUrl}
          target="_blank"
          rel="noopener noreferrer"
          className="inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 hover:bg-emerald-500 px-4 sm:px-5 py-2.5 text-xs font-bold text-white shadow-lg transition-colors"
        >
          <MessageSquare className="h-4 w-4" />
          <span>WhatsApp</span>
        </a>
      </div>
    </div>
  );
}
