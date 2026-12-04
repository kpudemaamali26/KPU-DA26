import React, { useState } from 'react';
import { ArrowRight, Calendar, CheckCircle2, ChevronDown, ChevronUp, FileText, Lock, ShieldCheck } from 'lucide-react';
import { Candidate, ElectionConfig, ElectionStats } from '../types/evoting.ts';

interface PublicPortalProps {
  config: ElectionConfig;
  candidates: Candidate[];
  stats: ElectionStats;
  onStartVote: () => void;
  onViewResults: () => void;
}

const LOGO_DEMA = '/assets/aistudio/LOGO_DEMA_AMALI_d2cc6ec8.png';
const LOGO_KPU = '/assets/aistudio/Logo_KPU_DA_302760b1.png';
const HERO_BANNER = '/src/assets/images/hero_pemilihan_amali_1796393229475.jpg';

const STATUS_LABEL_MAP: Record<ElectionConfig['status'], string> = {
  upcoming: 'Persiapan & Verifikasi DPT',
  active: 'Pemungutan Suara Sedang Berlangsung',
  closed: 'Pemungutan Suara Ditutup',
};

export const PublicPortal: React.FC<PublicPortalProps> = ({
  config,
  candidates,
  stats,
  onStartVote,
  onViewResults,
}) => {
  const [expandedCandidateId, setExpandedCandidateId] = useState<number | null>(
    candidates.length > 0 ? candidates[0].id : null
  );
  const [heroImgFailed, setHeroImgFailed] = useState(false);

  return (
    <div className="space-y-20 pb-20">
      {/* Institutional Hero Split */}
      <section className="border-b border-[#C8B7A4]/70 bg-[#FBF9F6]">
        <div className="mx-auto max-w-6xl px-6 py-12 lg:py-16">
          {/* Institutional Seal Bar inside Hero */}
          <div className="mb-10 flex flex-wrap items-center gap-6 rounded-xl border border-[#C8B7A4] bg-[#F4EFEA] px-6 py-4">
            <div className="flex items-center gap-3.5">
              <div className="h-14 w-14 shrink-0 overflow-hidden rounded-lg border border-[#C8B7A4] bg-white p-1">
                <img
                  src={LOGO_DEMA}
                  alt="Logo Resmi DEMA AMALI Nasional"
                  referrerPolicy="no-referrer"
                  className="h-full w-full object-contain"
                />
              </div>
              <div>
                <p className="text-xs font-medium tracking-wide text-[#73593E]">Organisasi Induk</p>
                <p className="text-sm font-semibold text-[#3A1D0F]">{config.orgName}</p>
              </div>
            </div>
            <span className="hidden h-9 w-px bg-[#C8B7A4] sm:block" aria-hidden="true" />
            <div className="flex items-center gap-3.5">
              <div className="h-14 w-14 shrink-0 overflow-hidden rounded-lg border border-[#C8B7A4] bg-white p-1">
                <img
                  src={LOGO_KPU}
                  alt="Logo Resmi KPU DEMA AMALI"
                  referrerPolicy="no-referrer"
                  className="h-full w-full object-contain"
                />
              </div>
              <div>
                <p className="text-xs font-medium tracking-wide text-[#73593E]">Penyelenggara Resmi</p>
                <p className="text-sm font-semibold text-[#3A1D0F]">{config.organizerName}</p>
              </div>
            </div>
          </div>

          <div className="grid grid-cols-1 items-stretch gap-10 lg:grid-cols-12">
            <div className="flex flex-col justify-between space-y-6 lg:col-span-6">
              <div className="space-y-4">
                <p className="text-xs font-semibold tracking-widest text-[#7A5E42]">
                  {STATUS_LABEL_MAP[config.status]}
                  <span className="mx-2 text-[#A98E70]">/</span>
                  Periode 2026/2027
                </p>
                <h1 className="font-serif text-3xl font-semibold leading-tight tracking-tight text-[#3A1D0F] text-balance sm:text-4xl lg:text-5xl">
                  {config.title}
                </h1>
                <p className="text-base font-medium text-[#5C3A24]">{config.subtitle}</p>
                <p className="max-w-xl text-sm leading-relaxed text-[#4E3524] sm:text-base">
                  Penyelenggaraan demokrasi mahasantri tingkat nasional secara elektronik yang menjamin asas Langsung, Umum, Bebas, Rahasia, Jujur, dan Adil dengan prinsip satu pemilih satu suara.
                </p>
              </div>

              <div className="flex flex-wrap items-center gap-4 pt-2">
                <button
                  type="button"
                  onClick={onStartVote}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-[#3A1D0F] px-6 py-3 text-sm font-semibold text-[#FBF9F6] transition-colors hover:bg-[#522B17] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3A1D0F] whitespace-nowrap shrink-0"
                >
                  Verifikasi & Gunakan Hak Pilih
                  <ArrowRight className="h-4 w-4 text-[#C8B7A4]" />
                </button>
                <button
                  type="button"
                  onClick={onViewResults}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-[#A98E70] bg-white px-5 py-3 text-sm font-semibold text-[#3A1D0F] transition-colors hover:bg-[#F4EFEA] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#A98E70] whitespace-nowrap shrink-0"
                >
                  Lihat Hasil Pemilihan
                </button>
              </div>
            </div>

            <div className="lg:col-span-6">
              <div className="relative h-full min-h-[280px] overflow-hidden rounded-xl border border-[#C8B7A4] bg-[#F4EFEA]">
                {!heroImgFailed ? (
                  <img
                    src={HERO_BANNER}
                    alt="Suasana Kongres Nasional dan Bilik Suara DEMA AMALI"
                    referrerPolicy="no-referrer"
                    onError={() => setHeroImgFailed(true)}
                    className="h-full w-full object-cover lg:h-full"
                  />
                ) : (
                  <div className="flex h-full min-h-[280px] flex-col items-center justify-center bg-[#F4EFEA] p-8 text-center">
                    <ShieldCheck className="mb-3 h-10 w-10 text-[#3A1D0F]" />
                    <p className="font-serif text-lg font-semibold text-[#3A1D0F]">Portal Resmi Pemilihan Nasional</p>
                    <p className="mt-1 text-xs text-[#73593E]">Komisi Pemilihan Umum DEMA AMALI</p>
                  </div>
                )}
                <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-[#241108]/90 via-[#3A1D0F]/50 to-transparent p-6 text-[#FBF9F6]">
                  <p className="text-xs font-medium tracking-wide text-[#C8B7A4]">
                    Kerahasiaan Terjamin · Audit Independen · Satu Mahasiswa Satu Suara
                  </p>
                </div>
              </div>
            </div>
          </div>

          {/* 4-Column KPI Participation & Accountability Strip */}
          <div className="mt-12 grid grid-cols-1 divide-y divide-[#A98E70]/30 rounded-xl border border-[#A98E70]/50 bg-[#3A1D0F] text-[#FBF9F6] sm:grid-cols-2 sm:divide-x sm:divide-y-0 lg:grid-cols-4">
            <div className="p-6">
              <p className="text-xs font-medium text-[#C8B7A4]">Pemilih Terdaftar (DPT)</p>
              <p className="mt-2 font-mono text-2xl font-semibold text-[#FBF9F6] tabular-nums">
                {stats.totalRegistered.toLocaleString('id-ID')}
              </p>
              <p className="mt-1 text-xs text-[#A98E70]">Mahasantri disahkan KPU</p>
            </div>
            <div className="p-6">
              <p className="text-xs font-medium text-[#C8B7A4]">Sudah Menggunakan Hak Pilih</p>
              <p className="mt-2 font-mono text-2xl font-semibold text-[#FBF9F6] tabular-nums">
                {stats.totalVoted.toLocaleString('id-ID')}
              </p>
              <p className="mt-1 text-xs text-[#A98E70]">
                Belum memilih: <span className="font-mono text-[#C8B7A4] tabular-nums">{stats.totalNotVoted.toLocaleString('id-ID')}</span>
              </p>
            </div>
            <div className="p-6">
              <p className="text-xs font-medium text-[#C8B7A4]">Tingkat Partisipasi</p>
              <p className="mt-2 font-mono text-2xl font-semibold text-[#FBF9F6] tabular-nums">
                {stats.participationRate}%
              </p>
              <p className="mt-1 text-xs text-[#A98E70]">Dihitung langsung dari basis data</p>
            </div>
            <div className="p-6">
              <p className="text-xs font-medium text-[#C8B7A4]">Integritas Kotak Suara</p>
              <p className="mt-2 font-mono text-2xl font-semibold text-[#FBF9F6] tabular-nums">
                {stats.validBallots.toLocaleString('id-ID')} Suara
              </p>
              <p className="mt-1 text-xs text-[#A98E70]">
                {stats.consistencyOk ? 'Terverifikasi konsisten (1:1)' : 'Menunggu sinkronisasi audit'}
              </p>
            </div>
          </div>
        </div>
      </section>

      {/* Profil Calon Ketua Umum */}
      <section id="kandidat" className="mx-auto max-w-6xl px-6">
        <div className="mb-10 flex flex-col justify-between gap-4 border-b border-[#C8B7A4] pb-6 sm:flex-row sm:items-end">
          <div>
            <p className="text-xs font-semibold tracking-widest text-[#7A5E42]">01. Daftar Kandidat Resmi</p>
            <h2 className="mt-2 font-serif text-3xl font-semibold tracking-tight text-[#3A1D0F]">
              Calon Ketua Umum DEMA AMALI Nasional
            </h2>
          </div>
          <p className="max-w-md text-sm text-[#5C412E]">
            Pelajari rekam jejak, visi, dan misi masing-masing calon sebelum memasuki bilik suara elektronik.
          </p>
        </div>

        <div className="grid grid-cols-1 gap-8 lg:grid-cols-3">
          {candidates.map((candidate) => {
            const isExpanded = expandedCandidateId === candidate.id;
            return (
              <article
                key={candidate.id}
                className="flex flex-col overflow-hidden rounded-xl border border-[#C8B7A4] bg-white"
              >
                <div className="relative aspect-[3/4] w-full overflow-hidden bg-[#F4EFEA]">
                  <img
                    src={candidate.photoUrl}
                    alt={`Foto Resmi Calon Nomor Urut 0${candidate.ballotNumber} ${candidate.fullName}`}
                    referrerPolicy="no-referrer"
                    className="h-full w-full object-cover object-top"
                  />
                  <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-[#241108]/90 via-[#3A1D0F]/45 to-transparent p-5 text-[#FBF9F6]">
                    <p className="font-mono text-xs font-medium tracking-wider text-[#C8B7A4]">
                      Calon Nomor Urut 0{candidate.ballotNumber}
                    </p>
                    <h3 className="mt-1 font-serif text-xl font-semibold leading-snug text-[#FBF9F6]">
                      {candidate.fullName}
                    </h3>
                  </div>
                </div>

                <div className="flex flex-1 flex-col justify-between space-y-5 p-6">
                  <div className="space-y-3">
                    <p className="text-xs font-semibold text-[#7A5E42]">
                      {candidate.commissariat}
                    </p>
                    <p className="text-sm leading-relaxed text-[#4E3524]">{candidate.shortBio}</p>

                    <div className="border-t border-[#E6DCD0] pt-4">
                      <p className="text-xs font-semibold tracking-wide text-[#3A1D0F]">Visi Utama</p>
                      <p className="mt-1.5 text-sm leading-relaxed text-[#4E3524]">{candidate.vision}</p>
                    </div>

                    {isExpanded && (
                      <div className="border-t border-[#E6DCD0] pt-4">
                        <p className="text-xs font-semibold tracking-wide text-[#3A1D0F]">Misi Program Kerja</p>
                        <ol className="mt-2 list-decimal space-y-1.5 pl-4 text-sm leading-relaxed text-[#4E3524]">
                          {candidate.missions.map((m, idx) => (
                            <li key={idx}>{m}</li>
                          ))}
                        </ol>
                      </div>
                    )}
                  </div>

                  <button
                    type="button"
                    onClick={() => setExpandedCandidateId(isExpanded ? null : candidate.id)}
                    className="inline-flex min-h-[40px] w-full items-center justify-between rounded-lg border border-[#C8B7A4] bg-[#F4EFEA] px-4 py-2 text-xs font-semibold text-[#3A1D0F] transition-colors hover:bg-[#C8B7A4]/35"
                  >
                    <span>{isExpanded ? 'Tutup Rincian Misi' : 'Lihat Rincian Misi Lengkap'}</span>
                    {isExpanded ? <ChevronUp className="h-4 w-4" /> : <ChevronDown className="h-4 w-4" />}
                  </button>
                </div>
              </article>
            );
          })}
        </div>
      </section>

      {/* Jadwal & Tata Cara Pemungutan Suara */}
      <section className="mx-auto max-w-6xl px-6">
        <div className="grid grid-cols-1 gap-12 lg:grid-cols-12">
          {/* Jadwal & Tahapan */}
          <div className="space-y-6 lg:col-span-7">
            <div className="border-b border-[#C8B7A4] pb-4">
              <p className="text-xs font-semibold tracking-widest text-[#7A5E42]">02. Linimasa Penyelenggaraan</p>
              <h2 className="mt-2 font-serif text-2xl font-semibold text-[#3A1D0F]">
                Jadwal dan Tahapan Pemilihan
              </h2>
            </div>

            <div className="divide-y divide-[#E6DCD0] rounded-xl border border-[#C8B7A4] bg-white">
              {config.schedule.map((item) => (
                <div key={item.stage} className="flex flex-col gap-2 p-5 sm:flex-row sm:items-start sm:gap-6">
                  <div className="font-mono text-sm font-semibold text-[#7A5E42] tabular-nums sm:w-10">
                    {item.stage}
                  </div>
                  <div className="flex-1 space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="text-sm font-semibold text-[#3A1D0F]">{item.title}</h3>
                      <span className="inline-flex items-center gap-1.5 text-xs font-medium text-[#7A5E42]">
                        <Calendar className="h-3.5 w-3.5" />
                        {item.period}
                      </span>
                    </div>
                    <p className="text-sm leading-relaxed text-[#5C412E]">{item.description}</p>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Tata Cara Pemungutan Suara */}
          <div className="space-y-6 lg:col-span-5">
            <div className="border-b border-[#C8B7A4] pb-4">
              <p className="text-xs font-semibold tracking-widest text-[#7A5E42]">03. Panduan Pemilih</p>
              <h2 className="mt-2 font-serif text-2xl font-semibold text-[#3A1D0F]">
                Tata Cara Pemungutan Suara
              </h2>
            </div>

            <div className="rounded-xl border border-[#C8B7A4] bg-white p-6">
              <ol className="space-y-4">
                {config.rules.map((rule, index) => (
                  <li key={index} className="flex items-start gap-3.5">
                    <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md bg-[#3A1D0F] font-mono text-xs font-semibold text-[#FBF9F6] tabular-nums">
                      {index + 1}
                    </span>
                    <span className="text-sm leading-relaxed text-[#4E3524]">{rule}</span>
                  </li>
                ))}
              </ol>

              <div className="mt-6 border-t border-[#E6DCD0] pt-5">
                <div className="flex items-start gap-3 text-xs leading-relaxed text-[#5C412E]">
                  <Lock className="mt-0.5 h-4 w-4 shrink-0 text-[#3A1D0F]" />
                  <span>
                    Identitas pemilih dan pilihan kandidat disimpan pada tabel basis data yang terpisah secara struktural untuk menjaga kerahasiaan mutlak setiap pemilih.
                  </span>
                </div>
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Pengumuman Resmi KPU */}
      <section className="mx-auto max-w-6xl px-6">
        <div className="mb-8 border-b border-[#C8B7A4] pb-4">
          <p className="text-xs font-semibold tracking-widest text-[#7A5E42]">04. Informasi Resmi</p>
          <h2 className="mt-2 font-serif text-2xl font-semibold text-[#3A1D0F]">
            Pengumuman Komisi Pemilihan Umum (KPU) DEMA AMALI
          </h2>
        </div>

        <div className="grid grid-cols-1 gap-6 md:grid-cols-3">
          {config.announcements.map((ann) => (
            <article key={ann.id} className="flex flex-col justify-between rounded-xl border border-[#C8B7A4] bg-white p-6">
              <div>
                <p className="flex items-center gap-2 text-xs font-medium text-[#7A5E42]">
                  <FileText className="h-3.5 w-3.5" />
                  <span>{ann.date}</span>
                </p>
                <h3 className="mt-3 text-base font-semibold leading-snug text-[#3A1D0F]">{ann.title}</h3>
                <p className="mt-2.5 text-sm leading-relaxed text-[#5C412E]">{ann.body}</p>
              </div>
              <div className="mt-5 flex items-center gap-1.5 border-t border-[#E6DCD0] pt-4 text-xs font-semibold text-[#3A1D0F]">
                <CheckCircle2 className="h-3.5 w-3.5 text-[#7A5E42]" />
                <span>Terverifikasi KPU DEMA AMALI</span>
              </div>
            </article>
          ))}
        </div>
      </section>
    </div>
  );
};
