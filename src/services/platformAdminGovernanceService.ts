/**
 * Ufugaji Update — Admin Governance Corrective
 * Server-Authoritative Multi-Admin Registry & Atomic Transaction Service
 *
 * Canonical server-only Firestore collections:
 * - `/platformAdminGrants/{uid}`  (Admin grant status & level keyed by Firebase Auth UID)
 * - `/platformAdminAudits/{auditId}` (Append-only immutable Admin governance audit trail)
 *
 * Security Invariants:
 * 1. Multiple distinct Firebase Auth UIDs can hold `ACTIVE` Admin grants independently.
 * 2. Ordinary `/users/{uid}` documents and `User.role` (including `'farmer'`) are NEVER modified.
 * 3. Self-grant, self-promotion, self-demotion, and self-revocation are strictly forbidden (HTTP 403).
 * 4. Only an active `SUPER_ADMIN` (or verified primary bootstrap Admin) may grant, update, or revoke Admin access.
 * 5. At least one active `SUPER_ADMIN` must ALWAYS remain; revoking or demoting the last active
 *    `SUPER_ADMIN` fails atomically inside the Firestore transaction with HTTP 409 (`LAST_SUPER_ADMIN_PROTECTED`).
 * 6. Revoked grants take effect immediately on the next server authorization check (no stale allow-cache).
 * 7. Never stores passwords, ID tokens, session tokens, or Firebase private secrets.
 */

import crypto from 'node:crypto';
import { getAuth as getFirebaseAdminAuth } from 'firebase-admin/auth';
import {
  getOrInitDaktariFirebaseAdminApp,
  initDaktariFirebaseAdminFirestore,
  type FirebaseAdminConfigResolutionOptions
} from './daktariFirebaseAdmin';
import type {
  AdminFirestoreClientLike,
  AdminFirestoreDocSnapshotLike
} from './daktariFirestoreAdminAdapter';
import type {
  GrantAdminAccessInput,
  PlatformAdminAuditEvent,
  PlatformAdminGovernancePersistenceContract,
  PlatformAdminGrantRecord,
  PlatformAdminLevel,
  PlatformAdminMutationResult,
  RevokeAdminAccessInput,
  UpdateAdminLevelInput
} from '../types/adminGovernance';

export const PLATFORM_ADMIN_GRANTS_COLLECTION = 'platformAdminGrants';
export const PLATFORM_ADMIN_AUDITS_COLLECTION = 'platformAdminAudits';

const VALID_UID_REGEX = /^[a-zA-Z0-9_-]{3,128}$/;
const MIN_REASON_LENGTH = 5;
const MAX_REASON_LENGTH = 500;

const FORBIDDEN_SECRET_KEYS = new Set([
  'password',
  'passwordHash',
  'idToken',
  'accessToken',
  'refreshToken',
  'token',
  'secret',
  'privateKey',
  'sessionToken',
  'cookie'
]);

export class PlatformAdminGovernanceError extends Error {
  public readonly statusCode: 400 | 401 | 403 | 404 | 409 | 503;
  public readonly code: string;

  constructor(statusCode: 400 | 401 | 403 | 404 | 409 | 503, code: string, message: string) {
    super(message);
    this.name = 'PlatformAdminGovernanceError';
    this.statusCode = statusCode;
    this.code = code;
  }
}

export interface FirebaseAuthUserLookupResult {
  uid: string;
  email: string | null;
  displayName: string | null;
  disabled: boolean;
  emailVerified: boolean;
}

export type TargetFirebaseUserLookupFn = (
  uid: string
) => Promise<FirebaseAuthUserLookupResult | null>;

