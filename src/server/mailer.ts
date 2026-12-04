import nodemailer from 'nodemailer';

export interface EmailSendResult {
  sent: boolean;
  mode: 'smtp' | 'offline_manual';
  message: string;
}

function isSmtpConfigured(): boolean {
  return Boolean(process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS);
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#039;');
}

export async function sendVoterTokenEmail(params: {
  toEmail: string;
  fullName: string;
  commissariat: string;
  token: string;
  expiresAtIso: string;
  appUrl: string;
}): Promise<EmailSendResult> {
  if (!isSmtpConfigured()) {
    return {
      sent: false,
      mode: 'offline_manual',
      message: 'Server SMTP belum dikonfigurasi pada pengaturan lingkungan; token diterbitkan untuk distribusi resmi panitia.',
    };
  }

  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: Number(process.env.SMTP_PORT || 587) === 465,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });

  const fromAddress = process.env.SMTP_FROM || `KPU DEMA AMALI <${process.env.SMTP_USER}>`;
  const expiresLabel = new Date(params.expiresAtIso).toLocaleString('id-ID', {
    dateStyle: 'full',
    timeStyle: 'short',
  });

  const html = `
    <div style="font-family: Arial, sans-serif; color: #3A1D0F; max-width: 600px; margin: 0 auto; border: 1px solid #C8B7A4; padding: 28px; background: #FBF9F6;">
      <p style="font-size: 12px; letter-spacing: 1px; text-transform: uppercase; color: #7A5E42; margin: 0 0 8px 0;">Komisi Pemilihan Umum (KPU) DEMA AMALI Nasional</p>
      <h2 style="margin: 0 0 16px 0; font-size: 20px; color: #3A1D0F;">Token Verifikasi Pemilih E-Voting 2026/2027</h2>
      <p style="font-size: 14px; line-height: 1.6;">Yth. Saudara/i <strong>${escapeHtml(params.fullName)}</strong> (${escapeHtml(params.commissariat)}),</p>
      <p style="font-size: 14px; line-height: 1.6;">Anda terdaftar sebagai Pemilih Tetap pada Pemilihan Ketua Umum DEMA AMALI Nasional Periode 2026/2027. Gunakan kode token rahasia satu kali pakai berikut untuk mengakses bilik suara:</p>
      <div style="background: #F4EFEA; border: 1px solid #A98E70; padding: 16px; text-align: center; margin: 20px 0;">
        <span style="font-family: monospace; font-size: 22px; font-weight: bold; letter-spacing: 2px; color: #3A1D0F;">${escapeHtml(params.token)}</span>
      </div>
      <p style="font-size: 13px; color: #5C412E; line-height: 1.5;">
        Berlaku hingga: <strong>${escapeHtml(expiresLabel)}</strong><br/>
        Tautan portal pemilihan: <a href="${escapeHtml(params.appUrl)}" style="color: #3A1D0F;">${escapeHtml(params.appUrl)}</a>
      </p>
      <hr style="border: none; border-top: 1px solid #C8B7A4; margin: 20px 0;" />
      <p style="font-size: 12px; color: #7A5E42; margin: 0;">Token ini bersifat rahasia dan hanya dapat digunakan satu kali. Jangan bagikan kepada pihak lain.</p>
    </div>
  `;

  await transporter.sendMail({
    from: fromAddress,
    to: params.toEmail,
    subject: '[Resmi KPU DEMA AMALI] Token Verifikasi E-Voting Ketua Umum 2026/2027',
    text: `Yth. ${params.fullName} (${params.commissariat}), Token Verifikasi E-Voting Anda: ${params.token}. Berlaku hingga ${expiresLabel}. Portal: ${params.appUrl}`,
    html,
  });

  return {
    sent: true,
    mode: 'smtp',
    message: `Email token berhasil dikirim ke ${params.toEmail}.`,
  };
}

export async function sendAdminOtpEmail(params: {
  toEmail: string;
  fullName: string;
  otpCode: string;
}): Promise<EmailSendResult> {
  if (!isSmtpConfigured()) {
    return {
      sent: false,
      mode: 'offline_manual',
      message: 'SMTP tidak aktif; gunakan kode Authenticator TOTP atau kode pemulihan.',
    };
  }

  const transporter = nodemailer.createTransport({
    host: process.env.SMTP_HOST,
    port: Number(process.env.SMTP_PORT || 587),
    secure: Number(process.env.SMTP_PORT || 587) === 465,
    auth: {
      user: process.env.SMTP_USER,
      pass: process.env.SMTP_PASS,
    },
  });

  const fromAddress = process.env.SMTP_FROM || `KPU DEMA AMALI <${process.env.SMTP_USER}>`;
  await transporter.sendMail({
    from: fromAddress,
    to: params.toEmail,
    subject: '[KPU DEMA AMALI] Kode OTP Masuk Dashboard Admin',
    text: `Halo ${params.fullName}, kode OTP masuk Dashboard Admin KPU DEMA AMALI Anda adalah: ${params.otpCode}. Berlaku selama 10 menit.`,
  });

  return {
    sent: true,
    mode: 'smtp',
    message: `Kode OTP telah dikirim ke ${params.toEmail}.`,
  };
}
