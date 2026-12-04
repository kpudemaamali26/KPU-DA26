import 'dotenv/config';
import crypto from 'crypto';
import express, { NextFunction, Request, Response } from 'express';
import rateLimit from 'express-rate-limit';
import fs from 'fs';
import path from 'path';
import { createServer as createViteServer } from 'vite';
import * as XLSX from 'xlsx';
import {
  buildOtpAuthUri,
  generatePlainVoterToken,
  generateRecoveryCodes,
  generateTotpSecret,
  getRoundedCastBucket,
  hashPassword,
  hashShortCode,
  hashVoterToken,
  signSessionToken,
  SignedTokenPayload,
  verifyPassword,
  verifySessionToken,
  verifyTotp,
} from './src/server/crypto.ts';
import {
  db,
  getDbFilePath,
  getTokenPepper,
  getUploadsDir,
  initDatabase,
  writeAuditLog,
} from './src/server/db.ts';
import { sendAdminOtpEmail, sendVoterTokenEmail } from './src/server/mailer.ts';

initDatabase();

const app = express();
const PORT = Number(process.env.PORT || 3000);

// Trust proxy behind Cloud Run / reverse proxies for accurate rate-limit IPs
app.set('trust proxy', 1);

// Security headers (iframe-compatible for preview)
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

app.use(express.json({ limit: '6mb' }));

// Safe static serving of uploaded candidate portraits inside data/uploads
app.get('/uploads/:filename', (req, res) => {
  const rawName = String(req.params.filename || '');
  if (!/^[a-zA-Z0-9_-]+\.(jpg|jpeg|png|webp)$/.test(rawName)) {
    res.status(400).json({ error: 'Nama berkas tidak valid.' });
    return;
  }
  const uploadsDir = getUploadsDir();
  const resolved = path.resolve(uploadsDir, rawName);
  if (!resolved.startsWith(uploadsDir + path.sep) || !fs.existsSync(resolved)) {
    res.status(404).json({ error: 'Berkas tidak ditemukan.' });
    return;
  }
  res.sendFile(resolved);
});

const authRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Terlalu banyak percobaan. Silakan tunggu beberapa menit sebelum mencoba kembali.' },
});

const voteRateLimiter = rateLimit({
  windowMs: 5 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Batas permintaan pemungutan suara tercapai. Silakan muat ulang dan coba lagi.' },
});

interface AuthedRequest extends Request {
  admin?: {
    id: number;
    email: string;
    username: string;
    fullName: string;
    role: 'super_admin' | 'operator' | 'auditor';
  };
  voterSession?: SignedTokenPayload;
}

function getClientIp(req: Request): string {
  return (req.ip || req.socket.remoteAddress || 'unknown').slice(0, 64);
}

function getBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  return header.slice(7).trim();
}

function requireAdmin(allowedRoles?: Array<'super_admin' | 'operator' | 'auditor'>) {
  return (req: AuthedRequest, res: Response, next: NextFunction): void => {
    const token = getBearerToken(req);
    const payload = token ? verifySessionToken(token, 'admin') : null;
    if (!payload) {
      res.status(401).json({ error: 'Sesi admin tidak valid atau telah berakhir.' });
      return;
    }

    const adminRow = db
      .prepare('SELECT id, email, username, full_name, role, is_active FROM admins WHERE id = ?')
      .get(Number(payload.sub)) as
      | { id: number; email: string; username: string; full_name: string; role: 'super_admin' | 'operator' | 'auditor'; is_active: number }
      | undefined;

    if (!adminRow || adminRow.is_active !== 1) {
      res.status(401).json({ error: 'Akun admin tidak aktif atau tidak ditemukan.' });
      return;
    }

    if (allowedRoles && !allowedRoles.includes(adminRow.role)) {
      res.status(403).json({ error: 'Hak akses Anda tidak mencukupi untuk tindakan ini.' });
      return;
    }

    req.admin = {
      id: adminRow.id,
      email: adminRow.email,
      username: adminRow.username,
      fullName: adminRow.full_name,
      role: adminRow.role,
    };
    next();
  };
}

function requireVoterSession(req: AuthedRequest, res: Response, next: NextFunction): void {
  const token = getBearerToken(req);
  const payload = token ? verifySessionToken(token, 'voter') : null;
  if (!payload || !payload.voterId || !payload.tokenId) {
    res.status(401).json({ error: 'Sesi verifikasi pemilih tidak valid atau telah kedaluwarsa. Silakan verifikasi ulang.' });
    return;
  }
  req.voterSession = payload;
  next();
}

function expireStaleTokens(): void {
  db.prepare(`
    UPDATE voter_tokens
    SET status = 'expired'
    WHERE status = 'active' AND expires_at <= ?
  `).run(new Date().toISOString());
}

function isValidPhotoUrl(url: string): boolean {
  if (!url) return false;
  if (url.startsWith('/src/assets/') || url.startsWith('/uploads/')) return true;
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' || parsed.protocol === 'http:';
  } catch {
    return false;
  }
}

function getElectionStatistics() {
  expireStaleTokens();

  const voterStats = db
    .prepare(`
      SELECT
        COUNT(*) as totalRegistered,
        SUM(CASE WHEN is_verified_dpt = 1 THEN 1 ELSE 0 END) as totalVerified,
        SUM(CASE WHEN has_voted = 1 THEN 1 ELSE 0 END) as totalVoted,
        SUM(CASE WHEN has_voted = 0 THEN 1 ELSE 0 END) as totalNotVoted
      FROM voters
    `)
    .get() as {
    totalRegistered: number;
    totalVerified: number | null;
    totalVoted: number | null;
    totalNotVoted: number | null;
  };

  const ballotStats = db
    .prepare(`
      SELECT
        COUNT(*) as rawTotalBallots,
        SUM(CASE WHEN is_valid = 1 THEN 1 ELSE 0 END) as validBallots,
        SUM(CASE WHEN is_valid = 0 THEN 1 ELSE 0 END) as invalidBallots
      FROM ballots
    `)
    .get() as {
    rawTotalBallots: number;
    validBallots: number | null;
    invalidBallots: number | null;
  };

  const correctionsRow = db
    .prepare('SELECT COALESCE(SUM(delta_votes), 0) as totalDelta FROM official_corrections')
    .get() as { totalDelta: number };

  const totalRegistered = voterStats.totalRegistered || 0;
  const totalVerified = voterStats.totalVerified || 0;
  const totalVoted = voterStats.totalVoted || 0;
  const totalNotVoted = voterStats.totalNotVoted || 0;
  const rawTotalBallots = ballotStats.rawTotalBallots || 0;
  const validBallots = (ballotStats.validBallots || 0) + (correctionsRow.totalDelta || 0);
  const invalidBallots = ballotStats.invalidBallots || 0;
  const participationRate = totalRegistered > 0 ? Number(((totalVoted / totalRegistered) * 100).toFixed(2)) : 0;

  return {
    totalRegistered,
    totalVerified,
    totalVoted,
    totalNotVoted,
    participationRate,
    rawTotalBallots,
    validBallots,
    invalidBallots,
    consistencyOk: totalVoted === rawTotalBallots,
  };
}

function getCandidateResults() {
  const candidates = db
    .prepare(`
      SELECT id, ballot_number, full_name, commissariat, photo_url, short_bio, vision, mission_json, is_active
      FROM candidates
      ORDER BY ballot_number ASC
    `)
    .all() as Array<{
    id: number;
    ballot_number: number;
    full_name: string;
    commissariat: string;
    photo_url: string;
    short_bio: string;
    vision: string;
    mission_json: string;
    is_active: number;
  }>;

  const ballotCounts = db
    .prepare(`
      SELECT candidate_id, COUNT(*) as votes
      FROM ballots
      WHERE is_valid = 1
      GROUP BY candidate_id
    `)
    .all() as Array<{ candidate_id: number; votes: number }>;

  const correctionCounts = db
    .prepare(`
      SELECT candidate_id, COALESCE(SUM(delta_votes), 0) as delta
      FROM official_corrections
      GROUP BY candidate_id
    `)
    .all() as Array<{ candidate_id: number; delta: number }>;

  const voteMap = new Map<number, number>();
  for (const row of ballotCounts) {
    voteMap.set(row.candidate_id, row.votes);
  }
  for (const row of correctionCounts) {
    voteMap.set(row.candidate_id, Math.max(0, (voteMap.get(row.candidate_id) || 0) + row.delta));
  }

  let totalValidVotes = 0;
  for (const c of candidates) {
    totalValidVotes += voteMap.get(c.id) || 0;
  }

  const tally = candidates.map((c) => {
    const votes = voteMap.get(c.id) || 0;
    const percentage = totalValidVotes > 0 ? Number(((votes / totalValidVotes) * 100).toFixed(2)) : 0;
    return {
      id: c.id,
      ballotNumber: c.ballot_number,
      fullName: c.full_name,
      commissariat: c.commissariat,
      photoUrl: c.photo_url,
      isActive: c.is_active === 1,
      votes,
      percentage,
    };
  });

  const ranked = [...tally].sort((a, b) => b.votes - a.votes || a.ballotNumber - b.ballotNumber);
  return { tally, ranked, totalValidVotes };
}

