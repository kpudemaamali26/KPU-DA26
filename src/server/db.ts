import crypto from 'crypto';
import fs from 'fs';
import path from 'path';
import type BetterSqlite3 from 'better-sqlite3';
import { Pool, PoolClient } from 'pg';
import { setRuntimeSessionSecret } from './crypto.ts';

const PG_CONNECTION_STRING = (
  process.env.DATABASE_URL ||
  process.env.POSTGRES_URL ||
  process.env.POSTGRES_PRISMA_URL ||
  ''
).trim();

export const isPostgres = Boolean(PG_CONNECTION_STRING);

const DATA_DIR = path.resolve(process.cwd(), 'data');
const UPLOADS_DIR = path.resolve(DATA_DIR, 'uploads');
const DB_PATH = path.resolve(DATA_DIR, 'evoting.db');

let pgPool: Pool | null = null;
let sqliteDb: BetterSqlite3.Database | null = null;
let sqliteQueue: Promise<void> = Promise.resolve();
let initPromise: Promise<void> | null = null;

export interface DbRunResult {
  changes: number;
  lastInsertRowid: number;
}

export interface DbExecutor {
  get<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | undefined>;
  all<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  run(sql: string, params?: unknown[]): Promise<{ changes: number }>;
  insert(sql: string, params?: unknown[]): Promise<DbRunResult>;
}

function toPgSql(sql: string): string {
  let index = 0;
  return sql.replace(/\?/g, () => `$${++index}`);
}

function isLocalPg(connStr: string): boolean {
  return connStr.includes('localhost') || connStr.includes('127.0.0.1');
}

async function getSqlite(): Promise<BetterSqlite3.Database> {
  if (sqliteDb) return sqliteDb;
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }
  if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  }
  const mod = await import('better-sqlite3');
  const Database = mod.default;
  sqliteDb = new Database(DB_PATH);
  sqliteDb.pragma('journal_mode = WAL');
  sqliteDb.pragma('foreign_keys = ON');
  sqliteDb.pragma('busy_timeout = 5000');
  return sqliteDb;
}

function getPgPool(): Pool {
  if (pgPool) return pgPool;
  pgPool = new Pool({
    connectionString: PG_CONNECTION_STRING,
    ssl: isLocalPg(PG_CONNECTION_STRING) ? false : { rejectUnauthorized: false },
    max: 10,
  });
  return pgPool;
}

function createPgExecutor(client: Pool | PoolClient): DbExecutor {
  return {
    async get<T>(sql: string, params: unknown[] = []): Promise<T | undefined> {
      const res = await client.query(toPgSql(sql), params);
      return (res.rows[0] as T | undefined) ?? undefined;
    },
    async all<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      const res = await client.query(toPgSql(sql), params);
      return res.rows as T[];
    },
    async run(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
      const res = await client.query(toPgSql(sql), params);
      return { changes: res.rowCount ?? 0 };
    },
    async insert(sql: string, params: unknown[] = []): Promise<DbRunResult> {
      const trimmed = sql.trim().replace(/;+$/, '');
      const pgSql = /\bRETURNING\b/i.test(trimmed) ? toPgSql(trimmed) : `${toPgSql(trimmed)} RETURNING id`;
      const res = await client.query(pgSql, params);
      return {
        changes: res.rowCount ?? 0,
        lastInsertRowid: Number(res.rows[0]?.id ?? 0),
      };
    },
  };
}

function createSqliteExecutor(instance: BetterSqlite3.Database): DbExecutor {
  return {
    async get<T>(sql: string, params: unknown[] = []): Promise<T | undefined> {
      return instance.prepare(sql).get(...params) as T | undefined;
    },
    async all<T>(sql: string, params: unknown[] = []): Promise<T[]> {
      return instance.prepare(sql).all(...params) as T[];
    },
    async run(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
      const info = instance.prepare(sql).run(...params);
      return { changes: info.changes };
    },
    async insert(sql: string, params: unknown[] = []): Promise<DbRunResult> {
      const info = instance.prepare(sql).run(...params);
      return {
        changes: info.changes,
        lastInsertRowid: Number(info.lastInsertRowid),
      };
    },
  };
}

