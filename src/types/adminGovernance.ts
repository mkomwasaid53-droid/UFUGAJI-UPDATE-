/**
 * Ufugaji Update — Admin Governance Corrective
 * Canonical Multi-Admin Authorization & Audit Contracts
 *
 * Security Invariants:
 * - Multiple distinct Firebase Auth UIDs can hold active Admin grants in `/platformAdminGrants/{uid}`.
 * - Ordinary `User.role` in `/users/{uid}` (including `'farmer'`) is NEVER mutated when granting
 *   or revoking platform Admin access.
 * - Passwords, Firebase ID tokens, session tokens, and private keys are NEVER stored in grant
 *   or audit documents.
 * - At least one active `SUPER_ADMIN` must always remain; revoking or demoting the last active
 *   `SUPER_ADMIN` is atomically rejected.
 */

export type PlatformAdminLevel = 'ADMIN' | 'SUPER_ADMIN';

export type PlatformAdminGrantStatus = 'ACTIVE' | 'REVOKED';

export type PlatformAdminGrantSource = 'BOOTSTRAP_PRIMARY' | 'DELEGATED_GRANT';

export type PlatformAdminAuthSource =
  | 'PLATFORM_ADMIN_GRANT'
  | 'BOOTSTRAP_PRIMARY'
  | 'VERIFIED_CUSTOM_CLAIM'
  | 'TRUSTED_TEST_OVERRIDE';

export type PlatformAdminAuditAction =
  | 'ADMIN_GRANTED'
  | 'ADMIN_REVOKED'
  | 'ADMIN_LEVEL_UPDATED'
  | 'BOOTSTRAP_SUPER_ADMIN_ENSURED';

export interface PlatformAdminGrantRecord {
  uid: string;
  email: string | null;
  displayName: string | null;
  adminLevel: PlatformAdminLevel;
  status: PlatformAdminGrantStatus;
  source: PlatformAdminGrantSource;
  grantedByUid: string;
  grantedByEmail: string | null;
  grantedAt: string;
  grantReason: string | null;
  revokedByUid: string | null;
  revokedByEmail: string | null;
  revokedAt: string | null;
  revokeReason: string | null;
  updatedAt: string;
}

export interface PlatformAdminAuditEvent {
  auditId: string;
  action: PlatformAdminAuditAction;
  targetUid: string;
  targetEmail: string | null;
  actorUid: string;
  actorEmail: string | null;
  previousStatus: PlatformAdminGrantStatus | 'NONE';
  newStatus: PlatformAdminGrantStatus;
  previousAdminLevel: PlatformAdminLevel | null;
  newAdminLevel: PlatformAdminLevel | null;
  reason: string;
  createdAt: string;
}

export interface PlatformAdminMeResponse {
  ok: true;
  authenticated: true;
  uid: string;
  email: string | null;
  emailVerified: boolean;
  isAdmin: boolean;
  isSuperAdmin: boolean;
  adminLevel: PlatformAdminLevel | null;
  authSource: PlatformAdminAuthSource | null;
}

export interface GrantAdminAccessInput {
  targetUid: string;
  adminLevel?: PlatformAdminLevel;
  targetEmail?: string | null;
  targetDisplayName?: string | null;
  reason?: string | null;
  actorUid: string;
  actorEmail: string | null;
  actorIsSuperAdmin: boolean;
  actorIsBootstrapPrimary?: boolean;
  nowIso?: string;
}

export interface RevokeAdminAccessInput {
  targetUid: string;
  reason: string;
  actorUid: string;
  actorEmail: string | null;
  actorIsSuperAdmin: boolean;
  actorIsBootstrapPrimary?: boolean;
  nowIso?: string;
}

export interface UpdateAdminLevelInput {
  targetUid: string;
  newAdminLevel: PlatformAdminLevel;
  reason: string;
  actorUid: string;
  actorEmail: string | null;
  actorIsSuperAdmin: boolean;
  actorIsBootstrapPrimary?: boolean;
  nowIso?: string;
}

export interface PlatformAdminMutationResult {
  grant: PlatformAdminGrantRecord;
  auditEvent: PlatformAdminAuditEvent;
  activeSuperAdminCount: number;
}

export interface PlatformAdminGovernancePersistenceContract {
  readonly mode: 'FIRESTORE_ADMIN' | 'IN_MEMORY_TEST';
  isReady(): boolean;
  getGrantByUid(uid: string): Promise<PlatformAdminGrantRecord | null>;
  listGrants(): Promise<PlatformAdminGrantRecord[]>;
  listAudits(limit?: number): Promise<PlatformAdminAuditEvent[]>;
  ensureBootstrapSuperAdminAtomic(input: {
    uid: string;
    email: string;
    displayName?: string | null;
    nowIso: string;
  }): Promise<PlatformAdminGrantRecord>;
  grantAdminAccessAtomic(input: {
    targetUid: string;
    adminLevel: PlatformAdminLevel;
    targetEmail: string | null;
    targetDisplayName: string | null;
    reason: string;
    actorUid: string;
    actorEmail: string | null;
    ensureActorBootstrapSuperAdmin?: { uid: string; email: string } | null;
    nowIso: string;
  }): Promise<PlatformAdminMutationResult>;
  revokeAdminAccessAtomic(input: {
    targetUid: string;
    reason: string;
    actorUid: string;
    actorEmail: string | null;
    ensureActorBootstrapSuperAdmin?: { uid: string; email: string } | null;
    nowIso: string;
  }): Promise<PlatformAdminMutationResult>;
  updateAdminLevelAtomic(input: {
    targetUid: string;
    newAdminLevel: PlatformAdminLevel;
    reason: string;
    actorUid: string;
    actorEmail: string | null;
    ensureActorBootstrapSuperAdmin?: { uid: string; email: string } | null;
    nowIso: string;
  }): Promise<PlatformAdminMutationResult>;
}