function getFormattedConfig() {
  const cfg = db.prepare('SELECT * FROM election_config WHERE id = 1').get() as {
    org_name: string;
    organizer_name: string;
    title: string;
    subtitle: string;
    status: 'upcoming' | 'active' | 'closed';
    results_published: number;
    voting_start: string;
    voting_end: string;
    schedule_json: string;
    announcements_json: string;
    rules_json: string;
    updated_at: string;
  };

  return {
    orgName: cfg.org_name,
    organizerName: cfg.organizer_name,
    title: cfg.title,
    subtitle: cfg.subtitle,
    status: cfg.status,
    resultsPublished: cfg.results_published === 1,
    votingStart: cfg.voting_start,
    votingEnd: cfg.voting_end,
    schedule: JSON.parse(cfg.schedule_json),
    announcements: JSON.parse(cfg.announcements_json),
    rules: JSON.parse(cfg.rules_json),
    updatedAt: cfg.updated_at,
  };
}

// ============================================================================
// PUBLIC ROUTES
// ============================================================================

app.get('/api/public/overview', (_req, res) => {
  const config = getFormattedConfig();
  const candidates = db
    .prepare(`
      SELECT id, ballot_number, full_name, commissariat, photo_url, short_bio, vision, mission_json
      FROM candidates
      WHERE is_active = 1
      ORDER BY ballot_number ASC
    `)
    .all() as Array<{
    id: number;
    ballot_number: number;
    full_name: string;
    commissariat: string;
    photo_url: string;
    short_bio: string;
    vision: string;
    mission_json: string;
  }>;

  const stats = getElectionStatistics();

  res.json({
    config,
    candidates: candidates.map((c) => ({
      id: c.id,
      ballotNumber: c.ballot_number,
      fullName: c.full_name,
      commissariat: c.commissariat,
      photoUrl: c.photo_url,
      shortBio: c.short_bio,
      vision: c.vision,
      missions: JSON.parse(c.mission_json) as string[],
    })),
    stats: {
      totalRegistered: stats.totalRegistered,
      totalVerified: stats.totalVerified,
      totalVoted: stats.totalVoted,
      totalNotVoted: stats.totalNotVoted,
      participationRate: stats.participationRate,
      validBallots: stats.validBallots,
      invalidBallots: stats.invalidBallots,
      consistencyOk: stats.consistencyOk,
    },
  });
});

app.get('/api/public/results', (_req, res) => {
  const config = getFormattedConfig();
  const stats = getElectionStatistics();

  if (!config.resultsPublished) {
    res.json({
      published: false,
      status: config.status,
      stats,
      message: 'Hasil resmi pemilihan belum dibuka oleh Komisi Pemilihan Umum (KPU) DEMA AMALI Nasional.',
    });
    return;
  }

  const { tally, ranked, totalValidVotes } = getCandidateResults();
  const corrections = db
    .prepare(`
      SELECT oc.berita_acara_no, oc.delta_votes, oc.reason, oc.created_at, c.full_name as candidate_name, c.ballot_number
      FROM official_corrections oc
      JOIN candidates c ON c.id = oc.candidate_id
      ORDER BY oc.created_at DESC
    `)
    .all();

  res.json({
    published: true,
    status: config.status,
    stats,
    totalValidVotes,
    tally,
    ranked,
    leader: ranked.length > 0 && totalValidVotes > 0 ? ranked[0] : null,
    corrections,
  });
});

// ============================================================================
// VOTER VERIFICATION & BALLOT CASTING ROUTES (ONE PERSON, ONE VOTE)
// ============================================================================

app.post('/api/voter/verify', authRateLimiter, (req, res) => {
  const { fullName, email, commissariat, token } = req.body as {
    fullName?: string;
    email?: string;
    commissariat?: string;
    token?: string;
  };

  if (!fullName || !email || !commissariat || !token) {
    res.status(400).json({ error: 'Seluruh kolom wajib diisi: Nama Lengkap, Email Aktif, Asal Komisariat/Kampus, dan Kode Token.' });
    return;
  }

  const config = getFormattedConfig();
  if (config.status === 'upcoming') {
    res.status(403).json({ error: 'Pemungutan suara belum dibuka oleh KPU DEMA AMALI Nasional.' });
    return;
  }
  if (config.status === 'closed') {
    res.status(403).json({ error: 'Masa pemungutan suara telah ditutup.' });
    return;
  }

  expireStaleTokens();

  const normalizedEmail = String(email).trim().toLowerCase();
  const normalizedName = String(fullName).trim().toLowerCase().replace(/\s+/g, ' ');
  const normalizedCommissariat = String(commissariat).trim().toLowerCase().replace(/\s+/g, ' ');
  const rawToken = String(token).trim().toUpperCase();

  const voter = db
    .prepare('SELECT * FROM voters WHERE LOWER(TRIM(email)) = ?')
    .get(normalizedEmail) as
    | {
        id: number;
        full_name: string;
        email: string;
        commissariat: string;
        is_verified_dpt: number;
        has_voted: number;
        verified_at: string | null;
        voted_at: string | null;
      }
    | undefined;

  if (!voter || voter.is_verified_dpt !== 1) {
    res.status(401).json({
      error: 'Email Anda belum terdaftar atau belum disahkan dalam Daftar Pemilih Tetap (DPT) KPU DEMA AMALI.',
    });
    return;
  }

  if (voter.has_voted === 1) {
    res.status(409).json({
      code: 'ALREADY_VOTED',
      error: 'Akun pemilih ini berstatus SUDAH MEMILIH. Sistem One Person, One Vote menolak pemilihan ulang.',
    });
    return;
  }

  const dbName = voter.full_name.trim().toLowerCase().replace(/\s+/g, ' ');
  const dbCommissariat = voter.commissariat.trim().toLowerCase().replace(/\s+/g, ' ');

  if (dbName !== normalizedName || dbCommissariat !== normalizedCommissariat) {
    res.status(401).json({
      error: 'Data Nama Lengkap atau Asal Komisariat/Perguruan Tinggi tidak sesuai dengan data DPT resmi KPU.',
    });
    return;
  }

  const tokenHash = hashVoterToken(rawToken, getTokenPepper());
  const tokenRow = db
    .prepare('SELECT * FROM voter_tokens WHERE voter_id = ? AND token_hash = ?')
    .get(voter.id, tokenHash) as
    | {
        id: number;
        status: 'active' | 'used' | 'expired' | 'revoked';
        expires_at: string;
      }
    | undefined;

  if (!tokenRow) {
    res.status(401).json({ error: 'Kode token verifikasi tidak valid untuk alamat email ini.' });
    return;
  }

  if (tokenRow.status === 'used') {
    res.status(409).json({
      code: 'TOKEN_USED',
      error: 'Kode token ini sudah pernah digunakan dan tidak dapat dipakai kembali.',
    });
    return;
  }

  if (tokenRow.status === 'revoked') {
    res.status(401).json({ error: 'Kode token ini telah dicabut oleh KPU DEMA AMALI.' });
    return;
  }

  if (tokenRow.status === 'expired' || new Date(tokenRow.expires_at) <= new Date()) {
    db.prepare("UPDATE voter_tokens SET status = 'expired' WHERE id = ?").run(tokenRow.id);
    res.status(401).json({ error: 'Masa berlaku kode token Anda telah kedaluwarsa. Hubungi panitia KPU untuk penerbitan ulang.' });
    return;
  }

  const now = new Date().toISOString();
  if (!voter.verified_at) {
    db.prepare('UPDATE voters SET verified_at = ?, updated_at = ? WHERE id = ?').run(now, now, voter.id);
  }

  const sessionToken = signSessionToken(
    {
      sub: String(voter.id),
      kind: 'voter',
      voterId: voter.id,
      tokenId: tokenRow.id,
      email: voter.email,
    },
    15 * 60
  );

  const candidates = db
    .prepare(`
      SELECT id, ballot_number, full_name, commissariat, photo_url, short_bio, vision, mission_json
      FROM candidates
      WHERE is_active = 1
      ORDER BY ballot_number ASC
    `)
    .all() as Array<{
    id: number;
    ballot_number: number;
    full_name: string;
    commissariat: string;
    photo_url: string;
    short_bio: string;
    vision: string;
    mission_json: string;
  }>;

  res.json({
    sessionToken,
    voter: {
      fullName: voter.full_name,
      email: voter.email,
      commissariat: voter.commissariat,
    },
    candidates: candidates.map((c) => ({
      id: c.id,
      ballotNumber: c.ballot_number,
      fullName: c.full_name,
      commissariat: c.commissariat,
      photoUrl: c.photo_url,
      shortBio: c.short_bio,
      vision: c.vision,
      missions: JSON.parse(c.mission_json) as string[],
    })),
  });
});

