import { useCallback, useEffect, useState } from 'react';
import { AdminDashboard } from './components/AdminDashboard.tsx';
import { PublicPortal } from './components/PublicPortal.tsx';
import { ResultsPage } from './components/ResultsPage.tsx';
import { VoterBallotFlow } from './components/VoterBallotFlow.tsx';
import { Candidate, ElectionConfig, ElectionStats } from './types/evoting.ts';

type PageRoute = 'home' | 'vote' | 'results' | 'admin';

export default function App() {
  const [route, setRoute] = useState<PageRoute>('home');
  const [overview, setOverview] = useState<{
    config: ElectionConfig;
    candidates: Candidate[];
    stats: ElectionStats;
  } | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState<string | null>(null);

  const fetchOverview = useCallback(async () => {
    try {
      const res = await fetch('/api/public/overview');
      if (!res.ok) throw new Error('Gagal memuat portal');
      const json = await res.json();
      setOverview(json);
      setLoadError(null);
    } catch {
      setLoadError('Tidak dapat terhubung ke layanan E-Voting DEMA AMALI Nasional.');
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    fetchOverview();
  }, [fetchOverview]);

  const navigateTo = (target: PageRoute, sectionId?: string) => {
    setRoute(target);
    if (sectionId) {
      setTimeout(() => {
        const el = document.getElementById(sectionId);
        if (el) el.scrollIntoView({ behavior: 'smooth' });
      }, 60);
    } else {
      window.scrollTo({ top: 0, behavior: 'smooth' });
    }
  };

  return (
    <div className="flex min-h-screen flex-col bg-[#FBF9F6] text-[#3A1D0F]">
      {/* Strict 1-row, 3-zone Top Bar Contract */}
      <header className="sticky top-0 z-30 border-b border-[#C8B7A4]/70 bg-[#FBF9F6]/95 backdrop-blur-sm">
        <div className="mx-auto flex max-w-6xl items-center justify-between gap-8 px-6 py-4">
          {/* Zone 1: Single-line Brand Wordmark */}
          <button
            type="button"
            onClick={() => navigateTo('home')}
            className="font-serif text-lg font-bold tracking-tight text-[#3A1D0F] whitespace-nowrap shrink-0"
          >
            KPU DEMA AMALI
          </button>

          {/* Zone 2: 4 concise single-line nav links */}
          <nav className="hidden items-center gap-6 text-sm font-medium text-[#3A1D0F]/75 md:flex">
            <button
              type="button"
              onClick={() => navigateTo('home')}
              className={`whitespace-nowrap shrink-0 transition-colors hover:text-[#3A1D0F] ${
                route === 'home' ? 'font-semibold text-[#3A1D0F] underline decoration-[#A98E70] decoration-2 underline-offset-4' : ''
              }`}
            >
              Beranda
            </button>
            <button
              type="button"
              onClick={() => navigateTo('home', 'kandidat')}
              className="whitespace-nowrap shrink-0 transition-colors hover:text-[#3A1D0F]"
            >
              Kandidat
            </button>
            <button
              type="button"
              onClick={() => navigateTo('results')}
              className={`whitespace-nowrap shrink-0 transition-colors hover:text-[#3A1D0F] ${
                route === 'results' ? 'font-semibold text-[#3A1D0F] underline decoration-[#A98E70] decoration-2 underline-offset-4' : ''
              }`}
            >
              Hasil Pemilihan
            </button>
            <button
              type="button"
              onClick={() => navigateTo('admin')}
              className={`whitespace-nowrap shrink-0 transition-colors hover:text-[#3A1D0F] ${
                route === 'admin' ? 'font-semibold text-[#3A1D0F] underline decoration-[#A98E70] decoration-2 underline-offset-4' : ''
              }`}
            >
              Admin KPU
            </button>
          </nav>

          {/* Zone 3: 1 Primary CTA */}
          <div className="flex items-center shrink-0">
            <button
              type="button"
              onClick={() => navigateTo('vote')}
              className="min-h-[40px] rounded-lg bg-[#3A1D0F] px-4 py-2 text-xs font-semibold text-[#FBF9F6] transition-colors hover:bg-[#522B17] whitespace-nowrap shrink-0"
            >
              Mulai Memilih
            </button>
          </div>
        </div>

        {/* Mobile sub-navigation row */}
        <div className="flex items-center justify-around border-t border-[#C8B7A4]/50 px-4 py-2 text-xs font-medium text-[#3A1D0F]/80 md:hidden">
          <button type="button" onClick={() => navigateTo('home')} className="px-2 py-1">
            Beranda
          </button>
          <button type="button" onClick={() => navigateTo('vote')} className="px-2 py-1">
            Bilik Suara
          </button>
          <button type="button" onClick={() => navigateTo('results')} className="px-2 py-1">
            Hasil
          </button>
          <button type="button" onClick={() => navigateTo('admin')} className="px-2 py-1">
            Admin KPU
          </button>
        </div>
      </header>

      {/* Main Content */}
      <main className="flex-1">
        {loading ? (
          <div className="mx-auto max-w-6xl space-y-6 px-6 py-16">
            <div className="h-10 w-80 animate-pulse rounded bg-[#C8B7A4]/40" />
            <div className="h-64 w-full animate-pulse rounded-xl bg-[#C8B7A4]/40" />
          </div>
        ) : loadError || !overview ? (
          <div className="mx-auto max-w-3xl px-6 py-16">
            <div className="rounded-xl border border-red-200 bg-red-50 p-6 text-sm text-red-900">
              {loadError || 'Gagal memuat data pemilihan.'}
            </div>
          </div>
        ) : (
          <>
            {route === 'home' && (
              <PublicPortal
                config={overview.config}
                candidates={overview.candidates}
                stats={overview.stats}
                onStartVote={() => navigateTo('vote')}
                onViewResults={() => navigateTo('results')}
              />
            )}
            {route === 'vote' && (
              <VoterBallotFlow
                config={overview.config}
                onVoteCompleted={fetchOverview}
                onBackHome={() => navigateTo('home')}
              />
            )}
            {route === 'results' && <ResultsPage config={overview.config} />}
            {route === 'admin' && <AdminDashboard onGlobalRefresh={fetchOverview} />}
          </>
        )}
      </main>

      {/* Quiet Institutional Footer */}
      <footer className="border-t border-[#A98E70]/40 bg-[#3A1D0F] text-[#C8B7A4]">
        <div className="mx-auto flex max-w-6xl flex-col items-start justify-between gap-6 px-6 py-9 text-xs sm:flex-row sm:items-center">
          <div className="flex items-center gap-4">
            <div className="flex shrink-0 items-center gap-2 rounded-lg bg-white p-1.5">
              <img
                src="/assets/aistudio/LOGO_DEMA_AMALI_d2cc6ec8.png"
                alt="Logo DEMA AMALI"
                referrerPolicy="no-referrer"
                className="h-9 w-9 object-contain"
              />
              <img
                src="/assets/aistudio/Logo_KPU_DA_302760b1.png"
                alt="Logo KPU DEMA AMALI"
                referrerPolicy="no-referrer"
                className="h-9 w-9 object-contain"
              />
            </div>
            <div>
              <p className="font-semibold text-[#FBF9F6]">
                Komisi Pemilihan Umum (KPU) DEMA AMALI Nasional
              </p>
              <p className="mt-1 text-[#C8B7A4]">
                Pemilihan Ketua Umum DEMA AMALI Nasional Periode 2026/2027 · Langsung, Umum, Bebas, Rahasia, Jujur, dan Adil.
              </p>
            </div>
          </div>
          <div className="flex items-center gap-5 font-medium">
            <button type="button" onClick={() => navigateTo('home')} className="transition-colors hover:text-[#FBF9F6]">
              Informasi Pemilihan
            </button>
            <button type="button" onClick={() => navigateTo('results')} className="transition-colors hover:text-[#FBF9F6]">
              Rekapitulasi Resmi
            </button>
            <button type="button" onClick={() => navigateTo('admin')} className="transition-colors hover:text-[#FBF9F6]">
              Portal Panitia
            </button>
          </div>
        </div>
      </footer>
    </div>
  );
}
