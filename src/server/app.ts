import 'dotenv/config';
import crypto from 'crypto';
import express, { NextFunction, Request, RequestHandler, Response } from 'express';
import rateLimit from 'express-rate-limit';
import fs from 'fs';
import path from 'path';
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
} from './crypto.ts';
import {
  createSqliteBackup,
  db,
  ensureDatabaseReady,
  getDbFilePath,
  getTokenPepper,
  getUploadsDir,
  isPostgres,
  writeAuditLog,
} from './db.ts';
import { sendAdminOtpEmail, sendVoterTokenEmail } from './mailer.ts';

export const app = express();

// Trust proxy behind Cloud Run / Vercel / reverse proxies for accurate rate-limit IPs
app.set('trust proxy', 1);

// Security headers (iframe-compatible for preview)
app.use((_req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  next();
});

app.use(express.json({ limit: '6mb' }));

function asyncHandler(
  fn: (req: AuthedRequest, res: Response, next: NextFunction) => Promise<void> | void
): RequestHandler {
  return (req, res, next) => {
    Promise.resolve(fn(req as AuthedRequest, res, next)).catch(next);
  };
}

// Ensure database schema + seed + session secret are ready on API / upload requests
app.use(
  ['/api', '/uploads'],
  asyncHandler(async (_req, _res, next) => {
    await ensureDatabaseReady();
    next();
  })
);

// Serve candidate portraits from DB (works persistently on Vercel + local) with disk fallback
app.get(
  '/uploads/:filename',
  asyncHandler(async (req, res) => {
    const rawName = String(req.params.filename || '');
    if (!/^[a-zA-Z0-9_-]+\.(jpg|jpeg|png|webp)$/.test(rawName)) {
      res.status(400).json({ error: 'Nama berkas tidak valid.' });
      return;
    }

    const row = await db.get<{ mime_type: string; data: Buffer | Uint8Array }>(
      'SELECT mime_type, data FROM uploaded_photos WHERE filename = ?',
      [rawName]
    );

    if (row) {
      res.setHeader('Content-Type', row.mime_type);
      res.setHeader('Cache-Control', 'public, max-age=86400');
      res.send(Buffer.from(row.data));
      return;
    }

    const uploadsDir = getUploadsDir();
    const resolved = path.resolve(uploadsDir, rawName);
    if (resolved.startsWith(uploadsDir + path.sep) && fs.existsSync(resolved)) {
      res.sendFile(resolved);
      return;
    }

    res.status(404).json({ error: 'Berkas tidak ditemukan.' });
  })
);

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
  return (req.ip || req.socket?.remoteAddress || 'unknown').slice(0, 64);
}

function getBearerToken(req: Request): string | null {
  const header = req.headers.authorization;
  if (!header || !header.startsWith('Bearer ')) return null;
  return header.slice(7).trim();
}

function requireAdmin(allowedRoles?: Array<'super_admin' | 'operator' | 'auditor'>): RequestHandler {
  return asyncHandler(async (req, res, next) => {
    const token = getBearerToken(req);
    const payload = token ? verifySessionToken(token, 'admin') : null;
    if (!payload) {
      res.status(401).json({ error: 'Sesi admin tidak valid atau telah berakhir.' });
      return;
    }

    const adminRow = await db.get<{
      id: number;
      email: string;
      username: string;
      full_name: string;
      role: 'super_admin' | 'operator' | 'auditor';
      is_active: number;
    }>('SELECT id, email, username, full_name, role, is_active FROM admins WHERE id = ?', [Number(payload.sub)]);

    if (!adminRow || Number(adminRow.is_active) !== 1) {
      res.status(401).json({ error: 'Akun admin tidak aktif atau tidak ditemukan.' });
      return;
    }

    if (allowedRoles && !allowedRoles.includes(adminRow.role)) {
      res.status(403).json({ error: 'Hak akses Anda tidak mencukupi untuk tindakan ini.' });
      return;
    }

    req.admin = {
      id: Number(adminRow.id),
      email: adminRow.email,
      username: adminRow.username,
      fullName: adminRow.full_name,
      role: adminRow.role,
    };
    next();
  });
}

const requireVoterSession: RequestHandler = (req: AuthedRequest, res: Response, next: NextFunction): void => {
  const token = getBearerToken(req);
  const payload = token ? verifySessionToken(token, 'voter') : null;
  if (!payload || !payload.voterId || !payload.tokenId) {
    res.status(401).json({ error: 'Sesi verifikasi pemilih tidak valid atau telah kedaluwarsa. Silakan verifikasi ulang.' });
    return;
  }
  req.voterSession = payload;
  next();
};