app.post('/api/voter/cast', voteRateLimiter, requireVoterSession, (req: AuthedRequest, res) => {
  const { candidateId } = req.body as { candidateId?: number };
  const parsedCandidateId = Number(candidateId);

  if (!Number.isInteger(parsedCandidateId) || parsedCandidateId <= 0) {
    res.status(400).json({ error: 'Pilihan kandidat tidak valid.' });
    return;
  }

  const config = getFormattedConfig();
  if (config.status !== 'active') {
    res.status(403).json({ error: 'Pemungutan suara tidak sedang aktif.' });
    return;
  }

  const candidate = db
    .prepare('SELECT id, is_active FROM candidates WHERE id = ?')
    .get(parsedCandidateId) as { id: number; is_active: number } | undefined;

  if (!candidate || candidate.is_active !== 1) {
    res.status(400).json({ error: 'Kandidat tidak ditemukan atau tidak aktif.' });
    return;
  }

  const voterId = req.voterSession!.voterId!;
  const tokenId = req.voterSession!.tokenId!;
  const now = new Date().toISOString();
  const receiptCode = `KPU-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
  const castBucket = getRoundedCastBucket(new Date());

  // Transaksi atomik: mengunci status pemilih + menandai token terpakai + menyimpan surat suara anonim tanpa relasi voter_id
  const castBallotTx = db.transaction(() => {
    const voterUpdate = db
      .prepare('UPDATE voters SET has_voted = 1, voted_at = ?, updated_at = ? WHERE id = ? AND has_voted = 0')
      .run(now, now, voterId);

    if (voterUpdate.changes !== 1) {
      throw new Error('ALREADY_VOTED');
    }

    const tokenUpdate = db
      .prepare(`
        UPDATE voter_tokens
        SET status = 'used', used_at = ?
        WHERE id = ? AND voter_id = ? AND status = 'active' AND expires_at > ?
      `)
      .run(now, tokenId, voterId, now);

    if (tokenUpdate.changes !== 1) {
      throw new Error('TOKEN_INVALID');
    }

    db.prepare(`
      INSERT INTO ballots (ballot_receipt_code, candidate_id, is_valid, cast_bucket)
      VALUES (?, ?, 1, ?)
    `).run(receiptCode, parsedCandidateId, castBucket);
  });

  try {
    castBallotTx();
    writeAuditLog({
      actorEmail: 'kotak-suara-anonim@system',
      actorRole: 'system',
      action: 'BALLOT_RECORDED',
      targetType: 'ballot',
      targetId: receiptCode,
      details: 'Satu surat suara sah direkam ke kotak suara terenkripsi tanpa tautan identitas pemilih.',
      ipAddress: getClientIp(req),
    });

    res.json({
      success: true,
      receiptCode,
      votedAt: now,
      message: 'Suara Anda telah berhasil direkam secara rahasia. Status hak pilih Anda kini terkunci sebagai SUDAH MEMILIH.',
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'UNKNOWN';
    if (msg === 'ALREADY_VOTED') {
      res.status(409).json({
        code: 'ALREADY_VOTED',
        error: 'Suara ditolak: hak pilih untuk akun ini sudah digunakan sebelumnya.',
      });
      return;
    }
    if (msg === 'TOKEN_INVALID') {
      res.status(409).json({
        code: 'TOKEN_INVALID',
        error: 'Suara ditolak: token verifikasi telah digunakan, dicabut, atau kedaluwarsa.',
      });
      return;
    }
    res.status(500).json({ error: 'Terjadi kesalahan saat menyimpan suara. Tidak ada suara ganda yang tercatat.' });
  }
});

// ============================================================================
// ADMIN AUTHENTICATION & 2FA ROUTES
// ============================================================================

function getEnvAdminOverride(): { email: string; password: string } | null {
  const email = (process.env.KPU_ADMIN_EMAIL || 'kpudemaamali@gmail.com').trim().toLowerCase();
  const password = process.env.KPU_ADMIN_PASSWORD || '';
  if (!password) return null;
  return { email, password };
}

app.get('/api/admin/auth/status', (_req, res) => {
  const adminCount = (db.prepare('SELECT COUNT(*) as c FROM admins').get() as { c: number }).c;
  const envOverride = getEnvAdminOverride();
  const smtpConfigured = Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
  res.json({
    initialized: adminCount > 0 || envOverride !== null,
    envOverrideActive: envOverride !== null,
    smtpConfigured,
  });
});

app.post('/api/admin/auth/setup', authRateLimiter, (req, res) => {
  const adminCount = (db.prepare('SELECT COUNT(*) as c FROM admins').get() as { c: number }).c;
  if (adminCount > 0 || getEnvAdminOverride() !== null) {
    res.status(403).json({ error: 'Akun Super Admin KPU sudah diaktivasi sebelumnya.' });
    return;
  }

  const { email, username, fullName, password } = req.body as {
    email?: string;
    username?: string;
    fullName?: string;
    password?: string;
  };

  if (!email || !username || !fullName || !password) {
    res.status(400).json({ error: 'Nama lengkap, email resmi, username, dan kata sandi wajib diisi.' });
    return;
  }
  if (password.length < 10) {
    res.status(400).json({ error: 'Kata sandi minimal 10 karakter untuk keamanan dashboard KPU.' });
    return;
  }

  const cleanEmail = email.trim().toLowerCase();
  const cleanUsername = username.trim().toLowerCase();
  const passwordHash = hashPassword(password);
  const totpSecret = generateTotpSecret();
  const recoveryCodes = generateRecoveryCodes(6);
  const now = new Date().toISOString();

  const insertSetup = db.transaction(() => {
    const existing = (db.prepare('SELECT COUNT(*) as c FROM admins').get() as { c: number }).c;
    if (existing > 0) throw new Error('ALREADY_INITIALIZED');

    const info = db
      .prepare(`
        INSERT INTO admins (email, username, full_name, role, password_hash, totp_secret, two_factor_enabled, is_active, created_at)
        VALUES (?, ?, ?, 'super_admin', ?, ?, 1, 1, ?)
      `)
      .run(cleanEmail, cleanUsername, fullName.trim(), passwordHash, totpSecret, now);

    const adminId = Number(info.lastInsertRowid);
    const insertCode = db.prepare('INSERT INTO admin_recovery_codes (admin_id, code_hash) VALUES (?, ?)');
    for (const code of recoveryCodes) {
      insertCode.run(adminId, hashShortCode(code));
    }
    return adminId;
  });

  try {
    const adminId = insertSetup();
    writeAuditLog({
      actorEmail: cleanEmail,
      actorRole: 'super_admin',
      action: 'ADMIN_BOOTSTRAP_SETUP',
      targetType: 'admin',
      targetId: String(adminId),
      details: 'Aktivasi pertama akun Super Admin KPU DEMA AMALI dan aktivasi 2FA.',
      ipAddress: getClientIp(req),
    });

    res.json({
      success: true,
      email: cleanEmail,
      totpSecret,
      otpAuthUri: buildOtpAuthUri(cleanEmail, totpSecret),
      recoveryCodes,
    });
  } catch {
    res.status(403).json({ error: 'Aktivasi awal sudah selesai dilakukan.' });
  }
});

app.post('/api/admin/auth/login', authRateLimiter, async (req, res) => {
  const { identifier, password } = req.body as { identifier?: string; password?: string };
  if (!identifier || !password) {
    res.status(400).json({ error: 'Email/username dan kata sandi wajib diisi.' });
    return;
  }

  const cleanId = identifier.trim().toLowerCase();
  const envOverride = getEnvAdminOverride();

  let adminRow = db
    .prepare('SELECT * FROM admins WHERE LOWER(email) = ? OR LOWER(username) = ?')
    .get(cleanId, cleanId) as
    | {
        id: number;
        email: string;
        username: string;
        full_name: string;
        role: 'super_admin' | 'operator' | 'auditor';
        password_hash: string;
        totp_secret: string;
        is_active: number;
      }
    | undefined;

  let passwordValid = false;

  if (envOverride && cleanId === envOverride.email) {
    const a = Buffer.from(password);
    const b = Buffer.from(envOverride.password);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      passwordValid = true;
      if (!adminRow) {
        const now = new Date().toISOString();
        const totpSecret = generateTotpSecret();
        const info = db
          .prepare(`
            INSERT INTO admins (email, username, full_name, role, password_hash, totp_secret, two_factor_enabled, is_active, created_at)
            VALUES (?, 'kpudemaamali', 'Ketua KPU DEMA AMALI', 'super_admin', ?, ?, 1, 1, ?)
          `)
          .run(envOverride.email, hashPassword(password), totpSecret, now);
        adminRow = db.prepare('SELECT * FROM admins WHERE id = ?').get(Number(info.lastInsertRowid)) as typeof adminRow;
      }
    }
  } else if (adminRow) {
    passwordValid = verifyPassword(password, adminRow.password_hash);
  }

  if (!adminRow || !passwordValid || adminRow.is_active !== 1) {
    res.status(401).json({ error: 'Kredensial admin tidak valid.' });
    return;
  }

  // Also issue an Email OTP if SMTP is configured
  let smtpOtpSent = false;
  if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
    const otpCode = String(crypto.randomInt(100000, 999999));
    const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
    db.prepare(`
      INSERT INTO admin_email_otps (admin_id, otp_hash, expires_at, attempts, created_at)
      VALUES (?, ?, ?, 0, ?)
    `).run(adminRow.id, hashShortCode(otpCode), expiresAt, new Date().toISOString());

    try {
      const mailRes = await sendAdminOtpEmail({
        toEmail: adminRow.email,
        fullName: adminRow.full_name,
        otpCode,
      });
      smtpOtpSent = mailRes.sent;
    } catch {
      smtpOtpSent = false;
    }
  }

  const preAuthToken = signSessionToken(
    {
      sub: String(adminRow.id),
      kind: 'admin_preauth',
      email: adminRow.email,
      role: adminRow.role,
    },
    10 * 60
  );

  const [localPart, domainPart] = adminRow.email.split('@');
  const masked = `${localPart.slice(0, 2)}•••@${domainPart || ''}`;

  res.json({
    requiresTwoFactor: true,
    preAuthToken,
    emailMasked: masked,
    smtpOtpSent,
    totpAvailable: true,
  });
});

app.post('/api/admin/auth/verify-2fa', authRateLimiter, (req, res) => {
  const { preAuthToken, code } = req.body as { preAuthToken?: string; code?: string };
  if (!preAuthToken || !code) {
    res.status(400).json({ error: 'Kode verifikasi dua faktor wajib diisi.' });
    return;
  }

  const payload = verifySessionToken(preAuthToken, 'admin_preauth');
  if (!payload) {
    res.status(401).json({ error: 'Sesi verifikasi 2FA telah kedaluwarsa. Silakan login ulang.' });
    return;
  }

  const adminRow = db
    .prepare('SELECT * FROM admins WHERE id = ? AND is_active = 1')
    .get(Number(payload.sub)) as
    | {
        id: number;
        email: string;
        username: string;
        full_name: string;
        role: 'super_admin' | 'operator' | 'auditor';
        totp_secret: string;
      }
    | undefined;

  if (!adminRow) {
    res.status(401).json({ error: 'Akun admin tidak ditemukan.' });
    return;
  }

  const cleanCode = code.trim().toUpperCase();
  let verified = false;
  let methodUsed = '';

  // 1. Check TOTP
  if (/^\d{6}$/.test(cleanCode) && verifyTotp(adminRow.totp_secret, cleanCode)) {
    verified = true;
    methodUsed = 'TOTP Authenticator';
  }

  // 2. Check Email OTP if active
  if (!verified && /^\d{6}$/.test(cleanCode)) {
    const otpRow = db
      .prepare(`
        SELECT * FROM admin_email_otps
        WHERE admin_id = ? AND used_at IS NULL AND expires_at > ? AND attempts < 5
        ORDER BY id DESC LIMIT 1
      `)
      .get(adminRow.id, new Date().toISOString()) as
      | { id: number; otp_hash: string; attempts: number }
      | undefined;

    if (otpRow) {
      if (otpRow.otp_hash === hashShortCode(cleanCode)) {
        db.prepare('UPDATE admin_email_otps SET used_at = ? WHERE id = ?').run(new Date().toISOString(), otpRow.id);
        verified = true;
        methodUsed = 'Email OTP';
      } else {
        db.prepare('UPDATE admin_email_otps SET attempts = attempts + 1 WHERE id = ?').run(otpRow.id);
      }
    }
  }

  // 3. Check One-Time Recovery Code
  if (!verified && cleanCode.startsWith('KPU-')) {
    const codeHash = hashShortCode(cleanCode);
    const recoveryRow = db
      .prepare('SELECT id FROM admin_recovery_codes WHERE admin_id = ? AND code_hash = ? AND used_at IS NULL')
      .get(adminRow.id, codeHash) as { id: number } | undefined;

    if (recoveryRow) {
      db.prepare('UPDATE admin_recovery_codes SET used_at = ? WHERE id = ?').run(new Date().toISOString(), recoveryRow.id);
      verified = true;
      methodUsed = 'Kode Pemulihan';
    }
  }

  if (!verified) {
    res.status(401).json({ error: 'Kode OTP / Authenticator / Kode Pemulihan tidak valid atau kedaluwarsa.' });
    return;
  }

  const now = new Date().toISOString();
  db.prepare('UPDATE admins SET last_login_at = ? WHERE id = ?').run(now, adminRow.id);

  writeAuditLog({
    actorEmail: adminRow.email,
    actorRole: adminRow.role,
    action: 'ADMIN_LOGIN',
    targetType: 'admin',
    targetId: String(adminRow.id),
    details: `Login berhasil melalui verifikasi 2FA (${methodUsed}).`,
    ipAddress: getClientIp(req),
  });

  const adminToken = signSessionToken(
    {
      sub: String(adminRow.id),
      kind: 'admin',
      role: adminRow.role,
      email: adminRow.email,
    },
    4 * 60 * 60
  );

  res.json({
    token: adminToken,
    admin: {
      id: adminRow.id,
      email: adminRow.email,
      username: adminRow.username,
      fullName: adminRow.full_name,
      role: adminRow.role,
    },
  });
});

app.get('/api/admin/auth/me', requireAdmin(), (req: AuthedRequest, res) => {
  res.json({
    admin: req.admin,
    smtpConfigured: Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS),
  });
});

// ============================================================================
// ADMIN MONITORING, VOTERS, TOKENS, CANDIDATES, CONFIG, AUDIT & BACKUP
// ============================================================================

app.get('/api/admin/dashboard', requireAdmin(), (_req, res) => {
  const stats = getElectionStatistics();
  const config = getFormattedConfig();
  const { tally, ranked, totalValidVotes } = getCandidateResults();

  const tokenStats = db
    .prepare(`
      SELECT
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) as activeTokens,
        SUM(CASE WHEN status = 'used' THEN 1 ELSE 0 END) as usedTokens,
        SUM(CASE WHEN status = 'expired' THEN 1 ELSE 0 END) as expiredTokens,
        SUM(CASE WHEN status = 'revoked' THEN 1 ELSE 0 END) as revokedTokens
      FROM voter_tokens
    `)
    .get() as {
    activeTokens: number | null;
    usedTokens: number | null;
    expiredTokens: number | null;
    revokedTokens: number | null;
  };

  const recentLogs = db
    .prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 12')
    .all();

  res.json({
    config,
    stats: {
      ...stats,
      activeTokens: tokenStats.activeTokens || 0,
      usedTokens: tokenStats.usedTokens || 0,
      expiredTokens: tokenStats.expiredTokens || 0,
      revokedTokens: tokenStats.revokedTokens || 0,
    },
    tally,
    ranked,
    totalValidVotes,
    recentLogs,
  });
});

// Voters Management
app.get('/api/admin/voters', requireAdmin(), (req, res) => {
  expireStaleTokens();
  const q = String(req.query.q || '').trim().toLowerCase();
  const statusFilter = String(req.query.status || 'all');

  let whereClause = 'WHERE 1=1';
  const params: unknown[] = [];

  if (q) {
    whereClause += ' AND (LOWER(v.full_name) LIKE ? OR LOWER(v.email) LIKE ? OR LOWER(v.commissariat) LIKE ?)';
    const pattern = `%${q}%`;
    params.push(pattern, pattern, pattern);
  }

  if (statusFilter === 'voted') {
    whereClause += ' AND v.has_voted = 1';
  } else if (statusFilter === 'not_voted') {
    whereClause += ' AND v.has_voted = 0';
  }

  const rows = db
    .prepare(`
      SELECT
        v.id, v.full_name, v.email, v.commissariat, v.nim, v.is_verified_dpt,
        v.has_voted, v.verified_at, v.voted_at, v.created_at,
        t.id as token_id, t.token_mask, t.status as token_status, t.expires_at as token_expires_at,
        t.sent_at as token_sent_at, t.delivery_status as token_delivery_status
      FROM voters v
      LEFT JOIN voter_tokens t ON t.id = (
        SELECT id FROM voter_tokens vt WHERE vt.voter_id = v.id ORDER BY vt.id DESC LIMIT 1
      )
      ${whereClause}
      ORDER BY v.id DESC
    `)
    .all(...params);

  res.json({ voters: rows });
});

app.post('/api/admin/voters', requireAdmin(['super_admin', 'operator']), (req: AuthedRequest, res) => {
  const { fullName, email, commissariat, nim } = req.body as {
    fullName?: string;
    email?: string;
    commissariat?: string;
    nim?: string;
  };

  if (!fullName || !email || !commissariat) {
    res.status(400).json({ error: 'Nama lengkap, email, dan asal komisariat wajib diisi.' });
    return;
  }

  const cleanEmail = email.trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(cleanEmail)) {
    res.status(400).json({ error: 'Format alamat email tidak valid.' });
    return;
  }

  const now = new Date().toISOString();
  try {
    const info = db
      .prepare(`
        INSERT INTO voters (full_name, email, commissariat, nim, is_verified_dpt, has_voted, created_at, updated_at)
        VALUES (?, ?, ?, ?, 1, 0, ?, ?)
      `)
      .run(fullName.trim(), cleanEmail, commissariat.trim(), (nim || '').trim(), now, now);

    writeAuditLog({
      actorEmail: req.admin!.email,
      actorRole: req.admin!.role,
      action: 'VOTER_ADDED',
      targetType: 'voter',
      targetId: String(info.lastInsertRowid),
      details: `Menambahkan pemilih DPT: ${fullName.trim()} (${cleanEmail}).`,
      ipAddress: getClientIp(req),
    });

    res.status(201).json({ id: Number(info.lastInsertRowid), message: 'Data pemilih berhasil ditambahkan.' });
  } catch {
    res.status(409).json({ error: 'Alamat email sudah terdaftar dalam database pemilih.' });
  }
});

app.put('/api/admin/voters/:id', requireAdmin(['super_admin', 'operator']), (req: AuthedRequest, res) => {
  const voterId = Number(req.params.id);
  const { fullName, email, commissariat, nim, isVerifiedDpt } = req.body as {
    fullName?: string;
    email?: string;
    commissariat?: string;
    nim?: string;
    isVerifiedDpt?: boolean;
  };

  const existing = db.prepare('SELECT * FROM voters WHERE id = ?').get(voterId) as
    | { id: number; email: string; has_voted: number }
    | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Pemilih tidak ditemukan.' });
    return;
  }

  if (!fullName || !email || !commissariat) {
    res.status(400).json({ error: 'Nama lengkap, email, dan asal komisariat wajib diisi.' });
    return;
  }

  const cleanEmail = email.trim().toLowerCase();
  const now = new Date().toISOString();

  try {
    db.prepare(`
      UPDATE voters
      SET full_name = ?, email = ?, commissariat = ?, nim = ?, is_verified_dpt = ?, updated_at = ?
      WHERE id = ?
    `).run(
      fullName.trim(),
      cleanEmail,
      commissariat.trim(),
      (nim || '').trim(),
      isVerifiedDpt === false ? 0 : 1,
      now,
      voterId
    );

    writeAuditLog({
      actorEmail: req.admin!.email,
      actorRole: req.admin!.role,
      action: 'VOTER_UPDATED',
      targetType: 'voter',
      targetId: String(voterId),
      details: `Memperbarui data pemilih: ${fullName.trim()} (${cleanEmail}).`,
      ipAddress: getClientIp(req),
    });

    res.json({ message: 'Data pemilih berhasil diperbarui.' });
  } catch {
    res.status(409).json({ error: 'Email tersebut sudah digunakan oleh pemilih lain.' });
  }
});

app.delete('/api/admin/voters/:id', requireAdmin(['super_admin', 'operator']), (req: AuthedRequest, res) => {
  const voterId = Number(req.params.id);
  const existing = db.prepare('SELECT id, full_name, email, has_voted FROM voters WHERE id = ?').get(voterId) as
    | { id: number; full_name: string; email: string; has_voted: number }
    | undefined;

  if (!existing) {
    res.status(404).json({ error: 'Pemilih tidak ditemukan.' });
    return;
  }
  if (existing.has_voted === 1) {
    res.status(409).json({ error: 'Pemilih yang SUDAH MEMILIH tidak dapat dihapus demi menjaga integritas dan konsistensi audit kotak suara.' });
    return;
  }

  db.prepare('DELETE FROM voters WHERE id = ?').run(voterId);
  writeAuditLog({
    actorEmail: req.admin!.email,
    actorRole: req.admin!.role,
    action: 'VOTER_DELETED',
    targetType: 'voter',
    targetId: String(voterId),
    details: `Menghapus pemilih belum memilih: ${existing.full_name} (${existing.email}).`,
    ipAddress: getClientIp(req),
  });

  res.json({ message: 'Data pemilih berhasil dihapus.' });
});

app.post('/api/admin/voters/import', requireAdmin(['super_admin', 'operator']), (req: AuthedRequest, res) => {
  const { fileBase64 } = req.body as { fileBase64?: string };
  if (!fileBase64) {
    res.status(400).json({ error: 'Berkas Excel atau CSV wajib diunggah.' });
    return;
  }

  try {
    const cleanBase64 = fileBase64.includes(',') ? fileBase64.split(',')[1] : fileBase64;
    const buffer = Buffer.from(cleanBase64, 'base64');
    const workbook = XLSX.read(buffer, { type: 'buffer' });
    const firstSheet = workbook.SheetNames[0];
    if (!firstSheet) {
      res.status(400).json({ error: 'Berkas tidak memiliki lembar data yang valid.' });
      return;
    }

    const rows = XLSX.utils.sheet_to_json<Record<string, unknown>>(workbook.Sheets[firstSheet], { defval: '' });
    if (rows.length === 0) {
      res.status(400).json({ error: 'Berkas kosong atau format kolom tidak terbaca.' });
      return;
    }

    const now = new Date().toISOString();
    let inserted = 0;
    let skipped = 0;

    const insertStmt = db.prepare(`
      INSERT INTO voters (full_name, email, commissariat, nim, is_verified_dpt, has_voted, created_at, updated_at)
      VALUES (?, ?, ?, ?, 1, 0, ?, ?)
      ON CONFLICT(email) DO NOTHING
    `);

    const importTx = db.transaction(() => {
      for (const rawRow of rows) {
        const normalized: Record<string, string> = {};
        for (const [k, v] of Object.entries(rawRow)) {
          normalized[k.trim().toLowerCase()] = String(v ?? '').trim();
        }
        const fullName = normalized['nama'] || normalized['nama lengkap'] || normalized['full_name'] || normalized['name'] || '';
        const email = (normalized['email'] || normalized['alamat email'] || '').toLowerCase();
        const commissariat =
          normalized['komisariat'] ||
          normalized['asal komisariat'] ||
          normalized['kampus'] ||
          normalized['perguruan tinggi'] ||
          normalized['commissariat'] ||
          '';
        const nim = normalized['nim'] || '';

        if (!fullName || !email || !commissariat || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          skipped++;
          continue;
        }
        const result = insertStmt.run(fullName, email, commissariat, nim, now, now);
        if (result.changes > 0) inserted++;
        else skipped++;
      }
    });

    importTx();

    writeAuditLog({
      actorEmail: req.admin!.email,
      actorRole: req.admin!.role,
      action: 'VOTERS_IMPORTED',
      targetType: 'voter_batch',
      targetId: String(rows.length),
      details: `Impor DPT selesai: ${inserted} pemilih ditambahkan, ${skipped} baris dilewati/duplikat.`,
      ipAddress: getClientIp(req),
    });

    res.json({ inserted, skipped, totalRows: rows.length });
  } catch {
    res.status(400).json({ error: 'Gagal memproses berkas Excel/CSV. Pastikan format kolom: Nama Lengkap, Email, Asal Komisariat.' });
  }
});

// Token Management
app.get('/api/admin/tokens', requireAdmin(), (_req, res) => {
  expireStaleTokens();
  const tokens = db
    .prepare(`
      SELECT
        t.id, t.voter_id, t.token_mask, t.status, t.expires_at, t.sent_at,
        t.delivery_status, t.delivery_note, t.used_at, t.created_at,
        v.full_name, v.email, v.commissariat, v.has_voted
      FROM voter_tokens t
      JOIN voters v ON v.id = t.voter_id
      ORDER BY t.id DESC
    `)
    .all();

  res.json({ tokens });
});

app.post('/api/admin/tokens/generate', requireAdmin(['super_admin', 'operator']), async (req: AuthedRequest, res) => {
  const { voterIds, generateForAllMissing, expiresInHours, sendEmail } = req.body as {
    voterIds?: number[];
    generateForAllMissing?: boolean;
    expiresInHours?: number;
    sendEmail?: boolean;
  };

  const hours = Math.min(168, Math.max(1, Number(expiresInHours || 48)));
  const expiresAt = new Date(Date.now() + hours * 3600 * 1000).toISOString();
  const now = new Date().toISOString();
  const pepper = getTokenPepper();
  const appUrl = process.env.APP_URL || `http://localhost:${PORT}`;

  let targetVoters: Array<{ id: number; full_name: string; email: string; commissariat: string }> = [];

  if (generateForAllMissing) {
    targetVoters = db
      .prepare(`
        SELECT v.id, v.full_name, v.email, v.commissariat
        FROM voters v
        WHERE v.has_voted = 0 AND v.is_verified_dpt = 1
        AND NOT EXISTS (
          SELECT 1 FROM voter_tokens t WHERE t.voter_id = v.id AND t.status = 'active' AND t.expires_at > ?
        )
      `)
      .all(now) as typeof targetVoters;
  } else if (Array.isArray(voterIds) && voterIds.length > 0) {
    const cleanIds = voterIds.filter((id) => Number.isInteger(id) && id > 0);
    if (cleanIds.length > 0) {
      const placeholders = cleanIds.map(() => '?').join(',');
      targetVoters = db
        .prepare(`SELECT id, full_name, email, commissariat FROM voters WHERE id IN (${placeholders}) AND has_voted = 0 AND is_verified_dpt = 1`)
        .all(...cleanIds) as typeof targetVoters;
    }
  }

  if (targetVoters.length === 0) {
    res.status(400).json({ error: 'Tidak ada pemilih yang memenuhi syarat untuk diterbitkan token baru.' });
    return;
  }

  const revokeOld = db.prepare("UPDATE voter_tokens SET status = 'revoked' WHERE voter_id = ? AND status = 'active'");
  const insertToken = db.prepare(`
    INSERT INTO voter_tokens (voter_id, token_hash, token_mask, status, expires_at, sent_at, delivery_status, delivery_note, created_at)
    VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?)
  `);

  const issuedList: Array<{
    voterId: number;
    tokenId: number;
    fullName: string;
    email: string;
    commissariat: string;
    token: string;
    mask: string;
    expiresAt: string;
    deliveryStatus: string;
    deliveryNote: string;
  }> = [];

  for (const voter of targetVoters) {
    const { token, mask } = generatePlainVoterToken();
    const tokenHash = hashVoterToken(token, pepper);

    let deliveryStatus = 'issued';
    let deliveryNote = 'Token terbit dan siap didistribusikan oleh panitia.';
    let sentAt: string | null = null;

    if (sendEmail) {
      try {
        const mailRes = await sendVoterTokenEmail({
          toEmail: voter.email,
          fullName: voter.full_name,
          commissariat: voter.commissariat,
          token,
          expiresAtIso: expiresAt,
          appUrl,
        });
        deliveryStatus = mailRes.sent ? 'sent_email' : 'offline_manual';
        deliveryNote = mailRes.message;
        if (mailRes.sent) sentAt = new Date().toISOString();
      } catch (err) {
        deliveryStatus = 'email_failed';
        deliveryNote = err instanceof Error ? err.message : 'Gagal mengirim email SMTP.';
      }
    }

    const tokenId = db.transaction(() => {
      revokeOld.run(voter.id);
      const info = insertToken.run(voter.id, tokenHash, mask, expiresAt, sentAt, deliveryStatus, deliveryNote, now);
      return Number(info.lastInsertRowid);
    })();

    issuedList.push({
      voterId: voter.id,
      tokenId,
      fullName: voter.full_name,
      email: voter.email,
      commissariat: voter.commissariat,
      token,
      mask,
      expiresAt,
      deliveryStatus,
      deliveryNote,
    });
  }

  writeAuditLog({
    actorEmail: req.admin!.email,
    actorRole: req.admin!.role,
    action: 'TOKENS_GENERATED',
    targetType: 'voter_token',
    targetId: String(issuedList.length),
    details: `Menerbitkan ${issuedList.length} token verifikasi unik terenkripsi (masa berlaku ${hours} jam${sendEmail ? ', kirim email' : ''}).`,
    ipAddress: getClientIp(req),
  });

  res.json({
    generatedCount: issuedList.length,
    emailedCount: issuedList.filter((i) => i.deliveryStatus === 'sent_email').length,
    issuedTokens: issuedList,
  });
});

