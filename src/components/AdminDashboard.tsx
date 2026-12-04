import React, { useCallback, useEffect, useState } from 'react';
import { Bar, Pie } from 'react-chartjs-2';
import {
  AlertCircle,
  CheckCircle2,
  Copy,
  Database,
  Download,
  FileSpreadsheet,
  KeyRound,
  Lock,
  LogOut,
  Mail,
  Plus,
  RefreshCw,
  Search,
  ShieldCheck,
  Trash2,
  Upload,
  UserCheck,
  Users,
} from 'lucide-react';
import {
  AdminUser,
  AnnouncementItem,
  AuditLogEntry,
  Candidate,
  CandidateTally,
  ElectionConfig,
  ElectionStats,
  IssuedTokenBatchItem,
  OfficialCorrection,
  TokenRecord,
  VoterRecord,
} from '../types/evoting.ts';
import { downloadVoterImportTemplate } from '../utils/exportReports.ts';

interface AdminDashboardProps {
  onGlobalRefresh: () => void;
}

type AdminTab = 'monitoring' | 'voters' | 'tokens' | 'candidates' | 'audit' | 'settings';

const ROLE_LABELS: Record<AdminUser['role'], string> = {
  super_admin: 'Super Admin KPU',
  operator: 'Operator Data Pemilih',
  auditor: 'Auditor Independen',
};

const CHART_COLORS = ['#3A1D0F', '#A98E70', '#6E4730', '#C8B7A4', '#8A6D4E'];

