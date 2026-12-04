import React, { useState } from 'react';
import { AlertCircle, ArrowLeft, CheckCircle2, KeyRound, Lock, ShieldCheck, Vote } from 'lucide-react';
import { Candidate, ElectionConfig } from '../types/evoting.ts';

interface VoterBallotFlowProps {
  config: ElectionConfig;
  onVoteCompleted: () => void;
  onBackHome: () => void;
}

type BallotStage = 'verify' | 'ballot' | 'confirm' | 'receipt';

export const VoterBallotFlow: React.FC<VoterBallotFlowProps> = ({
  config,
  onVoteCompleted,
  onBackHome,
}) => {
  const [stage, setStage] = useState<BallotStage>('verify');
  const [fullName, setFullName] = useState('');
  const [email, setEmail] = useState('');
  const [commissariat, setCommissariat] = useState('');
  const [token, setToken] = useState('');

  const [isSubmitting, setIsSubmitting] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Kept strictly in React memory — never persisted to localStorage/sessionStorage
  const [voterSessionToken, setVoterSessionToken] = useState<string | null>(null);
  const [verifiedVoter, setVerifiedVoter] = useState<{
    fullName: string;
    email: string;
    commissariat: string;
  } | null>(null);
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [selectedCandidate, setSelectedCandidate] = useState<Candidate | null>(null);
  const [receipt, setReceipt] = useState<{
    receiptCode: string;
    votedAt: string;
    message: string;
  } | null>(null);

  const handleVerifySubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isSubmitting) return;
    setErrorMsg(null);
    setIsSubmitting(true);

    try {
      const res = await fetch('/api/voter/verify', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fullName: fullName.trim(),
          email: email.trim(),
          commissariat: commissariat.trim(),
          token: token.trim(),
        }),
      });
      const data = await res.json();
      if (!res.ok) {
        setErrorMsg(data.error || 'Verifikasi identitas gagal. Periksa kembali data Anda.');
        return;
      }

      setVoterSessionToken(data.sessionToken);
      setVerifiedVoter(data.voter);
      setCandidates(data.candidates || []);
      setStage('ballot');
    } catch {
      setErrorMsg('Tidak dapat terhubung ke server verifikasi. Periksa koneksi internet Anda.');
    } finally {
      setIsSubmitting(false);
    }
  };

  const handleConfirmVote = async () => {
    if (isSubmitting || !selectedCandidate || !voterSessionToken) return;
    setErrorMsg(null);
    setIsSubmitting(true);

    try {
      const res = await fetch('/api/voter/cast', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${voterSessionToken}`,
        },
        body: JSON.stringify({ candidateId: selectedCandidate.id }),
      });
      const data = await res.json();
      if (!res.ok) {
        setErrorMsg(data.error || 'Pengiriman suara ditolak oleh sistem.');
        if (res.status === 409 || res.status === 401) {
          setVoterSessionToken(null);
          setStage('verify');
        }
        return;
      }

      // Lock out memory token immediately
      setVoterSessionToken(null);
      setReceipt({
        receiptCode: data.receiptCode,
        votedAt: data.votedAt,
        message: data.message,
      });
      setStage('receipt');
      onVoteCompleted();
    } catch {
      setErrorMsg('Koneksi terputus saat mengirim suara. Silakan cek status dengan memverifikasi kembali — sistem mencegah suara ganda.');
    } finally {
      setIsSubmitting(false);
    }
  };

  if (config.status !== 'active' && stage === 'verify') {
    return (
      <div className="mx-auto max-w-2xl px-6 py-16">
        <div className="rounded-xl border border-[#C8B7A4] bg-white p-8 text-center">
          <Lock className="mx-auto h-10 w-10 text-[#7A5E42]" />
          <h1 className="mt-4 font-serif text-2xl font-semibold text-[#3A1D0F]">
            {config.status === 'upcoming'
              ? 'Bilik Suara Belum Dibuka'
              : 'Masa Pemungutan Suara Telah Ditutup'}
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-[#5C412E]">
            {config.status === 'upcoming'
              ? 'Komisi Pemilihan Umum (KPU) DEMA AMALI Nasional saat ini masih dalam tahap verifikasi Daftar Pemilih Tetap.'
              : 'Seluruh proses pemungutan suara telah berakhir. Silakan pantau halaman Hasil Pemilihan untuk pengumuman resmi KPU.'}
          </p>
          <button
            type="button"
            onClick={onBackHome}
            className="mt-6 inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-[#3A1D0F] px-5 py-2.5 text-sm font-semibold text-[#FBF9F6] hover:bg-[#522B17]"
          >
            <ArrowLeft className="h-4 w-4 text-[#C8B7A4]" />
            Kembali ke Beranda
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="mx-auto max-w-6xl px-6 py-12">
      {/* Stepper Indicator */}
      <div className="mb-10 border-b border-[#C8B7A4] pb-6">
        <p className="text-xs font-semibold tracking-widest text-[#7A5E42]">
          Bilik Suara Resmi · {config.subtitle}
        </p>
        <div className="mt-3 flex flex-wrap items-center gap-6 text-xs font-medium">
          <span className={stage === 'verify' ? 'font-semibold text-[#3A1D0F] underline decoration-[#A98E70] decoration-2 underline-offset-4' : 'text-[#A98E70]'}>
            01. Verifikasi Pemilih
          </span>
          <span className="text-[#C8B7A4]">/</span>
          <span className={stage === 'ballot' ? 'font-semibold text-[#3A1D0F] underline decoration-[#A98E70] decoration-2 underline-offset-4' : 'text-[#A98E70]'}>
            02. Pemilihan Kandidat
          </span>
          <span className="text-[#C8B7A4]">/</span>
          <span className={stage === 'confirm' ? 'font-semibold text-[#3A1D0F] underline decoration-[#A98E70] decoration-2 underline-offset-4' : 'text-[#A98E70]'}>
            03. Konfirmasi Pilihan
          </span>
          <span className="text-[#C8B7A4]">/</span>
          <span className={stage === 'receipt' ? 'font-semibold text-[#14532D] underline decoration-[#14532D] decoration-2 underline-offset-4' : 'text-[#A98E70]'}>
            04. Selesai & Terkunci
          </span>
        </div>
      </div>

      {errorMsg && (
        <div
          role="alert"
          className="mb-8 flex items-start gap-3 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900"
        >
          <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-red-700" />
          <div>
            <p className="font-semibold">Verifikasi atau Pengiriman Suara Ditolak</p>
            <p className="mt-0.5 text-red-800">{errorMsg}</p>
          </div>
        </div>
      )}

      {/* STAGE 1: VOTER VERIFICATION */}
      {stage === 'verify' && (
        <div className="grid grid-cols-1 gap-10 lg:grid-cols-12">
          <div className="space-y-6 lg:col-span-5">
            <h1 className="font-serif text-3xl font-semibold leading-tight text-[#3A1D0F] text-balance">
              Verifikasi Identitas Pemilih DPT
            </h1>
            <p className="text-sm leading-relaxed text-[#5C412E]">
              Masukkan data diri Anda sesuai Daftar Pemilih Tetap (DPT) yang telah disahkan oleh KPU DEMA AMALI Nasional beserta kode token unik satu kali pakai.
            </p>

            <div className="space-y-4 rounded-xl border border-[#C8B7A4] bg-[#F4EFEA] p-6 text-sm text-[#3A1D0F]">
              <div className="flex items-start gap-3">
                <ShieldCheck className="mt-0.5 h-5 w-5 shrink-0 text-[#3A1D0F]" />
                <div>
                  <p className="font-semibold text-[#3A1D0F]">Jaminan Kerahasiaan Pilihan</p>
                  <p className="mt-1 text-xs leading-relaxed text-[#5C412E]">
                    Setelah verifikasi berhasil, surat suara Anda dipisahkan sepenuhnya dari nama maupun email di dalam basis data. Tidak ada pihak mana pun yang dapat mengetahui pilihan Anda.
                  </p>
                </div>
              </div>
              <div className="flex items-start gap-3 border-t border-[#C8B7A4]/70 pt-4">
                <KeyRound className="mt-0.5 h-5 w-5 shrink-0 text-[#7A5E42]" />
                <div>
                  <p className="font-semibold text-[#3A1D0F]">Satu Mahasiswa, Satu Suara</p>
                  <p className="mt-1 text-xs leading-relaxed text-[#5C412E]">
                    Setiap email dan kode token hanya berlaku untuk satu kali pemungutan suara dan otomatis terkunci secara permanen setelah suara dikirim.
                  </p>
                </div>
              </div>
            </div>
          </div>

          <div className="lg:col-span-7">
            <form
              onSubmit={handleVerifySubmit}
              className="space-y-5 rounded-xl border border-[#C8B7A4] bg-white p-6 sm:p-8"
            >
              <div>
                <label htmlFor="voter-fullname" className="block text-sm font-semibold text-[#3A1D0F]">
                  Nama Lengkap Mahasiswa
                </label>
                <input
                  id="voter-fullname"
                  type="text"
                  required
                  value={fullName}
                  onChange={(e) => setFullName(e.target.value)}
                  placeholder="Sesuai data resmi DPT (contoh: Fajar Ramadhan)"
                  className="mt-1.5 block w-full rounded-lg border border-[#C8B7A4] bg-white px-4 py-2.5 text-sm text-[#3A1D0F] placeholder:text-[#A98E70] focus:border-[#3A1D0F] focus:outline-none focus:ring-2 focus:ring-[#A98E70]/30"
                />
              </div>

              <div>
                <label htmlFor="voter-email" className="block text-sm font-semibold text-[#3A1D0F]">
                  Alamat Email Aktif
                </label>
                <input
                  id="voter-email"
                  type="email"
                  required
                  value={email}
                  onChange={(e) => setEmail(e.target.value)}
                  placeholder="nama@kampus.ac.id"
                  className="mt-1.5 block w-full rounded-lg border border-[#C8B7A4] bg-white px-4 py-2.5 text-sm text-[#3A1D0F] placeholder:text-[#A98E70] focus:border-[#3A1D0F] focus:outline-none focus:ring-2 focus:ring-[#A98E70]/30"
                />
              </div>

              <div>
                <label htmlFor="voter-commissariat" className="block text-sm font-semibold text-[#3A1D0F]">
                  Asal Komisariat / Kampus / Perguruan Tinggi
                </label>
                <input
                  id="voter-commissariat"
                  type="text"
                  required
                  value={commissariat}
                  onChange={(e) => setCommissariat(e.target.value)}
                  placeholder="Contoh: Komisariat UIN Syarif Hidayatullah Jakarta"
                  className="mt-1.5 block w-full rounded-lg border border-[#C8B7A4] bg-white px-4 py-2.5 text-sm text-[#3A1D0F] placeholder:text-[#A98E70] focus:border-[#3A1D0F] focus:outline-none focus:ring-2 focus:ring-[#A98E70]/30"
                />
              </div>

              <div>
                <label htmlFor="voter-token" className="block text-sm font-semibold text-[#3A1D0F]">
                  Kode Token Verifikasi Unik
                </label>
                <input
                  id="voter-token"
                  type="text"
                  required
                  value={token}
                  onChange={(e) => setToken(e.target.value.toUpperCase())}
                  placeholder="AMALI-XXXXXX-XXXXXX"
                  className="mt-1.5 block w-full rounded-lg border border-[#C8B7A4] bg-[#FBF9F6] px-4 py-2.5 font-mono text-sm tracking-wider text-[#3A1D0F] placeholder:text-[#A98E70] focus:border-[#3A1D0F] focus:bg-white focus:outline-none focus:ring-2 focus:ring-[#A98E70]/30"
                />
                <p className="mt-1.5 text-xs text-[#7A5E42]">
                  Token diberikan secara khusus oleh KPU DEMA AMALI ke email terdaftar Anda.
                </p>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-4 border-t border-[#E6DCD0] pt-5">
                <button
                  type="button"
                  onClick={onBackHome}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-[#A98E70] bg-white px-4 py-2.5 text-sm font-medium text-[#3A1D0F] hover:bg-[#F4EFEA]"
                >
                  <ArrowLeft className="h-4 w-4" />
                  Kembali
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting}
                  className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-[#3A1D0F] px-6 py-2.5 text-sm font-semibold text-[#FBF9F6] transition-colors hover:bg-[#522B17] disabled:opacity-60"
                >
                  {isSubmitting ? 'Memverifikasi...' : 'Verifikasi & Masuk Bilik Suara'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* STAGE 2: BALLOT SELECTION */}
      {stage === 'ballot' && verifiedVoter && (
        <div className="space-y-8">
          <div className="flex flex-col justify-between gap-4 rounded-xl border border-[#A98E70] bg-[#3A1D0F] p-6 text-[#FBF9F6] sm:flex-row sm:items-center">
            <div>
              <p className="text-xs font-semibold text-[#C8B7A4]">Pemilih Terverifikasi Sah</p>
              <h1 className="mt-1 font-serif text-2xl font-semibold text-[#FBF9F6]">
                Surat Suara Pemilihan Ketua Umum DEMA AMALI Nasional
              </h1>
              <p className="mt-1 text-xs text-[#C8B7A4]">
                {verifiedVoter.fullName} · {verifiedVoter.email} · {verifiedVoter.commissariat}
              </p>
            </div>
            <p className="text-xs font-medium text-[#C8B7A4]">
              Pilih tepat satu calon kandidat di bawah ini.
            </p>
          </div>

          <div className="grid grid-cols-1 gap-8 lg:grid-cols-3">
            {candidates.map((candidate) => (
              <article
                key={candidate.id}
                className="flex flex-col overflow-hidden rounded-xl border border-[#C8B7A4] bg-white"
              >
                <div className="relative aspect-[3/4] w-full overflow-hidden bg-[#F4EFEA]">
                  <img
                    src={candidate.photoUrl}
                    alt={`Calon Nomor Urut 0${candidate.ballotNumber} ${candidate.fullName}`}
                    referrerPolicy="no-referrer"
                    className="h-full w-full object-cover object-top"
                  />
                  <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-[#241108]/90 via-[#3A1D0F]/45 to-transparent p-5 text-[#FBF9F6]">
                    <p className="font-mono text-xs font-semibold tracking-wider text-[#C8B7A4]">
                      NOMOR URUT 0{candidate.ballotNumber}
                    </p>
                    <h2 className="mt-1 font-serif text-xl font-semibold text-[#FBF9F6]">
                      {candidate.fullName}
                    </h2>
                  </div>
                </div>

                <div className="flex flex-1 flex-col justify-between space-y-5 p-6">
                  <div className="space-y-4">
                    <p className="text-xs font-semibold text-[#7A5E42]">{candidate.commissariat}</p>
                    <p className="text-sm leading-relaxed text-[#4E3524]">{candidate.shortBio}</p>

                    <div className="border-t border-[#E6DCD0] pt-3">
                      <p className="text-xs font-semibold text-[#3A1D0F]">Visi</p>
                      <p className="mt-1 text-sm leading-relaxed text-[#4E3524]">{candidate.vision}</p>
                    </div>

                    <div className="border-t border-[#E6DCD0] pt-3">
                      <p className="text-xs font-semibold text-[#3A1D0F]">Misi</p>
                      <ol className="mt-1.5 list-decimal space-y-1 pl-4 text-xs leading-relaxed text-[#4E3524]">
                        {candidate.missions.map((m, idx) => (
                          <li key={idx}>{m}</li>
                        ))}
                      </ol>
                    </div>
                  </div>

                  <button
                    type="button"
                    onClick={() => {
                      setSelectedCandidate(candidate);
                      setErrorMsg(null);
                      setStage('confirm');
                    }}
                    className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-lg bg-[#3A1D0F] px-5 py-3 text-sm font-semibold text-[#FBF9F6] transition-colors hover:bg-[#522B17] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-[#3A1D0F]"
                  >
                    <Vote className="h-4 w-4 text-[#C8B7A4]" />
                    PILIH CALON 0{candidate.ballotNumber}
                  </button>
                </div>
              </article>
            ))}
          </div>
        </div>
      )}

      {/* STAGE 3: CONFIRMATION */}
      {stage === 'confirm' && selectedCandidate && (
        <div className="mx-auto max-w-2xl">
          <div className="rounded-xl border border-[#C8B7A4] bg-white p-8">
            <p className="text-xs font-semibold tracking-widest text-[#7A5E42]">Konfirmasi Surat Suara</p>
            <h1 className="mt-2 font-serif text-2xl font-semibold text-[#3A1D0F]">
              Pastikan Pilihan Anda Sudah Benar
            </h1>
            <p className="mt-2 text-sm leading-relaxed text-[#5C412E]">
              Setelah Anda menekan tombol konfirmasi, suara akan dikirim ke kotak suara anonim dan hak pilih Anda akan dikunci secara permanen. Pilihan tidak dapat diubah setelah dikirim.
            </p>

            <div className="mt-6 flex flex-col items-center gap-5 rounded-xl border border-[#C8B7A4] bg-[#F4EFEA] p-6 sm:flex-row">
              <img
                src={selectedCandidate.photoUrl}
                alt={selectedCandidate.fullName}
                referrerPolicy="no-referrer"
                className="h-32 w-24 shrink-0 rounded-lg border border-[#C8B7A4] object-cover object-top"
              />
              <div>
                <p className="font-mono text-xs font-semibold text-[#7A5E42]">
                  Calon Nomor Urut 0{selectedCandidate.ballotNumber}
                </p>
                <h2 className="mt-1 font-serif text-xl font-semibold text-[#3A1D0F]">
                  {selectedCandidate.fullName}
                </h2>
                <p className="mt-1 text-xs text-[#5C412E]">{selectedCandidate.commissariat}</p>
                <p className="mt-2 text-xs leading-relaxed text-[#4E3524]">{selectedCandidate.vision}</p>
              </div>
            </div>

            <div className="mt-8 flex flex-wrap items-center justify-between gap-4 border-t border-[#E6DCD0] pt-6">
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => setStage('ballot')}
                className="inline-flex min-h-[44px] items-center gap-2 rounded-lg border border-[#A98E70] bg-white px-5 py-2.5 text-sm font-medium text-[#3A1D0F] hover:bg-[#F4EFEA] disabled:opacity-50"
              >
                <ArrowLeft className="h-4 w-4" />
                Kembali Ubah Pilihan
              </button>
              <button
                type="button"
                disabled={isSubmitting}
                onClick={handleConfirmVote}
                className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-[#3A1D0F] px-6 py-2.5 text-sm font-semibold text-[#FBF9F6] transition-colors hover:bg-[#522B17] disabled:opacity-60"
              >
                <CheckCircle2 className="h-4 w-4 text-[#C8B7A4]" />
                {isSubmitting ? 'Mengirim & Mengunci Suara...' : 'Konfirmasi & Kirim Suara Sah'}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* STAGE 4: RECEIPT & LOCKED */}
      {stage === 'receipt' && receipt && (
        <div className="mx-auto max-w-2xl">
          <div className="rounded-xl border border-[#C8B7A4] bg-white p-8">
            <div className="flex items-center gap-3 text-[#14532D]">
              <CheckCircle2 className="h-8 w-8 shrink-0" />
              <div>
                <p className="text-xs font-semibold tracking-wider">Status Pemilih: SUDAH MEMILIH</p>
                <h1 className="font-serif text-2xl font-semibold text-[#3A1D0F]">
                  Suara Anda Berhasil Direkam
                </h1>
              </div>
            </div>

            <p className="mt-4 text-sm leading-relaxed text-[#4E3524]">{receipt.message}</p>

            <div className="mt-6 space-y-3 rounded-xl border border-[#C8B7A4] bg-[#F4EFEA] p-5 text-sm">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-[#5C412E]">Kode Tanda Terima Kotak Suara (Anonim)</span>
                <span className="font-mono font-semibold text-[#3A1D0F]">{receipt.receiptCode}</span>
              </div>
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#C8B7A4]/60 pt-3">
                <span className="text-[#5C412E]">Waktu Penguncian Hak Pilih</span>
                <span className="font-mono text-xs text-[#3A1D0F] tabular-nums">
                  {new Date(receipt.votedAt).toLocaleString('id-ID', { dateStyle: 'full', timeStyle: 'medium' })}
                </span>
              </div>
              <div className="border-t border-[#C8B7A4]/60 pt-3 text-xs text-[#7A5E42]">
                Demi menjamin kerahasiaan hak suara, tanda terima ini sengaja tidak mencantumkan nama kandidat yang Anda pilih.
              </div>
            </div>

            <div className="mt-8 flex justify-end">
              <button
                type="button"
                onClick={onBackHome}
                className="inline-flex min-h-[44px] items-center gap-2 rounded-lg bg-[#3A1D0F] px-6 py-2.5 text-sm font-semibold text-[#FBF9F6] hover:bg-[#522B17]"
              >
                Kembali ke Beranda Portal
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
