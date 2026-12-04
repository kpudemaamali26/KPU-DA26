import React, { useEffect, useState } from 'react';
import {
  ArcElement,
  BarElement,
  CategoryScale,
  Chart as ChartJS,
  Legend,
  LinearScale,
  Tooltip,
} from 'chart.js';
import { Bar, Pie } from 'react-chartjs-2';
import { Award, CheckCircle2, Download, FileSpreadsheet, Lock, RefreshCw } from 'lucide-react';
import { ElectionConfig, PublicResultsResponse } from '../types/evoting.ts';
import { exportResultsToExcel, exportResultsToPdf } from '../utils/exportReports.ts';

ChartJS.register(CategoryScale, LinearScale, BarElement, ArcElement, Tooltip, Legend);

interface ResultsPageProps {
  config: ElectionConfig;
}

const CHART_COLORS = ['#3A1D0F', '#A98E70', '#6E4730', '#C8B7A4', '#8A6D4E'];

export const ResultsPage: React.FC<ResultsPageProps> = ({ config }) => {
  const [data, setData] = useState<PublicResultsResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadResults = async () => {
    setLoading(true);
    setError(null);
    try {
      const res = await fetch('/api/public/results');
      const json = (await res.json()) as PublicResultsResponse;
      setData(json);
    } catch {
      setError('Gagal memuat data hasil pemilihan dari server.');
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    loadResults();
  }, []);

  if (loading) {
    return (
      <div className="mx-auto max-w-6xl px-6 py-16">
        <div className="space-y-4">
          <div className="h-8 w-72 animate-pulse rounded bg-[#E6DCD0]" />
          <div className="h-48 w-full animate-pulse rounded-xl bg-[#E6DCD0]" />
        </div>
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="mx-auto max-w-4xl px-6 py-16">
        <div className="rounded-xl border border-red-200 bg-red-50 p-6 text-sm text-red-900">
          {error || 'Data hasil pemilihan tidak tersedia.'}
        </div>
      </div>
    );
  }

  if (!data.published) {
    return (
      <div className="mx-auto max-w-4xl px-6 py-16 space-y-8">
        <div className="rounded-xl border border-[#C8B7A4] bg-white p-8">
          <div className="flex items-start gap-4">
            <Lock className="mt-1 h-7 w-7 shrink-0 text-[#3A1D0F]" />
            <div>
              <p className="text-xs font-semibold tracking-widest text-[#7A5E42]">Rekapitulasi Resmi KPU DEMA AMALI</p>
              <h1 className="mt-2 font-serif text-3xl font-semibold text-[#3A1D0F]">
                Pengumuman Hasil Pemilihan Belum Dibuka
              </h1>
              <p className="mt-3 text-sm leading-relaxed text-[#5C412E]">
                {data.message} Perolehan suara masing-masing kandidat dijaga kerahasiaannya hingga rapat pleno resmi KPU membuka publikasi hasil pemilihan.
              </p>
            </div>
          </div>

          <div className="mt-8 grid grid-cols-1 divide-y divide-[#C8B7A4] rounded-xl border border-[#C8B7A4] bg-[#F4EFEA] sm:grid-cols-3 sm:divide-x sm:divide-y-0">
            <div className="p-5">
              <p className="text-xs text-[#7A5E42]">Pemilih Terdaftar (DPT)</p>
              <p className="mt-1 font-mono text-2xl font-semibold text-[#3A1D0F] tabular-nums">
                {data.stats.totalRegistered.toLocaleString('id-ID')}
              </p>
            </div>
            <div className="p-5">
              <p className="text-xs text-[#7A5E42]">Sudah Menggunakan Hak Suara</p>
              <p className="mt-1 font-mono text-2xl font-semibold text-[#3A1D0F] tabular-nums">
                {data.stats.totalVoted.toLocaleString('id-ID')}
              </p>
            </div>
            <div className="p-5">
              <p className="text-xs text-[#7A5E42]">Tingkat Partisipasi</p>
              <p className="mt-1 font-mono text-2xl font-semibold text-[#3A1D0F] tabular-nums">
                {data.stats.participationRate}%
              </p>
            </div>
          </div>

          <div className="mt-6 flex justify-end">
            <button
              type="button"
              onClick={loadResults}
              className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-[#A98E70] bg-white px-4 py-2 text-xs font-semibold text-[#3A1D0F] hover:bg-[#F4EFEA]"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Periksa Status Pengumuman
            </button>
          </div>
        </div>
      </div>
    );
  }

  const ranked = data.ranked || [];
  const totalValidVotes = data.totalValidVotes || 0;
  const leader = data.leader;

  const labels = ranked.map((c) => `0${c.ballotNumber}. ${c.fullName}`);
  const votesSeries = ranked.map((c) => c.votes);
  const bgColors = ranked.map((_, idx) => CHART_COLORS[idx % CHART_COLORS.length]);

  const barData = {
    labels,
    datasets: [
      {
        label: 'Perolehan Suara Sah',
        data: votesSeries,
        backgroundColor: bgColors,
        borderRadius: 6,
      },
    ],
  };

  const pieData = {
    labels: ranked.map((c) => `0${c.ballotNumber}. ${c.fullName} (${c.percentage}%)`),
    datasets: [
      {
        data: totalValidVotes > 0 ? votesSeries : ranked.map(() => 1),
        backgroundColor: bgColors,
        borderColor: '#FFFFFF',
        borderWidth: 2,
      },
    ],
  };

  return (
    <div className="mx-auto max-w-6xl space-y-10 px-6 py-12">
      {/* Header + Export Actions */}
      <div className="flex flex-col justify-between gap-6 border-b border-[#C8B7A4] pb-6 md:flex-row md:items-end">
        <div>
          <p className="text-xs font-semibold tracking-widest text-[#7A5E42]">
            Hasil Resmi KPU DEMA AMALI Nasional
          </p>
          <h1 className="mt-2 font-serif text-3xl font-semibold text-[#3A1D0F]">
            Rekapitulasi Perolehan Suara Pemilihan Ketua Umum
          </h1>
          <p className="mt-1 text-sm text-[#5C412E]">{config.subtitle}</p>
        </div>

        <div className="flex flex-wrap items-center gap-3 shrink-0">
          <button
            type="button"
            onClick={() =>
              exportResultsToPdf({
                title: config.title,
                subtitle: config.subtitle,
                stats: data.stats,
                ranked,
                totalValidVotes,
                corrections: data.corrections,
              })
            }
            className="inline-flex min-h-[42px] items-center gap-2 rounded-lg bg-[#3A1D0F] px-4 py-2 text-xs font-semibold text-[#FBF9F6] hover:bg-[#522B17] whitespace-nowrap shrink-0"
          >
            <Download className="h-4 w-4 text-[#C8B7A4]" />
            Unduh PDF Resmi
          </button>
          <button
            type="button"
            onClick={() =>
              exportResultsToExcel({
                stats: data.stats,
                ranked,
                totalValidVotes,
              })
            }
            className="inline-flex min-h-[42px] items-center gap-2 rounded-lg border border-[#A98E70] bg-white px-4 py-2 text-xs font-semibold text-[#3A1D0F] hover:bg-[#F4EFEA] whitespace-nowrap shrink-0"
          >
            <FileSpreadsheet className="h-4 w-4 text-[#7A5E42]" />
            Unduh Excel (.xlsx)
          </button>
        </div>
      </div>

      {/* Winner Spotlight */}
      {leader && (
        <div className="flex flex-col items-start justify-between gap-6 rounded-xl border border-[#A98E70] bg-[#3A1D0F] p-6 text-[#FBF9F6] sm:flex-row sm:items-center">
          <div className="flex items-center gap-5">
            <img
              src={leader.photoUrl}
              alt={leader.fullName}
              referrerPolicy="no-referrer"
              className="h-24 w-20 shrink-0 rounded-lg border border-[#A98E70]/60 object-cover object-top"
            />
            <div>
              <p className="inline-flex items-center gap-1.5 text-xs font-semibold text-[#C8B7A4]">
                <Award className="h-4 w-4 text-[#A98E70]" />
                Perolehan Suara Terbanyak
              </p>
              <h2 className="mt-1 font-serif text-2xl font-semibold text-[#FBF9F6]">
                0{leader.ballotNumber}. {leader.fullName}
              </h2>
              <p className="mt-0.5 text-xs text-[#C8B7A4]">{leader.commissariat}</p>
            </div>
          </div>
          <div className="text-left sm:text-right">
            <p className="font-mono text-3xl font-semibold text-[#FBF9F6] tabular-nums">
              {leader.percentage}%
            </p>
            <p className="mt-1 font-mono text-xs text-[#C8B7A4] tabular-nums">
              {leader.votes.toLocaleString('id-ID')} dari {totalValidVotes.toLocaleString('id-ID')} suara sah
            </p>
          </div>
        </div>
      )}

      {/* 4-Column Accountability KPIs */}
      <div className="grid grid-cols-1 divide-y divide-[#C8B7A4] rounded-xl border border-[#C8B7A4] bg-white sm:grid-cols-2 sm:divide-x sm:divide-y-0 lg:grid-cols-4">
        <div className="p-6">
          <p className="text-xs text-[#7A5E42]">Total Suara Masuk (Sah)</p>
          <p className="mt-2 font-mono text-2xl font-semibold text-[#3A1D0F] tabular-nums">
            {totalValidVotes.toLocaleString('id-ID')}
          </p>
          <p className="mt-1 text-xs text-[#7A5E42]">
            Tidak sah: <span className="font-mono tabular-nums">{data.stats.invalidBallots}</span>
          </p>
        </div>
        <div className="p-6">
          <p className="text-xs text-[#7A5E42]">Partisipasi Pemilih</p>
          <p className="mt-2 font-mono text-2xl font-semibold text-[#3A1D0F] tabular-nums">
            {data.stats.participationRate}%
          </p>
          <p className="mt-1 text-xs text-[#7A5E42]">
            <span className="font-mono tabular-nums">{data.stats.totalVoted}</span> /{' '}
            <span className="font-mono tabular-nums">{data.stats.totalRegistered}</span> DPT
          </p>
        </div>
        <div className="p-6">
          <p className="text-xs text-[#7A5E42]">Belum Menggunakan Hak Suara</p>
          <p className="mt-2 font-mono text-2xl font-semibold text-[#3A1D0F] tabular-nums">
            {data.stats.totalNotVoted.toLocaleString('id-ID')}
          </p>
          <p className="mt-1 text-xs text-[#7A5E42]">Mahasantri terdaftar DPT</p>
        </div>
        <div className="p-6">
          <p className="text-xs text-[#7A5E42]">Audit Konsistensi Sistem</p>
          <p className="mt-2 inline-flex items-center gap-1.5 text-base font-semibold text-[#14532D]">
            <CheckCircle2 className="h-5 w-5" />
            {data.stats.consistencyOk ? 'Konsisten 1:1' : 'Terdapat Selisih'}
          </p>
          <p className="mt-1 text-xs text-[#7A5E42]">Pemilih memilih = Surat suara masuk</p>
        </div>
      </div>

      {/* Bar Chart & Pie Chart */}
      <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
        <div className="rounded-xl border border-[#C8B7A4] bg-white p-6 lg:col-span-7">
          <h3 className="font-serif text-lg font-semibold text-[#3A1D0F]">
            Diagram Batang Perolehan Suara
          </h3>
          <p className="mt-1 text-xs text-[#7A5E42]">Perbandingan jumlah suara sah masing-masing kandidat.</p>
          <div className="mt-6 h-72">
            <Bar
              data={barData}
              options={{
                responsive: true,
                maintainAspectRatio: false,
                plugins: { legend: { display: false } },
                scales: {
                  y: { beginAtZero: true, ticks: { precision: 0 } },
                },
              }}
            />
          </div>
        </div>

        <div className="rounded-xl border border-[#C8B7A4] bg-white p-6 lg:col-span-5">
          <h3 className="font-serif text-lg font-semibold text-[#3A1D0F]">
            Diagram Lingkaran Proporsi Suara
          </h3>
          <p className="mt-1 text-xs text-[#7A5E42]">
            Persentase = (Jumlah suara kandidat / Total suara sah) × 100%
          </p>
          <div className="mt-6 h-72">
            <Pie
              data={pieData}
              options={{
                responsive: true,
                maintainAspectRatio: false,
                plugins: {
                  legend: { position: 'bottom', labels: { boxWidth: 12, font: { size: 11 } } },
                },
              }}
            />
          </div>
        </div>
      </div>

      {/* Peringkat & Tabel Rincian Resmi */}
      <div className="overflow-hidden rounded-xl border border-[#C8B7A4] bg-white">
        <div className="border-b border-[#C8B7A4] bg-[#F4EFEA] px-6 py-4">
          <h3 className="font-serif text-lg font-semibold text-[#3A1D0F]">
            Peringkat Perolehan Suara Kandidat
          </h3>
        </div>
        <div className="overflow-x-auto">
          <table className="w-full text-left text-sm">
            <thead className="border-b border-[#C8B7A4] bg-[#FBF9F6] text-xs font-semibold text-[#7A5E42]">
              <tr>
                <th className="px-6 py-3.5">Peringkat</th>
                <th className="px-6 py-3.5">No. Urut</th>
                <th className="px-6 py-3.5">Nama Lengkap Calon</th>
                <th className="px-6 py-3.5">Asal Komisariat / Kampus</th>
                <th className="px-6 py-3.5 text-right">Jumlah Suara</th>
                <th className="px-6 py-3.5 text-right">Persentase</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-[#E6DCD0]">
              {ranked.map((c, idx) => (
                <tr key={c.id} className="hover:bg-[#F4EFEA]/60">
                  <td className="px-6 py-4 font-mono font-semibold text-[#3A1D0F] tabular-nums">
                    #{idx + 1}
                  </td>
                  <td className="px-6 py-4 font-mono text-[#5C412E] tabular-nums">0{c.ballotNumber}</td>
                  <td className="px-6 py-4 font-semibold text-[#3A1D0F]">{c.fullName}</td>
                  <td className="px-6 py-4 text-[#5C412E]">{c.commissariat}</td>
                  <td className="px-6 py-4 text-right font-mono font-semibold text-[#3A1D0F] tabular-nums">
                    {c.votes.toLocaleString('id-ID')}
                  </td>
                  <td className="px-6 py-4 text-right font-mono font-semibold text-[#3A1D0F] tabular-nums">
                    {c.percentage}%
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* Catatan Koreksi Pleno Resmi bila ada */}
      {data.corrections && data.corrections.length > 0 && (
        <div className="rounded-xl border border-[#C8B7A4] bg-white p-6">
          <h3 className="font-serif text-lg font-semibold text-[#3A1D0F]">
            Catatan Koreksi Resmi Pleno KPU
          </h3>
          <div className="mt-4 divide-y divide-[#E6DCD0]">
            {data.corrections.map((corr, i) => (
              <div key={i} className="py-3 text-sm">
                <p className="font-semibold text-[#3A1D0F]">
                  Berita Acara {corr.berita_acara_no} — Calon 0{corr.ballot_number} ({corr.candidate_name}):{' '}
                  <span className="font-mono">{corr.delta_votes > 0 ? `+${corr.delta_votes}` : corr.delta_votes}</span> suara
                </p>
                <p className="mt-1 text-xs text-[#5C412E]">{corr.reason}</p>
              </div>
            ))}
          </div>
        </div>
      )}
    </div>
  );
};