export const db = {
  async get<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T | undefined> {
    if (isPostgres) {
      return createPgExecutor(getPgPool()).get<T>(sql, params);
    }
    return createSqliteExecutor(await getSqlite()).get<T>(sql, params);
  },

  async all<T = Record<string, unknown>>(sql: string, params: unknown[] = []): Promise<T[]> {
    if (isPostgres) {
      return createPgExecutor(getPgPool()).all<T>(sql, params);
    }
    return createSqliteExecutor(await getSqlite()).all<T>(sql, params);
  },

  async run(sql: string, params: unknown[] = []): Promise<{ changes: number }> {
    if (isPostgres) {
      return createPgExecutor(getPgPool()).run(sql, params);
    }
    return createSqliteExecutor(await getSqlite()).run(sql, params);
  },

  async insert(sql: string, params: unknown[] = []): Promise<DbRunResult> {
    if (isPostgres) {
      return createPgExecutor(getPgPool()).insert(sql, params);
    }
    return createSqliteExecutor(await getSqlite()).insert(sql, params);
  },

  async transaction<T>(fn: (tx: DbExecutor) => Promise<T>): Promise<T> {
    if (isPostgres) {
      const client = await getPgPool().connect();
      try {
        await client.query('BEGIN');
        const result = await fn(createPgExecutor(client));
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }

    const instance = await getSqlite();
    const runTx = async (): Promise<T> => {
      instance.exec('BEGIN IMMEDIATE');
      try {
        const result = await fn(createSqliteExecutor(instance));
        instance.exec('COMMIT');
        return result;
      } catch (err) {
        instance.exec('ROLLBACK');
        throw err;
      }
    };

    const next = sqliteQueue.then(runTx, runTx);
    sqliteQueue = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  },
};

export function getDbFilePath(): string {
  return DB_PATH;
}

export function getUploadsDir(): string {
  return UPLOADS_DIR;
}

export function createSqliteBackup(destPath: string): Promise<void> {
  if (!sqliteDb) {
    return Promise.reject(new Error('SQLite backup hanya tersedia pada mode SQLite lokal.'));
  }
  return sqliteDb.backup(destPath).then(() => undefined);
}

async function runSchemaAndSeed(): Promise<void> {
  const idCol = isPostgres ? 'SERIAL PRIMARY KEY' : 'INTEGER PRIMARY KEY AUTOINCREMENT';
  const blobCol = isPostgres ? 'BYTEA' : 'BLOB';

  const statements = [
    `CREATE TABLE IF NOT EXISTS system_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS admins (
      id ${idCol},
      email TEXT UNIQUE NOT NULL,
      username TEXT UNIQUE NOT NULL,
      full_name TEXT NOT NULL,
      role TEXT NOT NULL CHECK(role IN ('super_admin', 'operator', 'auditor')),
      password_hash TEXT NOT NULL,
      totp_secret TEXT NOT NULL,
      two_factor_enabled INTEGER NOT NULL DEFAULT 1,
      is_active INTEGER NOT NULL DEFAULT 1,
      last_login_at TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS admin_recovery_codes (
      id ${idCol},
      admin_id INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
      code_hash TEXT NOT NULL,
      used_at TEXT
    )`,
    `CREATE TABLE IF NOT EXISTS admin_email_otps (
      id ${idCol},
      admin_id INTEGER NOT NULL REFERENCES admins(id) ON DELETE CASCADE,
      otp_hash TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      used_at TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS election_config (
      id INTEGER PRIMARY KEY CHECK(id = 1),
      org_name TEXT NOT NULL,
      organizer_name TEXT NOT NULL,
      title TEXT NOT NULL,
      subtitle TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('upcoming', 'active', 'closed')),
      results_published INTEGER NOT NULL DEFAULT 0,
      voting_start TEXT NOT NULL,
      voting_end TEXT NOT NULL,
      schedule_json TEXT NOT NULL,
      announcements_json TEXT NOT NULL,
      rules_json TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS candidates (
      id ${idCol},
      ballot_number INTEGER UNIQUE NOT NULL,
      full_name TEXT NOT NULL,
      commissariat TEXT NOT NULL,
      photo_url TEXT NOT NULL,
      short_bio TEXT NOT NULL,
      vision TEXT NOT NULL,
      mission_json TEXT NOT NULL,
      is_active INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS voters (
      id ${idCol},
      full_name TEXT NOT NULL,
      email TEXT UNIQUE NOT NULL,
      commissariat TEXT NOT NULL,
      nim TEXT DEFAULT '',
      is_verified_dpt INTEGER NOT NULL DEFAULT 1,
      has_voted INTEGER NOT NULL DEFAULT 0,
      verified_at TEXT,
      voted_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS voter_tokens (
      id ${idCol},
      voter_id INTEGER NOT NULL REFERENCES voters(id) ON DELETE CASCADE,
      token_hash TEXT UNIQUE NOT NULL,
      token_mask TEXT NOT NULL,
      status TEXT NOT NULL CHECK(status IN ('active', 'used', 'expired', 'revoked')),
      expires_at TEXT NOT NULL,
      sent_at TEXT,
      delivery_status TEXT NOT NULL DEFAULT 'pending',
      delivery_note TEXT DEFAULT '',
      used_at TEXT,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS ballots (
      id ${idCol},
      ballot_receipt_code TEXT UNIQUE NOT NULL,
      candidate_id INTEGER NOT NULL REFERENCES candidates(id),
      is_valid INTEGER NOT NULL DEFAULT 1,
      cast_bucket TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS official_corrections (
      id ${idCol},
      berita_acara_no TEXT NOT NULL,
      candidate_id INTEGER NOT NULL REFERENCES candidates(id),
      delta_votes INTEGER NOT NULL,
      reason TEXT NOT NULL,
      authorized_by TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS audit_logs (
      id ${idCol},
      actor_email TEXT NOT NULL,
      actor_role TEXT NOT NULL,
      action TEXT NOT NULL,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      details TEXT NOT NULL,
      ip_address TEXT NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE TABLE IF NOT EXISTS uploaded_photos (
      filename TEXT PRIMARY KEY,
      mime_type TEXT NOT NULL,
      data ${blobCol} NOT NULL,
      created_at TEXT NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_voters_email ON voters(email)`,
    `CREATE INDEX IF NOT EXISTS idx_voters_has_voted ON voters(has_voted)`,
    `CREATE INDEX IF NOT EXISTS idx_tokens_hash ON voter_tokens(token_hash)`,
    `CREATE INDEX IF NOT EXISTS idx_tokens_voter_status ON voter_tokens(voter_id, status)`,
    `CREATE INDEX IF NOT EXISTS idx_ballots_candidate ON ballots(candidate_id)`,
    `CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC)`,
  ];

  for (const stmt of statements) {
    await db.run(stmt);
  }

  const now = new Date().toISOString();

  // Ensure token_pepper and session_secret exist persistently in system_meta
  await db.run(
    'INSERT INTO system_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING',
    ['token_pepper', crypto.randomBytes(32).toString('hex')]
  );
  await db.run(
    'INSERT INTO system_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING',
    ['session_secret', crypto.randomBytes(32).toString('hex')]
  );

  const sessionMeta = await db.get<{ value: string }>('SELECT value FROM system_meta WHERE key = ?', ['session_secret']);
  if (sessionMeta?.value) {
    setRuntimeSessionSecret(sessionMeta.value);
  }

  // Seed election_config if absent
  const configRow = await db.get<{ id: number }>('SELECT id FROM election_config WHERE id = 1');
  if (!configRow) {
    const defaultSchedule = [
      {
        stage: '01',
        title: 'Pendataan & Verifikasi Daftar Pemilih Tetap (DPT)',
        period: '15 – 28 November 2026',
        description: 'Komisi Pemilihan Umum memverifikasi keanggotaan delegasi komisariat dan perguruan tinggi se-Indonesia.',
        status: 'completed',
      },
      {
        stage: '02',
        title: 'Penetapan Kandidat & Pengundian Nomor Urut',
        period: '29 November – 01 Desember 2026',
        description: 'Penetapan calon Ketua Umum DEMA AMALI Nasional yang memenuhi syarat administratif dan etik organisasi.',
        status: 'completed',
      },
      {
        stage: '03',
        title: 'Debat Terbuka & Uji Gagasan Nasional',
        period: '02 – 03 Desember 2026',
        description: 'Penyampaian visi, misi, serta dialog publik antar calon bersama seluruh perwakilan komisariat.',
        status: 'completed',
      },
      {
        stage: '04',
        title: 'Pemungutan Suara Elektronik (E-Voting)',
        period: '04 – 06 Desember 2026',
        description: 'Pemilih terverifikasi menggunakan token unik satu kali pakai untuk menyalurkan hak suara secara rahasia.',
        status: 'active',
      },
      {
        stage: '05',
        title: 'Rekapitulasi & Penetapan Hasil Resmi',
        period: '07 Desember 2026',
        description: 'Audit konsistensi surat suara oleh KPU bersama saksi komisariat dan publikasi resmi hasil pemilihan.',
        status: 'upcoming',
      },
    ];

    const defaultAnnouncements = [
      {
        id: 'ann-1',
        date: '04 Desember 2026',
        title: 'Pembukaan Resmi Pemungutan Suara Elektronik Periode 2026/2027',
        body: 'KPU DEMA AMALI Nasional secara resmi membuka akses bilik suara elektronik bagi seluruh delegasi yang telah terdaftar dalam Daftar Pemilih Tetap (DPT) dan menerima token verifikasi resmi.',
      },
      {
        id: 'ann-2',
        date: '02 Desember 2026',
        title: 'Ketentuan Kerahasiaan Surat Suara & Sistem Satu Mahasiswa Satu Suara',
        body: 'Identitas pemilih dipisahkan sepenuhnya dari data pilihan kandidat pada basis data sistem. Setiap email dan token hanya berlaku untuk satu kali penyaluran hak pilih.',
      },
      {
        id: 'ann-3',
        date: '30 November 2026',
        title: 'Penetapan Nomor Urut Calon Ketua Umum DEMA AMALI Nasional',
        body: 'Berdasarkan Berita Acara Pleno KPU DEMA AMALI Nomor 014/BA-KPU/XI/2026, ditetapkan tiga kandidat resmi yang mengikuti kontestasi Pemilihan Ketua Umum Periode 2026/2027.',
      },
    ];

    const defaultRules = [
      'Pemilih wajib terdaftar dalam Daftar Pemilih Tetap (DPT) yang disahkan oleh KPU DEMA AMALI Nasional.',
      'Siapkan data Nama Lengkap, Alamat Email Aktif, Asal Komisariat/Perguruan Tinggi, serta Kode Token Unik yang diterima.',
      'Lakukan verifikasi identitas pada menu Verifikasi Pemilih untuk memperoleh akses ke Bilik Suara Digital.',
      'Pelajari profil, visi, dan misi seluruh calon Ketua Umum secara saksama sebelum menentukan pilihan.',
      'Pilih satu kandidat, tinjau kembali pilihan pada layar konfirmasi, lalu kirimkan suara secara permanen.',
      'Setelah suara dikirimkan, hak pilih terkunci otomatis dan bukti partisipasi anonim diterbitkan tanpa mencantumkan nama kandidat pilihan.',
    ];

    await db.run(
      `INSERT INTO election_config (
        id, org_name, organizer_name, title, subtitle, status, results_published,
        voting_start, voting_end, schedule_json, announcements_json, rules_json, updated_at
      ) VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO NOTHING`,
      [
        'DEMA AMALI Nasional',
        'Komisi Pemilihan Umum (KPU) DEMA AMALI',
        'E-Voting DEMA AMALI Nasional',
        'Pemilihan Ketua Umum DEMA AMALI Nasional Periode 2026/2027',
        'active',
        0,
        '2026-12-04T00:00:00.000Z',
        '2026-12-07T23:59:59.000Z',
        JSON.stringify(defaultSchedule),
        JSON.stringify(defaultAnnouncements),
        JSON.stringify(defaultRules),
        now,
      ]
    );
  }

  // Seed candidates if empty
  const candCountRow = await db.get<{ c: number | string }>('SELECT COUNT(*) as c FROM candidates');
  if (Number(candCountRow?.c || 0) === 0) {
    const seedCandidates = [
      {
        ballot_number: 1,
        full_name: 'Ahmad Fauzan Al-Farisi',
        commissariat: 'Komisariat UIN Syarif Hidayatullah Jakarta',
        photo_url: '/src/assets/images/kandidat_01_portrait_1796393228646.jpg',
        short_bio:
          'Ketua Bidang Kajian Strategis & Advokasi Kebijakan Publik (2024–2026). Aktif mengawal forum konsolidasi mahasiswa lintas wilayah dan advokasi pendidikan tinggi nasional.',
        vision:
          'Mewujudkan DEMA AMALI Nasional yang progresif, berbasis riset kebijakan, dan berakar kuat pada sinergi seluruh komisariat nusantara.',
        missions: [
          'Membangun pusat kajian kebijakan mahasiswa nasional yang responsif terhadap isu sosial dan pendidikan.',
          'Memperkuat tata kelola organisasi digital yang transparan, akuntabel, dan terintegrasi antar wilayah.',
          'Memperluas program kaderisasi kepemimpinan dan pengabdian masyarakat berbasis kolaborasi kampus.',
        ],
      },
      {
        ballot_number: 2,
        full_name: 'Nadia Azzahra Putri',
        commissariat: 'Komisariat UIN Sunan Kalijaga Yogyakarta',
        photo_url: '/src/assets/images/kandidat_02_portrait_1796393228655.jpg',
        short_bio:
          'Sekretaris Jenderal Forum Mahasiswa Wilayah Jawa Tengah–DIY (2024–2026). Berpengalaman mengelola tata kelola organisasi, penguatan literasi demokrasi, dan diplomasi antar lembaga.',
        vision:
          'Menjadikan DEMA AMALI Nasional sebagai rumah kolaborasi intelektual yang inklusif, berintegritas, dan berdampak nyata bagi mahasiswa Indonesia.',
        missions: [
          'Mengakselerasi pemerataan kapasitas kepemimpinan dan kesetaraan ruang partisipasi di seluruh komisariat.',
          'Mendorong kemandirian ekonomi kreatif mahasiswa melalui inkubator kewirausahaan sosial.',
          'Menghadirkan sistem pelaporan kinerja pengurus pusat yang terbuka dan dapat diaudit anggota.',
        ],
      },
      {
        ballot_number: 3,
        full_name: 'Muhammad Rizky Pratama',
        commissariat: 'Komisariat Universitas Hasanuddin Makassar',
        photo_url: '/src/assets/images/kandidat_03_portrait_1796393230451.jpg',
        short_bio:
          'Koordinator Wilayah Indonesia Timur DEMA AMALI (2024–2026). Fokus pada penguatan konektivitas regional, solidaritas mahasiswa daerah, dan pengawalan pembangunan berkelanjutan.',
        vision:
          'Mengokohkan persatuan gerak mahasiswa dari barat hingga timur Indonesia demi kedaulatan intelektual dan keadilan sosial.',
        missions: [
          'Menjembatani kesenjangan koordinasi dan akses program nasional bagi komisariat di luar Pulau Jawa.',
          'Menginisiasi forum dialog tahunan mahasiswa dengan pemangku kebijakan daerah dan nasional.',
          'Memperkokoh etika keorganisasian serta regenerasi kader yang berkarakter amanah dan visioner.',
        ],
      },
    ];

    for (const c of seedCandidates) {
      await db.run(
        `INSERT INTO candidates (ballot_number, full_name, commissariat, photo_url, short_bio, vision, mission_json, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 1, ?, ?) ON CONFLICT(ballot_number) DO NOTHING`,
        [c.ballot_number, c.full_name, c.commissariat, c.photo_url, c.short_bio, c.vision, JSON.stringify(c.missions), now, now]
      );
    }
  }

  // Seed initial verified DPT registry if empty
  const voterCountRow = await db.get<{ c: number | string }>('SELECT COUNT(*) as c FROM voters');
  if (Number(voterCountRow?.c || 0) === 0) {
    const initialVoters = [
      { full_name: 'Fajar Ramadhan', email: 'fajar.ramadhan@student.uinjkt.ac.id', commissariat: 'Komisariat UIN Syarif Hidayatullah Jakarta', nim: '112205100001' },
      { full_name: 'Siti Nurhaliza', email: 'siti.nurhaliza@uin-suka.ac.id', commissariat: 'Komisariat UIN Sunan Kalijaga Yogyakarta', nim: '22104010018' },
      { full_name: 'Andi Saputra', email: 'andi.saputra@student.unhas.ac.id', commissariat: 'Komisariat Universitas Hasanuddin Makassar', nim: 'E011221044' },
      { full_name: 'Dewi Lestari', email: 'dewi.lestari@student.ub.ac.id', commissariat: 'Komisariat Universitas Brawijaya Malang', nim: '22503010111' },
      { full_name: 'Rafi Akbar Hakim', email: 'rafi.hakim@students.undip.ac.id', commissariat: 'Komisariat Universitas Diponegoro Semarang', nim: '14010122130' },
      { full_name: 'Putri Wulandari', email: 'putri.wulandari@student.unand.ac.id', commissariat: 'Komisariat Universitas Andalas Padang', nim: '2210812015' },
      { full_name: 'Muhammad Ilham', email: 'm.ilham@uin-alauddin.ac.id', commissariat: 'Komisariat UIN Alauddin Makassar', nim: '30100122089' },
      { full_name: 'Aisyah Rahmawati', email: 'aisyah.rahmawati@mhs.unsyiah.ac.id', commissariat: 'Komisariat Universitas Syiah Kuala Banda Aceh', nim: '22011020104' },
      { full_name: 'Bagus Prasetyo', email: 'bagus.prasetyo@student.unair.ac.id', commissariat: 'Komisariat Universitas Airlangga Surabaya', nim: '07221123305' },
      { full_name: 'Nabila Khairunnisa', email: 'nabila.khairunnisa@mhs.unpad.ac.id', commissariat: 'Komisariat Universitas Padjadjaran Bandung', nim: '17011022003' },
    ];
    for (const v of initialVoters) {
      await db.run(
        `INSERT INTO voters (full_name, email, commissariat, nim, is_verified_dpt, has_voted, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, 0, ?, ?) ON CONFLICT(email) DO NOTHING`,
        [v.full_name, v.email.toLowerCase(), v.commissariat, v.nim, now, now]
      );
    }
  }
}

export function ensureDatabaseReady(): Promise<void> {
  if (!initPromise) {
    initPromise = runSchemaAndSeed().catch((err) => {
      initPromise = null;
      throw err;
    });
  }
  return initPromise;
}

export async function getTokenPepper(): Promise<string> {
  const row = await db.get<{ value: string }>('SELECT value FROM system_meta WHERE key = ?', ['token_pepper']);
  return row?.value || '';
}

export async function writeAuditLog(params: {
  actorEmail: string;
  actorRole: string;
  action: string;
  targetType: string;
  targetId: string;
  details: string;
  ipAddress: string;
}): Promise<void> {
  await db.run(
    `INSERT INTO audit_logs (actor_email, actor_role, action, target_type, target_id, details, ip_address, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      params.actorEmail,
      params.actorRole,
      params.action,
      params.targetType,
      params.targetId,
      params.details,
      params.ipAddress,
      new Date().toISOString(),
    ]
  );
}