app.post('/api/admin/tokens/:id/revoke', requireAdmin(['super_admin', 'operator']), (req: AuthedRequest, res) => {
  const tokenId = Number(req.params.id);
  const existing = db.prepare('SELECT id, token_mask, status FROM voter_tokens WHERE id = ?').get(tokenId) as
    | { id: number; token_mask: string; status: string }
    | undefined;

  if (!existing) {
    res.status(404).json({ error: 'Token tidak ditemukan.' });
    return;
  }
  if (existing.status !== 'active') {
    res.status(400).json({ error: 'Hanya token berstatus aktif yang dapat dicabut.' });
    return;
  }

  db.prepare("UPDATE voter_tokens SET status = 'revoked' WHERE id = ?").run(tokenId);
  writeAuditLog({
    actorEmail: req.admin!.email,
    actorRole: req.admin!.role,
    action: 'TOKEN_REVOKED',
    targetType: 'voter_token',
    targetId: String(tokenId),
    details: `Mencabut token aktif ${existing.token_mask}.`,
    ipAddress: getClientIp(req),
  });

  res.json({ message: 'Token berhasil dicabut.' });
});

// Candidate Photo Upload (safe base64 image confined to data/uploads)
app.post('/api/admin/upload-photo', requireAdmin(['super_admin', 'operator']), (req, res) => {
  const { dataUrl } = req.body as { dataUrl?: string };
  if (!dataUrl || typeof dataUrl !== 'string') {
    res.status(400).json({ error: 'Data gambar tidak valid.' });
    return;
  }

  const match = /^data:image\/(jpeg|png|webp);base64,([A-Za-z0-9+/=]+)$/.exec(dataUrl);
  if (!match) {
    res.status(400).json({ error: 'Format foto harus JPG, PNG, atau WebP.' });
    return;
  }

  const ext = match[1] === 'jpeg' ? 'jpg' : match[1];
  const buffer = Buffer.from(match[2], 'base64');
  if (buffer.length > 2 * 1024 * 1024) {
    res.status(400).json({ error: 'Ukuran foto maksimal 2 MB.' });
    return;
  }

  const fileName = `kandidat_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`;
  const uploadsDir = getUploadsDir();
  const targetPath = path.resolve(uploadsDir, fileName);
  if (!targetPath.startsWith(uploadsDir + path.sep)) {
    res.status(400).json({ error: 'Jalur unggahan tidak valid.' });
    return;
  }

  fs.writeFileSync(targetPath, buffer);
  res.json({ url: `/uploads/${fileName}` });
});

