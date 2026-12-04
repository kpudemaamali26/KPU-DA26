export type ElectionStatus = 'upcoming' | 'active' | 'closed';

export interface ScheduleStage {
  stage: string;
  title: string;
  period: string;
  description: string;
  status: 'completed' | 'active' | 'upcoming';
}

export interface AnnouncementItem {
  id: string;
  date: string;
  title: string;
  body: string;
}

export interface ElectionConfig {
  orgName: string;
  organizerName: string;
  title: string;
  subtitle: string;
  status: ElectionStatus;
  resultsPublished: boolean;
  votingStart: string;
  votingEnd: string;
  schedule: ScheduleStage[];
  announcements: AnnouncementItem[];
  rules: string[];
  updatedAt: string;
}

export interface Candidate {
  id: number;
  ballotNumber: number;
  fullName: string;
  commissariat: string;
  photoUrl: string;
  shortBio: string;
  vision: string;
  missions: string[];
  isActive?: boolean;
}

export interface ElectionStats {
  totalRegistered: number;
  totalVerified: number;
  totalVoted: number;
  totalNotVoted: number;
  participationRate: number;
  rawTotalBallots?: number;
  validBallots: number;
  invalidBallots: number;
  consistencyOk: boolean;
  activeTokens?: number;
  usedTokens?: number;
  expiredTokens?: number;
  revokedTokens?: number;
}

export interface CandidateTally {
  id: number;
  ballotNumber: number;
  fullName: string;
  commissariat: string;
  photoUrl: string;
  isActive: boolean;
  votes: number;
  percentage: number;
}

export interface OfficialCorrection {
  id?: number;
  berita_acara_no: string;
  candidate_id?: number;
  candidate_name: string;
  ballot_number: number;
  delta_votes: number;
  reason: string;
  authorized_by?: string;
  created_at: string;
}

export interface PublicResultsResponse {
  published: boolean;
  status: ElectionStatus;
  stats: ElectionStats;
  message?: string;
  totalValidVotes?: number;
  tally?: CandidateTally[];
  ranked?: CandidateTally[];
  leader?: CandidateTally | null;
  corrections?: OfficialCorrection[];
}

export interface VoterRecord {
  id: number;
  full_name: string;
  email: string;
  commissariat: string;
  nim: string;
  is_verified_dpt: number;
  has_voted: number;
  verified_at: string | null;
  voted_at: string | null;
  created_at: string;
  token_id: number | null;
  token_mask: string | null;
  token_status: 'active' | 'used' | 'expired' | 'revoked' | null;
  token_expires_at: string | null;
  token_sent_at: string | null;
  token_delivery_status: string | null;
}

export interface TokenRecord {
  id: number;
  voter_id: number;
  token_mask: string;
  status: 'active' | 'used' | 'expired' | 'revoked';
  expires_at: string;
  sent_at: string | null;
  delivery_status: string;
  delivery_note: string;
  used_at: string | null;
  created_at: string;
  full_name: string;
  email: string;
  commissariat: string;
  has_voted: number;
}

export interface IssuedTokenBatchItem {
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
}

export interface AuditLogEntry {
  id: number;
  actor_email: string;
  actor_role: string;
  action: string;
  target_type: string;
  target_id: string;
  details: string;
  ip_address: string;
  created_at: string;
}

export interface AdminUser {
  id: number;
  email: string;
  username: string;
  fullName: string;
  role: 'super_admin' | 'operator' | 'auditor';
}