async function expireStaleTokens(): Promise<void> {
  await db.run(
    `UPDATE voter_tokens SET status = 'expired' WHERE status = 'active' AND expires_at <= ?`,
    [new Date().toISOString()]
  );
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

async function getElectionStatistics() {
  await expireStaleTokens();

  const voterStats = await db.get<{
    totalRegistered: number | string;
    totalVerified: number | string | null;
    totalVoted: number | string | null;
    totalNotVoted: number | string | null;
  }>(`
    SELECT
      COUNT(*) as "totalRegistered",
      SUM(CASE WHEN is_verified_dpt = 1 THEN 1 ELSE 0 END) as "totalVerified",
      SUM(CASE WHEN has_voted = 1 THEN 1 ELSE 0 END) as "totalVoted",
      SUM(CASE WHEN has_voted = 0 THEN 1 ELSE 0 END) as "totalNotVoted"
    FROM voters
  `);

  const ballotStats = await db.get<{
    rawTotalBallots: number | string;
    validBallots: number | string | null;
    invalidBallots: number | string | null;
  }>(`
    SELECT
      COUNT(*) as "rawTotalBallots",
      SUM(CASE WHEN is_valid = 1 THEN 1 ELSE 0 END) as "validBallots",
      SUM(CASE WHEN is_valid = 0 THEN 1 ELSE 0 END) as "invalidBallots"
    FROM ballots
  `);

  const correctionsRow = await db.get<{ totalDelta: number | string }>(
    'SELECT COALESCE(SUM(delta_votes), 0) as "totalDelta" FROM official_corrections'
  );

  const totalRegistered = Number(voterStats?.totalRegistered || 0);
  const totalVerified = Number(voterStats?.totalVerified || 0);
  const totalVoted = Number(voterStats?.totalVoted || 0);
  const totalNotVoted = Number(voterStats?.totalNotVoted || 0);
  const rawTotalBallots = Number(ballotStats?.rawTotalBallots || 0);
  const validBallots = Number(ballotStats?.validBallots || 0) + Number(correctionsRow?.totalDelta || 0);
  const invalidBallots = Number(ballotStats?.invalidBallots || 0);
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

async function getCandidateResults() {
  const candidates = await db.all<{
    id: number;
    ballot_number: number;
    full_name: string;
    commissariat: string;
    photo_url: string;
    short_bio: string;
    vision: string;
    mission_json: string;
    is_active: number;
  }>(`
    SELECT id, ballot_number, full_name, commissariat, photo_url, short_bio, vision, mission_json, is_active
    FROM candidates
    ORDER BY ballot_number ASC
  `);

  const ballotCounts = await db.all<{ candidate_id: number; votes: number | string }>(`
    SELECT candidate_id, COUNT(*) as votes
    FROM ballots
    WHERE is_valid = 1
    GROUP BY candidate_id
  `);

  const correctionCounts = await db.all<{ candidate_id: number; delta: number | string }>(`
    SELECT candidate_id, COALESCE(SUM(delta_votes), 0) as delta
    FROM official_corrections
    GROUP BY candidate_id
  `);

  const voteMap = new Map<number, number>();
  for (const row of ballotCounts) {
    voteMap.set(Number(row.candidate_id), Number(row.votes || 0));
  }
  for (const row of correctionCounts) {
    const cid = Number(row.candidate_id);
    voteMap.set(cid, Math.max(0, (voteMap.get(cid) || 0) + Number(row.delta || 0)));
  }

  let totalValidVotes = 0;
  for (const c of candidates) {
    totalValidVotes += voteMap.get(Number(c.id)) || 0;
  }

  const tally = candidates.map((c) => {
    const cid = Number(c.id);
    const votes = voteMap.get(cid) || 0;
    const percentage = totalValidVotes > 0 ? Number(((votes / totalValidVotes) * 100).toFixed(2)) : 0;
    return {
      id: cid,
      ballotNumber: Number(c.ballot_number),
      fullName: c.full_name,
      commissariat: c.commissariat,
      photoUrl: c.photo_url,
      isActive: Number(c.is_active) === 1,
      votes,
      percentage,
    };
  });

  const ranked = [...tally].sort((a, b) => b.votes - a.votes || a.ballotNumber - b.ballotNumber);
  return { tally, ranked, totalValidVotes };
}

async function getFormattedConfig() {
  const cfg = (await db.get<{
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
  }>('SELECT * FROM election_config WHERE id = 1'))!;

  return {
    orgName: cfg.org_name,
    organizerName: cfg.organizer_name,
    title: cfg.title,
    subtitle: cfg.subtitle,
    status: cfg.status,
    resultsPublished: Number(cfg.results_published) === 1,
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

app.get(
  '/api/public/overview',
  asyncHandler(async (_req, res) => {
    const config = await getFormattedConfig();
    const candidates = await db.all<{
      id: number;
      ballot_number: number;
      full_name: string;
      commissariat: string;
      photo_url: string;
      short_bio: string;
      vision: string;
      mission_json: string;
    }>(`
      SELECT id, ballot_number, full_name, commissariat, photo_url, short_bio, vision, mission_json
      FROM candidates
      WHERE is_active = 1
      ORDER BY ballot_number ASC
    `);

    const stats = await getElectionStatistics();

    res.json({
      config,
      candidates: candidates.map((c) => ({
        id: Number(c.id),
        ballotNumber: Number(c.ballot_number),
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
  })
);

app.get(
  '/api/public/results',
  asyncHandler(async (_req, res) => {
    const config = await getFormattedConfig();
    const stats = await getElectionStatistics();

    if (!config.resultsPublished) {
      res.json({
        published: false,
        status: config.status,
        stats,
        message: 'Hasil resmi pemilihan belum dibuka oleh Komisi Pemilihan Umum (KPU) DEMA AMALI Nasional.',
      });
      return;
    }

    const { tally, ranked, totalValidVotes } = await getCandidateResults();
    const corrections = await db.all(`
      SELECT oc.berita_acara_no, oc.delta_votes, oc.reason, oc.created_at, c.full_name as candidate_name, c.ballot_number
      FROM official_corrections oc
      JOIN candidates c ON c.id = oc.candidate_id
      ORDER BY oc.created_at DESC
    `);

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
  })
);

// ============================================================================
// VOTER VERIFICATION & BALLOT CASTING ROUTES (ONE PERSON, ONE VOTE)
// ============================================================================

app.post(
  '/api/voter/verify',
  authRateLimiter,
  asyncHandler(async (req, res) => {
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

    const config = await getFormattedConfig();
    if (config.status === 'upcoming') {
      res.status(403).json({ error: 'Pemungutan suara belum dibuka oleh KPU DEMA AMALI Nasional.' });
      return;
    }
    if (config.status === 'closed') {
      res.status(403).json({ error: 'Masa pemungutan suara telah ditutup.' });
      return;
    }

    await expireStaleTokens();

    const normalizedEmail = String(email).trim().toLowerCase();
    const normalizedName = String(fullName).trim().toLowerCase().replace(/\s+/g, ' ');
    const normalizedCommissariat = String(commissariat).trim().toLowerCase().replace(/\s+/g, ' ');
    const rawToken = String(token).trim().toUpperCase();

    const voter = await db.get<{
      id: number;
      full_name: string;
      email: string;
      commissariat: string;
      is_verified_dpt: number;
      has_voted: number;
      verified_at: string | null;
      voted_at: string | null;
    }>('SELECT * FROM voters WHERE LOWER(TRIM(email)) = ?', [normalizedEmail]);

    if (!voter || Number(voter.is_verified_dpt) !== 1) {
      res.status(401).json({
        error: 'Email Anda belum terdaftar atau belum disahkan dalam Daftar Pemilih Tetap (DPT) KPU DEMA AMALI.',
      });
      return;
    }

    if (Number(voter.has_voted) === 1) {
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

    const tokenHash = hashVoterToken(rawToken, await getTokenPepper());
    const tokenRow = await db.get<{
      id: number;
      status: 'active' | 'used' | 'expired' | 'revoked';
      expires_at: string;
    }>('SELECT * FROM voter_tokens WHERE voter_id = ? AND token_hash = ?', [voter.id, tokenHash]);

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
      await db.run("UPDATE voter_tokens SET status = 'expired' WHERE id = ?", [tokenRow.id]);
      res.status(401).json({ error: 'Masa berlaku kode token Anda telah kedaluwarsa. Hubungi panitia KPU untuk penerbitan ulang.' });
      return;
    }

    const now = new Date().toISOString();
    if (!voter.verified_at) {
      await db.run('UPDATE voters SET verified_at = ?, updated_at = ? WHERE id = ?', [now, now, voter.id]);
    }

    const sessionToken = signSessionToken(
      {
        sub: String(voter.id),
        kind: 'voter',
        voterId: Number(voter.id),
        tokenId: Number(tokenRow.id),
        email: voter.email,
      },
      15 * 60
    );

    const candidates = await db.all<{
      id: number;
      ballot_number: number;
      full_name: string;
      commissariat: string;
      photo_url: string;
      short_bio: string;
      vision: string;
      mission_json: string;
    }>(`
      SELECT id, ballot_number, full_name, commissariat, photo_url, short_bio, vision, mission_json
      FROM candidates
      WHERE is_active = 1
      ORDER BY ballot_number ASC
    `);

    res.json({
      sessionToken,
      voter: {
        fullName: voter.full_name,
        email: voter.email,
        commissariat: voter.commissariat,
      },
      candidates: candidates.map((c) => ({
        id: Number(c.id),
        ballotNumber: Number(c.ballot_number),
        fullName: c.full_name,
        commissariat: c.commissariat,
        photoUrl: c.photo_url,
        shortBio: c.short_bio,
        vision: c.vision,
        missions: JSON.parse(c.mission_json) as string[],
      })),
    });
  })
);

app.post(
  '/api/voter/cast',
  voteRateLimiter,
  requireVoterSession,
  asyncHandler(async (req, res) => {
    const { candidateId } = req.body as { candidateId?: number };
    const parsedCandidateId = Number(candidateId);

    if (!Number.isInteger(parsedCandidateId) || parsedCandidateId <= 0) {
      res.status(400).json({ error: 'Pilihan kandidat tidak valid.' });
      return;
    }

    const config = await getFormattedConfig();
    if (config.status !== 'active') {
      res.status(403).json({ error: 'Pemungutan suara tidak sedang aktif.' });
      return;
    }

    const candidate = await db.get<{ id: number; is_active: number }>(
      'SELECT id, is_active FROM candidates WHERE id = ?',
      [parsedCandidateId]
    );

    if (!candidate || Number(candidate.is_active) !== 1) {
      res.status(400).json({ error: 'Kandidat tidak ditemukan atau tidak aktif.' });
      return;
    }

    const voterId = req.voterSession!.voterId!;
    const tokenId = req.voterSession!.tokenId!;
    const now = new Date().toISOString();
    const receiptCode = `KPU-${crypto.randomBytes(6).toString('hex').toUpperCase()}`;
    const castBucket = getRoundedCastBucket(new Date());

    try {
      await db.transaction(async (tx) => {
        const voterUpdate = await tx.run(
          'UPDATE voters SET has_voted = 1, voted_at = ?, updated_at = ? WHERE id = ? AND has_voted = 0',
          [now, now, voterId]
        );

        if (voterUpdate.changes !== 1) {
          throw new Error('ALREADY_VOTED');
        }

        const tokenUpdate = await tx.run(
          `UPDATE voter_tokens SET status = 'used', used_at = ?
           WHERE id = ? AND voter_id = ? AND status = 'active' AND expires_at > ?`,
          [now, tokenId, voterId, now]
        );

        if (tokenUpdate.changes !== 1) {
          throw new Error('TOKEN_INVALID');
        }

        await tx.run(
          'INSERT INTO ballots (ballot_receipt_code, candidate_id, is_valid, cast_bucket) VALUES (?, ?, 1, ?)',
          [receiptCode, parsedCandidateId, castBucket]
        );
      });

      await writeAuditLog({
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
  })
);

// ============================================================================
// ADMIN AUTHENTICATION & 2FA ROUTES
// ============================================================================

function getEnvAdminOverride(): { email: string; password: string } | null {
  const email = (process.env.KPU_ADMIN_EMAIL || 'kpudemaamali@gmail.com').trim().toLowerCase();
  const password = process.env.KPU_ADMIN_PASSWORD || '';
  if (!password) return null;
  return { email, password };
}

app.get(
  '/api/admin/auth/status',
  asyncHandler(async (_req, res) => {
    const countRow = await db.get<{ c: number | string }>('SELECT COUNT(*) as c FROM admins');
    const adminCount = Number(countRow?.c || 0);
    const envOverride = getEnvAdminOverride();
    const smtpConfigured = Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
    res.json({
      initialized: adminCount > 0 || envOverride !== null,
      envOverrideActive: envOverride !== null,
      smtpConfigured,
    });
  })
);

app.post(
  '/api/admin/auth/setup',
  authRateLimiter,
  asyncHandler(async (req, res) => {
    const countRow = await db.get<{ c: number | string }>('SELECT COUNT(*) as c FROM admins');
    if (Number(countRow?.c || 0) > 0 || getEnvAdminOverride() !== null) {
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

    try {
      const adminId = await db.transaction(async (tx) => {
        const existingRow = await tx.get<{ c: number | string }>('SELECT COUNT(*) as c FROM admins');
        if (Number(existingRow?.c || 0) > 0) throw new Error('ALREADY_INITIALIZED');

        const info = await tx.insert(
          `INSERT INTO admins (email, username, full_name, role, password_hash, totp_secret, two_factor_enabled, is_active, created_at)
           VALUES (?, ?, ?, 'super_admin', ?, ?, 1, 1, ?)`,
          [cleanEmail, cleanUsername, fullName.trim(), passwordHash, totpSecret, now]
        );

        const newAdminId = info.lastInsertRowid;
        for (const code of recoveryCodes) {
          await tx.run('INSERT INTO admin_recovery_codes (admin_id, code_hash) VALUES (?, ?)', [
            newAdminId,
            hashShortCode(code),
          ]);
        }
        return newAdminId;
      });

      await writeAuditLog({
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
  })
);

async function verifyAdminCurrentPassword(
  adminRow: { email: string; password_hash: string },
  inputPassword: string
): Promise<boolean> {
  const envOverride = getEnvAdminOverride();
  if (envOverride && adminRow.email.trim().toLowerCase() === envOverride.email) {
    const a = Buffer.from(inputPassword);
    const b = Buffer.from(envOverride.password);
    if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
      return true;
    }
  }
  return verifyPassword(inputPassword, adminRow.password_hash);
}

app.post(
  '/api/admin/auth/login',
  authRateLimiter,
  asyncHandler(async (req, res) => {
    const { identifier, password } = req.body as { identifier?: string; password?: string };
    if (!identifier || !password) {
      res.status(400).json({ error: 'Email/username dan kata sandi wajib diisi.' });
      return;
    }

    const cleanId = identifier.trim().toLowerCase();
    const envOverride = getEnvAdminOverride();

    let adminRow = await db.get<{
      id: number;
      email: string;
      username: string;
      full_name: string;
      role: 'super_admin' | 'operator' | 'auditor';
      password_hash: string;
      totp_secret: string;
      two_factor_enabled: number;
      is_active: number;
    }>('SELECT * FROM admins WHERE LOWER(email) = ? OR LOWER(username) = ?', [cleanId, cleanId]);

    let passwordValid = false;

    if (envOverride && cleanId === envOverride.email) {
      const a = Buffer.from(password);
      const b = Buffer.from(envOverride.password);
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        passwordValid = true;
        if (!adminRow) {
          const now = new Date().toISOString();
          const totpSecret = generateTotpSecret();
          const info = await db.insert(
            `INSERT INTO admins (email, username, full_name, role, password_hash, totp_secret, two_factor_enabled, is_active, created_at)
             VALUES (?, 'kpudemaamali', 'Ketua KPU DEMA AMALI', 'super_admin', ?, ?, 1, 1, ?)`,
            [envOverride.email, hashPassword(password), totpSecret, now]
          );
          adminRow = await db.get<typeof adminRow>('SELECT * FROM admins WHERE id = ?', [info.lastInsertRowid]);
        }
      }
    } else if (adminRow) {
      passwordValid = verifyPassword(password, adminRow.password_hash);
    }

    if (!adminRow || !passwordValid || Number(adminRow.is_active) !== 1) {
      res.status(401).json({ error: 'Kredensial admin tidak valid.' });
      return;
    }

    if (Number(adminRow.two_factor_enabled) === 0) {
      const now = new Date().toISOString();
      await db.run('UPDATE admins SET last_login_at = ? WHERE id = ?', [now, adminRow.id]);

      await writeAuditLog({
        actorEmail: adminRow.email,
        actorRole: adminRow.role,
        action: 'ADMIN_LOGIN',
        targetType: 'admin',
        targetId: String(adminRow.id),
        details: 'Login berhasil dengan kata sandi (2FA login dinonaktifkan oleh admin).',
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
        requiresTwoFactor: false,
        token: adminToken,
        admin: {
          id: Number(adminRow.id),
          email: adminRow.email,
          username: adminRow.username,
          fullName: adminRow.full_name,
          role: adminRow.role,
        },
      });
      return;
    }

    let smtpOtpSent = false;
    if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
      const otpCode = String(crypto.randomInt(100000, 999999));
      const expiresAt = new Date(Date.now() + 10 * 60 * 1000).toISOString();
      await db.run(
        `INSERT INTO admin_email_otps (admin_id, otp_hash, expires_at, attempts, created_at)
         VALUES (?, ?, ?, 0, ?)`,
        [adminRow.id, hashShortCode(otpCode), expiresAt, new Date().toISOString()]
      );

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

    const recoveryCountRow = await db.get<{ c: number | string }>(
      'SELECT COUNT(*) as c FROM admin_recovery_codes WHERE admin_id = ? AND used_at IS NULL',
      [adminRow.id]
    );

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
      remainingRecoveryCodes: Number(recoveryCountRow?.c || 0),
    });
  })
);

app.post(
  '/api/admin/auth/verify-2fa',
  authRateLimiter,
  asyncHandler(async (req, res) => {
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

    const adminRow = await db.get<{
      id: number;
      email: string;
      username: string;
      full_name: string;
      role: 'super_admin' | 'operator' | 'auditor';
      totp_secret: string;
    }>('SELECT * FROM admins WHERE id = ? AND is_active = 1', [Number(payload.sub)]);

    if (!adminRow) {
      res.status(401).json({ error: 'Akun admin tidak ditemukan.' });
      return;
    }

    const cleanCode = code.trim().toUpperCase();
    let verified = false;
    let methodUsed = '';

    if (/^\d{6}$/.test(cleanCode) && verifyTotp(adminRow.totp_secret, cleanCode)) {
      verified = true;
      methodUsed = 'TOTP Authenticator';
    }

    if (!verified && /^\d{6}$/.test(cleanCode)) {
      const otpRow = await db.get<{ id: number; otp_hash: string; attempts: number }>(
        `SELECT * FROM admin_email_otps
         WHERE admin_id = ? AND used_at IS NULL AND expires_at > ? AND attempts < 5
         ORDER BY id DESC LIMIT 1`,
        [adminRow.id, new Date().toISOString()]
      );

      if (otpRow) {
        if (otpRow.otp_hash === hashShortCode(cleanCode)) {
          await db.run('UPDATE admin_email_otps SET used_at = ? WHERE id = ?', [
            new Date().toISOString(),
            otpRow.id,
          ]);
          verified = true;
          methodUsed = 'Email OTP';
        } else {
          await db.run('UPDATE admin_email_otps SET attempts = attempts + 1 WHERE id = ?', [otpRow.id]);
        }
      }
    }

    if (!verified && cleanCode.startsWith('KPU-')) {
      const codeHash = hashShortCode(cleanCode);
      const recoveryRow = await db.get<{ id: number }>(
        'SELECT id FROM admin_recovery_codes WHERE admin_id = ? AND code_hash = ? AND used_at IS NULL',
        [adminRow.id, codeHash]
      );

      if (recoveryRow) {
        await db.run('UPDATE admin_recovery_codes SET used_at = ? WHERE id = ?', [
          new Date().toISOString(),
          recoveryRow.id,
        ]);
        verified = true;
        methodUsed = 'Kode Pemulihan';
      }
    }

    if (!verified) {
      res.status(401).json({ error: 'Kode OTP / Authenticator / Kode Pemulihan tidak valid atau kedaluwarsa.' });
      return;
    }

    const now = new Date().toISOString();
    await db.run('UPDATE admins SET last_login_at = ? WHERE id = ?', [now, adminRow.id]);

    await writeAuditLog({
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
        id: Number(adminRow.id),
        email: adminRow.email,
        username: adminRow.username,
        fullName: adminRow.full_name,
        role: adminRow.role,
      },
    });
  })
);

app.get('/api/admin/auth/me', requireAdmin(), (req: AuthedRequest, res) => {
  res.json({
    admin: req.admin,
    smtpConfigured: Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS),
  });
});

app.get(
  '/api/admin/auth/2fa-status',
  requireAdmin(),
  asyncHandler(async (req, res) => {
    const adminRow = await db.get<{ email: string; two_factor_enabled: number }>(
      'SELECT email, two_factor_enabled FROM admins WHERE id = ?',
      [req.admin!.id]
    );
    const recoveryCountRow = await db.get<{ c: number | string }>(
      'SELECT COUNT(*) as c FROM admin_recovery_codes WHERE admin_id = ? AND used_at IS NULL',
      [req.admin!.id]
    );
    res.json({
      email: adminRow?.email || req.admin!.email,
      twoFactorEnabled: Number(adminRow?.two_factor_enabled ?? 1) === 1,
      remainingRecoveryCodes: Number(recoveryCountRow?.c || 0),
      smtpConfigured: Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS),
    });
  })
);

app.post(
  '/api/admin/auth/2fa/reveal',
  authRateLimiter,
  requireAdmin(),
  asyncHandler(async (req, res) => {
    const { currentPassword } = req.body as { currentPassword?: string };
    if (!currentPassword) {
      res.status(400).json({ error: 'Masukkan kata sandi admin saat ini untuk melihat kunci Authenticator.' });
      return;
    }

    const adminRow = await db.get<{ id: number; email: string; password_hash: string; totp_secret: string }>(
      'SELECT id, email, password_hash, totp_secret FROM admins WHERE id = ? AND is_active = 1',
      [req.admin!.id]
    );
    if (!adminRow || !(await verifyAdminCurrentPassword(adminRow, currentPassword))) {
      res.status(401).json({ error: 'Kata sandi saat ini tidak sesuai.' });
      return;
    }

    res.json({
      totpSecret: adminRow.totp_secret,
      otpAuthUri: buildOtpAuthUri(adminRow.email, adminRow.totp_secret),
    });
  })
);

app.post(
  '/api/admin/auth/2fa/toggle',
  authRateLimiter,
  requireAdmin(),
  asyncHandler(async (req, res) => {
    const { currentPassword, enabled, verificationCode } = req.body as {
      currentPassword?: string;
      enabled?: boolean;
      verificationCode?: string;
    };

    if (!currentPassword || typeof enabled !== 'boolean') {
      res.status(400).json({ error: 'Kata sandi saat ini dan status 2FA wajib diisi.' });
      return;
    }

    const adminRow = await db.get<{
      id: number;
      email: string;
      role: string;
      password_hash: string;
      totp_secret: string;
    }>('SELECT id, email, role, password_hash, totp_secret FROM admins WHERE id = ? AND is_active = 1', [req.admin!.id]);

    if (!adminRow || !(await verifyAdminCurrentPassword(adminRow, currentPassword))) {
      res.status(401).json({ error: 'Kata sandi saat ini tidak sesuai.' });
      return;
    }

    if (enabled) {
      if (!verificationCode || !verifyTotp(adminRow.totp_secret, verificationCode)) {
        res.status(400).json({
          error: 'Untuk mengaktifkan kembali 2FA, masukkan kode 6-digit dari aplikasi Authenticator agar akun tidak terkunci.',
        });
        return;
      }
    }

    await db.run('UPDATE admins SET two_factor_enabled = ? WHERE id = ?', [enabled ? 1 : 0, adminRow.id]);

    await writeAuditLog({
      actorEmail: adminRow.email,
      actorRole: adminRow.role,
      action: enabled ? 'ADMIN_2FA_ENABLED' : 'ADMIN_2FA_DISABLED',
      targetType: 'admin',
      targetId: String(adminRow.id),
      details: enabled
        ? 'Mengaktifkan kembali verifikasi 2FA saat login admin.'
        : 'Menonaktifkan kewajiban 2FA saat login admin (login menggunakan kata sandi).',
      ipAddress: getClientIp(req),
    });

    res.json({
      twoFactorEnabled: enabled,
      message: enabled
        ? 'Verifikasi 2FA saat login berhasil diaktifkan kembali.'
        : 'Verifikasi 2FA saat login dinonaktifkan. Login berikutnya cukup memakai email/username dan kata sandi.',
    });
  })
);

app.post(
  '/api/admin/auth/2fa/regenerate-recovery',
  authRateLimiter,
  requireAdmin(),
  asyncHandler(async (req, res) => {
    const { currentPassword } = req.body as { currentPassword?: string };
    if (!currentPassword) {
      res.status(400).json({ error: 'Masukkan kata sandi admin saat ini untuk membuat ulang kode pemulihan.' });
      return;
    }

    const adminRow = await db.get<{ id: number; email: string; role: string; password_hash: string }>(
      'SELECT id, email, role, password_hash FROM admins WHERE id = ? AND is_active = 1',
      [req.admin!.id]
    );
    if (!adminRow || !(await verifyAdminCurrentPassword(adminRow, currentPassword))) {
      res.status(401).json({ error: 'Kata sandi saat ini tidak sesuai.' });
      return;
    }

    const recoveryCodes = generateRecoveryCodes(6);
    await db.transaction(async (tx) => {
      await tx.run('DELETE FROM admin_recovery_codes WHERE admin_id = ? AND used_at IS NULL', [adminRow.id]);
      for (const code of recoveryCodes) {
        await tx.run('INSERT INTO admin_recovery_codes (admin_id, code_hash) VALUES (?, ?)', [
          adminRow.id,
          hashShortCode(code),
        ]);
      }
    });

    await writeAuditLog({
      actorEmail: adminRow.email,
      actorRole: adminRow.role,
      action: 'ADMIN_RECOVERY_CODES_REGENERATED',
      targetType: 'admin',
      targetId: String(adminRow.id),
      details: 'Membuat ulang 6 kode pemulihan 2FA baru (kode pemulihan lama yang belum dipakai diganti).',
      ipAddress: getClientIp(req),
    });

    res.json({
      recoveryCodes,
      remainingRecoveryCodes: recoveryCodes.length,
      message: '6 kode pemulihan baru berhasil dibuat. Simpan di tempat yang aman.',
    });
  })
);

// ============================================================================
// ADMIN MONITORING, VOTERS, TOKENS, CANDIDATES, CONFIG, AUDIT & BACKUP
// ============================================================================

app.get(
  '/api/admin/dashboard',
  requireAdmin(),
  asyncHandler(async (_req, res) => {
    const stats = await getElectionStatistics();
    const config = await getFormattedConfig();
    const { tally, ranked, totalValidVotes } = await getCandidateResults();

    const tokenStats = await db.get<{
      activeTokens: number | string | null;
      usedTokens: number | string | null;
      expiredTokens: number | string | null;
      revokedTokens: number | string | null;
    }>(`
      SELECT
        SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END) as "activeTokens",
        SUM(CASE WHEN status = 'used' THEN 1 ELSE 0 END) as "usedTokens",
        SUM(CASE WHEN status = 'expired' THEN 1 ELSE 0 END) as "expiredTokens",
        SUM(CASE WHEN status = 'revoked' THEN 1 ELSE 0 END) as "revokedTokens"
      FROM voter_tokens
    `);

    const recentLogs = await db.all('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 12');

    res.json({
      storageEngine: isPostgres ? 'postgres' : 'sqlite',
      config,
      stats: {
        ...stats,
        activeTokens: Number(tokenStats?.activeTokens || 0),
        usedTokens: Number(tokenStats?.usedTokens || 0),
        expiredTokens: Number(tokenStats?.expiredTokens || 0),
        revokedTokens: Number(tokenStats?.revokedTokens || 0),
      },
      tally,
      ranked,
      totalValidVotes,
      recentLogs,
    });
  })
);

// Voters Management
app.get(
  '/api/admin/voters',
  requireAdmin(),
  asyncHandler(async (req, res) => {
    await expireStaleTokens();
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

    const rows = await db.all(
      `SELECT
        v.id, v.full_name, v.email, v.commissariat, v.nim, v.is_verified_dpt,
        v.has_voted, v.verified_at, v.voted_at, v.created_at,
        t.id as token_id, t.token_mask, t.status as token_status, t.expires_at as token_expires_at,
        t.sent_at as token_sent_at, t.delivery_status as token_delivery_status
      FROM voters v
      LEFT JOIN voter_tokens t ON t.id = (
        SELECT id FROM voter_tokens vt WHERE vt.voter_id = v.id ORDER BY vt.id DESC LIMIT 1
      )
      ${whereClause}
      ORDER BY v.id DESC`,
      params
    );

    res.json({ voters: rows });
  })
);

app.post(
  '/api/admin/voters',
  requireAdmin(['super_admin', 'operator']),
  asyncHandler(async (req, res) => {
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
      const info = await db.insert(
        `INSERT INTO voters (full_name, email, commissariat, nim, is_verified_dpt, has_voted, created_at, updated_at)
         VALUES (?, ?, ?, ?, 1, 0, ?, ?)`,
        [fullName.trim(), cleanEmail, commissariat.trim(), (nim || '').trim(), now, now]
      );

      await writeAuditLog({
        actorEmail: req.admin!.email,
        actorRole: req.admin!.role,
        action: 'VOTER_ADDED',
        targetType: 'voter',
        targetId: String(info.lastInsertRowid),
        details: `Menambahkan pemilih DPT: ${fullName.trim()} (${cleanEmail}).`,
        ipAddress: getClientIp(req),
      });

      res.status(201).json({ id: info.lastInsertRowid, message: 'Data pemilih berhasil ditambahkan.' });
    } catch {
      res.status(409).json({ error: 'Alamat email sudah terdaftar dalam database pemilih.' });
    }
  })
);

app.put(
  '/api/admin/voters/:id',
  requireAdmin(['super_admin', 'operator']),
  asyncHandler(async (req, res) => {
    const voterId = Number(req.params.id);
    const { fullName, email, commissariat, nim, isVerifiedDpt } = req.body as {
      fullName?: string;
      email?: string;
      commissariat?: string;
      nim?: string;
      isVerifiedDpt?: boolean;
    };

    const existing = await db.get<{ id: number; email: string; has_voted: number }>(
      'SELECT * FROM voters WHERE id = ?',
      [voterId]
    );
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
      await db.run(
        `UPDATE voters
         SET full_name = ?, email = ?, commissariat = ?, nim = ?, is_verified_dpt = ?, updated_at = ?
         WHERE id = ?`,
        [
          fullName.trim(),
          cleanEmail,
          commissariat.trim(),
          (nim || '').trim(),
          isVerifiedDpt === false ? 0 : 1,
          now,
          voterId,
        ]
      );

      await writeAuditLog({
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
  })
);

app.delete(
  '/api/admin/voters/:id',
  requireAdmin(['super_admin', 'operator']),
  asyncHandler(async (req, res) => {
    const voterId = Number(req.params.id);
    const existing = await db.get<{ id: number; full_name: string; email: string; has_voted: number }>(
      'SELECT id, full_name, email, has_voted FROM voters WHERE id = ?',
      [voterId]
    );

    if (!existing) {
      res.status(404).json({ error: 'Pemilih tidak ditemukan.' });
      return;
    }
    if (Number(existing.has_voted) === 1) {
      res.status(409).json({
        error: 'Pemilih yang SUDAH MEMILIH tidak dapat dihapus demi menjaga integritas dan konsistensi audit kotak suara.',
      });
      return;
    }

    await db.run('DELETE FROM voters WHERE id = ?', [voterId]);
    await writeAuditLog({
      actorEmail: req.admin!.email,
      actorRole: req.admin!.role,
      action: 'VOTER_DELETED',
      targetType: 'voter',
      targetId: String(voterId),
      details: `Menghapus pemilih belum memilih: ${existing.full_name} (${existing.email}).`,
      ipAddress: getClientIp(req),
    });

    res.json({ message: 'Data pemilih berhasil dihapus.' });
  })
);

app.post(
  '/api/admin/voters/import',
  requireAdmin(['super_admin', 'operator']),
  asyncHandler(async (req, res) => {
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

      await db.transaction(async (tx) => {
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
          const result = await tx.run(
            `INSERT INTO voters (full_name, email, commissariat, nim, is_verified_dpt, has_voted, created_at, updated_at)
             VALUES (?, ?, ?, ?, 1, 0, ?, ?)
             ON CONFLICT(email) DO NOTHING`,
            [fullName, email, commissariat, nim, now, now]
          );
          if (result.changes > 0) inserted++;
          else skipped++;
        }
      });

      await writeAuditLog({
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
      res.status(400).json({
        error: 'Gagal memproses berkas Excel/CSV. Pastikan format kolom: Nama Lengkap, Email, Asal Komisariat.',
      });
    }
  })
);

app.post(
  '/api/admin/voters/import-rows',
  requireAdmin(['super_admin', 'operator']),
  asyncHandler(async (req, res) => {
    const { rows, sourceLabel } = req.body as {
      rows?: Array<{ fullName?: string; email?: string; commissariat?: string; nim?: string }>;
      sourceLabel?: string;
    };

    if (!Array.isArray(rows) || rows.length === 0) {
      res.status(400).json({ error: 'Tidak ada baris data pemilih yang dikirim dari Google Sheets.' });
      return;
    }

    const now = new Date().toISOString();
    let inserted = 0;
    let skipped = 0;

    await db.transaction(async (tx) => {
      for (const r of rows) {
        const fullName = String(r.fullName || '').trim();
        const email = String(r.email || '').trim().toLowerCase();
        const commissariat = String(r.commissariat || '').trim();
        const nim = String(r.nim || '').trim();

        if (!fullName || !email || !commissariat || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
          skipped++;
          continue;
        }

        const result = await tx.run(
          `INSERT INTO voters (full_name, email, commissariat, nim, is_verified_dpt, has_voted, created_at, updated_at)
           VALUES (?, ?, ?, ?, 1, 0, ?, ?)
           ON CONFLICT(email) DO NOTHING`,
          [fullName, email, commissariat, nim, now, now]
        );
        if (result.changes > 0) inserted++;
        else skipped++;
      }
    });

    await writeAuditLog({
      actorEmail: req.admin!.email,
      actorRole: req.admin!.role,
      action: 'VOTERS_SYNCED_FROM_SHEETS',
      targetType: 'google_sheets',
      targetId: String(rows.length),
      details: `Impor DPT dari ${String(sourceLabel || 'Google Sheets').slice(0, 120)}: ${inserted} pemilih ditambahkan, ${skipped} baris dilewati.`,
      ipAddress: getClientIp(req),
    });

    res.json({ inserted, skipped, totalRows: rows.length });
  })
);

app.post(
  '/api/admin/sheets-sync-log',
  requireAdmin(['super_admin', 'operator', 'auditor']),
  asyncHandler(async (req, res) => {
    const { spreadsheetId, actionType, rowCount } = req.body as {
      spreadsheetId?: string;
      actionType?: string;
      rowCount?: number;
    };

    await writeAuditLog({
      actorEmail: req.admin!.email,
      actorRole: req.admin!.role,
      action: 'GOOGLE_SHEETS_EXPORTED',
      targetType: 'google_sheets',
      targetId: String(spreadsheetId || 'new-sheet').slice(0, 80),
      details: `Sinkronisasi data (${String(actionType || 'laporan').slice(0, 60)}) sebanyak ${Number(rowCount || 0)} baris ke Google Sheets.`,
      ipAddress: getClientIp(req),
    });

    res.json({ ok: true });
  })
);

// Token Management
app.get(
  '/api/admin/tokens',
  requireAdmin(),
  asyncHandler(async (_req, res) => {
    await expireStaleTokens();
    const tokens = await db.all(`
      SELECT
        t.id, t.voter_id, t.token_mask, t.status, t.expires_at, t.sent_at,
        t.delivery_status, t.delivery_note, t.used_at, t.created_at,
        v.full_name, v.email, v.commissariat, v.has_voted
      FROM voter_tokens t
      JOIN voters v ON v.id = t.voter_id
      ORDER BY t.id DESC
    `);

    res.json({ tokens });
  })
);

app.post(
  '/api/admin/tokens/generate',
  requireAdmin(['super_admin', 'operator']),
  asyncHandler(async (req, res) => {
    const { voterIds, generateForAllMissing, expiresInHours, sendEmail } = req.body as {
      voterIds?: number[];
      generateForAllMissing?: boolean;
      expiresInHours?: number;
      sendEmail?: boolean;
    };

    const hours = Math.min(168, Math.max(1, Number(expiresInHours || 48)));
    const expiresAt = new Date(Date.now() + hours * 3600 * 1000).toISOString();
    const now = new Date().toISOString();
    const pepper = await getTokenPepper();
    const appUrl =
      process.env.APP_URL ||
      (process.env.VERCEL_URL ? `https://${process.env.VERCEL_URL}` : 'http://localhost:3000');

    let targetVoters: Array<{ id: number; full_name: string; email: string; commissariat: string }> = [];

    if (generateForAllMissing) {
      targetVoters = await db.all<{ id: number; full_name: string; email: string; commissariat: string }>(
        `SELECT v.id, v.full_name, v.email, v.commissariat
         FROM voters v
         WHERE v.has_voted = 0 AND v.is_verified_dpt = 1
         AND NOT EXISTS (
           SELECT 1 FROM voter_tokens t WHERE t.voter_id = v.id AND t.status = 'active' AND t.expires_at > ?
         )`,
        [now]
      );
    } else if (Array.isArray(voterIds) && voterIds.length > 0) {
      const cleanIds = voterIds.filter((id) => Number.isInteger(id) && id > 0);
      if (cleanIds.length > 0) {
        const placeholders = cleanIds.map(() => '?').join(',');
        targetVoters = await db.all<{ id: number; full_name: string; email: string; commissariat: string }>(
          `SELECT id, full_name, email, commissariat FROM voters WHERE id IN (${placeholders}) AND has_voted = 0 AND is_verified_dpt = 1`,
          cleanIds
        );
      }
    }

    if (targetVoters.length === 0) {
      res.status(400).json({ error: 'Tidak ada pemilih yang memenuhi syarat untuk diterbitkan token baru.' });
      return;
    }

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

      const tokenId = await db.transaction(async (tx) => {
        await tx.run("UPDATE voter_tokens SET status = 'revoked' WHERE voter_id = ? AND status = 'active'", [voter.id]);
        const info = await tx.insert(
          `INSERT INTO voter_tokens (voter_id, token_hash, token_mask, status, expires_at, sent_at, delivery_status, delivery_note, created_at)
           VALUES (?, ?, ?, 'active', ?, ?, ?, ?, ?)`,
          [voter.id, tokenHash, mask, expiresAt, sentAt, deliveryStatus, deliveryNote, now]
        );
        return info.lastInsertRowid;
      });

      issuedList.push({
        voterId: Number(voter.id),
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

    await writeAuditLog({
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
  })
);

app.post(
  '/api/admin/tokens/:id/revoke',
  requireAdmin(['super_admin', 'operator']),
  asyncHandler(async (req, res) => {
    const tokenId = Number(req.params.id);
    const existing = await db.get<{ id: number; token_mask: string; status: string }>(
      'SELECT id, token_mask, status FROM voter_tokens WHERE id = ?',
      [tokenId]
    );

    if (!existing) {
      res.status(404).json({ error: 'Token tidak ditemukan.' });
      return;
    }
    if (existing.status !== 'active') {
      res.status(400).json({ error: 'Hanya token berstatus aktif yang dapat dicabut.' });
      return;
    }

    await db.run("UPDATE voter_tokens SET status = 'revoked' WHERE id = ?", [tokenId]);
    await writeAuditLog({
      actorEmail: req.admin!.email,
      actorRole: req.admin!.role,
      action: 'TOKEN_REVOKED',
      targetType: 'voter_token',
      targetId: String(tokenId),
      details: `Mencabut token aktif ${existing.token_mask}.`,
      ipAddress: getClientIp(req),
    });

    res.json({ message: 'Token berhasil dicabut.' });
  })
);

// Candidate Photo Upload (stored in database for full Vercel serverless persistence + optional disk mirror in SQLite mode)
app.post(
  '/api/admin/upload-photo',
  requireAdmin(['super_admin', 'operator']),
  asyncHandler(async (req, res) => {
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
    const mimeType = `image/${match[1]}`;
    const buffer = Buffer.from(match[2], 'base64');
    if (buffer.length > 2 * 1024 * 1024) {
      res.status(400).json({ error: 'Ukuran foto maksimal 2 MB.' });
      return;
    }

    const fileName = `kandidat_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.${ext}`;
    await db.run(
      'INSERT INTO uploaded_photos (filename, mime_type, data, created_at) VALUES (?, ?, ?, ?)',
      [fileName, mimeType, buffer, new Date().toISOString()]
    );

    if (!isPostgres) {
      const uploadsDir = getUploadsDir();
      const targetPath = path.resolve(uploadsDir, fileName);
      if (targetPath.startsWith(uploadsDir + path.sep)) {
        fs.writeFileSync(targetPath, buffer);
      }
    }

    res.json({ url: `/uploads/${fileName}` });
  })
);

// Candidates Management
app.get(
  '/api/admin/candidates',
  requireAdmin(),
  asyncHandler(async (_req, res) => {
    const rows = await db.all<{
      id: number;
      ballot_number: number;
      full_name: string;
      commissariat: string;
      photo_url: string;
      short_bio: string;
      vision: string;
      mission_json: string;
      is_active: number;
    }>('SELECT * FROM candidates ORDER BY ballot_number ASC');

    res.json({
      candidates: rows.map((c) => ({
        id: Number(c.id),
        ballotNumber: Number(c.ballot_number),
        fullName: c.full_name,
        commissariat: c.commissariat,
        photoUrl: c.photo_url,
        shortBio: c.short_bio,
        vision: c.vision,
        missions: JSON.parse(c.mission_json) as string[],
        isActive: Number(c.is_active) === 1,
      })),
    });
  })
);

app.post(
  '/api/admin/candidates',
  requireAdmin(['super_admin', 'operator']),
  asyncHandler(async (req, res) => {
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
      const info = await db.insert(
        `INSERT INTO candidates (ballot_number, full_name, commissariat, photo_url, short_bio, vision, mission_json, is_active, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          parsedBallot,
          fullName.trim(),
          commissariat.trim(),
          finalPhoto,
          shortBio.trim(),
          vision.trim(),
          JSON.stringify(cleanMissions),
          isActive === false ? 0 : 1,
          now,
          now,
        ]
      );

      await writeAuditLog({
        actorEmail: req.admin!.email,
        actorRole: req.admin!.role,
        action: 'CANDIDATE_ADDED',
        targetType: 'candidate',
        targetId: String(info.lastInsertRowid),
        details: `Menambahkan calon nomor urut ${parsedBallot}: ${fullName.trim()}.`,
        ipAddress: getClientIp(req),
      });

      res.status(201).json({ id: info.lastInsertRowid, message: 'Kandidat berhasil ditambahkan.' });
    } catch {
      res.status(409).json({
        error: `Nomor urut ${parsedBallot} sudah digunakan oleh kandidat lain. Gunakan nomor urut yang berbeda.`,
      });
    }
  })
);

app.put(
  '/api/admin/candidates/:id',
  requireAdmin(['super_admin', 'operator']),
  asyncHandler(async (req, res) => {
    const candidateId = Number(req.params.id);
    if (!Number.isInteger(candidateId) || candidateId <= 0) {
      res.status(400).json({ error: 'ID kandidat tidak valid.' });
      return;
    }

    const existing = await db.get<{ id: number; photo_url: string }>(
      'SELECT * FROM candidates WHERE id = ?',
      [candidateId]
    );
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
      await db.run(
        `UPDATE candidates
         SET ballot_number = ?, full_name = ?, commissariat = ?, photo_url = ?, short_bio = ?, vision = ?, mission_json = ?, is_active = ?, updated_at = ?
         WHERE id = ?`,
        [
          parsedBallot,
          fullName.trim(),
          commissariat.trim(),
          finalPhoto,
          shortBio.trim(),
          vision.trim(),
          JSON.stringify(cleanMissions),
          isActive ? 1 : 0,
          now,
          candidateId,
        ]
      );

      await writeAuditLog({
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
  })
);

app.patch(
  '/api/admin/candidates/:id/status',
  requireAdmin(['super_admin', 'operator']),
  asyncHandler(async (req, res) => {
    const candidateId = Number(req.params.id);
    if (!Number.isInteger(candidateId) || candidateId <= 0) {
      res.status(400).json({ error: 'ID kandidat tidak valid.' });
      return;
    }

    const existing = await db.get<{ id: number; ballot_number: number; full_name: string; is_active: number }>(
      'SELECT id, ballot_number, full_name, is_active FROM candidates WHERE id = ?',
      [candidateId]
    );

    if (!existing) {
      res.status(404).json({ error: 'Kandidat tidak ditemukan.' });
      return;
    }

    const { isActive } = req.body as { isActive?: boolean };
    const nextActive = typeof isActive === 'boolean' ? (isActive ? 1 : 0) : Number(existing.is_active) === 1 ? 0 : 1;
    const now = new Date().toISOString();

    await db.run('UPDATE candidates SET is_active = ?, updated_at = ? WHERE id = ?', [nextActive, now, candidateId]);

    await writeAuditLog({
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
      message:
        nextActive === 1
          ? `Kandidat ${existing.full_name} diaktifkan kembali pada surat suara.`
          : `Kandidat ${existing.full_name} dinonaktifkan dari surat suara.`,
    });
  })
);

app.delete(
  '/api/admin/candidates/:id',
  requireAdmin(['super_admin', 'operator']),
  asyncHandler(async (req, res) => {
    const candidateId = Number(req.params.id);
    if (!Number.isInteger(candidateId) || candidateId <= 0) {
      res.status(400).json({ error: 'ID kandidat tidak valid.' });
      return;
    }

    const existing = await db.get<{ id: number; ballot_number: number; full_name: string }>(
      'SELECT id, ballot_number, full_name FROM candidates WHERE id = ?',
      [candidateId]
    );

    if (!existing) {
      res.status(404).json({ error: 'Kandidat tidak ditemukan.' });
      return;
    }

    const ballotRow = await db.get<{ c: number | string }>(
      'SELECT COUNT(*) as c FROM ballots WHERE candidate_id = ?',
      [candidateId]
    );
    const correctionRow = await db.get<{ c: number | string }>(
      'SELECT COUNT(*) as c FROM official_corrections WHERE candidate_id = ?',
      [candidateId]
    );
    const ballotCount = Number(ballotRow?.c || 0);
    const correctionCount = Number(correctionRow?.c || 0);

    if (ballotCount > 0 || correctionCount > 0) {
      res.status(409).json({
        error: `Kandidat "${existing.full_name}" tidak dapat dihapus karena sudah memiliki ${ballotCount} surat suara atau catatan koreksi pleno. Gunakan tombol Nonaktifkan agar tidak tampil di surat suara.`,
      });
      return;
    }

    await db.run('DELETE FROM candidates WHERE id = ?', [candidateId]);

    await writeAuditLog({
      actorEmail: req.admin!.email,
      actorRole: req.admin!.role,
      action: 'CANDIDATE_DELETED',
      targetType: 'candidate',
      targetId: String(candidateId),
      details: `Menghapus kandidat nomor urut ${existing.ballot_number}: ${existing.full_name}.`,
      ipAddress: getClientIp(req),
    });

    res.json({ message: `Kandidat "${existing.full_name}" berhasil dihapus.` });
  })
);

// Election Config & Publish Control
app.put(
  '/api/admin/election/config',
  requireAdmin(['super_admin']),
  asyncHandler(async (req, res) => {
    const { status, resultsPublished, votingStart, votingEnd, announcements, schedule } = req.body as {
      status?: 'upcoming' | 'active' | 'closed';
      resultsPublished?: boolean;
      votingStart?: string;
      votingEnd?: string;
      announcements?: unknown[];
      schedule?: unknown[];
    };

    const current = await getFormattedConfig();
    const nextStatus = status && ['upcoming', 'active', 'closed'].includes(status) ? status : current.status;
    const nextPublished =
      typeof resultsPublished === 'boolean' ? (resultsPublished ? 1 : 0) : current.resultsPublished ? 1 : 0;
    const now = new Date().toISOString();

    await db.run(
      `UPDATE election_config
       SET status = ?, results_published = ?, voting_start = ?, voting_end = ?, announcements_json = ?, schedule_json = ?, updated_at = ?
       WHERE id = 1`,
      [
        nextStatus,
        nextPublished,
        votingStart || current.votingStart,
        votingEnd || current.votingEnd,
        JSON.stringify(Array.isArray(announcements) ? announcements : current.announcements),
        JSON.stringify(Array.isArray(schedule) ? schedule : current.schedule),
        now,
      ]
    );

    await writeAuditLog({
      actorEmail: req.admin!.email,
      actorRole: req.admin!.role,
      action: 'ELECTION_CONFIG_UPDATED',
      targetType: 'election_config',
      targetId: '1',
      details: `Status pemilihan: ${nextStatus}, Publikasi hasil resmi: ${nextPublished === 1 ? 'DIBUKA' : 'TERTUTUP'}.`,
      ipAddress: getClientIp(req),
    });

    res.json({
      config: await getFormattedConfig(),
      message: 'Pengaturan penyelenggaraan pemilihan berhasil disimpan.',
    });
  })
);

// Official Recorded Pleno Correction Mechanism
app.post(
  '/api/admin/official-correction',
  requireAdmin(['super_admin']),
  asyncHandler(async (req, res) => {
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

    const adminRow = await db.get<{ totp_secret: string }>('SELECT totp_secret FROM admins WHERE id = ?', [req.admin!.id]);
    if (!adminRow || !verifyTotp(adminRow.totp_secret, twoFactorCode)) {
      res.status(401).json({ error: 'Kode verifikasi 2FA Authenticator tidak valid.' });
      return;
    }

    const candidate = await db.get<{ id: number; full_name: string; ballot_number: number }>(
      'SELECT id, full_name, ballot_number FROM candidates WHERE id = ?',
      [Number(candidateId)]
    );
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
    const info = await db.insert(
      `INSERT INTO official_corrections (berita_acara_no, candidate_id, delta_votes, reason, authorized_by, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      [beritaAcaraNo.trim(), candidate.id, delta, reason.trim(), req.admin!.email, now]
    );

    await writeAuditLog({
      actorEmail: req.admin!.email,
      actorRole: req.admin!.role,
      action: 'OFFICIAL_CORRECTION_RECORDED',
      targetType: 'official_correction',
      targetId: String(info.lastInsertRowid),
      details: `BA ${beritaAcaraNo.trim()} — Koreksi suara kandidat no. ${candidate.ballot_number} (${candidate.full_name}): ${delta > 0 ? `+${delta}` : delta}. Alasan: ${reason.trim()}`,
      ipAddress: getClientIp(req),
    });

    res.status(201).json({ message: 'Koreksi resmi tercatat permanen dalam Berita Acara dan Audit Log.' });
  })
);

// Admin Team & RBAC
app.get(
  '/api/admin/admins',
  requireAdmin(['super_admin']),
  asyncHandler(async (_req, res) => {
    const rows = await db.all(
      'SELECT id, email, username, full_name, role, is_active, last_login_at, created_at FROM admins ORDER BY id ASC'
    );
    res.json({ admins: rows });
  })
);

app.post(
  '/api/admin/admins',
  requireAdmin(['super_admin']),
  asyncHandler(async (req, res) => {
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
      const newId = await db.transaction(async (tx) => {
        const info = await tx.insert(
          `INSERT INTO admins (email, username, full_name, role, password_hash, totp_secret, two_factor_enabled, is_active, created_at)
           VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?)`,
          [email.trim().toLowerCase(), username.trim().toLowerCase(), fullName.trim(), role, hashPassword(password), totpSecret, now]
        );

        const createdId = info.lastInsertRowid;
        for (const c of recoveryCodes) {
          await tx.run('INSERT INTO admin_recovery_codes (admin_id, code_hash) VALUES (?, ?)', [
            createdId,
            hashShortCode(c),
          ]);
        }
        return createdId;
      });

      await writeAuditLog({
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
  })
);

// Audit Logs & Consistency
app.get(
  '/api/admin/audit-logs',
  requireAdmin(),
  asyncHandler(async (req, res) => {
    const limit = Math.min(200, Math.max(10, Number(req.query.limit || 100)));
    const logs = await db.all('SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?', [limit]);
    const stats = await getElectionStatistics();
    const corrections = await db.all(`
      SELECT oc.*, c.full_name as candidate_name, c.ballot_number
      FROM official_corrections oc
      JOIN candidates c ON c.id = oc.candidate_id
      ORDER BY oc.id DESC
    `);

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
  })
);

// Database Backup Download
app.get(
  '/api/admin/backup',
  requireAdmin(['super_admin']),
  asyncHandler(async (req, res) => {
    const format = String(req.query.format || (isPostgres ? 'json' : 'sqlite'));

    if (format === 'sqlite' && isPostgres) {
      res.status(400).json({
        error: 'Mode Cloud PostgreSQL aktif: gunakan format Arsip Audit (.json) atau sinkronisasi Google Sheets untuk cadangan data.',
      });
      return;
    }

    await writeAuditLog({
      actorEmail: req.admin!.email,
      actorRole: req.admin!.role,
      action: 'DATABASE_BACKUP_EXPORTED',
      targetType: 'database',
      targetId: format,
      details: `Mengunduh cadangan basis data resmi (format: ${format}).`,
      ipAddress: getClientIp(req),
    });

    if (format === 'json') {
      const stats = await getElectionStatistics();
      const { tally } = await getCandidateResults();
      const bundle = {
        exportedAt: new Date().toISOString(),
        exportedBy: req.admin!.email,
        storageEngine: isPostgres ? 'postgres' : 'sqlite',
        config: await getFormattedConfig(),
        stats,
        candidates: await db.all('SELECT id, ballot_number, full_name, commissariat, is_active FROM candidates ORDER BY ballot_number ASC'),
        tally,
        votersAnonymizedSummary: await db.all(
          'SELECT id, full_name, email, commissariat, has_voted, verified_at, voted_at FROM voters ORDER BY id ASC'
        ),
        auditLogs: await db.all('SELECT * FROM audit_logs ORDER BY id DESC'),
      };
      res.setHeader('Content-Disposition', `attachment; filename="backup-kpu-dema-amali-${Date.now()}.json"`);
      res.json(bundle);
      return;
    }

    const backupPath = path.resolve(
      path.dirname(getDbFilePath()),
      `backup_${Date.now()}_${crypto.randomBytes(4).toString('hex')}.db`
    );
    try {
      await createSqliteBackup(backupPath);
      res.download(backupPath, `evoting-dema-amali-backup-${new Date().toISOString().slice(0, 10)}.db`, () => {
        if (fs.existsSync(backupPath)) {
          fs.unlinkSync(backupPath);
        }
      });
    } catch {
      res.status(500).json({ error: 'Gagal membuat cadangan basis data SQLite.' });
    }
  })
);

app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  console.error('Unhandled API error:', err);
  if (!res.headersSent) {
    res.status(500).json({ error: 'Terjadi kesalahan internal pada server.' });
  }
});

export default app;