function generateAuditId(prefix: string): string {
  return `${prefix}_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
}

function normalizeOptionalString(value: unknown, maxLen: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return trimmed.slice(0, maxLen);
}

function assertNoForbiddenSecretFields(record: Record<string, unknown>): void {
  for (const key of Object.keys(record)) {
    if (FORBIDDEN_SECRET_KEYS.has(key)) {
      throw new PlatformAdminGovernanceError(
        400,
        'FORBIDDEN_SECRET_FIELD',
        `Sehemu nyeti hairuhusiwi kuhifadhiwa kwenye rekodi ya msimamizi (${key}).`
      );
    }
  }
}

function validateTargetUid(rawUid: unknown): string {
  if (typeof rawUid !== 'string') {
    throw new PlatformAdminGovernanceError(
      400,
      'INVALID_TARGET_UID',
      'Firebase Auth UID halali ya mtumiaji inahitajika.'
    );
  }
  const uid = rawUid.trim();
  if (!uid || !VALID_UID_REGEX.test(uid)) {
    throw new PlatformAdminGovernanceError(
      400,
      'INVALID_TARGET_UID',
      'Muundo wa Firebase Auth UID si sahihi (lazima iwe herufi/namba 3–128).'
    );
  }
  return uid;
}

function validateAdminLevel(rawLevel: unknown): PlatformAdminLevel {
  if (rawLevel === undefined || rawLevel === null || rawLevel === '') {
    return 'ADMIN';
  }
  if (rawLevel === 'ADMIN' || rawLevel === 'SUPER_ADMIN') {
    return rawLevel;
  }
  throw new PlatformAdminGovernanceError(
    400,
    'INVALID_ADMIN_LEVEL',
    'Ngazi ya msimamizi lazima iwe ADMIN au SUPER_ADMIN.'
  );
}

function validateRequiredReason(rawReason: unknown, actionLabel: string): string {
  if (typeof rawReason !== 'string') {
    throw new PlatformAdminGovernanceError(
      400,
      'REASON_REQUIRED',
      `Sababu halali inahitajika kwa ${actionLabel} (angalau herufi ${MIN_REASON_LENGTH}).`
    );
  }
  const trimmed = rawReason.trim();
  if (trimmed.length < MIN_REASON_LENGTH || trimmed.length > MAX_REASON_LENGTH) {
    throw new PlatformAdminGovernanceError(
      400,
      'INVALID_REASON_LENGTH',
      `Sababu lazima iwe kati ya herufi ${MIN_REASON_LENGTH} na ${MAX_REASON_LENGTH}.`
    );
  }
  return trimmed;
}

function sanitizeGrantRecord(raw: Record<string, any> | undefined, fallbackUid: string): PlatformAdminGrantRecord | null {
  if (!raw || typeof raw !== 'object') return null;
  const uid = typeof raw.uid === 'string' && raw.uid.trim() ? raw.uid.trim() : fallbackUid;
  const status = raw.status === 'ACTIVE' || raw.status === 'REVOKED' ? raw.status : null;
  const adminLevel = raw.adminLevel === 'SUPER_ADMIN' || raw.adminLevel === 'ADMIN' ? raw.adminLevel : null;
  if (!status || !adminLevel) return null;

  const grant: PlatformAdminGrantRecord = {
    uid,
    email: typeof raw.email === 'string' ? raw.email.trim().toLowerCase() : null,
    displayName: typeof raw.displayName === 'string' ? raw.displayName.trim() : null,
    adminLevel,
    status,
    source: raw.source === 'BOOTSTRAP_PRIMARY' ? 'BOOTSTRAP_PRIMARY' : 'DELEGATED_GRANT',
    grantedByUid: typeof raw.grantedByUid === 'string' ? raw.grantedByUid : 'system',
    grantedByEmail: typeof raw.grantedByEmail === 'string' ? raw.grantedByEmail : null,
    grantedAt: typeof raw.grantedAt === 'string' ? raw.grantedAt : new Date(0).toISOString(),
    grantReason: typeof raw.grantReason === 'string' ? raw.grantReason : null,
    revokedByUid: typeof raw.revokedByUid === 'string' ? raw.revokedByUid : null,
    revokedByEmail: typeof raw.revokedByEmail === 'string' ? raw.revokedByEmail : null,
    revokedAt: typeof raw.revokedAt === 'string' ? raw.revokedAt : null,
    revokeReason: typeof raw.revokeReason === 'string' ? raw.revokeReason : null,
    updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : new Date(0).toISOString()
  };

  return grant;
}

function buildPlatformAdminGrantPath(uid: string): string {
  return `${PLATFORM_ADMIN_GRANTS_COLLECTION}/${uid}`;
}

function buildPlatformAdminAuditPath(auditId: string): string {
  return `${PLATFORM_ADMIN_AUDITS_COLLECTION}/${auditId}`;
}

// ============================================================================
// 1. FIREBASE ADMIN FIRESTORE TRANSACTIONAL ADAPTER (PRODUCTION)
// ============================================================================

interface FirestoreTransactionWithQueryLike {
  get(refOrQuery: any): Promise<any>;
  set(ref: any, data: Record<string, any>): unknown;
}

export class FirestorePlatformAdminGovernanceAdapter
  implements PlatformAdminGovernancePersistenceContract
{
  public readonly mode = 'FIRESTORE_ADMIN' as const;
  private readonly db: AdminFirestoreClientLike | null;

  constructor(db: AdminFirestoreClientLike | null) {
    this.db = db;
  }

  public isReady(): boolean {
    return this.db !== null;
  }

  private assertDb(): AdminFirestoreClientLike {
    if (!this.db) {
      throw new PlatformAdminGovernanceError(
        503,
        'ADMIN_GOVERNANCE_PERSISTENCE_UNAVAILABLE',
        'Huduma ya kuhifadhi mamlaka ya wasimamizi (Firestore Admin) haipatikani kwa sasa.'
      );
    }
    return this.db;
  }

  public async getGrantByUid(uid: string): Promise<PlatformAdminGrantRecord | null> {
    const db = this.assertDb();
    try {
      const snap: AdminFirestoreDocSnapshotLike = await db
        .doc(buildPlatformAdminGrantPath(uid))
        .get();
      if (!snap.exists) return null;
      return sanitizeGrantRecord(snap.data(), uid);
    } catch (err) {
      if (err instanceof PlatformAdminGovernanceError) throw err;
      throw new PlatformAdminGovernanceError(
        503,
        'ADMIN_GOVERNANCE_PERSISTENCE_UNAVAILABLE',
        'Imeshindwa kusoma rekodi ya mamlaka ya msimamizi kutoka Firestore.'
      );
    }
  }

  public async listGrants(): Promise<PlatformAdminGrantRecord[]> {
    const db = this.assertDb();
    if (!db.collection) {
      throw new PlatformAdminGovernanceError(
        503,
        'ADMIN_GOVERNANCE_PERSISTENCE_UNAVAILABLE',
        'Firestore collection query haiwezekani.'
      );
    }
    try {
      const snap = await db.collection(PLATFORM_ADMIN_GRANTS_COLLECTION).get();
      const grants: PlatformAdminGrantRecord[] = [];
      for (const docSnap of snap.docs) {
        const parsed = sanitizeGrantRecord(docSnap.data(), docSnap.id);
        if (parsed) grants.push(parsed);
      }
      grants.sort((a, b) => {
        if (a.status !== b.status) return a.status === 'ACTIVE' ? -1 : 1;
        if (a.adminLevel !== b.adminLevel) return a.adminLevel === 'SUPER_ADMIN' ? -1 : 1;
        return b.updatedAt.localeCompare(a.updatedAt);
      });
      return grants;
    } catch (err) {
      if (err instanceof PlatformAdminGovernanceError) throw err;
      throw new PlatformAdminGovernanceError(
        503,
        'ADMIN_GOVERNANCE_PERSISTENCE_UNAVAILABLE',
        'Imeshindwa kusoma orodha ya wasimamizi kutoka Firestore.'
      );
    }
  }

  public async listAudits(limit = 50): Promise<PlatformAdminAuditEvent[]> {
    const db = this.assertDb();
    if (!db.collection) {
      throw new PlatformAdminGovernanceError(
        503,
        'ADMIN_GOVERNANCE_PERSISTENCE_UNAVAILABLE',
        'Firestore collection query haiwezekani.'
      );
    }
    try {
      const clampedLimit = Math.max(1, Math.min(200, Math.floor(limit)));
      const snap = await db
        .collection(PLATFORM_ADMIN_AUDITS_COLLECTION)
        .orderBy('createdAt', 'desc')
        .limit(clampedLimit)
        .get();
      return snap.docs.map((d) => d.data() as PlatformAdminAuditEvent);
    } catch (err) {
      if (err instanceof PlatformAdminGovernanceError) throw err;
      throw new PlatformAdminGovernanceError(
        503,
        'ADMIN_GOVERNANCE_PERSISTENCE_UNAVAILABLE',
        'Imeshindwa kusoma kumbukumbu za ukaguzi wa wasimamizi.'
      );
    }
  }

  private async readAllGrantsInTransaction(
    db: AdminFirestoreClientLike,
    tx: FirestoreTransactionWithQueryLike
  ): Promise<PlatformAdminGrantRecord[]> {
    if (!db.collection) return [];
    const colRef = db.collection(PLATFORM_ADMIN_GRANTS_COLLECTION);
    const snap = await tx.get(colRef);
    const list: PlatformAdminGrantRecord[] = [];
    if (snap && Array.isArray(snap.docs)) {
      for (const d of snap.docs) {
        const parsed = sanitizeGrantRecord(d.data(), d.id);
        if (parsed) list.push(parsed);
      }
    }
    return list;
  }

  public async ensureBootstrapSuperAdminAtomic(input: {
    uid: string;
    email: string;
    displayName?: string | null;
    nowIso: string;
  }): Promise<PlatformAdminGrantRecord> {
    const db = this.assertDb();
    return db.runTransaction(async (rawTx) => {
      const tx = rawTx as unknown as FirestoreTransactionWithQueryLike;
      const docRef = db.doc(buildPlatformAdminGrantPath(input.uid));
      const snap = await tx.get(docRef);
      if (snap?.exists) {
        const existing = sanitizeGrantRecord(snap.data(), input.uid);
        if (existing) {
          return existing;
        }
      }

      const grant: PlatformAdminGrantRecord = {
        uid: input.uid,
        email: input.email.trim().toLowerCase(),
        displayName: normalizeOptionalString(input.displayName, 120) || 'Msimamizi Mkuu (Primary)',
        adminLevel: 'SUPER_ADMIN',
        status: 'ACTIVE',
        source: 'BOOTSTRAP_PRIMARY',
        grantedByUid: 'SYSTEM_BOOTSTRAP',
        grantedByEmail: input.email.trim().toLowerCase(),
        grantedAt: input.nowIso,
        grantReason: 'Primary bootstrap SUPER_ADMIN established from verified project configuration.',
        revokedByUid: null,
        revokedByEmail: null,
        revokedAt: null,
        revokeReason: null,
        updatedAt: input.nowIso
      };

      const auditEvent: PlatformAdminAuditEvent = {
        auditId: generateAuditId('padm_boot'),
        action: 'BOOTSTRAP_SUPER_ADMIN_ENSURED',
        targetUid: input.uid,
        targetEmail: grant.email,
        actorUid: input.uid,
        actorEmail: grant.email,
        previousStatus: 'NONE',
        newStatus: 'ACTIVE',
        previousAdminLevel: null,
        newAdminLevel: 'SUPER_ADMIN',
        reason: 'Primary bootstrap SUPER_ADMIN recorded in /platformAdminGrants.',
        createdAt: input.nowIso
      };

      assertNoForbiddenSecretFields(grant as unknown as Record<string, unknown>);
      tx.set(docRef, grant);
      tx.set(db.doc(buildPlatformAdminAuditPath(auditEvent.auditId)), auditEvent);
      return grant;
    });
  }

  public async grantAdminAccessAtomic(input: {
    targetUid: string;
    adminLevel: PlatformAdminLevel;
    targetEmail: string | null;
    targetDisplayName: string | null;
    reason: string;
    actorUid: string;
    actorEmail: string | null;
    ensureActorBootstrapSuperAdmin?: { uid: string; email: string } | null;
    nowIso: string;
  }): Promise<PlatformAdminMutationResult> {
    const db = this.assertDb();
    return db.runTransaction(async (rawTx) => {
      const tx = rawTx as unknown as FirestoreTransactionWithQueryLike;
      const allGrants = await this.readAllGrantsInTransaction(db, tx);
      const grantMap = new Map(allGrants.map((g) => [g.uid, g]));

      // Ensure primary bootstrap SUPER_ADMIN record exists without overwriting any existing doc
      if (input.ensureActorBootstrapSuperAdmin && !grantMap.has(input.ensureActorBootstrapSuperAdmin.uid)) {
        const bootGrant: PlatformAdminGrantRecord = {
          uid: input.ensureActorBootstrapSuperAdmin.uid,
          email: input.ensureActorBootstrapSuperAdmin.email.trim().toLowerCase(),
          displayName: 'Msimamizi Mkuu (Primary)',
          adminLevel: 'SUPER_ADMIN',
          status: 'ACTIVE',
          source: 'BOOTSTRAP_PRIMARY',
          grantedByUid: 'SYSTEM_BOOTSTRAP',
          grantedByEmail: input.ensureActorBootstrapSuperAdmin.email.trim().toLowerCase(),
          grantedAt: input.nowIso,
          grantReason: 'Primary bootstrap SUPER_ADMIN established.',
          revokedByUid: null,
          revokedByEmail: null,
          revokedAt: null,
          revokeReason: null,
          updatedAt: input.nowIso
        };
        tx.set(db.doc(buildPlatformAdminGrantPath(bootGrant.uid)), bootGrant);
        grantMap.set(bootGrant.uid, bootGrant);
      }

      const existing = grantMap.get(input.targetUid) || null;
      const nextGrant: PlatformAdminGrantRecord = {
        uid: input.targetUid,
        email: input.targetEmail ? input.targetEmail.trim().toLowerCase() : existing?.email ?? null,
        displayName:
          normalizeOptionalString(input.targetDisplayName, 120) ?? existing?.displayName ?? null,
        adminLevel: input.adminLevel,
        status: 'ACTIVE',
        source: existing?.source === 'BOOTSTRAP_PRIMARY' ? 'BOOTSTRAP_PRIMARY' : 'DELEGATED_GRANT',
        grantedByUid: input.actorUid,
        grantedByEmail: input.actorEmail,
        grantedAt: input.nowIso,
        grantReason: input.reason,
        revokedByUid: null,
        revokedByEmail: null,
        revokedAt: null,
        revokeReason: null,
        updatedAt: input.nowIso
      };

      const auditEvent: PlatformAdminAuditEvent = {
        auditId: generateAuditId('padm_grant'),
        action: existing && existing.status === 'ACTIVE' ? 'ADMIN_LEVEL_UPDATED' : 'ADMIN_GRANTED',
        targetUid: input.targetUid,
        targetEmail: nextGrant.email,
        actorUid: input.actorUid,
        actorEmail: input.actorEmail,
        previousStatus: existing ? existing.status : 'NONE',
        newStatus: 'ACTIVE',
        previousAdminLevel: existing ? existing.adminLevel : null,
        newAdminLevel: nextGrant.adminLevel,
        reason: input.reason,
        createdAt: input.nowIso
      };

      assertNoForbiddenSecretFields(nextGrant as unknown as Record<string, unknown>);
      tx.set(db.doc(buildPlatformAdminGrantPath(input.targetUid)), nextGrant);
      tx.set(db.doc(buildPlatformAdminAuditPath(auditEvent.auditId)), auditEvent);

      grantMap.set(input.targetUid, nextGrant);
      const activeSuperAdminCount = Array.from(grantMap.values()).filter(
        (g) => g.status === 'ACTIVE' && g.adminLevel === 'SUPER_ADMIN'
      ).length;

      return { grant: nextGrant, auditEvent, activeSuperAdminCount };
    });
  }

  public async revokeAdminAccessAtomic(input: {
    targetUid: string;
    reason: string;
    actorUid: string;
    actorEmail: string | null;
    ensureActorBootstrapSuperAdmin?: { uid: string; email: string } | null;
    nowIso: string;
  }): Promise<PlatformAdminMutationResult> {
    const db = this.assertDb();
    return db.runTransaction(async (rawTx) => {
      const tx = rawTx as unknown as FirestoreTransactionWithQueryLike;
      const allGrants = await this.readAllGrantsInTransaction(db, tx);
      const grantMap = new Map(allGrants.map((g) => [g.uid, g]));

      if (input.ensureActorBootstrapSuperAdmin && !grantMap.has(input.ensureActorBootstrapSuperAdmin.uid)) {
        const bootGrant: PlatformAdminGrantRecord = {
          uid: input.ensureActorBootstrapSuperAdmin.uid,
          email: input.ensureActorBootstrapSuperAdmin.email.trim().toLowerCase(),
          displayName: 'Msimamizi Mkuu (Primary)',
          adminLevel: 'SUPER_ADMIN',
          status: 'ACTIVE',
          source: 'BOOTSTRAP_PRIMARY',
          grantedByUid: 'SYSTEM_BOOTSTRAP',
          grantedByEmail: input.ensureActorBootstrapSuperAdmin.email.trim().toLowerCase(),
          grantedAt: input.nowIso,
          grantReason: 'Primary bootstrap SUPER_ADMIN established.',
          revokedByUid: null,
          revokedByEmail: null,
          revokedAt: null,
          revokeReason: null,
          updatedAt: input.nowIso
        };
        tx.set(db.doc(buildPlatformAdminGrantPath(bootGrant.uid)), bootGrant);
        grantMap.set(bootGrant.uid, bootGrant);
      }

      const existing = grantMap.get(input.targetUid) || null;
      if (!existing) {
        throw new PlatformAdminGovernanceError(
          404,
          'ADMIN_GRANT_NOT_FOUND',
          'Rekodi ya mamlaka ya msimamizi haikupatikana.'
        );
      }
      if (existing.status === 'REVOKED') {
        throw new PlatformAdminGovernanceError(
          409,
          'ADMIN_ALREADY_REVOKED',
          'Mamlaka ya msimamizi huyu tayari yameondolewa.'
        );
      }

      const activeSuperAdmins = Array.from(grantMap.values()).filter(
        (g) => g.status === 'ACTIVE' && g.adminLevel === 'SUPER_ADMIN'
      );
      if (existing.adminLevel === 'SUPER_ADMIN' && activeSuperAdmins.length <= 1) {
        throw new PlatformAdminGovernanceError(
          409,
          'LAST_SUPER_ADMIN_PROTECTED',
          'Haiwezekani kuondoa SUPER_ADMIN pekee aliyebaki hai kwenye mfumo.'
        );
      }

      const nextGrant: PlatformAdminGrantRecord = {
        ...existing,
        status: 'REVOKED',
        revokedByUid: input.actorUid,
        revokedByEmail: input.actorEmail,
        revokedAt: input.nowIso,
        revokeReason: input.reason,
        updatedAt: input.nowIso
      };

      const auditEvent: PlatformAdminAuditEvent = {
        auditId: generateAuditId('padm_revoke'),
        action: 'ADMIN_REVOKED',
        targetUid: input.targetUid,
        targetEmail: existing.email,
        actorUid: input.actorUid,
        actorEmail: input.actorEmail,
        previousStatus: existing.status,
        newStatus: 'REVOKED',
        previousAdminLevel: existing.adminLevel,
        newAdminLevel: null,
        reason: input.reason,
        createdAt: input.nowIso
      };

      tx.set(db.doc(buildPlatformAdminGrantPath(input.targetUid)), nextGrant);
      tx.set(db.doc(buildPlatformAdminAuditPath(auditEvent.auditId)), auditEvent);

      grantMap.set(input.targetUid, nextGrant);
      const activeSuperAdminCount = Array.from(grantMap.values()).filter(
        (g) => g.status === 'ACTIVE' && g.adminLevel === 'SUPER_ADMIN'
      ).length;

      return { grant: nextGrant, auditEvent, activeSuperAdminCount };
    });
  }

  public async updateAdminLevelAtomic(input: {
    targetUid: string;
    newAdminLevel: PlatformAdminLevel;
    reason: string;
    actorUid: string;
    actorEmail: string | null;
    ensureActorBootstrapSuperAdmin?: { uid: string; email: string } | null;
    nowIso: string;
  }): Promise<PlatformAdminMutationResult> {
    const db = this.assertDb();
    return db.runTransaction(async (rawTx) => {
      const tx = rawTx as unknown as FirestoreTransactionWithQueryLike;
      const allGrants = await this.readAllGrantsInTransaction(db, tx);
      const grantMap = new Map(allGrants.map((g) => [g.uid, g]));

      const existing = grantMap.get(input.targetUid) || null;
      if (!existing || existing.status !== 'ACTIVE') {
        throw new PlatformAdminGovernanceError(
          404,
          'ACTIVE_ADMIN_GRANT_NOT_FOUND',
          'Msimamizi hai hakupatikana.'
        );
      }

      const activeSuperAdmins = Array.from(grantMap.values()).filter(
        (g) => g.status === 'ACTIVE' && g.adminLevel === 'SUPER_ADMIN'
      );
      if (
        existing.adminLevel === 'SUPER_ADMIN' &&
        input.newAdminLevel !== 'SUPER_ADMIN' &&
        activeSuperAdmins.length <= 1
      ) {
        throw new PlatformAdminGovernanceError(
          409,
          'LAST_SUPER_ADMIN_PROTECTED',
          'Haiwezekani kumshusha cheo SUPER_ADMIN pekee aliyebaki hai kwenye mfumo.'
        );
      }

      const nextGrant: PlatformAdminGrantRecord = {
        ...existing,
        adminLevel: input.newAdminLevel,
        updatedAt: input.nowIso
      };

      const auditEvent: PlatformAdminAuditEvent = {
        auditId: generateAuditId('padm_lvl'),
        action: 'ADMIN_LEVEL_UPDATED',
        targetUid: input.targetUid,
        targetEmail: existing.email,
        actorUid: input.actorUid,
        actorEmail: input.actorEmail,
        previousStatus: existing.status,
        newStatus: existing.status,
        previousAdminLevel: existing.adminLevel,
        newAdminLevel: input.newAdminLevel,
        reason: input.reason,
        createdAt: input.nowIso
      };

      tx.set(db.doc(buildPlatformAdminGrantPath(input.targetUid)), nextGrant);
      tx.set(db.doc(buildPlatformAdminAuditPath(auditEvent.auditId)), auditEvent);

      grantMap.set(input.targetUid, nextGrant);
      const activeSuperAdminCount = Array.from(grantMap.values()).filter(
        (g) => g.status === 'ACTIVE' && g.adminLevel === 'SUPER_ADMIN'
      ).length;

      return { grant: nextGrant, auditEvent, activeSuperAdminCount };
    });
  }
}

// ============================================================================
// 2. IN-MEMORY ATOMIC TRANSACTION ADAPTER (STRICTLY FOR ISOLATED TESTS ONLY)
// ============================================================================

export class InMemoryPlatformAdminGovernanceTestAdapter
  implements PlatformAdminGovernancePersistenceContract
{
  public readonly mode = 'IN_MEMORY_TEST' as const;
  private readonly grants = new Map<string, PlatformAdminGrantRecord>();
  private readonly audits: PlatformAdminAuditEvent[] = [];
  private ready = true;

  public setReady(ready: boolean): void {
    this.ready = ready;
  }

  public isReady(): boolean {
    return this.ready;
  }

  public reset(): void {
    this.grants.clear();
    this.audits.length = 0;
    this.ready = true;
  }

  private assertReady(): void {
    if (!this.ready) {
      throw new PlatformAdminGovernanceError(
        503,
        'ADMIN_GOVERNANCE_PERSISTENCE_UNAVAILABLE',
        'Huduma ya kuhifadhi mamlaka ya wasimamizi haipatikani.'
      );
    }
  }

  public async getGrantByUid(uid: string): Promise<PlatformAdminGrantRecord | null> {
    this.assertReady();
    const g = this.grants.get(uid);
    return g ? { ...g } : null;
  }

  public async listGrants(): Promise<PlatformAdminGrantRecord[]> {
    this.assertReady();
    return Array.from(this.grants.values())
      .map((g) => ({ ...g }))
      .sort((a, b) => {
        if (a.status !== b.status) return a.status === 'ACTIVE' ? -1 : 1;
        if (a.adminLevel !== b.adminLevel) return a.adminLevel === 'SUPER_ADMIN' ? -1 : 1;
        return b.updatedAt.localeCompare(a.updatedAt);
      });
  }

  public async listAudits(limit = 50): Promise<PlatformAdminAuditEvent[]> {
    this.assertReady();
    return [...this.audits]
      .sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      .slice(0, Math.max(1, Math.min(200, Math.floor(limit))))
      .map((e) => ({ ...e }));
  }

  public async ensureBootstrapSuperAdminAtomic(input: {
    uid: string;
    email: string;
    displayName?: string | null;
    nowIso: string;
  }): Promise<PlatformAdminGrantRecord> {
    this.assertReady();
    const existing = this.grants.get(input.uid);
    if (existing) return { ...existing };

    const grant: PlatformAdminGrantRecord = {
      uid: input.uid,
      email: input.email.trim().toLowerCase(),
      displayName: normalizeOptionalString(input.displayName, 120) || 'Msimamizi Mkuu (Primary)',
      adminLevel: 'SUPER_ADMIN',
      status: 'ACTIVE',
      source: 'BOOTSTRAP_PRIMARY',
      grantedByUid: 'SYSTEM_BOOTSTRAP',
      grantedByEmail: input.email.trim().toLowerCase(),
      grantedAt: input.nowIso,
      grantReason: 'Primary bootstrap SUPER_ADMIN established.',
      revokedByUid: null,
      revokedByEmail: null,
      revokedAt: null,
      revokeReason: null,
      updatedAt: input.nowIso
    };
    const auditEvent: PlatformAdminAuditEvent = {
      auditId: generateAuditId('padm_boot'),
      action: 'BOOTSTRAP_SUPER_ADMIN_ENSURED',
      targetUid: input.uid,
      targetEmail: grant.email,
      actorUid: input.uid,
      actorEmail: grant.email,
      previousStatus: 'NONE',
      newStatus: 'ACTIVE',
      previousAdminLevel: null,
      newAdminLevel: 'SUPER_ADMIN',
      reason: 'Primary bootstrap SUPER_ADMIN recorded in /platformAdminGrants.',
      createdAt: input.nowIso
    };
    this.grants.set(grant.uid, grant);
    this.audits.push(auditEvent);
    return { ...grant };
  }

  public async grantAdminAccessAtomic(input: {
    targetUid: string;
    adminLevel: PlatformAdminLevel;
    targetEmail: string | null;
    targetDisplayName: string | null;
    reason: string;
    actorUid: string;
    actorEmail: string | null;
    ensureActorBootstrapSuperAdmin?: { uid: string; email: string } | null;
    nowIso: string;
  }): Promise<PlatformAdminMutationResult> {
    this.assertReady();
    if (
      input.ensureActorBootstrapSuperAdmin &&
      !this.grants.has(input.ensureActorBootstrapSuperAdmin.uid)
    ) {
      await this.ensureBootstrapSuperAdminAtomic({
        uid: input.ensureActorBootstrapSuperAdmin.uid,
        email: input.ensureActorBootstrapSuperAdmin.email,
        nowIso: input.nowIso
      });
    }

    const existing = this.grants.get(input.targetUid) || null;
    const nextGrant: PlatformAdminGrantRecord = {
      uid: input.targetUid,
      email: input.targetEmail ? input.targetEmail.trim().toLowerCase() : existing?.email ?? null,
      displayName:
        normalizeOptionalString(input.targetDisplayName, 120) ?? existing?.displayName ?? null,
      adminLevel: input.adminLevel,
      status: 'ACTIVE',
      source: existing?.source === 'BOOTSTRAP_PRIMARY' ? 'BOOTSTRAP_PRIMARY' : 'DELEGATED_GRANT',
      grantedByUid: input.actorUid,
      grantedByEmail: input.actorEmail,
      grantedAt: input.nowIso,
      grantReason: input.reason,
      revokedByUid: null,
      revokedByEmail: null,
      revokedAt: null,
      revokeReason: null,
      updatedAt: input.nowIso
    };

    const auditEvent: PlatformAdminAuditEvent = {
      auditId: generateAuditId('padm_grant'),
      action: existing && existing.status === 'ACTIVE' ? 'ADMIN_LEVEL_UPDATED' : 'ADMIN_GRANTED',
      targetUid: input.targetUid,
      targetEmail: nextGrant.email,
      actorUid: input.actorUid,
      actorEmail: input.actorEmail,
      previousStatus: existing ? existing.status : 'NONE',
      newStatus: 'ACTIVE',
      previousAdminLevel: existing ? existing.adminLevel : null,
      newAdminLevel: nextGrant.adminLevel,
      reason: input.reason,
      createdAt: input.nowIso
    };

    assertNoForbiddenSecretFields(nextGrant as unknown as Record<string, unknown>);
    this.grants.set(input.targetUid, nextGrant);
    this.audits.push(auditEvent);

    const activeSuperAdminCount = Array.from(this.grants.values()).filter(
      (g) => g.status === 'ACTIVE' && g.adminLevel === 'SUPER_ADMIN'
    ).length;

    return { grant: { ...nextGrant }, auditEvent: { ...auditEvent }, activeSuperAdminCount };
  }

  public async revokeAdminAccessAtomic(input: {
    targetUid: string;
    reason: string;
    actorUid: string;
    actorEmail: string | null;
    ensureActorBootstrapSuperAdmin?: { uid: string; email: string } | null;
    nowIso: string;
  }): Promise<PlatformAdminMutationResult> {
    this.assertReady();
    if (
      input.ensureActorBootstrapSuperAdmin &&
      !this.grants.has(input.ensureActorBootstrapSuperAdmin.uid)
    ) {
      await this.ensureBootstrapSuperAdminAtomic({
        uid: input.ensureActorBootstrapSuperAdmin.uid,
        email: input.ensureActorBootstrapSuperAdmin.email,
        nowIso: input.nowIso
      });
    }

    const existing = this.grants.get(input.targetUid) || null;
    if (!existing) {
      throw new PlatformAdminGovernanceError(
        404,
        'ADMIN_GRANT_NOT_FOUND',
        'Rekodi ya mamlaka ya msimamizi haikupatikana.'
      );
    }
    if (existing.status === 'REVOKED') {
      throw new PlatformAdminGovernanceError(
        409,
        'ADMIN_ALREADY_REVOKED',
        'Mamlaka ya msimamizi huyu tayari yameondolewa.'
      );
    }

    const activeSuperAdmins = Array.from(this.grants.values()).filter(
      (g) => g.status === 'ACTIVE' && g.adminLevel === 'SUPER_ADMIN'
    );
    if (existing.adminLevel === 'SUPER_ADMIN' && activeSuperAdmins.length <= 1) {
      throw new PlatformAdminGovernanceError(
        409,
        'LAST_SUPER_ADMIN_PROTECTED',
        'Haiwezekani kuondoa SUPER_ADMIN pekee aliyebaki hai kwenye mfumo.'
      );
    }

    const nextGrant: PlatformAdminGrantRecord = {
      ...existing,
      status: 'REVOKED',
      revokedByUid: input.actorUid,
      revokedByEmail: input.actorEmail,
      revokedAt: input.nowIso,
      revokeReason: input.reason,
      updatedAt: input.nowIso
    };

    const auditEvent: PlatformAdminAuditEvent = {
      auditId: generateAuditId('padm_revoke'),
      action: 'ADMIN_REVOKED',
      targetUid: input.targetUid,
      targetEmail: existing.email,
      actorUid: input.actorUid,
      actorEmail: input.actorEmail,
      previousStatus: existing.status,
      newStatus: 'REVOKED',
      previousAdminLevel: existing.adminLevel,
      newAdminLevel: null,
      reason: input.reason,
      createdAt: input.nowIso
    };

    this.grants.set(input.targetUid, nextGrant);
    this.audits.push(auditEvent);

    const activeSuperAdminCount = Array.from(this.grants.values()).filter(
      (g) => g.status === 'ACTIVE' && g.adminLevel === 'SUPER_ADMIN'
    ).length;

    return { grant: { ...nextGrant }, auditEvent: { ...auditEvent }, activeSuperAdminCount };
  }

  public async updateAdminLevelAtomic(input: {
    targetUid: string;
    newAdminLevel: PlatformAdminLevel;
    reason: string;
    actorUid: string;
    actorEmail: string | null;
    ensureActorBootstrapSuperAdmin?: { uid: string; email: string } | null;
    nowIso: string;
  }): Promise<PlatformAdminMutationResult> {
    this.assertReady();
    const existing = this.grants.get(input.targetUid) || null;
    if (!existing || existing.status !== 'ACTIVE') {
      throw new PlatformAdminGovernanceError(
        404,
        'ACTIVE_ADMIN_GRANT_NOT_FOUND',
        'Msimamizi hai hakupatikana.'
      );
    }

    const activeSuperAdmins = Array.from(this.grants.values()).filter(
      (g) => g.status === 'ACTIVE' && g.adminLevel === 'SUPER_ADMIN'
    );
    if (
      existing.adminLevel === 'SUPER_ADMIN' &&
      input.newAdminLevel !== 'SUPER_ADMIN' &&
      activeSuperAdmins.length <= 1
    ) {
      throw new PlatformAdminGovernanceError(
        409,
        'LAST_SUPER_ADMIN_PROTECTED',
        'Haiwezekani kumshusha cheo SUPER_ADMIN pekee aliyebaki hai kwenye mfumo.'
      );
    }

    const nextGrant: PlatformAdminGrantRecord = {
      ...existing,
      adminLevel: input.newAdminLevel,
      updatedAt: input.nowIso
    };

    const auditEvent: PlatformAdminAuditEvent = {
      auditId: generateAuditId('padm_lvl'),
      action: 'ADMIN_LEVEL_UPDATED',
      targetUid: input.targetUid,
      targetEmail: existing.email,
      actorUid: input.actorUid,
      actorEmail: input.actorEmail,
      previousStatus: existing.status,
      newStatus: existing.status,
      previousAdminLevel: existing.adminLevel,
      newAdminLevel: input.newAdminLevel,
      reason: input.reason,
      createdAt: input.nowIso
    };

    this.grants.set(input.targetUid, nextGrant);
    this.audits.push(auditEvent);

    const activeSuperAdminCount = Array.from(this.grants.values()).filter(
      (g) => g.status === 'ACTIVE' && g.adminLevel === 'SUPER_ADMIN'
    ).length;

    return { grant: { ...nextGrant }, auditEvent: { ...auditEvent }, activeSuperAdminCount };
  }
}

// ============================================================================
// 3. PLATFORM ADMIN GOVERNANCE SERVICE SINGLETON
// ============================================================================

export class PlatformAdminGovernanceService {
  private adapter: PlatformAdminGovernancePersistenceContract | null = null;
  private targetUserLookupOverride: TargetFirebaseUserLookupFn | null = null;

  public setPersistenceAdapter(adapter: PlatformAdminGovernancePersistenceContract | null): void {
    this.adapter = adapter;
  }

  public getPersistenceAdapter(): PlatformAdminGovernancePersistenceContract | null {
    return this.adapter;
  }

  public isPersistenceReady(): boolean {
    return Boolean(this.adapter && this.adapter.isReady());
  }

  public setTargetUserLookupForTesting(lookup: TargetFirebaseUserLookupFn | null): void {
    this.targetUserLookupOverride = lookup;
  }

  private assertAdapterReady(): PlatformAdminGovernancePersistenceContract {
    if (!this.adapter || !this.adapter.isReady()) {
      throw new PlatformAdminGovernanceError(
        503,
        'ADMIN_GOVERNANCE_PERSISTENCE_UNAVAILABLE',
        'Huduma ya usimamizi wa mamlaka ya wasimamizi (Firestore Admin) haipatikani kwa sasa.'
      );
    }
    return this.adapter;
  }

  /**
   * Direct authoritative lookup of `/platformAdminGrants/{uid}` (never caches stale ACTIVE state).
   * Returns `null` when persistence is not configured (e.g., isolated non-grant tests), or throws
   * when persistence is explicitly marked unavailable in production.
   */
  public async getGrantByUidForAuthorization(uid: string): Promise<{
    available: boolean;
    grant: PlatformAdminGrantRecord | null;
  }> {
    if (!this.adapter || !this.adapter.isReady()) {
      return { available: false, grant: null };
    }
    const grant = await this.adapter.getGrantByUid(uid);
    return { available: true, grant };
  }

  private async lookupFirebaseAuthTargetUser(
    targetUid: string
  ): Promise<{ checked: boolean; user: FirebaseAuthUserLookupResult | null }> {
    if (this.targetUserLookupOverride) {
      const user = await this.targetUserLookupOverride(targetUid);
      return { checked: true, user };
    }

    // In production/runtime with Firebase Admin Auth initialized, verify target UID exists in Firebase Auth
    if (process.env.NODE_ENV !== 'test') {
      try {
        const { app } = getOrInitDaktariFirebaseAdminApp();
        const authAdmin = getFirebaseAdminAuth(app);
        const userRecord = await authAdmin.getUser(targetUid);
        return {
          checked: true,
          user: {
            uid: userRecord.uid,
            email: userRecord.email ?? null,
            displayName: userRecord.displayName ?? null,
            disabled: Boolean(userRecord.disabled),
            emailVerified: Boolean(userRecord.emailVerified)
          }
        };
      } catch (err: any) {
        const code = String(err?.code || '');
        if (code.includes('user-not-found')) {
          return { checked: true, user: null };
        }
        // Fail closed if Firebase Auth lookup cannot verify target user existence in production
        throw new PlatformAdminGovernanceError(
          503,
          'FIREBASE_AUTH_LOOKUP_UNAVAILABLE',
          'Imeshindwa kuhakiki akaunti ya Firebase Auth ya mtumiaji lengwa.'
        );
      }
    }

    return { checked: false, user: null };
  }

  public async listGrants(options?: {
    ensureActorBootstrapSuperAdmin?: { uid: string; email: string } | null;
  }): Promise<{ grants: PlatformAdminGrantRecord[]; activeSuperAdminCount: number }> {
    const adapter = this.assertAdapterReady();
    if (options?.ensureActorBootstrapSuperAdmin) {
      await adapter.ensureBootstrapSuperAdminAtomic({
        uid: options.ensureActorBootstrapSuperAdmin.uid,
        email: options.ensureActorBootstrapSuperAdmin.email,
        nowIso: new Date().toISOString()
      });
    }
    const grants = await adapter.listGrants();
    const activeSuperAdminCount = grants.filter(
      (g) => g.status === 'ACTIVE' && g.adminLevel === 'SUPER_ADMIN'
    ).length;
    return { grants, activeSuperAdminCount };
  }

  public async listAudits(limit = 50): Promise<PlatformAdminAuditEvent[]> {
    const adapter = this.assertAdapterReady();
    return adapter.listAudits(limit);
  }

  public async grantAdminAccess(input: GrantAdminAccessInput): Promise<PlatformAdminMutationResult> {
    if (!input.actorIsSuperAdmin) {
      throw new PlatformAdminGovernanceError(
        403,
        'SUPER_ADMIN_REQUIRED',
        'Ruhusa imekataliwa: Msimamizi Mkuu (SUPER_ADMIN) pekee ndiye anayeweza kutoa mamlaka ya msimamizi.'
      );
    }

    const targetUid = validateTargetUid(input.targetUid);
    if (targetUid === input.actorUid) {
      throw new PlatformAdminGovernanceError(
        403,
        'SELF_PRIVILEGE_MODIFICATION_FORBIDDEN',
        'Huruhusiwi kujipa au kujibadilishia mamlaka ya msimamizi mwenyewe.'
      );
    }

    const adminLevel = validateAdminLevel(input.adminLevel);
    const reason = validateRequiredReason(
      input.reason ?? 'Delegated Admin access granted by SUPER_ADMIN.',
      'kutoa mamlaka ya msimamizi'
    );

    const adapter = this.assertAdapterReady();

    // Verify target Firebase Auth user exists and is active (never creates fake Auth accounts or mutates /users)
    const authLookup = await this.lookupFirebaseAuthTargetUser(targetUid);
    if (authLookup.checked) {
      if (!authLookup.user) {
        throw new PlatformAdminGovernanceError(
          404,
          'TARGET_FIREBASE_USER_NOT_FOUND',
          'Firebase Auth UID iliyotolewa haikupatikana kwenye Firebase Authentication.'
        );
      }
      if (authLookup.user.disabled) {
        throw new PlatformAdminGovernanceError(
          409,
          'TARGET_FIREBASE_USER_DISABLED',
          'Haiwezekani kumpa mamlaka mtumiaji ambaye akaunti yake ya Firebase Auth imezimwa.'
        );
      }
      if (authLookup.user.emailVerified !== true) {
        throw new PlatformAdminGovernanceError(
          403,
          'EMAIL_VERIFICATION_REQUIRED',
          'Haiwezekani kumpa mamlaka ya msimamizi mtumiaji ambaye hajathibitisha barua pepe yake kwenye Firebase Authentication.'
        );
      }
    }

    const resolvedEmail =
      authLookup.user?.email ?? normalizeOptionalString(input.targetEmail, 254);
    const resolvedDisplayName =
      authLookup.user?.displayName ?? normalizeOptionalString(input.targetDisplayName, 120);

    return adapter.grantAdminAccessAtomic({
      targetUid,
      adminLevel,
      targetEmail: resolvedEmail,
      targetDisplayName: resolvedDisplayName,
      reason,
      actorUid: input.actorUid,
      actorEmail: input.actorEmail,
      ensureActorBootstrapSuperAdmin:
        input.actorIsBootstrapPrimary && input.actorEmail
          ? { uid: input.actorUid, email: input.actorEmail }
          : null,
      nowIso: input.nowIso ?? new Date().toISOString()
    });
  }

  public async revokeAdminAccess(input: RevokeAdminAccessInput): Promise<PlatformAdminMutationResult> {
    if (!input.actorIsSuperAdmin) {
      throw new PlatformAdminGovernanceError(
        403,
        'SUPER_ADMIN_REQUIRED',
        'Ruhusa imekataliwa: Msimamizi Mkuu (SUPER_ADMIN) pekee ndiye anayeweza kuondoa mamlaka ya msimamizi.'
      );
    }

    const targetUid = validateTargetUid(input.targetUid);
    const reason = validateRequiredReason(input.reason, 'kuondoa mamlaka ya msimamizi');

    const adapter = this.assertAdapterReady();

    // Enforce last-SUPER_ADMIN check even if someone attempts self-revocation so the error code is precise
    const existing = await adapter.getGrantByUid(targetUid);
    if (existing && existing.status === 'ACTIVE' && existing.adminLevel === 'SUPER_ADMIN') {
      const allGrants = await adapter.listGrants();
      const activeSuperAdmins = allGrants.filter(
        (g) => g.status === 'ACTIVE' && g.adminLevel === 'SUPER_ADMIN'
      );
      if (activeSuperAdmins.length <= 1) {
        throw new PlatformAdminGovernanceError(
          409,
          'LAST_SUPER_ADMIN_PROTECTED',
          'Haiwezekani kuondoa SUPER_ADMIN pekee aliyebaki hai kwenye mfumo.'
        );
      }
    }

    if (targetUid === input.actorUid) {
      throw new PlatformAdminGovernanceError(
        403,
        'SELF_PRIVILEGE_MODIFICATION_FORBIDDEN',
        'Huruhusiwi kujiondolea mamlaka yako mwenyewe.'
      );
    }

    return adapter.revokeAdminAccessAtomic({
      targetUid,
      reason,
      actorUid: input.actorUid,
      actorEmail: input.actorEmail,
      ensureActorBootstrapSuperAdmin:
        input.actorIsBootstrapPrimary && input.actorEmail
          ? { uid: input.actorUid, email: input.actorEmail }
          : null,
      nowIso: input.nowIso ?? new Date().toISOString()
    });
  }

  public async updateAdminLevel(input: UpdateAdminLevelInput): Promise<PlatformAdminMutationResult> {
    if (!input.actorIsSuperAdmin) {
      throw new PlatformAdminGovernanceError(
        403,
        'SUPER_ADMIN_REQUIRED',
        'Ruhusa imekataliwa: Msimamizi Mkuu (SUPER_ADMIN) pekee ndiye anayeweza kubadili ngazi ya msimamizi.'
      );
    }

    const targetUid = validateTargetUid(input.targetUid);
    const newAdminLevel = validateAdminLevel(input.newAdminLevel);
    const reason = validateRequiredReason(input.reason, 'kubadili ngazi ya msimamizi');

    const adapter = this.assertAdapterReady();

    // Enforce last-SUPER_ADMIN protection first
    const existing = await adapter.getGrantByUid(targetUid);
    if (
      existing &&
      existing.status === 'ACTIVE' &&
      existing.adminLevel === 'SUPER_ADMIN' &&
      newAdminLevel !== 'SUPER_ADMIN'
    ) {
      const allGrants = await adapter.listGrants();
      const activeSuperAdmins = allGrants.filter(
        (g) => g.status === 'ACTIVE' && g.adminLevel === 'SUPER_ADMIN'
      );
      if (activeSuperAdmins.length <= 1) {
        throw new PlatformAdminGovernanceError(
          409,
          'LAST_SUPER_ADMIN_PROTECTED',
          'Haiwezekani kumshusha cheo SUPER_ADMIN pekee aliyebaki hai kwenye mfumo.'
        );
      }
    }

    if (targetUid === input.actorUid) {
      throw new PlatformAdminGovernanceError(
        403,
        'SELF_PRIVILEGE_MODIFICATION_FORBIDDEN',
        'Huruhusiwi kujibadilishia ngazi ya mamlaka yako mwenyewe.'
      );
    }

    return adapter.updateAdminLevelAtomic({
      targetUid,
      newAdminLevel,
      reason,
      actorUid: input.actorUid,
      actorEmail: input.actorEmail,
      ensureActorBootstrapSuperAdmin:
        input.actorIsBootstrapPrimary && input.actorEmail
          ? { uid: input.actorUid, email: input.actorEmail }
          : null,
      nowIso: input.nowIso ?? new Date().toISOString()
    });
  }
}

export function createPlatformAdminGovernanceAdapterFromEnv(
  options?: FirebaseAdminConfigResolutionOptions
):
  | {
      available: true;
      adapter: FirestorePlatformAdminGovernanceAdapter;
      mode: string;
      projectId: string;
    }
  | {
      available: false;
      adapter: null;
      reasonCode: string;
      message: string;
    } {
  const initResult = initDaktariFirebaseAdminFirestore(options);
  if (initResult.available === true && initResult.firestore) {
    return {
      available: true,
      adapter: new FirestorePlatformAdminGovernanceAdapter(
        initResult.firestore as unknown as AdminFirestoreClientLike
      ),
      mode: initResult.mode,
      projectId: initResult.projectId
    };
  }

  const reasonCode =
    'reasonCode' in initResult ? initResult.reasonCode : 'FIREBASE_ADMIN_UNAVAILABLE';
  const message =
    'message' in initResult
      ? initResult.message
      : 'Firebase Admin Firestore haipatikani.';

  return {
    available: false,
    adapter: null,
    reasonCode,
    message
  };
}

export const platformAdminGovernanceService = new PlatformAdminGovernanceService();