// Candidates Management
app.get('/api/admin/candidates', requireAdmin(), (_req, res) => {
  const rows = db
    .prepare('SELECT * FROM candidates ORDER BY ballot_number ASC')
    .all() as Array<{
    id: number;
    ballot_number: number;
    full_name: string;
    commissariat: string;
    photo_url: string;
    short_bio: string;
    vision: string;
    mission_json: string;
    is_active: number;
    created_at: string;
    updated_at: string;
  }>;

  res.json({
    candidates: rows.map((c) => ({
      id: c.id,
      ballotNumber: c.ballot_number,
      fullName: c.full_name,
      commissariat: c.commissariat,
      photoUrl: c.photo_url,
      shortBio: c.short_bio,
      vision: c.vision,
      missions: JSON.parse(c.mission_json) as string[],
      isActive: c.is_active === 1,
    })),
  });
});

app.post('/api/admin/candidates', requireAdmin(['super_admin', 'operator']), (req: AuthedRequest, res) => {
  const { ballotNumber, fullName, commissariat, photoUrl, shortBio, vision, missions, isActive } = req.body as {
    ballotNumber?: number;
    fullName?: string;
    commissariat?: string;
    photoUrl?: string;
    shortBio?: string;
    vision?: string;
    missions?: string[];
    isActive?: boolean;
  };

  const parsedBallot = Number(ballotNumber);
  if (!Number.isInteger(parsedBallot) || parsedBallot <= 0) {
    res.status(400).json({ error: 'Nomor urut kandidat harus berupa bilangan bulat positif (minimal 1).' });
    return;
  }

  if (!fullName?.trim() || !commissariat?.trim() || !shortBio?.trim() || !vision?.trim()) {
    res.status(400).json({ error: 'Nama lengkap, komisariat, deskripsi profil, dan visi wajib diisi.' });
    return;
  }

  const finalPhoto = photoUrl && isValidPhotoUrl(photoUrl) ? photoUrl : '/src/assets/images/kandidat_01_portrait_1796393228646.jpg';
  const cleanMissions = Array.isArray(missions) ? missions.map((m) => String(m).trim()).filter(Boolean) : [];
  const now = new Date().toISOString();

  try {
    const info = db
      .prepare(`
        INSERT INTO candidates (ballot_number, full_name, commissariat, photo_url, short_bio, vision, mission_json, is_active, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        parsedBallot,
        fullName.trim(),
        commissariat.trim(),
        finalPhoto,
        shortBio.trim(),
        vision.trim(),
        JSON.stringify(cleanMissions),
        isActive === false ? 0 : 1,
        now,
        now
      );

    writeAuditLog({
      actorEmail: req.admin!.email,
      actorRole: req.admin!.role,
      action: 'CANDIDATE_ADDED',
      targetType: 'candidate',
      targetId: String(info.lastInsertRowid),
      details: `Menambahkan calon nomor urut ${parsedBallot}: ${fullName.trim()}.`,
      ipAddress: getClientIp(req),
    });

    res.status(201).json({ id: Number(info.lastInsertRowid), message: 'Kandidat berhasil ditambahkan.' });
  } catch {
    res.status(409).json({ error: `Nomor urut ${parsedBallot} sudah digunakan oleh kandidat lain. Gunakan nomor urut yang berbeda.` });
  }
});

app.put('/api/admin/candidates/:id', requireAdmin(['super_admin', 'operator']), (req: AuthedRequest, res) => {
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId) || candidateId <= 0) {
    res.status(400).json({ error: 'ID kandidat tidak valid.' });
    return;
  }

  const existing = db.prepare('SELECT * FROM candidates WHERE id = ?').get(candidateId) as { id: number; photo_url: string } | undefined;
  if (!existing) {
    res.status(404).json({ error: 'Kandidat tidak ditemukan.' });
    return;
  }

  const { ballotNumber, fullName, commissariat, photoUrl, shortBio, vision, missions, isActive } = req.body as {
    ballotNumber?: number;
    fullName?: string;
    commissariat?: string;
    photoUrl?: string;
    shortBio?: string;
    vision?: string;
    missions?: string[];
    isActive?: boolean;
  };

  const parsedBallot = Number(ballotNumber);
  if (!Number.isInteger(parsedBallot) || parsedBallot <= 0) {
    res.status(400).json({ error: 'Nomor urut kandidat harus berupa bilangan bulat positif (minimal 1).' });
    return;
  }

  if (!fullName?.trim() || !commissariat?.trim() || !shortBio?.trim() || !vision?.trim()) {
    res.status(400).json({ error: 'Seluruh data utama kandidat wajib dilengkapi.' });
    return;
  }

  const finalPhoto = photoUrl && isValidPhotoUrl(photoUrl) ? photoUrl : existing.photo_url;
  const cleanMissions = Array.isArray(missions) ? missions.map((m) => String(m).trim()).filter(Boolean) : [];
  const now = new Date().toISOString();

  try {
    db.prepare(`
      UPDATE candidates
      SET ballot_number = ?, full_name = ?, commissariat = ?, photo_url = ?, short_bio = ?, vision = ?, mission_json = ?, is_active = ?, updated_at = ?
      WHERE id = ?
    `).run(
      parsedBallot,
      fullName.trim(),
      commissariat.trim(),
      finalPhoto,
      shortBio.trim(),
      vision.trim(),
      JSON.stringify(cleanMissions),
      isActive ? 1 : 0,
      now,
      candidateId
    );

    writeAuditLog({
      actorEmail: req.admin!.email,
      actorRole: req.admin!.role,
      action: 'CANDIDATE_UPDATED',
      targetType: 'candidate',
      targetId: String(candidateId),
      details: `Memperbarui kandidat no. ${parsedBallot} (${fullName.trim()}), status aktif: ${isActive ? 'Ya' : 'Nonaktif'}.`,
      ipAddress: getClientIp(req),
    });

    res.json({ message: 'Data kandidat berhasil diperbarui.' });
  } catch {
    res.status(409).json({ error: `Nomor urut ${parsedBallot} bentrok dengan kandidat lain.` });
  }
});

app.patch('/api/admin/candidates/:id/status', requireAdmin(['super_admin', 'operator']), (req: AuthedRequest, res) => {
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId) || candidateId <= 0) {
    res.status(400).json({ error: 'ID kandidat tidak valid.' });
    return;
  }

  const existing = db
    .prepare('SELECT id, ballot_number, full_name, is_active FROM candidates WHERE id = ?')
    .get(candidateId) as { id: number; ballot_number: number; full_name: string; is_active: number } | undefined;

  if (!existing) {
    res.status(404).json({ error: 'Kandidat tidak ditemukan.' });
    return;
  }

  const { isActive } = req.body as { isActive?: boolean };
  const nextActive = typeof isActive === 'boolean' ? (isActive ? 1 : 0) : existing.is_active === 1 ? 0 : 1;
  const now = new Date().toISOString();

  db.prepare('UPDATE candidates SET is_active = ?, updated_at = ? WHERE id = ?').run(nextActive, now, candidateId);

  writeAuditLog({
    actorEmail: req.admin!.email,
    actorRole: req.admin!.role,
    action: 'CANDIDATE_STATUS_UPDATED',
    targetType: 'candidate',
    targetId: String(candidateId),
    details: `Mengubah status kandidat no. ${existing.ballot_number} (${existing.full_name}) menjadi ${nextActive === 1 ? 'Aktif' : 'Nonaktif'}.`,
    ipAddress: getClientIp(req),
  });

  res.json({
    isActive: nextActive === 1,
    message: nextActive === 1 ? `Kandidat ${existing.full_name} diaktifkan kembali pada surat suara.` : `Kandidat ${existing.full_name} dinonaktifkan dari surat suara.`,
  });
});

app.delete('/api/admin/candidates/:id', requireAdmin(['super_admin', 'operator']), (req: AuthedRequest, res) => {
  const candidateId = Number(req.params.id);
  if (!Number.isInteger(candidateId) || candidateId <= 0) {
    res.status(400).json({ error: 'ID kandidat tidak valid.' });
    return;
  }

  const existing = db
    .prepare('SELECT id, ballot_number, full_name FROM candidates WHERE id = ?')
    .get(candidateId) as { id: number; ballot_number: number; full_name: string } | undefined;

  if (!existing) {
    res.status(404).json({ error: 'Kandidat tidak ditemukan.' });
    return;
  }

  const ballotCount = (db.prepare('SELECT COUNT(*) as c FROM ballots WHERE candidate_id = ?').get(candidateId) as { c: number }).c;
  const correctionCount = (db.prepare('SELECT COUNT(*) as c FROM official_corrections WHERE candidate_id = ?').get(candidateId) as { c: number }).c;

  if (ballotCount > 0 || correctionCount > 0) {
    res.status(409).json({
      error: `Kandidat "${existing.full_name}" tidak dapat dihapus karena sudah memiliki ${ballotCount} surat suara atau catatan koreksi pleno. Gunakan tombol Nonaktifkan agar tidak tampil di surat suara.`,
    });
    return;
  }

  db.prepare('DELETE FROM candidates WHERE id = ?').run(candidateId);

  writeAuditLog({
    actorEmail: req.admin!.email,
    actorRole: req.admin!.role,
    action: 'CANDIDATE_DELETED',
    targetType: 'candidate',
    targetId: String(candidateId),
    details: `Menghapus kandidat nomor urut ${existing.ballot_number}: ${existing.full_name}.`,
    ipAddress: getClientIp(req),
  });

  res.json({ message: `Kandidat "${existing.full_name}" berhasil dihapus.` });
});

// Election Config & Publish Control
app.put('/api/admin/election/config', requireAdmin(['super_admin']), (req: AuthedRequest, res) => {
  const { status, resultsPublished, votingStart, votingEnd, announcements, schedule } = req.body as {
    status?: 'upcoming' | 'active' | 'closed';
    resultsPublished?: boolean;
    votingStart?: string;
    votingEnd?: string;
    announcements?: unknown[];
    schedule?: unknown[];
  };

  const current = getFormattedConfig();
  const nextStatus = status && ['upcoming', 'active', 'closed'].includes(status) ? status : current.status;
  const nextPublished = typeof resultsPublished === 'boolean' ? (resultsPublished ? 1 : 0) : current.resultsPublished ? 1 : 0;
  const now = new Date().toISOString();

  db.prepare(`
    UPDATE election_config
    SET status = ?, results_published = ?, voting_start = ?, voting_end = ?, announcements_json = ?, schedule_json = ?, updated_at = ?
    WHERE id = 1
  `).run(
    nextStatus,
    nextPublished,
    votingStart || current.votingStart,
    votingEnd || current.votingEnd,
    JSON.stringify(Array.isArray(announcements) ? announcements : current.announcements),
    JSON.stringify(Array.isArray(schedule) ? schedule : current.schedule),
    now
  );

  writeAuditLog({
    actorEmail: req.admin!.email,
    actorRole: req.admin!.role,
    action: 'ELECTION_CONFIG_UPDATED',
    targetType: 'election_config',
    targetId: '1',
    details: `Status pemilihan: ${nextStatus}, Publikasi hasil resmi: ${nextPublished === 1 ? 'DIBUKA' : 'TERTUTUP'}.`,
    ipAddress: getClientIp(req),
  });

  res.json({ config: getFormattedConfig(), message: 'Pengaturan penyelenggaraan pemilihan berhasil disimpan.' });
});

// Official Recorded Pleno Correction Mechanism (cannot silently edit ballots)
app.post('/api/admin/official-correction', requireAdmin(['super_admin']), (req: AuthedRequest, res) => {
  const { beritaAcaraNo, candidateId, deltaVotes, reason, twoFactorCode } = req.body as {
    beritaAcaraNo?: string;
    candidateId?: number;
    deltaVotes?: number;
    reason?: string;
    twoFactorCode?: string;
  };

  if (!beritaAcaraNo || !candidateId || deltaVotes === undefined || !reason || !twoFactorCode) {
    res.status(400).json({ error: 'Nomor Berita Acara, kandidat, selisih koreksi, alasan, dan kode 2FA wajib diisi.' });
    return;
  }

  const adminRow = db.prepare('SELECT totp_secret FROM admins WHERE id = ?').get(req.admin!.id) as { totp_secret: string };
  if (!verifyTotp(adminRow.totp_secret, twoFactorCode)) {
    res.status(401).json({ error: 'Kode verifikasi 2FA Authenticator tidak valid.' });
    return;
  }

  const candidate = db.prepare('SELECT id, full_name, ballot_number FROM candidates WHERE id = ?').get(Number(candidateId)) as
    | { id: number; full_name: string; ballot_number: number }
    | undefined;
  if (!candidate) {
    res.status(404).json({ error: 'Kandidat tidak ditemukan.' });
    return;
  }

  const delta = Number(deltaVotes);
  if (!Number.isInteger(delta) || delta === 0) {
    res.status(400).json({ error: 'Nilai koreksi suara harus berupa bilangan bulat bukan nol.' });
    return;
  }

  const now = new Date().toISOString();
  const info = db
    .prepare(`
      INSERT INTO official_corrections (berita_acara_no, candidate_id, delta_votes, reason, authorized_by, created_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `)
    .run(beritaAcaraNo.trim(), candidate.id, delta, reason.trim(), req.admin!.email, now);

  writeAuditLog({
    actorEmail: req.admin!.email,
    actorRole: req.admin!.role,
    action: 'OFFICIAL_CORRECTION_RECORDED',
    targetType: 'official_correction',
    targetId: String(info.lastInsertRowid),
    details: `BA ${beritaAcaraNo.trim()} — Koreksi suara kandidat no. ${candidate.ballot_number} (${candidate.full_name}): ${delta > 0 ? `+${delta}` : delta}. Alasan: ${reason.trim()}`,
    ipAddress: getClientIp(req),
  });

  res.status(201).json({ message: 'Koreksi resmi tercatat permanen dalam Berita Acara dan Audit Log.' });
});

// Admin Team & RBAC
app.get('/api/admin/admins', requireAdmin(['super_admin']), (_req, res) => {
  const rows = db
    .prepare('SELECT id, email, username, full_name, role, is_active, last_login_at, created_at FROM admins ORDER BY id ASC')
    .all();
  res.json({ admins: rows });
});

app.post('/api/admin/admins', requireAdmin(['super_admin']), (req: AuthedRequest, res) => {
  const { email, username, fullName, role, password } = req.body as {
    email?: string;
    username?: string;
    fullName?: string;
    role?: 'super_admin' | 'operator' | 'auditor';
    password?: string;
  };

  if (!email || !username || !fullName || !role || !password) {
    res.status(400).json({ error: 'Seluruh kolom akun admin baru wajib diisi.' });
    return;
  }
  if (!['super_admin', 'operator', 'auditor'].includes(role)) {
    res.status(400).json({ error: 'Peran admin tidak valid.' });
    return;
  }
  if (password.length < 10) {
    res.status(400).json({ error: 'Kata sandi minimal 10 karakter.' });
    return;
  }

  const totpSecret = generateTotpSecret();
  const recoveryCodes = generateRecoveryCodes(4);
  const now = new Date().toISOString();

  try {
    const info = db
      .prepare(`
        INSERT INTO admins (email, username, full_name, role, password_hash, totp_secret, two_factor_enabled, is_active, created_at)
        VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?)
      `)
      .run(email.trim().toLowerCase(), username.trim().toLowerCase(), fullName.trim(), role, hashPassword(password), totpSecret, now);

    const newId = Number(info.lastInsertRowid);
    const insertRec = db.prepare('INSERT INTO admin_recovery_codes (admin_id, code_hash) VALUES (?, ?)');
    for (const c of recoveryCodes) {
      insertRec.run(newId, hashShortCode(c));
    }

    writeAuditLog({
      actorEmail: req.admin!.email,
      actorRole: req.admin!.role,
      action: 'ADMIN_USER_CREATED',
      targetType: 'admin',
      targetId: String(newId),
      details: `Membuat akun admin baru: ${email.trim().toLowerCase()} dengan peran ${role}.`,
      ipAddress: getClientIp(req),
    });

    res.status(201).json({
      id: newId,
      totpSecret,
      otpAuthUri: buildOtpAuthUri(email.trim().toLowerCase(), totpSecret),
      recoveryCodes,
    });
  } catch {
    res.status(409).json({ error: 'Email atau username sudah terdaftar.' });
  }
});

// Audit Logs & Consistency
app.get('/api/admin/audit-logs', requireAdmin(), (req, res) => {
  const limit = Math.min(200, Math.max(10, Number(req.query.limit || 100)));
  const logs = db.prepare('SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?').all(limit);
  const stats = getElectionStatistics();
  const corrections = db
    .prepare(`
      SELECT oc.*, c.full_name as candidate_name, c.ballot_number
      FROM official_corrections oc
      JOIN candidates c ON c.id = oc.candidate_id
      ORDER BY oc.id DESC
    `)
    .all();

  res.json({
    logs,
    consistency: {
      votersVoted: stats.totalVoted,
      ballotsRecorded: stats.rawTotalBallots,
      validBallotsWithCorrections: stats.validBallots,
      consistent: stats.consistencyOk,
    },
    corrections,
  });
});

// Database Backup Download
app.get('/api/admin/backup', requireAdmin(['super_admin']), async (req: AuthedRequest, res) => {
  const format = String(req.query.format || 'sqlite');

  writeAuditLog({
    actorEmail: req.admin!.email,
    actorRole: req.admin!.role,
    action: 'DATABASE_BACKUP_EXPORTED',
    targetType: 'database',
    targetId: format,
    details: `Mengunduh cadangan basis data resmi (format: ${format}).`,
    ipAddress: getClientIp(req),
  });

  if (format === 'json') {
    const stats = getElectionStatistics();
    const { tally } = getCandidateResults();
    const bundle = {
      exportedAt: new Date().toISOString(),
      exportedBy: req.admin!.email,
      config: getFormattedConfig(),
      stats,
      candidates: db.prepare('SELECT id, ballot_number, full_name, commissariat, is_active FROM candidates').all(),
      tally,
      votersAnonymizedSummary: db
        .prepare('SELECT id, full_name, email, commissariat, has_voted, verified_at, voted_at FROM voters')
        .all(),
      auditLogs: db.prepare('SELECT * FROM audit_logs ORDER BY id DESC').all(),
    };
    res.setHeader('Content-Disposition', `attachment; filename="backup-kpu-dema-amali-${Date.now()}.json"`);
    res.json(bundle);
    return;
  }

  const backupPath = path.resolve(path.dirname(getDbFilePath()), `backup_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.db`);
  try {
    await db.backup(backupPath);
    res.download(backupPath, `evoting-dema-amali-backup-${new Date().toISOString().slice(0, 10)}.db`, () => {
      if (fs.existsSync(backupPath)) {
        fs.unlinkSync(backupPath);
      }
    });
  } catch {
    res.status(500).json({ error: 'Gagal membuat cadangan basis data SQLite.' });
  }
});

// ============================================================================
// SERVER & VITE INTEGRATION
// ============================================================================

async function startServer() {
  if (process.env.NODE_ENV !== 'production') {
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    app.use(express.static(distDir));
    app.get('*', (_req, res) => {
      res.sendFile(path.resolve(distDir, 'index.html'));
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`E-Voting DEMA AMALI Nasional server running on http://0.0.0.0:${PORT}`);
  });
}

startServer();
