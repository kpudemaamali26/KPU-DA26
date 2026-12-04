import { CandidateTally, ElectionStats, VoterRecord } from '../types/evoting.ts';

export interface SpreadsheetSheetInfo {
  sheetId: number;
  title: string;
  rowCount: number;
}

export interface SpreadsheetMeta {
  spreadsheetId: string;
  title: string;
  sheets: SpreadsheetSheetInfo[];
}

export interface ParsedDptRow {
  fullName: string;
  email: string;
  commissariat: string;
  nim: string;
}

export class SheetsApiAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SheetsApiAuthError';
  }
}

export function extractSpreadsheetId(urlOrId: string): string | null {
  const trimmed = urlOrId.trim();
  if (!trimmed) return null;

  const urlMatch = trimmed.match(/\/spreadsheets\/d\/([a-zA-Z0-9-_]+)/);
  if (urlMatch && urlMatch[1]) {
    return urlMatch[1];
  }

  if (/^[a-zA-Z0-9-_]{20,}$/.test(trimmed)) {
    return trimmed;
  }

  return null;
}

function quoteSheetName(name: string): string {
  return `'${name.replace(/'/g, "''")}'`;
}

async function handleGoogleApiResponse<T>(res: Response, fallbackMessage: string): Promise<T> {
  if (res.status === 401) {
    throw new SheetsApiAuthError('Sesi akses Google Sheets berakhir. Silakan masuk ulang dengan akun Google Anda.');
  }
  if (!res.ok) {
    let apiMessage = fallbackMessage;
    try {
      const errBody = (await res.json()) as { error?: { message?: string } };
      if (errBody?.error?.message) {
        apiMessage = `${fallbackMessage} (${errBody.error.message})`;
      }
    } catch {
      // keep fallback
    }
    throw new Error(apiMessage);
  }
  return (await res.json()) as T;
}

export async function fetchSpreadsheetMeta(accessToken: string, spreadsheetId: string): Promise<SpreadsheetMeta> {
  const res = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(
      spreadsheetId
    )}?fields=spreadsheetId,properties.title,sheets.properties(sheetId,title,gridProperties.rowCount)`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    }
  );

  const json = await handleGoogleApiResponse<{
    spreadsheetId: string;
    properties?: { title?: string };
    sheets?: Array<{
      properties?: {
        sheetId?: number;
        title?: string;
        gridProperties?: { rowCount?: number };
      };
    }>;
  }>(res, 'Gagal memuat metadata Google Spreadsheet. Pastikan link valid dan akun Google Anda memiliki izin akses.');

  return {
    spreadsheetId: json.spreadsheetId,
    title: json.properties?.title || 'Spreadsheet Tanpa Judul',
    sheets: (json.sheets || []).map((s) => ({
      sheetId: Number(s.properties?.sheetId ?? 0),
      title: s.properties?.title || 'Sheet',
      rowCount: Number(s.properties?.gridProperties?.rowCount ?? 1000),
    })),
  };
}

export async function readDptFromSheet(
  accessToken: string,
  spreadsheetId: string,
  sheetTitle: string
): Promise<{ rows: ParsedDptRow[]; skippedInvalid: number; totalRawRows: number }> {
  const range = encodeURIComponent(`${quoteSheetName(sheetTitle)}!A1:Z5000`);
  const res = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${range}`,
    {
      headers: { Authorization: `Bearer ${accessToken}` },
    }
  );

  const json = await handleGoogleApiResponse<{ values?: string[][] }>(
    res,
    `Gagal membaca data dari tab "${sheetTitle}".`
  );

  const values = json.values || [];
  if (values.length < 2) {
    return { rows: [], skippedInvalid: 0, totalRawRows: 0 };
  }

  const headers = values[0].map((h) => String(h || '').trim().toLowerCase());
  const findCol = (candidates: string[]) => headers.findIndex((h) => candidates.includes(h));

  const nameIdx = findCol(['nama', 'nama lengkap', 'full_name', 'fullname', 'name', 'nama mahasiswa']);
  const emailIdx = findCol(['email', 'alamat email', 'e-mail', 'email aktif']);
  const commIdx = findCol([
    'komisariat',
    'asal komisariat',
    'kampus',
    'perguruan tinggi',
    'asal kampus',
    'commissariat',
  ]);
  const nimIdx = findCol(['nim', 'npm', 'nomor induk', 'nomor induk mahasiswa']);

  if (nameIdx === -1 || emailIdx === -1 || commIdx === -1) {
    throw new Error(
      `Header kolom pada tab "${sheetTitle}" wajib memuat: Nama Lengkap, Email, dan Asal Komisariat.`
    );
  }

  const parsed: ParsedDptRow[] = [];
  let skippedInvalid = 0;

  for (let i = 1; i < values.length; i++) {
    const row = values[i] || [];
    const fullName = String(row[nameIdx] ?? '').trim();
    const email = String(row[emailIdx] ?? '').trim().toLowerCase();
    const commissariat = String(row[commIdx] ?? '').trim();
    const nim = nimIdx >= 0 ? String(row[nimIdx] ?? '').trim() : '';

    if (!fullName && !email && !commissariat) {
      continue;
    }

    if (!fullName || !email || !commissariat || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      skippedInvalid++;
      continue;
    }

    parsed.push({ fullName, email, commissariat, nim });
  }

  return {
    rows: parsed,
    skippedInvalid,
    totalRawRows: values.length - 1,
  };
}

