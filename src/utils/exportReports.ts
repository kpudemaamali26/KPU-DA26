import jsPDF from 'jspdf';
import autoTable from 'jspdf-autotable';
import * as XLSX from 'xlsx';
import { CandidateTally, ElectionStats, OfficialCorrection } from '../types/evoting.ts';

export function exportResultsToPdf(params: {
  title: string;
  subtitle: string;
  stats: ElectionStats;
  ranked: CandidateTally[];
  totalValidVotes: number;
  corrections?: OfficialCorrection[];
}): void {
  const doc = new jsPDF({ orientation: 'portrait', unit: 'mm', format: 'a4' });
  const generatedAt = new Date().toLocaleString('id-ID', {
    dateStyle: 'full',
    timeStyle: 'short',
  });

  doc.setFontSize(10);
  doc.setTextColor(30, 58, 138);
  doc.text('KOMISI PEMILIHAN UMUM (KPU) DEMA AMALI NASIONAL', 14, 18);

  doc.setFontSize(16);
  doc.setTextColor(15, 23, 42);
  doc.text('Berita Acara Rekapitulasi Hasil E-Voting', 14, 26);

  doc.setFontSize(10);
  doc.setTextColor(71, 85, 105);
  doc.text(`${params.title} — ${params.subtitle}`, 14, 33);
  doc.text(`Dicetak pada: ${generatedAt}`, 14, 39);

  doc.setDrawColor(203, 213, 225);
  doc.line(14, 43, 196, 43);

  autoTable(doc, {
    startY: 48,
    head: [['Indikator Statistik Pemilihan', 'Nilai Terukur']],
    body: [
      ['Total Mahasiswa Terdaftar (DPT)', String(params.stats.totalRegistered)],
      ['Total Pemilih Terverifikasi', String(params.stats.totalVerified)],
      ['Total Pemilih Menggunakan Hak Suara', String(params.stats.totalVoted)],
      ['Total Pemilih Belum Menggunakan Hak Suara', String(params.stats.totalNotVoted)],
      ['Persentase Partisipasi Pemilih', `${params.stats.participationRate}%`],
      ['Total Suara Sah Masuk', String(params.totalValidVotes)],
      ['Total Suara Tidak Sah', String(params.stats.invalidBallots)],
      ['Status Konsistensi Data (Pemilih vs Kotak Suara)', params.stats.consistencyOk ? 'KONSISTEN (1:1)' : 'PERLU PEMERIKSAAN'],
    ],
    theme: 'grid',
    headStyles: { fillColor: [30, 58, 138], textColor: 255, fontSize: 9 },
    styles: { fontSize: 9, cellPadding: 3 },
  });

  const afterSummaryY = (doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY || 110;

  autoTable(doc, {
    startY: afterSummaryY + 8,
    head: [['Peringkat', 'No. Urut', 'Nama Lengkap Calon', 'Asal Komisariat / Kampus', 'Jumlah Suara', 'Persentase']],
    body: params.ranked.map((c, idx) => [
      String(idx + 1),
      `0${c.ballotNumber}`,
      c.fullName,
      c.commissariat,
      String(c.votes),
      `${c.percentage}%`,
    ]),
    theme: 'striped',
    headStyles: { fillColor: [15, 23, 42], textColor: 255, fontSize: 9 },
    styles: { fontSize: 9, cellPadding: 3 },
  });

  if (params.corrections && params.corrections.length > 0) {
    const afterTallyY = (doc as unknown as { lastAutoTable?: { finalY: number } }).lastAutoTable?.finalY || 170;
    autoTable(doc, {
      startY: afterTallyY + 8,
      head: [['No. Berita Acara', 'Kandidat', 'Koreksi', 'Alasan Resmi', 'Waktu']],
      body: params.corrections.map((corr) => [
        corr.berita_acara_no,
        `No. 0${corr.ballot_number} ${corr.candidate_name}`,
        corr.delta_votes > 0 ? `+${corr.delta_votes}` : String(corr.delta_votes),
        corr.reason,
        new Date(corr.created_at).toLocaleString('id-ID'),
      ]),
      theme: 'grid',
      headStyles: { fillColor: [154, 52, 18], textColor: 255, fontSize: 8 },
      styles: { fontSize: 8, cellPadding: 2.5 },
    });
  }

  doc.save(`rekapitulasi-evoting-dema-amali-2026-2027.pdf`);
}

export function exportResultsToExcel(params: {
  stats: ElectionStats;
  ranked: CandidateTally[];
  totalValidVotes: number;
}): void {
  const wb = XLSX.utils.book_new();

  const tallySheetData = params.ranked.map((c, idx) => ({
    Peringkat: idx + 1,
    'Nomor Urut': `0${c.ballotNumber}`,
    'Nama Lengkap Calon': c.fullName,
    'Asal Komisariat / Perguruan Tinggi': c.commissariat,
    'Jumlah Suara Sah': c.votes,
    'Persentase (%)': c.percentage,
  }));

  const statsSheetData = [
    { Indikator: 'Total Pemilih Terdaftar (DPT)', Nilai: params.stats.totalRegistered },
    { Indikator: 'Total Pemilih Terverifikasi', Nilai: params.stats.totalVerified },
    { Indikator: 'Pemilih Sudah Memilih', Nilai: params.stats.totalVoted },
    { Indikator: 'Pemilih Belum Memilih', Nilai: params.stats.totalNotVoted },
    { Indikator: 'Tingkat Partisipasi (%)', Nilai: params.stats.participationRate },
    { Indikator: 'Total Suara Sah', Nilai: params.totalValidVotes },
    { Indikator: 'Total Suara Tidak Sah', Nilai: params.stats.invalidBallots },
    { Indikator: 'Konsistensi Pemilih vs Kotak Suara', Nilai: params.stats.consistencyOk ? 'KONSISTEN' : 'TIDAK KONSISTEN' },
  ];

  const wsTally = XLSX.utils.json_to_sheet(tallySheetData);
  const wsStats = XLSX.utils.json_to_sheet(statsSheetData);

  XLSX.utils.book_append_sheet(wb, wsTally, 'Perolehan Suara');
  XLSX.utils.book_append_sheet(wb, wsStats, 'Statistik Partisipasi');

  XLSX.writeFile(wb, `hasil-evoting-dema-amali-2026-2027.xlsx`);
}

export function downloadVoterImportTemplate(): void {
  const wb = XLSX.utils.book_new();
  const sampleRows = [
    {
      'Nama Lengkap': 'Contoh Mahasiswa Nusantara',
      Email: 'contoh.mahasiswa@kampus.ac.id',
      'Asal Komisariat': 'Komisariat Universitas Contoh Indonesia',
      NIM: '1234567890',
    },
  ];
  const ws = XLSX.utils.json_to_sheet(sampleRows);
  XLSX.utils.book_append_sheet(wb, ws, 'Template DPT');
  XLSX.writeFile(wb, 'template-impor-dpt-kpu-dema-amali.xlsx');
}