export const AdminDashboard: React.FC<AdminDashboardProps> = ({ onGlobalRefresh }) => {
  // Auth state kept exclusively in React memory
  const [adminToken, setAdminToken] = useState<string | null>(null);
  const [adminUser, setAdminUser] = useState<AdminUser | null>(null);
  const [authStatus, setAuthStatus] = useState<{
    initialized: boolean;
    envOverrideActive: boolean;
    smtpConfigured: boolean;
  } | null>(null);

  // Setup state (first-run only)
  const [setupFullName, setSetupFullName] = useState('Ketua KPU DEMA AMALI Nasional');
  const [setupEmail, setSetupEmail] = useState('kpudemaamali@gmail.com');
  const [setupUsername, setSetupUsername] = useState('kpudemaamali');
  const [setupPassword, setSetupPassword] = useState('');
  const [setupResult, setSetupResult] = useState<{
    email: string;
    totpSecret: string;
    otpAuthUri: string;
    recoveryCodes: string[];
  } | null>(null);

  // Login + 2FA state
  const [loginIdentifier, setLoginIdentifier] = useState('');
  const [loginPassword, setLoginPassword] = useState('');
  const [preAuthToken, setPreAuthToken] = useState<string | null>(null);
  const [twoFactorMeta, setTwoFactorMeta] = useState<{
    emailMasked: string;
    smtpOtpSent: boolean;
  } | null>(null);
  const [twoFactorCode, setTwoFactorCode] = useState('');

  const [authError, setAuthError] = useState<string | null>(null);
  const [authLoading, setAuthLoading] = useState(false);

  // Console state
  const [activeTab, setActiveTab] = useState<AdminTab>('monitoring');
  const [actionBanner, setActionBanner] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Dashboard data
  const [dashData, setDashData] = useState<{
    config: ElectionConfig;
    stats: ElectionStats;
    tally: CandidateTally[];
    ranked: CandidateTally[];
    totalValidVotes: number;
    recentLogs: AuditLogEntry[];
  } | null>(null);

  // Voters state
  const [voters, setVoters] = useState<VoterRecord[]>([]);
  const [voterSearch, setVoterSearch] = useState('');
  const [voterFilter, setVoterFilter] = useState<'all' | 'voted' | 'not_voted'>('all');
  const [newVoter, setNewVoter] = useState({ fullName: '', email: '', commissariat: '', nim: '' });
  const [editingVoter, setEditingVoter] = useState<VoterRecord | null>(null);

  // Tokens state
  const [tokens, setTokens] = useState<TokenRecord[]>([]);
  const [tokenHours, setTokenHours] = useState(48);
  const [sendTokenEmail, setSendTokenEmail] = useState(true);
  const [issuedBatch, setIssuedBatch] = useState<IssuedTokenBatchItem[]>([]);

  // Candidates state
  const [candidates, setCandidates] = useState<Candidate[]>([]);
  const [candidateBusy, setCandidateBusy] = useState(false);
  const [confirmDeleteCandidateId, setConfirmDeleteCandidateId] = useState<number | null>(null);
  const [candidateForm, setCandidateForm] = useState<{
    id?: number;
    ballotNumber: number;
    fullName: string;
    commissariat: string;
    photoUrl: string;
    shortBio: string;
    vision: string;
    missionsText: string;
    isActive: boolean;
  }>({
    ballotNumber: 1,
    fullName: '',
    commissariat: '',
    photoUrl: '/src/assets/images/kandidat_01_portrait_1796393228646.jpg',
    shortBio: '',
    vision: '',
    missionsText: '',
    isActive: true,
  });

  const getNextBallotNumber = useCallback((list: Candidate[]) => {
    return list.reduce((max, item) => Math.max(max, item.ballotNumber), 0) + 1;
  }, []);

  // Audit & Corrections state
  const [auditLogs, setAuditLogs] = useState<AuditLogEntry[]>([]);
  const [consistencyInfo, setConsistencyInfo] = useState<{
    votersVoted: number;
    ballotsRecorded: number;
    validBallotsWithCorrections: number;
    consistent: boolean;
  } | null>(null);
  const [corrections, setCorrections] = useState<OfficialCorrection[]>([]);
  const [correctionForm, setCorrectionForm] = useState({
    beritaAcaraNo: '',
    candidateId: 0,
    deltaVotes: 0,
    reason: '',
    twoFactorCode: '',
  });

  // Settings & RBAC admins state
  const [adminTeam, setAdminTeam] = useState<
    Array<{
      id: number;
      email: string;
      username: string;
      full_name: string;
      role: AdminUser['role'];
      is_active: number;
      last_login_at: string | null;
    }>
  >([]);
  const [newAdminForm, setNewAdminForm] = useState({
    fullName: '',
    email: '',
    username: '',
    role: 'operator' as AdminUser['role'],
    password: '',
  });
  const [createdAdminSecrets, setCreatedAdminSecrets] = useState<{
    email: string;
    totpSecret: string;
    recoveryCodes: string[];
  } | null>(null);
  const [newAnnouncement, setNewAnnouncement] = useState({ title: '', body: '' });

  const checkAuthStatus = useCallback(async () => {
    try {
      const res = await fetch('/api/admin/auth/status');
      const json = await res.json();
      setAuthStatus(json);
    } catch {
      setAuthError('Gagal memeriksa status autentikasi server.');
    }
  }, []);

  useEffect(() => {
    checkAuthStatus();
  }, [checkAuthStatus]);

  const authFetch = useCallback(
    async (url: string, options: RequestInit = {}) => {
      const res = await fetch(url, {
        ...options,
        headers: {
          ...(options.headers || {}),
          Authorization: `Bearer ${adminToken}`,
        },
      });
      if (res.status === 401) {
        setAdminToken(null);
        setAdminUser(null);
        setAuthError('Sesi admin berakhir. Silakan login kembali.');
      }
      return res;
    },
    [adminToken]
  );

  const loadDashboard = useCallback(async () => {
    if (!adminToken) return;
    const res = await authFetch('/api/admin/dashboard');
    if (res.ok) {
      const json = await res.json();
      setDashData(json);
    }
  }, [adminToken, authFetch]);

  const loadVoters = useCallback(async () => {
    if (!adminToken) return;
    const params = new URLSearchParams({ q: voterSearch, status: voterFilter });
    const res = await authFetch(`/api/admin/voters?${params.toString()}`);
    if (res.ok) {
      const json = await res.json();
      setVoters(json.voters || []);
    }
  }, [adminToken, authFetch, voterFilter, voterSearch]);

  const loadTokens = useCallback(async () => {
    if (!adminToken) return;
    const res = await authFetch('/api/admin/tokens');
    if (res.ok) {
      const json = await res.json();
      setTokens(json.tokens || []);
    }
  }, [adminToken, authFetch]);

  const loadCandidates = useCallback(async (): Promise<Candidate[]> => {
    if (!adminToken) return [];
    const res = await authFetch('/api/admin/candidates');
    if (res.ok) {
      const json = await res.json();
      const list = (json.candidates || []) as Candidate[];
      setCandidates(list);
      const nextNum = getNextBallotNumber(list);
      setCandidateForm((prev) =>
        !prev.id && !prev.fullName.trim() ? { ...prev, ballotNumber: nextNum } : prev
      );
      if (list.length > 0 && correctionForm.candidateId === 0) {
        setCorrectionForm((prev) => ({ ...prev, candidateId: list[0].id }));
      }
      return list;
    }
    return [];
  }, [adminToken, authFetch, correctionForm.candidateId, getNextBallotNumber]);

  const loadAudit = useCallback(async () => {
    if (!adminToken) return;
    const res = await authFetch('/api/admin/audit-logs?limit=100');
    if (res.ok) {
      const json = await res.json();
      setAuditLogs(json.logs || []);
      setConsistencyInfo(json.consistency || null);
      setCorrections(json.corrections || []);
    }
  }, [adminToken, authFetch]);

  const loadAdminTeam = useCallback(async () => {
    if (!adminToken || adminUser?.role !== 'super_admin') return;
    const res = await authFetch('/api/admin/admins');
    if (res.ok) {
      const json = await res.json();
      setAdminTeam(json.admins || []);
    }
  }, [adminToken, adminUser?.role, authFetch]);

  useEffect(() => {
    if (!adminToken) return;
    loadDashboard();
    if (activeTab === 'voters') loadVoters();
    if (activeTab === 'tokens') loadTokens();
    if (activeTab === 'candidates') loadCandidates();
    if (activeTab === 'audit') {
      loadAudit();
      loadCandidates();
    }
    if (activeTab === 'settings') loadAdminTeam();
  }, [activeTab, adminToken, loadAdminTeam, loadAudit, loadCandidates, loadDashboard, loadTokens, loadVoters]);

  // Handlers: First-run Setup
  const handleSetupSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setAuthLoading(true);
    try {
      const res = await fetch('/api/admin/auth/setup', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          fullName: setupFullName,
          email: setupEmail,
          username: setupUsername,
          password: setupPassword,
        }),
      });
      const json = await res.json();
      if (!res.ok) {
        setAuthError(json.error || 'Aktivasi akun gagal.');
        return;
      }
      setSetupResult(json);
      setLoginIdentifier(json.email);
      await checkAuthStatus();
    } catch {
      setAuthError('Gagal menghubungi server aktivasi.');
    } finally {
      setAuthLoading(false);
    }
  };

  // Handlers: Login Step 1
  const handleLoginSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setAuthError(null);
    setAuthLoading(true);
    try {
      const res = await fetch('/api/admin/auth/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ identifier: loginIdentifier, password: loginPassword }),
      });
      const json = await res.json();
      if (!res.ok) {
        setAuthError(json.error || 'Email/username atau kata sandi salah.');
        return;
      }
      setPreAuthToken(json.preAuthToken);
      setTwoFactorMeta({ emailMasked: json.emailMasked, smtpOtpSent: json.smtpOtpSent });
    } catch {
      setAuthError('Gagal terhubung ke server autentikasi.');
    } finally {
      setAuthLoading(false);
    }
  };

  // Handlers: Login Step 2 (2FA)
  const handleVerify2faSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!preAuthToken) return;
    setAuthError(null);
    setAuthLoading(true);
    try {
      const res = await fetch('/api/admin/auth/verify-2fa', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ preAuthToken, code: twoFactorCode }),
      });
      const json = await res.json();
      if (!res.ok) {
        setAuthError(json.error || 'Kode verifikasi dua faktor tidak valid.');
        return;
      }
      setAdminToken(json.token);
      setAdminUser(json.admin);
      setPreAuthToken(null);
      setTwoFactorCode('');
      setLoginPassword('');
    } catch {
      setAuthError('Gagal memverifikasi kode dua faktor.');
    } finally {
      setAuthLoading(false);
    }
  };

  // Handlers: Voters
  const handleAddVoter = async (e: React.FormEvent) => {
    e.preventDefault();
    setActionBanner(null);
    const res = await authFetch('/api/admin/voters', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(newVoter),
    });
    const json = await res.json();
    if (!res.ok) {
      setActionBanner({ type: 'error', text: json.error });
      return;
    }
    setNewVoter({ fullName: '', email: '', commissariat: '', nim: '' });
    setActionBanner({ type: 'success', text: json.message });
    await loadVoters();
    await loadDashboard();
    onGlobalRefresh();
  };

  const handleUpdateVoter = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!editingVoter) return;
    const res = await authFetch(`/api/admin/voters/${editingVoter.id}`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        fullName: editingVoter.full_name,
        email: editingVoter.email,
        commissariat: editingVoter.commissariat,
        nim: editingVoter.nim,
        isVerifiedDpt: editingVoter.is_verified_dpt === 1,
      }),
    });
    const json = await res.json();
    if (!res.ok) {
      setActionBanner({ type: 'error', text: json.error });
      return;
    }
    setEditingVoter(null);
    setActionBanner({ type: 'success', text: json.message });
    await loadVoters();
  };

  const handleDeleteVoter = async (id: number) => {
    const res = await authFetch(`/api/admin/voters/${id}`, { method: 'DELETE' });
    const json = await res.json();
    if (!res.ok) {
      setActionBanner({ type: 'error', text: json.error });
      return;
    }
    setActionBanner({ type: 'success', text: json.message });
    await loadVoters();
    await loadDashboard();
    onGlobalRefresh();
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      const res = await authFetch('/api/admin/voters/import', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ fileBase64: reader.result }),
      });
      const json = await res.json();
      if (!res.ok) {
        setActionBanner({ type: 'error', text: json.error });
        return;
      }
      setActionBanner({
        type: 'success',
        text: `Impor DPT selesai: ${json.inserted} pemilih ditambahkan, ${json.skipped} baris dilewati.`,
      });
      await loadVoters();
      await loadDashboard();
      onGlobalRefresh();
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  // Handlers: Tokens
  const handleGenerateTokens = async (voterIds?: number[], generateForAllMissing = false) => {
    setActionBanner(null);
    const res = await authFetch('/api/admin/tokens/generate', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        voterIds,
        generateForAllMissing,
        expiresInHours: tokenHours,
        sendEmail: sendTokenEmail,
      }),
    });
    const json = await res.json();
    if (!res.ok) {
      setActionBanner({ type: 'error', text: json.error });
      return;
    }
    setIssuedBatch(json.issuedTokens || []);
    setActionBanner({
      type: 'success',
      text: `${json.generatedCount} token unik berhasil diterbitkan (${json.emailedCount} terkirim via SMTP).`,
    });
    await loadTokens();
    await loadVoters();
    await loadDashboard();
  };

  const handleRevokeToken = async (tokenId: number) => {
    const res = await authFetch(`/api/admin/tokens/${tokenId}/revoke`, { method: 'POST' });
    const json = await res.json();
    if (!res.ok) {
      setActionBanner({ type: 'error', text: json.error });
      return;
    }
    setActionBanner({ type: 'success', text: json.message });
    await loadTokens();
  };

  const downloadIssuedCsv = () => {
    if (issuedBatch.length === 0) return;
    const header = 'Nama Lengkap,Email,Asal Komisariat,Token Verifikasi,Berlaku Hingga,Status Pengiriman\n';
    const lines = issuedBatch
      .map((item) =>
        [item.fullName, item.email, item.commissariat, item.token, item.expiresAt, item.deliveryStatus]
          .map((cell) => `"${String(cell).replace(/"/g, '""')}"`)
          .join(',')
      )
      .join('\n');
    const blob = new Blob([header + lines], { type: 'text/csv;charset=utf-8;' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `distribusi-token-kpu-${Date.now()}.csv`;
    a.click();
    URL.revokeObjectURL(url);
  };

  // Handlers: Candidates
  const handlePhotoUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      const res = await authFetch('/api/admin/upload-photo', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ dataUrl: reader.result }),
      });
      const json = await res.json();
      if (!res.ok) {
        setActionBanner({ type: 'error', text: json.error });
        return;
      }
      setCandidateForm((prev) => ({ ...prev, photoUrl: json.url }));
      setActionBanner({ type: 'success', text: 'Foto kandidat berhasil diunggah ke server.' });
    };
    reader.readAsDataURL(file);
    e.target.value = '';
  };

  const handleSaveCandidate = async (e: React.FormEvent) => {
    e.preventDefault();
    setActionBanner(null);
    setCandidateBusy(true);
    try {
      const missions = candidateForm.missionsText
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);

      const payload = {
        ballotNumber: Number(candidateForm.ballotNumber),
        fullName: candidateForm.fullName,
        commissariat: candidateForm.commissariat,
        photoUrl: candidateForm.photoUrl,
        shortBio: candidateForm.shortBio,
        vision: candidateForm.vision,
        missions,
        isActive: candidateForm.isActive,
      };

      const url = candidateForm.id ? `/api/admin/candidates/${candidateForm.id}` : '/api/admin/candidates';
      const method = candidateForm.id ? 'PUT' : 'POST';

      const res = await authFetch(url, {
        method,
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
      });
      const json = await res.json();
      if (!res.ok) {
        setActionBanner({ type: 'error', text: json.error || 'Gagal menyimpan data kandidat.' });
        window.scrollTo({ top: 0, behavior: 'smooth' });
        return;
      }

      setActionBanner({ type: 'success', text: json.message });
      const freshList = await loadCandidates();
      setCandidateForm({
        ballotNumber: getNextBallotNumber(freshList),
        fullName: '',
        commissariat: '',
        photoUrl: '/src/assets/images/kandidat_01_portrait_1796393228646.jpg',
        shortBio: '',
        vision: '',
        missionsText: '',
        isActive: true,
      });
      await loadDashboard();
      onGlobalRefresh();
      window.scrollTo({ top: 0, behavior: 'smooth' });
    } finally {
      setCandidateBusy(false);
    }
  };

  const handleToggleCandidateStatus = async (candidate: Candidate) => {
    setActionBanner(null);
    setCandidateBusy(true);
    try {
      const res = await authFetch(`/api/admin/candidates/${candidate.id}/status`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ isActive: !candidate.isActive }),
      });
      const json = await res.json();
      if (!res.ok) {
        setActionBanner({ type: 'error', text: json.error || 'Gagal mengubah status kandidat.' });
        window.scrollTo({ top: 0, behavior: 'smooth' });
        return;
      }
      setActionBanner({ type: 'success', text: json.message });
      await loadCandidates();
      await loadDashboard();
      onGlobalRefresh();
    } finally {
      setCandidateBusy(false);
    }
  };

  const handleDeleteCandidate = async (candidate: Candidate) => {
    setActionBanner(null);
    setCandidateBusy(true);
    try {
      const res = await authFetch(`/api/admin/candidates/${candidate.id}`, {
        method: 'DELETE',
      });
      const json = await res.json();
      if (!res.ok) {
        setActionBanner({ type: 'error', text: json.error || 'Gagal menghapus kandidat.' });
        setConfirmDeleteCandidateId(null);
        window.scrollTo({ top: 0, behavior: 'smooth' });
        return;
      }
      setConfirmDeleteCandidateId(null);
      if (candidateForm.id === candidate.id) {
        setCandidateForm({
          ballotNumber: getNextBallotNumber(candidates.filter((item) => item.id !== candidate.id)),
          fullName: '',
          commissariat: '',
          photoUrl: '/src/assets/images/kandidat_01_portrait_1796393228646.jpg',
          shortBio: '',
          vision: '',
          missionsText: '',
          isActive: true,
        });
      }
      setActionBanner({ type: 'success', text: json.message });
      const freshList = await loadCandidates();
      setCandidateForm((prev) =>
        !prev.id && !prev.fullName.trim() ? { ...prev, ballotNumber: getNextBallotNumber(freshList) } : prev
      );
      await loadDashboard();
      onGlobalRefresh();
    } finally {
      setCandidateBusy(false);
    }
  };

  // Handlers: Election Control
  const handleUpdateElectionConfig = async (updates: Partial<{ status: ElectionConfig['status']; resultsPublished: boolean; announcements: AnnouncementItem[] }>) => {
    const res = await authFetch('/api/admin/election/config', {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(updates),
    });
    const json = await res.json();
    if (!res.ok) {
      setActionBanner({ type: 'error', text: json.error });
      return;
    }
    setActionBanner({ type: 'success', text: json.message });
    await loadDashboard();
    onGlobalRefresh();
  };

  // Handlers: Official Correction
  const handleOfficialCorrection = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await authFetch('/api/admin/official-correction', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(correctionForm),
    });
    const json = await res.json();
    if (!res.ok) {
      setActionBanner({ type: 'error', text: json.error });
      return;
    }
    setActionBanner({ type: 'success', text: json.message });
    setCorrectionForm({ beritaAcaraNo: '', candidateId: candidates[0]?.id || 0, deltaVotes: 0, reason: '', twoFactorCode: '' });
    await loadAudit();
    await loadDashboard();
    onGlobalRefresh();
  };

  // Handlers: Backup Download
  const handleDownloadBackup = async (format: 'sqlite' | 'json') => {
    const res = await authFetch(`/api/admin/backup?format=${format}`);
    if (!res.ok) {
      setActionBanner({ type: 'error', text: 'Gagal mengunduh cadangan basis data.' });
      return;
    }
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `evoting-dema-amali-backup-${new Date().toISOString().slice(0, 10)}.${format === 'sqlite' ? 'db' : 'json'}`;
    a.click();
    URL.revokeObjectURL(url);
    await loadAudit();
  };

  // Handlers: Create RBAC Admin
  const handleCreateAdmin = async (e: React.FormEvent) => {
    e.preventDefault();
    const res = await authFetch('/api/admin/admins', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(newAdminForm),
    });
    const json = await res.json();
    if (!res.ok) {
      setActionBanner({ type: 'error', text: json.error });
      return;
    }
    setCreatedAdminSecrets({
      email: newAdminForm.email,
      totpSecret: json.totpSecret,
      recoveryCodes: json.recoveryCodes,
    });
    setNewAdminForm({ fullName: '', email: '', username: '', role: 'operator', password: '' });
    setActionBanner({ type: 'success', text: 'Akun admin baru berhasil dibuat.' });
    await loadAdminTeam();
  };

  // ============================================================================
  // UNAUTHENTICATED VIEW (FIRST-RUN SETUP OR LOGIN + 2FA)
  // ============================================================================

  if (!adminToken || !adminUser) {
    return (
      <div className="mx-auto max-w-xl px-6 py-16">
        {authError && (
          <div className="mb-6 flex items-start gap-3 rounded-xl border border-red-200 bg-red-50 p-4 text-sm text-red-900">
            <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-red-700" />
            <span>{authError}</span>
          </div>
        )}

        {/* Show generated TOTP & recovery codes immediately after first-run claim */}
        {setupResult && (
          <div className="mb-8 rounded-xl border border-[#A98E70] bg-white p-6 space-y-4">
            <div className="flex items-center gap-2 text-[#3A1D0F]">
              <CheckCircle2 className="h-6 w-6 text-[#A98E70]" />
              <h2 className="font-serif text-xl font-semibold text-[#3A1D0F]">
                Aktivasi Akun Super Admin Berhasil
              </h2>
            </div>
            <p className="text-sm text-[#5C412E]">
              Simpan kunci Authenticator 2FA dan kode pemulihan satu kali pakai berikut. Informasi ini hanya ditampilkan satu kali.
            </p>
            <div className="rounded-lg border border-[#C8B7A4] bg-[#F4EFEA] p-4">
              <p className="text-xs font-semibold text-[#7A5E42]">Kunci Rahasia TOTP Authenticator (Base32)</p>
              <div className="mt-1 flex items-center justify-between gap-2">
                <code className="font-mono text-sm font-semibold text-[#3A1D0F] break-all">
                  {setupResult.totpSecret}
                </code>
                <button
                  type="button"
                  onClick={() => navigator.clipboard.writeText(setupResult.totpSecret)}
                  className="inline-flex items-center gap-1 rounded border border-[#C8B7A4] bg-white px-2.5 py-1 text-xs font-medium text-[#3A1D0F] hover:bg-[#F4EFEA]"
                >
                  <Copy className="h-3.5 w-3.5" />
                  Salin
                </button>
              </div>
            </div>
            <div className="rounded-lg border border-[#C8B7A4] bg-[#F4EFEA] p-4">
              <p className="text-xs font-semibold text-[#7A5E42]">Kode Pemulihan 2FA (Gunakan bila tanpa aplikasi Authenticator)</p>
              <div className="mt-2 grid grid-cols-2 gap-2">
                {setupResult.recoveryCodes.map((code) => (
                  <code key={code} className="rounded border border-[#C8B7A4] bg-white px-2.5 py-1.5 text-center font-mono text-xs font-semibold text-[#3A1D0F]">
                    {code}
                  </code>
                ))}
              </div>
            </div>
          </div>
        )}

        {/* Case 1: First-run admin claim form */}
        {authStatus && !authStatus.initialized && !setupResult ? (
          <form onSubmit={handleSetupSubmit} className="space-y-5 rounded-xl border border-[#C8B7A4] bg-white p-8">
            <div>
              <p className="text-xs font-semibold tracking-widest text-[#7A5E42]">Aktivasi Pertama KPU</p>
              <h1 className="mt-2 font-serif text-2xl font-semibold text-[#3A1D0F]">
                Pendaftaran Akun Super Admin KPU DEMA AMALI
              </h1>
              <p className="mt-2 text-sm text-[#5C412E]">
                Belum ada akun admin terdaftar. Tetapkan kredensial Ketua / Super Admin KPU resmi untuk mengaktifkan dashboard dan kunci 2FA.
              </p>
            </div>

            <div>
              <label className="block text-sm font-semibold text-[#3A1D0F]">Nama Lengkap Pejabat KPU</label>
              <input
                type="text"
                required
                value={setupFullName}
                onChange={(e) => setSetupFullName(e.target.value)}
                className="mt-1.5 block w-full rounded-lg border border-[#C8B7A4] px-4 py-2.5 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
              />
            </div>

            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className="block text-sm font-semibold text-[#3A1D0F]">Email Resmi KPU</label>
                <input
                  type="email"
                  required
                  value={setupEmail}
                  onChange={(e) => setSetupEmail(e.target.value)}
                  className="mt-1.5 block w-full rounded-lg border border-[#C8B7A4] px-4 py-2.5 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                />
              </div>
              <div>
                <label className="block text-sm font-semibold text-[#3A1D0F]">Username</label>
                <input
                  type="text"
                  required
                  value={setupUsername}
                  onChange={(e) => setSetupUsername(e.target.value)}
                  className="mt-1.5 block w-full rounded-lg border border-[#C8B7A4] px-4 py-2.5 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                />
              </div>
            </div>

            <div>
              <label className="block text-sm font-semibold text-[#3A1D0F]">Kata Sandi (Minimal 10 Karakter)</label>
              <input
                type="password"
                required
                minLength={10}
                value={setupPassword}
                onChange={(e) => setSetupPassword(e.target.value)}
                placeholder="Masukkan kata sandi kuat"
                className="mt-1.5 block w-full rounded-lg border border-[#C8B7A4] px-4 py-2.5 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
              />
            </div>

            <button
              type="submit"
              disabled={authLoading}
              className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-lg bg-[#3A1D0F] px-5 py-2.5 text-sm font-semibold text-[#FBF9F6] hover:bg-[#522B17] disabled:opacity-60"
            >
              <ShieldCheck className="h-4 w-4 text-[#C8B7A4]" />
              {authLoading ? 'Mengaktifkan Akun...' : 'Aktifkan Akun Super Admin & Kunci 2FA'}
            </button>
          </form>
        ) : !preAuthToken ? (
          /* Case 2: Standard Login Form */
          <form onSubmit={handleLoginSubmit} className="space-y-5 rounded-xl border border-[#C8B7A4] bg-white p-8">
            <div>
              <p className="text-xs font-semibold tracking-widest text-[#7A5E42]">Akses Terbatas Panitia</p>
              <h1 className="mt-2 font-serif text-2xl font-semibold text-[#3A1D0F]">
                Masuk Dashboard Admin KPU DEMA AMALI
              </h1>
              <p className="mt-1.5 text-sm text-[#5C412E]">
                Autentikasi dilindungi kata sandi terenkripsi dan verifikasi dua faktor (2FA).
              </p>
            </div>

            <div>
              <label className="block text-sm font-semibold text-[#3A1D0F]">Email atau Username Admin</label>
              <input
                type="text"
                required
                value={loginIdentifier}
                onChange={(e) => setLoginIdentifier(e.target.value)}
                placeholder="kpudemaamali@gmail.com"
                className="mt-1.5 block w-full rounded-lg border border-[#C8B7A4] px-4 py-2.5 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
              />
            </div>

            <div>
              <label className="block text-sm font-semibold text-[#3A1D0F]">Kata Sandi</label>
              <input
                type="password"
                required
                value={loginPassword}
                onChange={(e) => setLoginPassword(e.target.value)}
                placeholder="••••••••••••"
                className="mt-1.5 block w-full rounded-lg border border-[#C8B7A4] px-4 py-2.5 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
              />
            </div>

            <button
              type="submit"
              disabled={authLoading}
              className="inline-flex min-h-[44px] w-full items-center justify-center gap-2 rounded-lg bg-[#3A1D0F] px-5 py-2.5 text-sm font-semibold text-[#FBF9F6] hover:bg-[#522B17] disabled:opacity-60"
            >
              <Lock className="h-4 w-4 text-[#C8B7A4]" />
              {authLoading ? 'Memeriksa Kredensial...' : 'Lanjut ke Verifikasi 2FA'}
            </button>
          </form>
        ) : (
          /* Case 3: 2FA Verification Step */
          <form onSubmit={handleVerify2faSubmit} className="space-y-5 rounded-xl border border-[#C8B7A4] bg-white p-8">
            <div>
              <p className="text-xs font-semibold tracking-widest text-[#7A5E42]">Verifikasi Dua Faktor (2FA)</p>
              <h1 className="mt-2 font-serif text-2xl font-semibold text-[#3A1D0F]">
                Masukkan Kode OTP atau Authenticator
              </h1>
              <p className="mt-2 text-sm text-[#5C412E]">
                Akun <span className="font-mono font-medium text-[#3A1D0F]">{twoFactorMeta?.emailMasked}</span> terverifikasi.
                {twoFactorMeta?.smtpOtpSent
                  ? ' Kode OTP 6-digit telah dikirim ke email Anda atau gunakan aplikasi Authenticator.'
                  : ' Masukkan kode 6-digit dari aplikasi Authenticator TOTP atau salah satu Kode Pemulihan (KPU-XXXX-XXXX).'}
              </p>
            </div>

            <div>
              <label className="block text-sm font-semibold text-[#3A1D0F]">Kode Verifikasi 2FA</label>
              <input
                type="text"
                required
                value={twoFactorCode}
                onChange={(e) => setTwoFactorCode(e.target.value.toUpperCase())}
                placeholder="123456 atau KPU-XXXX-XXXX"
                className="mt-1.5 block w-full rounded-lg border border-[#C8B7A4] px-4 py-2.5 font-mono text-base tracking-wider text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
              />
            </div>

            <div className="flex items-center justify-between gap-3">
              <button
                type="button"
                onClick={() => {
                  setPreAuthToken(null);
                  setTwoFactorCode('');
                }}
                className="min-h-[44px] rounded-lg border border-[#C8B7A4] px-4 py-2 text-sm font-medium text-[#3A1D0F] hover:bg-[#F4EFEA]"
              >
                Kembali
              </button>
              <button
                type="submit"
                disabled={authLoading}
                className="inline-flex min-h-[44px] flex-1 items-center justify-center gap-2 rounded-lg bg-[#3A1D0F] px-5 py-2.5 text-sm font-semibold text-[#FBF9F6] hover:bg-[#522B17] disabled:opacity-60"
              >
                <KeyRound className="h-4 w-4 text-[#C8B7A4]" />
                {authLoading ? 'Memverifikasi...' : 'Masuk Dashboard KPU'}
              </button>
            </div>
          </form>
        )}
      </div>
    );
  }

  // ============================================================================
  // AUTHENTICATED ADMIN CONSOLE (SIDEBAR + WORKSPACE)
  // ============================================================================

  const isSuperAdmin = adminUser.role === 'super_admin';
  const canEditData = adminUser.role === 'super_admin' || adminUser.role === 'operator';

  const navItems: Array<{ id: AdminTab; label: string; visible: boolean }> = [
    { id: 'monitoring', label: 'Monitoring Pemilihan', visible: true },
    { id: 'voters', label: 'Manajemen Data Pemilih', visible: true },
    { id: 'tokens', label: 'Manajemen Token Unik', visible: true },
    { id: 'candidates', label: 'Manajemen Kandidat', visible: true },
    { id: 'audit', label: 'Audit & Cadangan Data', visible: true },
    { id: 'settings', label: 'Pengaturan & Tim Admin', visible: isSuperAdmin },
  ];

  const stats = dashData?.stats;
  const config = dashData?.config;
  const tally = dashData?.tally || [];

  return (
    <div className="mx-auto max-w-7xl px-6 py-10">
      <div className="grid grid-cols-1 gap-8 lg:grid-cols-12">
        {/* Sidebar Navigation (240px–280px equivalent) */}
        <aside className="space-y-6 lg:col-span-3">
          <div className="rounded-xl border border-[#C8B7A4] bg-white p-5">
            <p className="text-xs font-medium text-[#7A5E42]">{ROLE_LABELS[adminUser.role]}</p>
            <p className="mt-1 font-serif text-lg font-semibold text-[#3A1D0F]">{adminUser.fullName}</p>
            <p className="mt-0.5 truncate font-mono text-xs text-[#5C412E]">{adminUser.email}</p>

            <nav className="mt-6 space-y-1 border-t border-[#C8B7A4]/60 pt-4">
              {navItems
                .filter((i) => i.visible)
                .map((item) => (
                  <button
                    key={item.id}
                    type="button"
                    onClick={() => {
                      setActiveTab(item.id);
                      setActionBanner(null);
                    }}
                    className={`flex min-h-[40px] w-full items-center rounded-lg px-3 py-2 text-left text-sm font-medium transition-colors ${
                      activeTab === item.id
                        ? 'bg-[#3A1D0F] text-[#FBF9F6]'
                        : 'text-[#5C412E] hover:bg-[#F4EFEA] hover:text-[#3A1D0F]'
                    }`}
                  >
                    {item.label}
                  </button>
                ))}
            </nav>

            <div className="mt-6 border-t border-[#C8B7A4]/60 pt-4">
              <button
                type="button"
                onClick={() => {
                  setAdminToken(null);
                  setAdminUser(null);
                }}
                className="inline-flex min-h-[40px] w-full items-center justify-center gap-2 rounded-lg border border-[#C8B7A4] bg-white px-4 py-2 text-xs font-semibold text-[#3A1D0F] hover:bg-[#F4EFEA]"
              >
                <LogOut className="h-3.5 w-3.5" />
                Keluar Sesi Admin
              </button>
            </div>
          </div>
        </aside>

        {/* Main Workspace */}
        <div className="space-y-6 lg:col-span-9">
          {/* Breadcrumb & Refresh Top Bar */}
          <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-[#C8B7A4] bg-white px-6 py-4">
            <div className="text-xs font-medium text-[#7A5E42]">
              <span>Dashboard KPU</span>
              <span className="mx-2">/</span>
              <span className="font-semibold text-[#3A1D0F]">
                {navItems.find((i) => i.id === activeTab)?.label}
              </span>
            </div>
            <button
              type="button"
              onClick={() => {
                loadDashboard();
                if (activeTab === 'voters') loadVoters();
                if (activeTab === 'tokens') loadTokens();
                if (activeTab === 'candidates') loadCandidates();
                if (activeTab === 'audit') loadAudit();
              }}
              className="inline-flex min-h-[36px] items-center gap-1.5 rounded-lg border border-[#C8B7A4] bg-[#F4EFEA] px-3 py-1.5 text-xs font-semibold text-[#3A1D0F] hover:bg-[#C8B7A4]/35 whitespace-nowrap shrink-0"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Muat Ulang Data
            </button>
          </div>

          {actionBanner && (
            <div
              className={`flex items-start gap-3 rounded-xl border p-4 text-sm ${
                actionBanner.type === 'success'
                  ? 'border-[#A98E70] bg-[#F4EFEA] text-[#3A1D0F]'
                  : 'border-red-200 bg-red-50 text-red-950'
              }`}
            >
              {actionBanner.type === 'success' ? (
                <CheckCircle2 className="mt-0.5 h-5 w-5 shrink-0 text-[#3A1D0F]" />
              ) : (
                <AlertCircle className="mt-0.5 h-5 w-5 shrink-0 text-red-700" />
              )}
              <span>{actionBanner.text}</span>
            </div>
          )}

          {/* TAB 1: MONITORING PEMILIHAN */}
          {activeTab === 'monitoring' && stats && config && (
            <div className="space-y-6">
              {/* KPI Grid */}
              <div className="grid grid-cols-1 divide-y divide-[#C8B7A4]/70 rounded-xl border border-[#C8B7A4] bg-white sm:grid-cols-2 sm:divide-x sm:divide-y-0 lg:grid-cols-4">
                <div className="p-5">
                  <p className="text-xs text-[#7A5E42]">Total Pemilih Terdaftar</p>
                  <p className="mt-1 font-mono text-2xl font-semibold text-[#3A1D0F] tabular-nums">
                    {stats.totalRegistered}
                  </p>
                  <p className="mt-1 text-xs text-[#5C412E]">Terverifikasi DPT: {stats.totalVerified}</p>
                </div>
                <div className="p-5">
                  <p className="text-xs text-[#7A5E42]">Sudah Menggunakan Hak Pilih</p>
                  <p className="mt-1 font-mono text-2xl font-semibold text-[#3A1D0F] tabular-nums">
                    {stats.totalVoted}
                  </p>
                  <p className="mt-1 text-xs text-[#5C412E]">Belum memilih: {stats.totalNotVoted}</p>
                </div>
                <div className="p-5">
                  <p className="text-xs text-[#7A5E42]">Partisipasi Real-Time</p>
                  <p className="mt-1 font-mono text-2xl font-semibold text-[#7A5E42] tabular-nums">
                    {stats.participationRate}%
                  </p>
                  <p className="mt-1 text-xs text-[#5C412E]">Suara sah: {stats.validBallots}</p>
                </div>
                <div className="p-5">
                  <p className="text-xs text-[#7A5E42]">Token Verifikasi</p>
                  <p className="mt-1 font-mono text-2xl font-semibold text-[#3A1D0F] tabular-nums">
                    {stats.activeTokens ?? 0} Aktif
                  </p>
                  <p className="mt-1 text-xs text-[#5C412E]">
                    Terpakai: {stats.usedTokens ?? 0} · Kedaluwarsa: {stats.expiredTokens ?? 0}
                  </p>
                </div>
              </div>

              {/* Super Admin Election Lifecycle Control */}
              {isSuperAdmin && (
                <div className="rounded-xl border border-[#C8B7A4] bg-white p-6 space-y-5">
                  <div>
                    <h2 className="font-serif text-lg font-semibold text-[#3A1D0F]">
                      Kontrol Penyelenggaraan & Pengumuman Hasil Resmi
                    </h2>
                    <p className="mt-1 text-xs text-[#5C412E]">
                      Seluruh perubahan status tercatat otomatis di Audit Log.
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-4 border-t border-[#C8B7A4]/60 pt-4">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="mr-2 text-xs font-semibold text-[#7A5E42]">Status Bilik Suara:</span>
                      {(['upcoming', 'active', 'closed'] as const).map((st) => (
                        <button
                          key={st}
                          type="button"
                          onClick={() => handleUpdateElectionConfig({ status: st })}
                          className={`min-h-[36px] rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                            config.status === st
                              ? 'bg-[#3A1D0F] text-[#FBF9F6]'
                              : 'border border-[#C8B7A4] bg-[#F4EFEA] text-[#3A1D0F] hover:bg-[#C8B7A4]/35'
                          }`}
                        >
                          {st === 'upcoming' ? 'Persiapan' : st === 'active' ? 'Berlangsung' : 'Ditutup'}
                        </button>
                      ))}
                    </div>

                    <button
                      type="button"
                      onClick={() => handleUpdateElectionConfig({ resultsPublished: !config.resultsPublished })}
                      className={`min-h-[40px] rounded-lg px-4 py-2 text-xs font-semibold transition-colors ${
                        config.resultsPublished
                          ? 'border border-[#A98E70] bg-[#F4EFEA] text-[#3A1D0F] hover:bg-[#C8B7A4]/35'
                          : 'bg-[#3A1D0F] text-[#FBF9F6] hover:bg-[#522B17]'
                      }`}
                    >
                      {config.resultsPublished
                        ? 'Tutup Pengumuman Hasil Publik'
                        : 'Buka Pengumuman Hasil Resmi ke Publik'}
                    </button>
                  </div>
                </div>
              )}

              {/* Charts Preview for KPU Monitoring */}
              <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
                <div className="rounded-xl border border-[#C8B7A4] bg-white p-6 lg:col-span-7">
                  <h3 className="font-serif text-base font-semibold text-[#3A1D0F]">
                    Grafik Perolehan Suara Masuk (Internal KPU)
                  </h3>
                  <div className="mt-4 h-64">
                    <Bar
                      data={{
                        labels: tally.map((c) => `0${c.ballotNumber}. ${c.fullName}`),
                        datasets: [
                          {
                            label: 'Suara Sah',
                            data: tally.map((c) => c.votes),
                            backgroundColor: tally.map((_, i) => CHART_COLORS[i % CHART_COLORS.length]),
                            borderRadius: 6,
                          },
                        ],
                      }}
                      options={{
                        responsive: true,
                        maintainAspectRatio: false,
                        plugins: { legend: { display: false } },
                        scales: { y: { beginAtZero: true, ticks: { precision: 0 } } },
                      }}
                    />
                  </div>
                </div>

                <div className="rounded-xl border border-[#C8B7A4] bg-white p-6 lg:col-span-5">
                  <h3 className="font-serif text-base font-semibold text-[#3A1D0F]">
                    Proporsi Perolehan Suara
                  </h3>
                  <div className="mt-4 h-64">
                    <Pie
                      data={{
                        labels: tally.map((c) => `0${c.ballotNumber}. ${c.fullName} (${c.percentage}%)`),
                        datasets: [
                          {
                            data:
                              (dashData?.totalValidVotes || 0) > 0
                                ? tally.map((c) => c.votes)
                                : tally.map(() => 1),
                            backgroundColor: tally.map((_, i) => CHART_COLORS[i % CHART_COLORS.length]),
                          },
                        ],
                      }}
                      options={{
                        responsive: true,
                        maintainAspectRatio: false,
                        plugins: { legend: { position: 'bottom', labels: { boxWidth: 10, font: { size: 11 } } } },
                      }}
                    />
                  </div>
                </div>
              </div>
            </div>
          )}

          {/* TAB 2: MANAJEMEN DATA PEMILIH */}
          {activeTab === 'voters' && (
            <div className="space-y-6">
              {canEditData && (
                <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
                  {/* Add Single Voter */}
                  <form
                    onSubmit={handleAddVoter}
                    className="space-y-4 rounded-xl border border-[#C8B7A4] bg-white p-6 lg:col-span-7"
                  >
                    <h2 className="font-serif text-base font-semibold text-[#3A1D0F]">
                      Tambah Pemilih Tetap (DPT)
                    </h2>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <input
                        type="text"
                        required
                        placeholder="Nama lengkap mahasiswa"
                        value={newVoter.fullName}
                        onChange={(e) => setNewVoter({ ...newVoter, fullName: e.target.value })}
                        className="rounded-lg border border-[#C8B7A4] px-3 py-2 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                      />
                      <input
                        type="email"
                        required
                        placeholder="Alamat email aktif"
                        value={newVoter.email}
                        onChange={(e) => setNewVoter({ ...newVoter, email: e.target.value })}
                        className="rounded-lg border border-[#C8B7A4] px-3 py-2 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                      />
                      <input
                        type="text"
                        required
                        placeholder="Asal komisariat / kampus"
                        value={newVoter.commissariat}
                        onChange={(e) => setNewVoter({ ...newVoter, commissariat: e.target.value })}
                        className="rounded-lg border border-[#C8B7A4] px-3 py-2 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                      />
                      <input
                        type="text"
                        placeholder="NIM (opsional)"
                        value={newVoter.nim}
                        onChange={(e) => setNewVoter({ ...newVoter, nim: e.target.value })}
                        className="rounded-lg border border-[#C8B7A4] px-3 py-2 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                      />
                    </div>
                    <button
                      type="submit"
                      className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-[#3A1D0F] px-4 py-2 text-xs font-semibold text-[#FBF9F6] hover:bg-[#522B17]"
                    >
                      <Plus className="h-4 w-4" />
                      Simpan Data Pemilih
                    </button>
                  </form>

                  {/* Import Excel / CSV */}
                  <div className="flex flex-col justify-between rounded-xl border border-[#C8B7A4] bg-white p-6 lg:col-span-5">
                    <div>
                      <h2 className="font-serif text-base font-semibold text-[#3A1D0F]">
                        Impor Data Pemilih (Excel / CSV)
                      </h2>
                      <p className="mt-1.5 text-xs leading-relaxed text-[#5C412E]">
                        Unggah berkas <code className="font-mono">.xlsx</code> atau <code className="font-mono">.csv</code> dengan kolom Nama Lengkap, Email, dan Asal Komisariat.
                      </p>
                    </div>
                    <div className="mt-4 flex flex-wrap gap-2">
                      <label className="inline-flex min-h-[40px] cursor-pointer items-center gap-2 rounded-lg bg-[#3A1D0F] px-4 py-2 text-xs font-semibold text-[#FBF9F6] hover:bg-[#522B17]">
                        <Upload className="h-4 w-4 text-[#C8B7A4]" />
                        Unggah Excel / CSV
                        <input
                          type="file"
                          accept=".xlsx,.xls,.csv"
                          onChange={handleImportFile}
                          className="hidden"
                        />
                      </label>
                      <button
                        type="button"
                        onClick={downloadVoterImportTemplate}
                        className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-[#A98E70] bg-white px-3 py-2 text-xs font-semibold text-[#3A1D0F] hover:bg-[#F4EFEA]"
                      >
                        <FileSpreadsheet className="h-4 w-4 text-[#7A5E42]" />
                        Unduh Template
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {/* Search & Filter Toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-[#C8B7A4] bg-white p-4">
                <div className="relative flex-1 min-w-[220px]">
                  <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#7A5E42]" />
                  <input
                    type="text"
                    value={voterSearch}
                    onChange={(e) => setVoterSearch(e.target.value)}
                    placeholder="Cari nama, email, atau asal komisariat..."
                    className="w-full rounded-lg border border-[#C8B7A4] py-2 pl-9 pr-4 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                  />
                </div>
                <div className="flex items-center gap-1 rounded-lg bg-[#F4EFEA] p-1">
                  {(['all', 'not_voted', 'voted'] as const).map((f) => (
                    <button
                      key={f}
                      type="button"
                      onClick={() => setVoterFilter(f)}
                      className={`rounded-md px-3 py-1.5 text-xs font-semibold transition-colors ${
                        voterFilter === f ? 'bg-[#3A1D0F] text-[#FBF9F6] shadow-sm' : 'text-[#5C412E] hover:text-[#3A1D0F]'
                      }`}
                    >
                      {f === 'all' ? 'Semua' : f === 'not_voted' ? 'Belum Memilih' : 'Sudah Memilih'}
                    </button>
                  ))}
                </div>
              </div>

              {/* Edit Voter Modal Inline */}
              {editingVoter && (
                <form onSubmit={handleUpdateVoter} className="space-y-4 rounded-xl border border-[#A98E70] bg-white p-6">
                  <h3 className="font-serif text-base font-semibold text-[#3A1D0F]">
                    Perbarui Data Pemilih
                  </h3>
                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                    <input
                      type="text"
                      required
                      value={editingVoter.full_name}
                      onChange={(e) => setEditingVoter({ ...editingVoter, full_name: e.target.value })}
                      className="rounded-lg border border-[#C8B7A4] px-3 py-2 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                    />
                    <input
                      type="email"
                      required
                      value={editingVoter.email}
                      onChange={(e) => setEditingVoter({ ...editingVoter, email: e.target.value })}
                      className="rounded-lg border border-[#C8B7A4] px-3 py-2 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                    />
                    <input
                      type="text"
                      required
                      value={editingVoter.commissariat}
                      onChange={(e) => setEditingVoter({ ...editingVoter, commissariat: e.target.value })}
                      className="rounded-lg border border-[#C8B7A4] px-3 py-2 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                    />
                  </div>
                  <div className="flex gap-2">
                    <button
                      type="submit"
                      className="rounded-lg bg-[#3A1D0F] px-4 py-2 text-xs font-semibold text-[#FBF9F6] hover:bg-[#522B17]"
                    >
                      Simpan Perubahan
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingVoter(null)}
                      className="rounded-lg border border-[#C8B7A4] px-4 py-2 text-xs font-semibold text-[#3A1D0F] hover:bg-[#F4EFEA]"
                    >
                      Batal
                    </button>
                  </div>
                </form>
              )}

              {/* Voter List Table */}
              <div className="overflow-hidden rounded-xl border border-[#C8B7A4] bg-white">
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead className="border-b border-[#C8B7A4] bg-[#F4EFEA] text-xs font-semibold text-[#7A5E42]">
                      <tr>
                        <th className="px-5 py-3.5">Nama & Email</th>
                        <th className="px-5 py-3.5">Asal Komisariat / PT</th>
                        <th className="px-5 py-3.5">Status Hak Pilih</th>
                        <th className="px-5 py-3.5">Token Terakhir</th>
                        {canEditData && <th className="px-5 py-3.5 text-right">Tindakan</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#C8B7A4]/60">
                      {voters.length === 0 ? (
                        <tr>
                          <td colSpan={5} className="px-5 py-8 text-center text-sm text-[#7A5E42]">
                            Tidak ada data pemilih yang cocok dengan pencarian Anda.
                          </td>
                        </tr>
                      ) : (
                        voters.map((v) => (
                          <tr key={v.id} className="hover:bg-[#FBF9F6]">
                            <td className="px-5 py-3.5">
                              <p className="font-semibold text-[#3A1D0F]">{v.full_name}</p>
                              <p className="font-mono text-xs text-[#7A5E42]">{v.email}</p>
                            </td>
                            <td className="px-5 py-3.5 text-xs text-[#5C412E]">{v.commissariat}</td>
                            <td className="px-5 py-3.5">
                              <span
                                className={`text-xs font-semibold ${
                                  v.has_voted === 1 ? 'text-[#14532D]' : 'text-[#7A5E42]'
                                }`}
                              >
                                {v.has_voted === 1 ? 'SUDAH MEMILIH' : 'BELUM MEMILIH'}
                              </span>
                            </td>
                            <td className="px-5 py-3.5 font-mono text-xs text-[#5C412E]">
                              {v.token_mask ? `${v.token_mask} (${v.token_status})` : 'Belum diterbitkan'}
                            </td>
                            {canEditData && (
                              <td className="px-5 py-3.5 text-right">
                                <div className="inline-flex items-center gap-2">
                                  {v.has_voted === 0 && (
                                    <button
                                      type="button"
                                      onClick={() => handleGenerateTokens([v.id], false)}
                                      className="rounded border border-[#A98E70] bg-[#F4EFEA] px-2.5 py-1 text-xs font-medium text-[#3A1D0F] hover:bg-[#C8B7A4]/35"
                                    >
                                      Terbitkan Token
                                    </button>
                                  )}
                                  <button
                                    type="button"
                                    onClick={() => setEditingVoter(v)}
                                    className="rounded border border-[#C8B7A4] bg-white px-2.5 py-1 text-xs font-medium text-[#3A1D0F] hover:bg-[#F4EFEA]"
                                  >
                                    Edit
                                  </button>
                                  {v.has_voted === 0 && (
                                    <button
                                      type="button"
                                      onClick={() => handleDeleteVoter(v.id)}
                                      aria-label={`Hapus ${v.full_name}`}
                                      className="rounded border border-red-200 bg-white p-1.5 text-red-700 hover:bg-red-50"
                                    >
                                      <Trash2 className="h-3.5 w-3.5" />
                                    </button>
                                  )}
                                </div>
                              </td>
                            )}
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* TAB 3: MANAJEMEN TOKEN */}
          {activeTab === 'tokens' && (
            <div className="space-y-6">
              {canEditData && (
                <div className="rounded-xl border border-[#C8B7A4] bg-white p-6 space-y-4">
                  <div>
                    <h2 className="font-serif text-lg font-semibold text-[#3A1D0F]">
                      Penerbitan & Pengiriman Token Verifikasi Unik
                    </h2>
                    <p className="mt-1 text-xs text-[#5C412E]">
                      Token dibuat secara kriptografis unik per email dan hanya disimpan dalam bentuk hash terenkripsi di basis data.
                    </p>
                  </div>

                  <div className="flex flex-wrap items-center gap-4 border-t border-[#C8B7A4]/60 pt-4">
                    <div>
                      <label className="block text-xs font-semibold text-[#7A5E42]">Masa Berlaku (Jam)</label>
                      <input
                        type="number"
                        min={1}
                        max={168}
                        value={tokenHours}
                        onChange={(e) => setTokenHours(Number(e.target.value))}
                        className="mt-1 w-28 rounded-lg border border-[#C8B7A4] px-3 py-1.5 font-mono text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                      />
                    </div>
                    <label className="flex items-center gap-2 pt-4 text-xs font-medium text-[#3A1D0F]">
                      <input
                        type="checkbox"
                        checked={sendTokenEmail}
                        onChange={(e) => setSendTokenEmail(e.target.checked)}
                        className="h-4 w-4 rounded border-[#C8B7A4] accent-[#3A1D0F]"
                      />
                      Kirim otomatis ke email pemilih (via SMTP jika aktif)
                    </label>
                    <button
                      type="button"
                      onClick={() => handleGenerateTokens(undefined, true)}
                      className="mt-4 inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-[#3A1D0F] px-4 py-2 text-xs font-semibold text-[#FBF9F6] hover:bg-[#522B17]"
                    >
                      <Mail className="h-4 w-4 text-[#C8B7A4]" />
                      Terbitkan Token untuk Semua Pemilih Tanpa Token Aktif
                    </button>
                  </div>
                </div>
              )}

              {/* One-time Distribution Batch Table */}
              {issuedBatch.length > 0 && (
                <div className="rounded-xl border border-[#A98E70] bg-white p-6 space-y-4">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div>
                      <h3 className="font-serif text-base font-semibold text-[#3A1D0F]">
                        Daftar Distribusi Token Baru ({issuedBatch.length} Pemilih)
                      </h3>
                      <p className="text-xs text-[#5C412E]">
                        Salin atau unduh CSV sekarang. Demi keamanan, token asli tidak pernah disimpan di basis data.
                      </p>
                    </div>
                    <button
                      type="button"
                      onClick={downloadIssuedCsv}
                      className="inline-flex min-h-[38px] items-center gap-2 rounded-lg bg-[#3A1D0F] px-3.5 py-1.5 text-xs font-semibold text-[#FBF9F6] hover:bg-[#522B17]"
                    >
                      <Download className="h-3.5 w-3.5 text-[#C8B7A4]" />
                      Unduh CSV Distribusi
                    </button>
                  </div>

                  <div className="overflow-x-auto rounded-lg border border-[#C8B7A4]">
                    <table className="w-full text-left text-xs">
                      <thead className="border-b border-[#C8B7A4] bg-[#F4EFEA] font-semibold text-[#7A5E42]">
                        <tr>
                          <th className="px-4 py-2.5">Pemilih</th>
                          <th className="px-4 py-2.5">Email</th>
                          <th className="px-4 py-2.5">Kode Token Unik</th>
                          <th className="px-4 py-2.5">Status Pengiriman</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-[#C8B7A4]/60">
                        {issuedBatch.map((item) => (
                          <tr key={item.tokenId}>
                            <td className="px-4 py-2.5 font-medium text-[#3A1D0F]">{item.fullName}</td>
                            <td className="px-4 py-2.5 font-mono text-[#5C412E]">{item.email}</td>
                            <td className="px-4 py-2.5 font-mono font-semibold text-[#3A1D0F]">{item.token}</td>
                            <td className="px-4 py-2.5 text-[#5C412E]">{item.deliveryNote}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                </div>
              )}

              {/* Registered Token Registry (Masked Only) */}
              <div className="overflow-hidden rounded-xl border border-[#C8B7A4] bg-white">
                <div className="border-b border-[#C8B7A4] px-6 py-4">
                  <h3 className="font-serif text-base font-semibold text-[#3A1D0F]">
                    Riwayat Status Token (Tersamar & Terenkripsi)
                  </h3>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-sm">
                    <thead className="border-b border-[#C8B7A4] bg-[#F4EFEA] text-xs font-semibold text-[#7A5E42]">
                      <tr>
                        <th className="px-5 py-3">Pemilih</th>
                        <th className="px-5 py-3">Identitas Token</th>
                        <th className="px-5 py-3">Status</th>
                        <th className="px-5 py-3">Kedaluwarsa</th>
                        {canEditData && <th className="px-5 py-3 text-right">Aksi</th>}
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#C8B7A4]/60">
                      {tokens.length === 0 ? (
                        <tr>
                          <td colSpan={5} className="px-5 py-8 text-center text-sm text-[#7A5E42]">
                            Belum ada token diterbitkan.
                          </td>
                        </tr>
                      ) : (
                        tokens.map((t) => (
                          <tr key={t.id}>
                            <td className="px-5 py-3">
                              <p className="font-medium text-[#3A1D0F]">{t.full_name}</p>
                              <p className="font-mono text-xs text-[#7A5E42]">{t.email}</p>
                            </td>
                            <td className="px-5 py-3 font-mono text-xs text-[#5C412E]">{t.token_mask}</td>
                            <td className="px-5 py-3 text-xs font-semibold">
                              <span
                                className={
                                  t.status === 'active'
                                    ? 'text-[#3A1D0F]'
                                    : t.status === 'used'
                                    ? 'text-[#14532D]'
                                    : 'text-[#7A5E42]'
                                }
                              >
                                {t.status === 'active'
                                  ? 'Aktif'
                                  : t.status === 'used'
                                  ? 'Telah Digunakan'
                                  : t.status === 'expired'
                                  ? 'Kedaluwarsa'
                                  : 'Dicabut'}
                              </span>
                            </td>
                            <td className="px-5 py-3 font-mono text-xs text-[#5C412E] tabular-nums">
                              {new Date(t.expires_at).toLocaleString('id-ID')}
                            </td>
                            {canEditData && (
                              <td className="px-5 py-3 text-right">
                                {t.status === 'active' && (
                                  <button
                                    type="button"
                                    onClick={() => handleRevokeToken(t.id)}
                                    className="rounded border border-red-200 px-2.5 py-1 text-xs font-medium text-red-700 hover:bg-red-50"
                                  >
                                    Cabut Token
                                  </button>
                                )}
                              </td>
                            )}
                          </tr>
                        ))
                      )}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* TAB 4: MANAJEMEN KANDIDAT */}
          {activeTab === 'candidates' && (
            <div className="space-y-6">
              {canEditData && (
                <form id="candidate-editor-form" onSubmit={handleSaveCandidate} className="space-y-4 rounded-xl border border-[#C8B7A4] bg-white p-6">
                  <div className="flex items-center justify-between">
                    <h2 className="font-serif text-lg font-semibold text-[#3A1D0F]">
                      {candidateForm.id ? 'Edit Profil Kandidat' : 'Tambah Kandidat Baru'}
                    </h2>
                    {candidateForm.id && (
                      <button
                        type="button"
                        onClick={() =>
                          setCandidateForm({
                            ballotNumber: getNextBallotNumber(candidates),
                            fullName: '',
                            commissariat: '',
                            photoUrl: '/src/assets/images/kandidat_01_portrait_1796393228646.jpg',
                            shortBio: '',
                            vision: '',
                            missionsText: '',
                            isActive: true,
                          })
                        }
                        className="text-xs font-semibold text-[#7A5E42] underline hover:text-[#3A1D0F]"
                      >
                        Reset Form Baru
                      </button>
                    )}
                  </div>

                  <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
                    <div>
                      <label className="block text-xs font-semibold text-[#3A1D0F]">Nomor Urut</label>
                      <input
                        type="number"
                        min={1}
                        required
                        value={candidateForm.ballotNumber}
                        onChange={(e) => setCandidateForm({ ...candidateForm, ballotNumber: Number(e.target.value) })}
                        className="mt-1 w-full rounded-lg border border-[#C8B7A4] px-3 py-2 font-mono text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-[#3A1D0F]">Nama Lengkap Calon</label>
                      <input
                        type="text"
                        required
                        placeholder="Contoh: Siti Rahmah"
                        value={candidateForm.fullName}
                        onChange={(e) => setCandidateForm({ ...candidateForm, fullName: e.target.value })}
                        className="mt-1 w-full rounded-lg border border-[#C8B7A4] px-3 py-2 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-[#3A1D0F]">Asal Komisariat / PT</label>
                      <input
                        type="text"
                        required
                        placeholder="Contoh: Komisariat UIN Bandung"
                        value={candidateForm.commissariat}
                        onChange={(e) => setCandidateForm({ ...candidateForm, commissariat: e.target.value })}
                        className="mt-1 w-full rounded-lg border border-[#C8B7A4] px-3 py-2 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                      />
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-4">
                    <img
                      src={candidateForm.photoUrl}
                      alt="Pratinjau foto calon"
                      referrerPolicy="no-referrer"
                      className="h-20 w-16 rounded-lg border border-[#C8B7A4] object-cover object-top"
                    />
                    <div className="space-y-1.5">
                      <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-[#A98E70] bg-[#F4EFEA] px-3.5 py-2 text-xs font-semibold text-[#3A1D0F] hover:bg-[#C8B7A4]/35">
                        <Upload className="h-3.5 w-3.5 text-[#7A5E42]" />
                        Unggah Foto Resmi Calon (JPG/PNG/WebP)
                        <input
                          type="file"
                          accept="image/jpeg,image/png,image/webp"
                          onChange={handlePhotoUpload}
                          className="hidden"
                        />
                      </label>
                      <p className="text-xs text-[#7A5E42]">Maksimal 2 MB. Rasio potret vertikal disarankan.</p>
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-[#3A1D0F]">Deskripsi Singkat Profil</label>
                    <textarea
                      rows={2}
                      required
                      placeholder="Pengalaman organisasi dan rekam jejak singkat calon..."
                      value={candidateForm.shortBio}
                      onChange={(e) => setCandidateForm({ ...candidateForm, shortBio: e.target.value })}
                      className="mt-1 w-full rounded-lg border border-[#C8B7A4] px-3 py-2 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-[#3A1D0F]">Visi</label>
                    <textarea
                      rows={2}
                      required
                      placeholder="Visi utama kepemimpinan DEMA AMALI Nasional..."
                      value={candidateForm.vision}
                      onChange={(e) => setCandidateForm({ ...candidateForm, vision: e.target.value })}
                      className="mt-1 w-full rounded-lg border border-[#C8B7A4] px-3 py-2 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                    />
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-[#3A1D0F]">
                      Misi (satu poin per baris, opsional)
                    </label>
                    <textarea
                      rows={3}
                      placeholder="Tulis satu poin misi per baris..."
                      value={candidateForm.missionsText}
                      onChange={(e) => setCandidateForm({ ...candidateForm, missionsText: e.target.value })}
                      className="mt-1 w-full rounded-lg border border-[#C8B7A4] px-3 py-2 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                    />
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-4">
                    <label className="flex items-center gap-2 text-xs font-semibold text-[#3A1D0F]">
                      <input
                        type="checkbox"
                        checked={candidateForm.isActive}
                        onChange={(e) => setCandidateForm({ ...candidateForm, isActive: e.target.checked })}
                        className="h-4 w-4 rounded border-[#C8B7A4] accent-[#3A1D0F]"
                      />
                      Kandidat Aktif dalam Surat Suara
                    </label>
                    <button
                      type="submit"
                      disabled={candidateBusy}
                      className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-[#3A1D0F] px-5 py-2 text-xs font-semibold text-[#FBF9F6] hover:bg-[#522B17] disabled:opacity-60"
                    >
                      <Plus className="h-4 w-4 text-[#C8B7A4]" />
                      {candidateBusy
                        ? 'Menyimpan...'
                        : candidateForm.id
                        ? 'Simpan Perubahan Kandidat'
                        : 'Tambahkan Kandidat'}
                    </button>
                  </div>
                </form>
              )}

              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                {candidates.length === 0 ? (
                  <div className="rounded-xl border border-[#C8B7A4] bg-white p-8 text-center text-sm text-[#7A5E42] md:col-span-2">
                    Belum ada kandidat terdaftar. Silakan tambahkan kandidat baru melalui formulir di atas.
                  </div>
                ) : (
                  candidates.map((c) => (
                    <div key={c.id} className="flex gap-4 rounded-xl border border-[#C8B7A4] bg-white p-5">
                      <img
                        src={c.photoUrl}
                        alt={c.fullName}
                        referrerPolicy="no-referrer"
                        className="h-28 w-20 shrink-0 rounded-lg border border-[#C8B7A4]/60 object-cover object-top"
                      />
                      <div className="flex flex-1 flex-col justify-between">
                        <div>
                          <p className="font-mono text-xs font-semibold text-[#7A5E42]">
                            Nomor Urut 0{c.ballotNumber} ·{' '}
                            <span className={c.isActive ? 'text-[#14532D]' : 'text-red-700'}>
                              {c.isActive ? 'Aktif di Surat Suara' : 'Nonaktif'}
                            </span>
                          </p>
                          <h3 className="mt-1 font-serif text-base font-semibold text-[#3A1D0F]">{c.fullName}</h3>
                          <p className="text-xs text-[#5C412E]">{c.commissariat}</p>
                        </div>
                        {canEditData && (
                          <div className="mt-3 flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              disabled={candidateBusy}
                              onClick={() => {
                                setConfirmDeleteCandidateId(null);
                                setCandidateForm({
                                  id: c.id,
                                  ballotNumber: c.ballotNumber,
                                  fullName: c.fullName,
                                  commissariat: c.commissariat,
                                  photoUrl: c.photoUrl,
                                  shortBio: c.shortBio,
                                  vision: c.vision,
                                  missionsText: c.missions.join('\n'),
                                  isActive: Boolean(c.isActive),
                                });
                                document
                                  .getElementById('candidate-editor-form')
                                  ?.scrollIntoView({ behavior: 'smooth', block: 'start' });
                              }}
                              className="rounded border border-[#A98E70] bg-[#F4EFEA] px-2.5 py-1 text-xs font-semibold text-[#3A1D0F] hover:bg-[#C8B7A4]/35 disabled:opacity-50"
                            >
                              Edit
                            </button>
                            <button
                              type="button"
                              disabled={candidateBusy}
                              onClick={() => handleToggleCandidateStatus(c)}
                              className="rounded border border-[#C8B7A4] bg-white px-2.5 py-1 text-xs font-semibold text-[#3A1D0F] hover:bg-[#F4EFEA] disabled:opacity-50"
                            >
                              {c.isActive ? 'Nonaktifkan' : 'Aktifkan'}
                            </button>
                            {confirmDeleteCandidateId === c.id ? (
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  disabled={candidateBusy}
                                  onClick={() => handleDeleteCandidate(c)}
                                  className="rounded bg-red-700 px-2.5 py-1 text-xs font-semibold text-white hover:bg-red-800 disabled:opacity-50"
                                >
                                  Yakin Hapus
                                </button>
                                <button
                                  type="button"
                                  disabled={candidateBusy}
                                  onClick={() => setConfirmDeleteCandidateId(null)}
                                  className="rounded border border-[#C8B7A4] bg-white px-2 py-1 text-xs font-medium text-[#5C412E] hover:bg-[#F4EFEA]"
                                >
                                  Batal
                                </button>
                              </div>
                            ) : (
                              <button
                                type="button"
                                disabled={candidateBusy}
                                onClick={() => setConfirmDeleteCandidateId(c.id)}
                                aria-label={`Hapus ${c.fullName}`}
                                className="inline-flex items-center gap-1 rounded border border-red-200 bg-white px-2.5 py-1 text-xs font-semibold text-red-700 hover:bg-red-50 disabled:opacity-50"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                                Hapus
                              </button>
                            )}
                          </div>
                        )}
                      </div>
                    </div>
                  ))
                )}
              </div>
            </div>
          )}

          {/* TAB 5: AUDIT, KONSISTENSI & BACKUP */}
          {activeTab === 'audit' && (
            <div className="space-y-6">
              {consistencyInfo && (
                <div className="rounded-xl border border-[#C8B7A4] bg-white p-6">
                  <h2 className="font-serif text-lg font-semibold text-[#3A1D0F]">
                    Audit Akuntabilitas & Konsistensi Basis Data
                  </h2>
                  <div className="mt-4 grid grid-cols-1 gap-4 sm:grid-cols-3">
                    <div className="rounded-lg border border-[#C8B7A4] bg-[#F4EFEA] p-4">
                      <p className="text-xs text-[#7A5E42]">Pemilih Berstatus Sudah Memilih</p>
                      <p className="mt-1 font-mono text-xl font-semibold text-[#3A1D0F] tabular-nums">
                        {consistencyInfo.votersVoted}
                      </p>
                    </div>
                    <div className="rounded-lg border border-[#C8B7A4] bg-[#F4EFEA] p-4">
                      <p className="text-xs text-[#7A5E42]">Surat Suara Masuk di Kotak Suara</p>
                      <p className="mt-1 font-mono text-xl font-semibold text-[#3A1D0F] tabular-nums">
                        {consistencyInfo.ballotsRecorded}
                      </p>
                    </div>
                    <div className="rounded-lg border border-[#C8B7A4] bg-[#F4EFEA] p-4">
                      <p className="text-xs text-[#7A5E42]">Status Rekonsiliasi</p>
                      <p className="mt-1 text-sm font-semibold text-[#14532D]">
                        {consistencyInfo.consistent ? 'KONSISTEN MUTLAK (1:1)' : 'DITEMUKAN SELISIH'}
                      </p>
                    </div>
                  </div>
                </div>
              )}

              {isSuperAdmin && (
                <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
                  {/* Database Backup */}
                  <div className="rounded-xl border border-[#C8B7A4] bg-white p-6 space-y-4 lg:col-span-5">
                    <div className="flex items-center gap-2">
                      <Database className="h-5 w-5 text-[#7A5E42]" />
                      <h3 className="font-serif text-base font-semibold text-[#3A1D0F]">
                        Cadangan Basis Data (Backup)
                      </h3>
                    </div>
                    <p className="text-xs leading-relaxed text-[#5C412E]">
                      Unduh salinan snapshot basis data SQLite penuh atau arsip JSON audit resmi untuk penyimpanan luar jaringan panitia KPU.
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => handleDownloadBackup('sqlite')}
                        className="inline-flex min-h-[40px] items-center gap-2 rounded-lg bg-[#3A1D0F] px-4 py-2 text-xs font-semibold text-[#FBF9F6] hover:bg-[#522B17]"
                      >
                        <Download className="h-4 w-4 text-[#C8B7A4]" />
                        Unduh Backup SQLite (.db)
                      </button>
                      <button
                        type="button"
                        onClick={() => handleDownloadBackup('json')}
                        className="inline-flex min-h-[40px] items-center gap-2 rounded-lg border border-[#A98E70] bg-white px-4 py-2 text-xs font-semibold text-[#3A1D0F] hover:bg-[#F4EFEA]"
                      >
                        Unduh Arsip Audit (.json)
                      </button>
                    </div>
                  </div>

                  {/* Official Pleno Correction */}
                  <form
                    onSubmit={handleOfficialCorrection}
                    className="space-y-3 rounded-xl border border-[#C8B7A4] bg-white p-6 lg:col-span-7"
                  >
                    <h3 className="font-serif text-base font-semibold text-[#3A1D0F]">
                      Mekanisme Koreksi Resmi Pleno KPU (Berita Acara)
                    </h3>
                    <p className="text-xs text-[#5C412E]">
                      Perolehan suara tidak dapat diubah diam-diam. Setiap koreksi resmi wajib disertai nomor Berita Acara dan verifikasi 2FA.
                    </p>
                    <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                      <input
                        type="text"
                        required
                        placeholder="No. Berita Acara (mis: 021/BA-KPU/XII/2026)"
                        value={correctionForm.beritaAcaraNo}
                        onChange={(e) => setCorrectionForm({ ...correctionForm, beritaAcaraNo: e.target.value })}
                        className="rounded-lg border border-[#C8B7A4] px-3 py-2 text-xs text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                      />
                      <select
                        value={correctionForm.candidateId}
                        onChange={(e) => setCorrectionForm({ ...correctionForm, candidateId: Number(e.target.value) })}
                        className="rounded-lg border border-[#C8B7A4] px-3 py-2 text-xs text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                      >
                        {candidates.map((c) => (
                          <option key={c.id} value={c.id}>
                            No. 0{c.ballotNumber} — {c.fullName}
                          </option>
                        ))}
                      </select>
                      <input
                        type="number"
                        required
                        placeholder="Selisih suara (+1 / -1)"
                        value={correctionForm.deltaVotes || ''}
                        onChange={(e) => setCorrectionForm({ ...correctionForm, deltaVotes: Number(e.target.value) })}
                        className="rounded-lg border border-[#C8B7A4] px-3 py-2 font-mono text-xs text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                      />
                      <input
                        type="text"
                        required
                        placeholder="Kode 6-digit Authenticator 2FA"
                        value={correctionForm.twoFactorCode}
                        onChange={(e) => setCorrectionForm({ ...correctionForm, twoFactorCode: e.target.value })}
                        className="rounded-lg border border-[#C8B7A4] px-3 py-2 font-mono text-xs text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                      />
                    </div>
                    <input
                      type="text"
                      required
                      placeholder="Alasan resmi keputusan pleno KPU"
                      value={correctionForm.reason}
                      onChange={(e) => setCorrectionForm({ ...correctionForm, reason: e.target.value })}
                      className="w-full rounded-lg border border-[#C8B7A4] px-3 py-2 text-xs text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                    />
                    <button
                      type="submit"
                      className="rounded-lg border border-[#A98E70] bg-[#7A5E42] px-4 py-2 text-xs font-semibold text-[#FBF9F6] hover:bg-[#5C412E]"
                    >
                      Catat Koreksi Resmi Pleno
                    </button>
                  </form>
                </div>
              )}

              {corrections.length > 0 && (
                <div className="rounded-xl border border-[#C8B7A4] bg-white p-5">
                  <h3 className="font-serif text-base font-semibold text-[#3A1D0F]">Riwayat Koreksi Resmi</h3>
                  <div className="mt-3 divide-y divide-[#C8B7A4]/60 text-xs text-[#5C412E]">
                    {corrections.map((c) => (
                      <div key={c.id} className="py-2.5">
                        <span className="font-mono font-semibold text-[#3A1D0F]">{c.berita_acara_no}</span> · Calon 0{c.ballot_number}{' '}
                        ({c.candidate_name}) · Selisih: {c.delta_votes} · {c.reason}
                      </div>
                    ))}
                  </div>
                </div>
              )}

              {/* Immutable Audit Log */}
              <div className="overflow-hidden rounded-xl border border-[#C8B7A4] bg-white">
                <div className="border-b border-[#C8B7A4] px-6 py-4">
                  <h3 className="font-serif text-base font-semibold text-[#3A1D0F]">
                    Catatan Audit Aktivitas Sistem (Immutable Audit Log)
                  </h3>
                </div>
                <div className="overflow-x-auto">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-[#C8B7A4] bg-[#F4EFEA] font-semibold text-[#7A5E42]">
                      <tr>
                        <th className="px-4 py-3">Waktu</th>
                        <th className="px-4 py-3">Aktor & Peran</th>
                        <th className="px-4 py-3">Aksi</th>
                        <th className="px-4 py-3">Rincian</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#C8B7A4]/60">
                      {auditLogs.map((log) => (
                        <tr key={log.id}>
                          <td className="whitespace-nowrap px-4 py-2.5 font-mono text-[#7A5E42] tabular-nums">
                            {new Date(log.created_at).toLocaleString('id-ID')}
                          </td>
                          <td className="px-4 py-2.5">
                            <p className="font-medium text-[#3A1D0F]">{log.actor_email}</p>
                            <p className="text-[#7A5E42]">{log.actor_role}</p>
                          </td>
                          <td className="px-4 py-2.5 font-mono font-semibold text-[#3A1D0F]">{log.action}</td>
                          <td className="px-4 py-2.5 text-[#5C412E]">{log.details}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}

          {/* TAB 6: PENGATURAN, PENGUMUMAN & TIM ADMIN */}
          {activeTab === 'settings' && isSuperAdmin && config && (
            <div className="space-y-6">
              {/* Official Announcements Publisher */}
              <div className="rounded-xl border border-[#C8B7A4] bg-white p-6 space-y-4">
                <h2 className="font-serif text-lg font-semibold text-[#3A1D0F]">
                  Terbitkan Pengumuman Resmi KPU
                </h2>
                <div className="space-y-3">
                  <input
                    type="text"
                    placeholder="Judul pengumuman resmi"
                    value={newAnnouncement.title}
                    onChange={(e) => setNewAnnouncement({ ...newAnnouncement, title: e.target.value })}
                    className="w-full rounded-lg border border-[#C8B7A4] px-3 py-2 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                  />
                  <textarea
                    rows={2}
                    placeholder="Isi pengumuman resmi untuk halaman publik..."
                    value={newAnnouncement.body}
                    onChange={(e) => setNewAnnouncement({ ...newAnnouncement, body: e.target.value })}
                    className="w-full rounded-lg border border-[#C8B7A4] px-3 py-2 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                  />
                  <button
                    type="button"
                    onClick={async () => {
                      if (!newAnnouncement.title.trim() || !newAnnouncement.body.trim()) return;
                      const nextList: AnnouncementItem[] = [
                        {
                          id: `ann-${Date.now()}`,
                          date: new Date().toLocaleDateString('id-ID', {
                            day: '2-digit',
                            month: 'long',
                            year: 'numeric',
                          }),
                          title: newAnnouncement.title.trim(),
                          body: newAnnouncement.body.trim(),
                        },
                        ...config.announcements,
                      ];
                      await handleUpdateElectionConfig({ announcements: nextList });
                      setNewAnnouncement({ title: '', body: '' });
                    }}
                    className="rounded-lg bg-[#3A1D0F] px-4 py-2 text-xs font-semibold text-[#FBF9F6] hover:bg-[#522B17]"
                  >
                    Publikasikan Pengumuman
                  </button>
                </div>
              </div>

              {/* RBAC Admin Creation */}
              <div className="rounded-xl border border-[#C8B7A4] bg-white p-6 space-y-5">
                <div className="flex items-center gap-2">
                  <Users className="h-5 w-5 text-[#7A5E42]" />
                  <h2 className="font-serif text-lg font-semibold text-[#3A1D0F]">
                    Manajemen Tim Admin & Hak Akses (RBAC)
                  </h2>
                </div>

                {createdAdminSecrets && (
                  <div className="rounded-lg border border-[#A98E70] bg-[#F4EFEA] p-4 text-xs space-y-2">
                    <p className="font-semibold text-[#3A1D0F]">
                      Kunci 2FA untuk {createdAdminSecrets.email}:
                    </p>
                    <p className="font-mono text-[#3A1D0F]">TOTP Secret: {createdAdminSecrets.totpSecret}</p>
                    <p className="font-mono text-[#5C412E]">
                      Kode Pemulihan: {createdAdminSecrets.recoveryCodes.join(' · ')}
                    </p>
                  </div>
                )}

                <form onSubmit={handleCreateAdmin} className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <input
                    type="text"
                    required
                    placeholder="Nama lengkap petugas"
                    value={newAdminForm.fullName}
                    onChange={(e) => setNewAdminForm({ ...newAdminForm, fullName: e.target.value })}
                    className="rounded-lg border border-[#C8B7A4] px-3 py-2 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                  />
                  <input
                    type="email"
                    required
                    placeholder="Email resmi"
                    value={newAdminForm.email}
                    onChange={(e) => setNewAdminForm({ ...newAdminForm, email: e.target.value })}
                    className="rounded-lg border border-[#C8B7A4] px-3 py-2 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                  />
                  <input
                    type="text"
                    required
                    placeholder="Username"
                    value={newAdminForm.username}
                    onChange={(e) => setNewAdminForm({ ...newAdminForm, username: e.target.value })}
                    className="rounded-lg border border-[#C8B7A4] px-3 py-2 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                  />
                  <select
                    value={newAdminForm.role}
                    onChange={(e) =>
                      setNewAdminForm({ ...newAdminForm, role: e.target.value as AdminUser['role'] })
                    }
                    className="rounded-lg border border-[#C8B7A4] px-3 py-2 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none"
                  >
                    <option value="operator">Operator Data Pemilih & Token</option>
                    <option value="auditor">Auditor Independen (Hanya Baca)</option>
                    <option value="super_admin">Super Admin KPU</option>
                  </select>
                  <input
                    type="password"
                    required
                    minLength={10}
                    placeholder="Kata sandi minimal 10 karakter"
                    value={newAdminForm.password}
                    onChange={(e) => setNewAdminForm({ ...newAdminForm, password: e.target.value })}
                    className="rounded-lg border border-[#C8B7A4] px-3 py-2 text-sm text-[#3A1D0F] focus:border-[#3A1D0F] focus:outline-none sm:col-span-2"
                  />
                  <button
                    type="submit"
                    className="inline-flex min-h-[40px] items-center justify-center gap-2 rounded-lg bg-[#3A1D0F] px-4 py-2 text-xs font-semibold text-[#FBF9F6] hover:bg-[#522B17] sm:col-span-2"
                  >
                    <UserCheck className="h-4 w-4 text-[#C8B7A4]" />
                    Tambah Akun Tim KPU
                  </button>
                </form>

                <div className="overflow-x-auto border-t border-[#C8B7A4] pt-4">
                  <table className="w-full text-left text-xs">
                    <thead className="border-b border-[#C8B7A4] bg-[#F4EFEA] font-semibold text-[#7A5E42]">
                      <tr>
                        <th className="px-4 py-2.5">Nama</th>
                        <th className="px-4 py-2.5">Email</th>
                        <th className="px-4 py-2.5">Peran</th>
                        <th className="px-4 py-2.5">Login Terakhir</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-[#C8B7A4]/60">
                      {adminTeam.map((a) => (
                        <tr key={a.id}>
                          <td className="px-4 py-2.5 font-semibold text-[#3A1D0F]">{a.full_name}</td>
                          <td className="px-4 py-2.5 font-mono text-[#5C412E]">{a.email}</td>
                          <td className="px-4 py-2.5 text-[#5C412E]">{ROLE_LABELS[a.role]}</td>
                          <td className="px-4 py-2.5 font-mono text-[#7A5E42]">
                            {a.last_login_at ? new Date(a.last_login_at).toLocaleString('id-ID') : 'Belum pernah'}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