function buildElectionExportTables(params: {
  stats: ElectionStats;
  tally: CandidateTally[];
  voters: VoterRecord[];
  electionTitle: string;
}) {
  const { stats, tally, voters, electionTitle } = params;
  const generatedAt = new Date().toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' });

  const tallyValues: Array<Array<string | number>> = [
    ['LAPORAN RESMI REKAPITULASI E-VOTING DEMA AMALI NASIONAL'],
    ['Pemilihan', electionTitle],
    ['Waktu Sinkronisasi (WIB)', generatedAt],
    ['Total DPT Terdaftar', stats.totalRegistered],
    ['Sudah Menggunakan Hak Pilih', stats.totalVoted],
    ['Belum Memilih', stats.totalNotVoted],
    ['Tingkat Partisipasi (%)', `${stats.participationRate}%`],
    ['Surat Suara Sah', stats.validBallots],
    ['Status Konsistensi Data', stats.consistencyOk ? 'KONSISTEN (1:1)' : 'PERLU REKONSILIASI'],
    [],
    ['No. Urut', 'Nama Lengkap Calon', 'Asal Komisariat / PT', 'Status Calon', 'Perolehan Suara Sah', 'Persentase (%)'],
    ...tally.map((c) => [
      `0${c.ballotNumber}`,
      c.fullName,
      c.commissariat,
      c.isActive ? 'Aktif' : 'Nonaktif',
      c.votes,
      `${c.percentage}%`,
    ]),
  ];

  // Strictly anonymized participation status — never includes candidate choices
  const voterValues: Array<Array<string | number>> = [
    ['No', 'Nama Lengkap Mahasiswa', 'Email Aktif', 'Asal Komisariat / PT', 'NIM', 'Status Hak Pilih', 'Waktu Verifikasi', 'Waktu Memilih'],
    ...voters.map((v, idx) => [
      idx + 1,
      v.full_name,
      v.email,
      v.commissariat,
      v.nim || '-',
      v.has_voted === 1 ? 'SUDAH MEMILIH' : 'BELUM MEMILIH',
      v.verified_at ? new Date(v.verified_at).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }) : '-',
      v.voted_at ? new Date(v.voted_at).toLocaleString('id-ID', { timeZone: 'Asia/Jakarta' }) : '-',
    ]),
  ];

  return { tallyValues, voterValues };
}

export async function createNewElectionSpreadsheet(params: {
  accessToken: string;
  stats: ElectionStats;
  tally: CandidateTally[];
  voters: VoterRecord[];
  electionTitle: string;
}): Promise<{ spreadsheetId: string; title: string; spreadsheetUrl: string; totalRowsWritten: number }> {
  const { accessToken, stats, tally, voters, electionTitle } = params;
  const dateStamp = new Date().toISOString().slice(0, 16).replace('T', ' ');
  const sheetTitle = `Rekap E-Voting DEMA AMALI (${dateStamp})`;

  const createRes = await fetch('https://sheets.googleapis.com/v4/spreadsheets', {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${accessToken}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      properties: { title: sheetTitle },
      sheets: [
        { properties: { title: 'Rekap_Perolehan_Suara' } },
        { properties: { title: 'Status_Partisipasi_DPT' } },
      ],
    }),
  });

  const created = await handleGoogleApiResponse<{
    spreadsheetId: string;
    spreadsheetUrl: string;
    properties?: { title?: string };
  }>(createRes, 'Gagal membuat Google Spreadsheet baru.');

  const { tallyValues, voterValues } = buildElectionExportTables({ stats, tally, voters, electionTitle });

  const writeRes = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(created.spreadsheetId)}/values:batchUpdate`,
    {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        valueInputOption: 'USER_ENTERED',
        data: [
          { range: `${quoteSheetName('Rekap_Perolehan_Suara')}!A1`, values: tallyValues },
          { range: `${quoteSheetName('Status_Partisipasi_DPT')}!A1`, values: voterValues },
        ],
      }),
    }
  );

  await handleGoogleApiResponse(writeRes, 'Spreadsheet dibuat, namun gagal menulis data laporan.');

  return {
    spreadsheetId: created.spreadsheetId,
    title: created.properties?.title || sheetTitle,
    spreadsheetUrl: created.spreadsheetUrl,
    totalRowsWritten: tallyValues.length + voterValues.length,
  };
}

export async function updateExistingTabWithElectionData(params: {
  accessToken: string;
  spreadsheetId: string;
  targetSheetTitle: string;
  mode: 'tally' | 'voters';
  stats: ElectionStats;
  tally: CandidateTally[];
  voters: VoterRecord[];
  electionTitle: string;
}): Promise<{ spreadsheetId: string; spreadsheetUrl: string; rowsWritten: number }> {
  const { accessToken, spreadsheetId, targetSheetTitle, mode, stats, tally, voters, electionTitle } = params;
  const { tallyValues, voterValues } = buildElectionExportTables({ stats, tally, voters, electionTitle });
  const rowsToWrite = mode === 'tally' ? tallyValues : voterValues;

  const quotedTab = quoteSheetName(targetSheetTitle);

  const clearRes = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(
      `${quotedTab}!A1:Z10000`
    )}:clear`,
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${accessToken}` },
    }
  );
  await handleGoogleApiResponse(clearRes, `Gagal membersihkan isi tab "${targetSheetTitle}" sebelum penulisan.`);

  const updateRes = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${encodeURIComponent(spreadsheetId)}/values/${encodeURIComponent(
      `${quotedTab}!A1`
    )}?valueInputOption=USER_ENTERED`,
    {
      method: 'PUT',
      headers: {
        Authorization: `Bearer ${accessToken}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ values: rowsToWrite }),
    }
  );

  await handleGoogleApiResponse(updateRes, `Gagal menulis data ke tab "${targetSheetTitle}".`);

  return {
    spreadsheetId,
    spreadsheetUrl: `https://docs.google.com/spreadsheets/d/${spreadsheetId}/edit`,
    rowsWritten: rowsToWrite.length,
  };
}
