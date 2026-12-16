/**
 * Ufugaji Update — Daktari Mtaani Kwako V2.1
 * Phase 1B: Backend & Security Foundation Service
 *
 * Implements:
 * 1. Server-side Admin Authorization (`verifyDaktariAdminRequest`) — verifies Bearer tokens,
 *    resolves authenticated actor UID from verified token, checks trusted server-side admin
 *    roles/claims, rejects missing/invalid tokens with HTTP 401, rejects non-admin roles
 *    ('farmer', 'pro', 'vet', 'seller') with HTTP 403, ignores spoofed headers/body fields,
 *    and fails closed when authorization data is unavailable.
 * 2. Rate Limiting & Redacted Security Logging (`checkDaktariAdminRateLimit`, `logDaktariSecurityEvent`).
 * 3. Server-Authoritative Professional Registry CRUD & Explicit Verification State Machine
 *    backed by atomic persistence + append-only `/professionalRegistryAudits` events.
 * 4. Strict separation of `/professionals/{professionalId}`, `/professionalCredentials/{professionalId}`,
 *    and `/professionalRegistryAudits/{auditEventId}`.
 */

import crypto from 'crypto';
import {
  getAuth as getFirebaseAdminAuth,
  type Auth as FirebaseAdminAuth,
  type DecodedIdToken
} from 'firebase-admin/auth';
import {
  getOrInitDaktariFirebaseAdminApp,
  initDaktariFirebaseAdminFirestore,
  resolveConfiguredFirebaseProjectId
} from './daktariFirebaseAdmin';
import { platformAdminGovernanceService } from './platformAdminGovernanceService';
import type {
  PlatformAdminAuthSource,
  PlatformAdminLevel
} from '../types/adminGovernance';
import {
  CANONICAL_DEMO_CLASSIFICATION_FIELD,
  CREDENTIAL_EVIDENCE_TYPES,
  DEFAULT_VERIFICATION_AUTHORITY_CONFIGS,
  evaluateProfessionalPublicEligibility,
  generateProfessionalRegistryId,
  getProfessionalCategoryDefinition,
  getProfessionalCategoryLabelEn,
  getProfessionalCategoryLabelSw,
  isAuthorityCompatibleWithCategory,
  isDemoProfessionalRecord,
  isForbiddenAuditFieldKey,
  isStandardProfessionalCategory,
  isValidCredentialEvidenceType,
  isVerificationExpiryRequiredByPolicy,
  mapLegacyRecordToRegistryRecord,
  normalizeAuthorityRegistrationKey,
  parseFirestoreTimestampToMs,
  REGISTRY_REGISTRATION_STATUSES,
  REGISTRY_VERIFICATION_STATUSES,
  sanitizeAuditValueMap,
  SUPPORTED_DEMO_LEGACY_ALIASES,
  toCompatibleProfessionalProfile,
  validateRegistryAuditEvent
} from './daktariRegistryFoundation';
import type {
  DaktariRegistryReadinessState,
  DaktariRegistryReadinessStatus,
  DurableDaktariRegistryPersistenceContract,
  FirestoreTimestampValue,
  LegacyRecordClassification,
  ProfessionalCredentialEvidenceEntry,
  ProfessionalCredentialEvidenceType,
  ProfessionalEligibilityPolicy,
  ProfessionalProfile,
  ProfessionalRegistryAuditEvent,
  ProfessionalRegistryAuditEventType,
  ProfessionalRegistryRecord,
  ProfessionalUniqueRegistryKey,
  PublicDirectoryProfessionalDocument,
  PublicProjectionRebuildSummary,
  RegistryRegistrationStatus,
  RegistryUniqueKeyTransition,
  RegistryVerificationStatus,
  SafeAuditValue,
  SafePublicDirectoryProfessional,
  StandardProfessionalCategory,
  VerificationAuthorityConfig,
  VerificationEvidenceStatus
} from '../types/daktari';

import {
  DAKTARI_PROFESSIONALS_COLLECTION,
  DAKTARI_PRIVATE_CREDENTIALS_COLLECTION,
  DAKTARI_REGISTRY_AUDITS_COLLECTION,
  DAKTARI_VERIFICATION_AUTHORITIES_COLLECTION,
  DAKTARI_UNIQUE_REGISTRY_KEYS_COLLECTION,
  DAKTARI_PUBLIC_DIRECTORY_COLLECTION,
  DAKTARI_PUBLIC_DIRECTORY_COLLECTION_PATH,
  DAKTARI_ACCOUNT_LINKS_COLLECTION,
  DAKTARI_LINK_TOKENS_COLLECTION,
  DAKTARI_ACCOUNT_LINK_RATE_LIMITS_COLLECTION,
  DAKTARI_ACCOUNT_LINK_RATE_LIMITS_COLLECTION_PATH,
  DAKTARI_REGISTRY_COLLECTIONS,
  DAKTARI_REGISTRY_COLLECTION_PATHS,
  buildAccountLinkRateLimitDocumentPath,
  buildProfessionalAccountLinkDocumentPath,
  buildProfessionalLinkTokenDocumentPath,
  buildProfessionalUniqueRegistryKeyRecord,
  buildPublicDirectoryProfessionalDocumentPath,
  generateProfessionalUniqueRegistryKey
} from './daktariRegistryPersistenceFoundation';
import {
  buildAuthoritativePublicDirectoryProjection,
  buildProjectionSyncInput,
  projectToPublicDirectoryApiResponse
} from './daktariPublicProjectionService';

export {
  CANONICAL_DEMO_CLASSIFICATION_FIELD,
  CREDENTIAL_EVIDENCE_TYPES,
  SUPPORTED_DEMO_LEGACY_ALIASES,
  DAKTARI_PROFESSIONALS_COLLECTION,
  DAKTARI_PRIVATE_CREDENTIALS_COLLECTION,
  DAKTARI_REGISTRY_AUDITS_COLLECTION,
  DAKTARI_VERIFICATION_AUTHORITIES_COLLECTION,
  DAKTARI_UNIQUE_REGISTRY_KEYS_COLLECTION,
  DAKTARI_PUBLIC_DIRECTORY_COLLECTION,
  DAKTARI_PUBLIC_DIRECTORY_COLLECTION_PATH,
  DAKTARI_ACCOUNT_LINKS_COLLECTION,
  DAKTARI_LINK_TOKENS_COLLECTION,
  DAKTARI_ACCOUNT_LINK_RATE_LIMITS_COLLECTION,
  DAKTARI_ACCOUNT_LINK_RATE_LIMITS_COLLECTION_PATH,
  DAKTARI_REGISTRY_COLLECTIONS,
  DAKTARI_REGISTRY_COLLECTION_PATHS,
  buildAccountLinkRateLimitDocumentPath,
  buildProfessionalAccountLinkDocumentPath,
  buildProfessionalLinkTokenDocumentPath,
  buildPublicDirectoryProfessionalDocumentPath
};

// ============================================================================
// 1. COLLECTION NAMES & CONSTANTS (CENTRALIZED IN daktariRegistryPersistenceFoundation.ts)
// ============================================================================

/**
 * Single authoritative bootstrap administrator email configured across the project
 * (`firestore.rules`, `AuthContext.tsx`, `adPlacementRegistry.ts`, and `server.ts`).
 *
 * If any secondary/environment bootstrap configuration conflicts with this value,
 * email-based bootstrap authorization is automatically disabled (fail-closed) and
 * verified custom admin claims or server-side admin roles are required.
 */
export const AUTHORITATIVE_BOOTSTRAP_ADMIN_EMAIL = 'mkomwasaid53@gmail.com';
const PLATFORM_BOOTSTRAP_ADMIN_EMAIL = AUTHORITATIVE_BOOTSTRAP_ADMIN_EMAIL;

const VALID_ID_REGEX = /^[a-zA-Z0-9_-]{3,128}$/;

/**
 * Strictly allowlisted profile fields that an admin may modify via
 * `PATCH /api/admin/daktari/professionals/:professionalId`.
 * Governance and immutable identity fields are strictly excluded.
 */
export const ALLOWED_PROFESSIONAL_PATCH_FIELDS: readonly string[] = [
  'fullName',
  'professionalTitle',
  'professionalCategory',
  'category',
  'region',
  'district',
  'wardOrArea',
  'locationDescription',
  'animalTypesServed',
  'specialization',
  'emergencyAvailable',
  'availability',
  'phone',
  'whatsapp',
  'publicContactSharingApproved',
  'bio',
  'profileImage',
  'verificationAuthority',
  'authorityRegistrationNumber',
  'verificationExpiryDate'
] as const;

/**
 * Immutable, governance-controlled, or account-linking lifecycle fields that must NEVER
 * be mass-assigned during profile creation or PATCH updates.
 * Account ownership linking/unlinking is exclusively controlled by dedicated atomic
 * server transactions (`redeemLinkCodeAtomically` / `unlinkAccountAtomically`).
 */
export const FORBIDDEN_MASS_ASSIGNMENT_FIELDS: readonly string[] = [
  'professionalId',
  'uid',
  'id',
  'userId',
  'accountLinkStatus',
  'accountLinkedAt',
  'accountUnlinkedAt',
  'accountLinkMethod',
  'accountLinkedByActorUid',
  'activeLinkTokenId',
  'activeLinkTokenHash',
  'tokenId',
  'codeHash',
  'tokenHash',
  'rawCode',
  'rawSecret',
  'linkingCode',
  'normalizedCode',
  'normalizedSecret',
  'canonicalSecret',
  'secret',
  'verificationStatus',
  'registrationStatus',
  'registryVerificationStatus',
  'registryRegistrationStatus',
  'verifiedByAdminUid',
  'verifiedAt',
  'verificationEvidenceStatus',
  'evidenceStatus',
  'currentEvidenceId',
  'evidenceEntries',
  'evidenceId',
  'credentials',
  'privateCredentials',
  'platformSubscriptionStatus',
  'platformSubscriptionExpiresAt',
  'platformSubscriptionExpiryTimeMs',
  'platformSubscriptionPlanCode',
  'recordClassification',
  'recordOrigin',
  'recordSource',
  'source',
  'isDemoRecord',
  'isDemo',
  'isRestricted',
  'isSuspended',
  'isRejected',
  'isArchived',
  'suspensionReason',
  'rejectionReason',
  'authorityStatus',
  'createdAt',
  'updatedAt',
  'publicVerificationBadge',
  'isAdmin',
  'role'
] as const;

// ============================================================================
// 2. STRUCTURED ERRORS
// ============================================================================

export class DaktariRegistryHttpError extends Error {
  public readonly ok = false as const;
  public readonly statusCode: number;
  public readonly httpStatus: number;
  public readonly code: string;
  public readonly errorCode: string;

  constructor(statusCode: number, code: string, message: string) {
    super(message);
    this.name = 'DaktariRegistryHttpError';
    this.statusCode = statusCode;
    this.httpStatus = statusCode;
    this.code = code;
    this.errorCode = code;
  }
}

// ============================================================================
// 3. RATE LIMITING & REDACTED SECURITY LOGGING
// ============================================================================

export interface DaktariSecurityLogEntry {
  requestId: string;
  timestamp: string;
  action: string;
  professionalId?: string | null;
  actorAdminUid?: string | null;
  outcome:
    | 'ALLOWED'
    | 'DENIED_401'
    | 'DENIED_403'
    | 'RATE_LIMITED_429'
    | 'VALIDATION_FAILED_400'
    | 'SUCCESS'
    | 'ERROR';
  reasonCode: string;
  safeSummary: string;
}

const MAX_SECURITY_LOGS = 500;
const securityLogs: DaktariSecurityLogEntry[] = [];

interface RateLimitBucket {
  count: number;
  windowStartMs: number;
}

const failedAuthBuckets = new Map<string, RateLimitBucket>();
const mutationRateBuckets = new Map<string, RateLimitBucket>();

export const DAKTARI_RATE_LIMIT_CONFIG = {
  windowMs: 60_000,
  maxFailedAuthAttemptsPerWindow: 10,
  maxMutationsPerWindow: 60
};

export function generateRequestId(): string {
  return `req_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

/**
 * Redacts any accidental token/secret pattern from diagnostic summary strings.
 * Never logs raw tokens, passwords, credentials, or private URLs.
 */
function sanitizeLogSummary(summary: string): string {
  if (!summary || typeof summary !== 'string') return '';
  return summary
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/g, '[REDACTED_JWT]')
    .slice(0, 300);
}

export function logDaktariSecurityEvent(
  entry: Omit<DaktariSecurityLogEntry, 'timestamp' | 'safeSummary'> & {
    safeSummary: string;
  }
): DaktariSecurityLogEntry {
  const fullEntry: DaktariSecurityLogEntry = {
    requestId: entry.requestId || generateRequestId(),
    timestamp: new Date().toISOString(),
    action: entry.action,
    professionalId: entry.professionalId ?? null,
    actorAdminUid: entry.actorAdminUid ?? null,
    outcome: entry.outcome,
    reasonCode: entry.reasonCode,
    safeSummary: sanitizeLogSummary(entry.safeSummary)
  };
  securityLogs.push(fullEntry);
  if (securityLogs.length > MAX_SECURITY_LOGS) {
    securityLogs.shift();
  }
  return fullEntry;
}

export function getDaktariSecurityLogs(): DaktariSecurityLogEntry[] {
  return [...securityLogs];
}

export function clearDaktariSecurityLogsAndRateLimits(): void {
  securityLogs.length = 0;
  failedAuthBuckets.clear();
  mutationRateBuckets.clear();
}

export function checkFailedAuthRateLimit(
  clientKey: string,
  nowMs: number = Date.now()
): { allowed: boolean; retryAfterSeconds?: number } {
  const key = clientKey || 'unknown_client';
  const bucket = failedAuthBuckets.get(key);
  if (!bucket || nowMs - bucket.windowStartMs >= DAKTARI_RATE_LIMIT_CONFIG.windowMs) {
    return { allowed: true };
  }
  if (bucket.count >= DAKTARI_RATE_LIMIT_CONFIG.maxFailedAuthAttemptsPerWindow) {
    const retryAfterSeconds = Math.ceil(
      (DAKTARI_RATE_LIMIT_CONFIG.windowMs - (nowMs - bucket.windowStartMs)) / 1000
    );
    return { allowed: false, retryAfterSeconds: Math.max(1, retryAfterSeconds) };
  }
  return { allowed: true };
}

export function recordFailedAuthAttempt(
  clientKey: string,
  nowMs: number = Date.now()
): number {
  const key = clientKey || 'unknown_client';
  const existing = failedAuthBuckets.get(key);
  if (!existing || nowMs - existing.windowStartMs >= DAKTARI_RATE_LIMIT_CONFIG.windowMs) {
    failedAuthBuckets.set(key, { count: 1, windowStartMs: nowMs });
    return 1;
  }
  existing.count += 1;
  return existing.count;
}

export function checkAdminMutationRateLimit(
  actorAdminUid: string,
  nowMs: number = Date.now()
): { allowed: boolean; retryAfterSeconds?: number } {
  const key = actorAdminUid || 'unknown_admin';
  const existing = mutationRateBuckets.get(key);
  if (!existing || nowMs - existing.windowStartMs >= DAKTARI_RATE_LIMIT_CONFIG.windowMs) {
    mutationRateBuckets.set(key, { count: 1, windowStartMs: nowMs });
    return { allowed: true };
  }
  if (existing.count >= DAKTARI_RATE_LIMIT_CONFIG.maxMutationsPerWindow) {
    const retryAfterSeconds = Math.ceil(
      (DAKTARI_RATE_LIMIT_CONFIG.windowMs - (nowMs - existing.windowStartMs)) / 1000
    );
    return { allowed: false, retryAfterSeconds: Math.max(1, retryAfterSeconds) };
  }
  existing.count += 1;
  return { allowed: true };
}

// ============================================================================
// 4. SERVER-SIDE ADMIN AUTHORIZATION & FIREBASE ADMIN verifyIdToken()
// ============================================================================

export interface DaktariAdminAuthResult {
  authorized: boolean;
  statusCode: 200 | 401 | 403 | 429 | 503;
  code: string;
  error?: string;
  actorAdminUid?: string;
  actorEmail?: string | null;
  adminLevel?: PlatformAdminLevel;
  isSuperAdmin?: boolean;
  authSource?: PlatformAdminAuthSource;
}

export interface TrustedUserAccountRecord {
  uid: string;
  email?: string;
  role: 'farmer' | 'seller' | 'pro' | 'vet' | 'admin';
  disabled?: boolean;
  isSuspended?: boolean;
}

// Trusted server-side user & admin store (used to verify roles & user existence server-side)
const trustedServerUsers = new Map<string, TrustedUserAccountRecord>();
let isAuthServiceAvailable = true;

// Firebase Admin Auth instance for production verifyIdToken()
let firebaseAdminAuthInstance: FirebaseAdminAuth | null = null;
let productionIdTokenVerifierOverride:
  | ((token: string, checkRevoked?: boolean) => Promise<DecodedIdToken>)
  | null = null;
let testOnlyIdTokenVerifierOverride:
  | ((token: string) => Promise<Record<string, any>>)
  | null = null;
let bootstrapAdminEmailConfigOverride: string | undefined = undefined;

export interface AuthenticatedFirebaseAuthUserRecord {
  uid: string;
  email?: string | null;
  emailVerified?: boolean;
  disabled?: boolean;
}

export interface AuthenticatedUserFirestoreProfileDoc {
  uid?: string;
  email?: string | null;
  role?: string | null;
  disabled?: boolean;
  isSuspended?: boolean;
}

export interface DaktariAuthenticatedUserResult {
  authenticated: boolean;
  statusCode: 200 | 401 | 403 | 429 | 503;
  code: string;
  error?: string;
  uid?: string;
  email?: string | null;
  emailVerified?: boolean;
  role?: string;
  authTimeSeconds?: number | null;
}

let authenticatedUserAuthLookupOverride:
  | ((uid: string) => Promise<AuthenticatedFirebaseAuthUserRecord | null>)
  | null = null;
let authenticatedUserFirestoreReaderOverride:
  | ((uid: string) => Promise<AuthenticatedUserFirestoreProfileDoc | null>)
  | null = null;

const TEST_ONLY_JWT_HMAC_SECRET =
  'ufugaji_daktari_phase1b_isolated_test_hmac_secret_2026_do_not_use_in_prod';

function getConfiguredFirebaseProjectId(): string | undefined {
  return resolveConfiguredFirebaseProjectId() ?? undefined;
}

export function initDaktariFirebaseAdminAuth(): FirebaseAdminAuth | null {
  if (firebaseAdminAuthInstance) return firebaseAdminAuthInstance;
  try {
    const { app: adminApp } = getOrInitDaktariFirebaseAdminApp();
    firebaseAdminAuthInstance = getFirebaseAdminAuth(adminApp);
    return firebaseAdminAuthInstance;
  } catch {
    firebaseAdminAuthInstance = null;
    return null;
  }
}

// Initialize on module load
initDaktariFirebaseAdminAuth();

export function setDaktariAuthServiceAvailability(available: boolean): void {
  isAuthServiceAvailable = available;
}

export function setProductionIdTokenVerifierForTesting(
  verifier: ((token: string, checkRevoked?: boolean) => Promise<DecodedIdToken>) | null
): void {
  productionIdTokenVerifierOverride = verifier;
}

export function setFirebaseAdminAuthAvailableForTesting(available: boolean): void {
  if (!available) {
    firebaseAdminAuthInstance = null;
  } else {
    initDaktariFirebaseAdminAuth();
  }
}

export function setTestOnlyIdTokenVerifier(
  verifier: ((token: string) => Promise<Record<string, any>>) | null
): void {
  testOnlyIdTokenVerifierOverride = verifier;
}

export function setAuthenticatedUserAuthLookupForTesting(
  lookup: ((uid: string) => Promise<AuthenticatedFirebaseAuthUserRecord | null>) | null
): void {
  authenticatedUserAuthLookupOverride = lookup;
}

export function setAuthenticatedUserFirestoreReaderForTesting(
  reader: ((uid: string) => Promise<AuthenticatedUserFirestoreProfileDoc | null>) | null
): void {
  authenticatedUserFirestoreReaderOverride = reader;
}

export function setBootstrapAdminEmailConfigOverride(emailConfig: string | undefined): void {
  bootstrapAdminEmailConfigOverride = emailConfig;
}

export interface BootstrapAdminResolution {
  emailBootstrapEnabled: boolean;
  authoritativeEmail: string | null;
  conflictDetected: boolean;
}

/**
 * Resolves the bootstrap administrator email configuration.
 * - Uses `AUTHORITATIVE_BOOTSTRAP_ADMIN_EMAIL` ('mkomwasaid53@gmail.com') as the single
 *   trusted project configuration.
 * - If any environment/runtime override (`UFUGAJI_BOOTSTRAP_ADMIN_EMAIL`) conflicts with
 *   `AUTHORITATIVE_BOOTSTRAP_ADMIN_EMAIL` (e.g., 'kalulimalifediary@gmail.com' or
 *   'support@ufugaji.com'), email-based bootstrap authorization is immediately DISABLED
 *   (fail-closed) and verified custom admin claims or server-side admin roles are required.
 */
export function resolveBootstrapAdminConfig(): BootstrapAdminResolution {
  const rawEnvConfig =
    bootstrapAdminEmailConfigOverride !== undefined
      ? bootstrapAdminEmailConfigOverride
      : process.env.UFUGAJI_BOOTSTRAP_ADMIN_EMAIL;

  if (rawEnvConfig === undefined || rawEnvConfig === null || rawEnvConfig.trim() === '') {
    return {
      emailBootstrapEnabled: true,
      authoritativeEmail: AUTHORITATIVE_BOOTSTRAP_ADMIN_EMAIL,
      conflictDetected: false
    };
  }

  const normalizedConfig = rawEnvConfig.trim().toLowerCase();
  if (normalizedConfig !== AUTHORITATIVE_BOOTSTRAP_ADMIN_EMAIL) {
    // Conflicting bootstrap configuration detected -> disable email bootstrap (fail-closed)
    return {
      emailBootstrapEnabled: false,
      authoritativeEmail: null,
      conflictDetected: true
    };
  }

  return {
    emailBootstrapEnabled: true,
    authoritativeEmail: AUTHORITATIVE_BOOTSTRAP_ADMIN_EMAIL,
    conflictDetected: false
  };
}

export function registerTrustedServerUser(user: TrustedUserAccountRecord): void {
  if (!user || !user.uid) return;
  trustedServerUsers.set(user.uid, { ...user });
}

export function getTrustedServerUser(uid: string): TrustedUserAccountRecord | null {
  return trustedServerUsers.get(uid) || null;
}

export function clearTrustedServerUsers(): void {
  trustedServerUsers.clear();
}

function encodeBase64UrlJson(obj: Record<string, any>): string {
  return Buffer.from(JSON.stringify(obj), 'utf8')
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function decodeBase64UrlJson(segment: string): Record<string, any> | null {
  try {
    let b64 = segment.replace(/-/g, '+').replace(/_/g, '/');
    while (b64.length % 4 !== 0) {
      b64 += '=';
    }
    const jsonStr = Buffer.from(b64, 'base64').toString('utf8');
    const parsed = JSON.parse(jsonStr);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

function computeTestHmacSignature(headerB64: string, payloadB64: string, secret: string): string {
  return crypto
    .createHmac('sha256', secret)
    .update(`${headerB64}.${payloadB64}`)
    .digest('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

/**
 * Test-only helper to create a cryptographically signed JWT for isolated unit tests.
 * Strictly throws if called outside `NODE_ENV === 'test'`.
 */
export function createSignedTestJwt(
  payload: Record<string, any>,
  options?: {
    alg?: string;
    signingSecret?: string;
    forgedSignature?: string;
  }
): string {
  if (process.env.NODE_ENV !== 'test') {
    throw new Error('createSignedTestJwt is strictly isolated to NODE_ENV=test.');
  }
  const header = {
    alg: options?.alg ?? 'RS256',
    typ: 'JWT'
  };
  const nowSec = Math.floor(Date.now() / 1000);
  const fullPayload = {
    iat: nowSec - 60,
    exp: nowSec + 3600,
    iss: `https://securetoken.google.com/${getConfiguredFirebaseProjectId() || 'ufugaji-update'}`,
    aud: getConfiguredFirebaseProjectId() || 'ufugaji-update',
    ...payload
  };
  const hB64 = encodeBase64UrlJson(header);
  const pB64 = encodeBase64UrlJson(fullPayload);
  const sig =
    options?.forgedSignature !== undefined
      ? options.forgedSignature
      : computeTestHmacSignature(hB64, pB64, options?.signingSecret ?? TEST_ONLY_JWT_HMAC_SECRET);
  return `${hB64}.${pB64}.${sig}`;
}

/**
 * Verifies a Bearer Firebase ID token:
 * - In production / non-test mode (`effectiveNodeEnv !== 'test'`):
 *   ALWAYS calls Firebase Admin SDK `verifyIdToken(token, true)`.
 *   NEVER falls back to decoding JWT payloads (`decodeBase64UrlJson`).
 *   Fails closed (`503`) if Firebase Admin Auth is unavailable.
 * - In isolated test mode (`effectiveNodeEnv === 'test'`):
 *   Verifies cryptographic signature via `testOnlyIdTokenVerifierOverride` or
 *   constant-time HMAC-SHA256 verification against `TEST_ONLY_JWT_HMAC_SECRET`
 *   so forged tokens, tampered payloads, invalid signatures, `alg: "none"`,
 *   expired tokens, and revoked tokens are deterministically rejected.
 */
async function verifyFirebaseBearerToken(params: {
  token: string;
  effectiveNodeEnv: string;
  nowMs: number;
}): Promise<
  | { ok: true; claims: Record<string, any> }
  | { ok: false; statusCode: 401 | 503; code: string; reasonCode: string; error: string }
> {
  const { token, effectiveNodeEnv, nowMs } = params;

  // --------------------------------------------------------------------------
  // PRODUCTION / NON-TEST PATH: Strictly Firebase Admin SDK verifyIdToken()
  // Never decodes base64 JWT payloads as proof of identity!
  // --------------------------------------------------------------------------
  if (effectiveNodeEnv !== 'test') {
    const verifier =
      productionIdTokenVerifierOverride ||
      (firebaseAdminAuthInstance
        ? (t: string, checkRevoked?: boolean) =>
            firebaseAdminAuthInstance!.verifyIdToken(t, checkRevoked)
        : null);

    if (!verifier) {
      return {
        ok: false,
        statusCode: 503,
        code: 'AUTH_SERVICE_UNAVAILABLE',
        reasonCode: 'FIREBASE_ADMIN_UNAVAILABLE_FAIL_CLOSED',
        error: 'Huduma ya Firebase Admin verifyIdToken haipatikani (Fail-Closed).'
      };
    }

    try {
      const decoded = await verifier(token, true);
      if (!decoded || typeof decoded !== 'object') {
        return {
          ok: false,
          statusCode: 401,
          code: 'INVALID_TOKEN',
          reasonCode: 'FIREBASE_VERIFY_ID_TOKEN_EMPTY',
          error: 'Tokeni ya uthibitisho si sahihi.'
        };
      }
      if (typeof decoded.exp === 'number' && decoded.exp * 1000 <= nowMs) {
        return {
          ok: false,
          statusCode: 401,
          code: 'TOKEN_EXPIRED',
          reasonCode: 'EXPIRED_FIREBASE_ID_TOKEN',
          error: 'Muda wa tokeni ya uthibitisho umeisha (Token expired).'
        };
      }
      return { ok: true, claims: decoded as Record<string, any> };
    } catch (err: any) {
      const errCode = String(err?.code || err?.message || '');
      if (errCode.includes('id-token-expired') || errCode.includes('expired')) {
        return {
          ok: false,
          statusCode: 401,
          code: 'TOKEN_EXPIRED',
          reasonCode: 'EXPIRED_FIREBASE_ID_TOKEN',
          error: 'Muda wa tokeni ya uthibitisho umeisha (Token expired).'
        };
      }
      if (errCode.includes('id-token-revoked') || errCode.includes('revoked')) {
        return {
          ok: false,
          statusCode: 401,
          code: 'TOKEN_REVOKED',
          reasonCode: 'REVOKED_FIREBASE_ID_TOKEN',
          error: 'Tokeni ya uthibitisho imebatilishwa (Token revoked).'
        };
      }
      return {
        ok: false,
        statusCode: 401,
        code: 'INVALID_TOKEN',
        reasonCode: 'FIREBASE_VERIFY_ID_TOKEN_REJECTED',
        error: 'Tokeni ya uthibitisho imekataliwa na Firebase Admin verifyIdToken.'
      };
    }
  }

  // --------------------------------------------------------------------------
  // ISOLATED TEST HARNESS PATH (effectiveNodeEnv === 'test' ONLY)
  // Enforces cryptographic signature verification so forged/invalid-signature
  // JWTs are rejected in tests as well.
  // --------------------------------------------------------------------------
  if (testOnlyIdTokenVerifierOverride) {
    try {
      const decoded = await testOnlyIdTokenVerifierOverride(token);
      return { ok: true, claims: decoded };
    } catch (err: any) {
      const errCode = String(err?.code || err?.message || '');
      if (errCode.includes('revoked')) {
        return {
          ok: false,
          statusCode: 401,
          code: 'TOKEN_REVOKED',
          reasonCode: 'REVOKED_FIREBASE_ID_TOKEN',
          error: 'Tokeni ya uthibitisho imebatilishwa (Token revoked).'
        };
      }
      if (errCode.includes('expired')) {
        return {
          ok: false,
          statusCode: 401,
          code: 'TOKEN_EXPIRED',
          reasonCode: 'EXPIRED_JWT_TOKEN',
          error: 'Muda wa tokeni ya uthibitisho umeisha (Token expired).'
        };
      }
      return {
        ok: false,
        statusCode: 401,
        code: 'INVALID_TOKEN',
        reasonCode: 'INVALID_OR_FORGED_JWT_SIGNATURE',
        error: 'Tokeni ya uthibitisho si sahihi (Invalid or forged token).'
      };
    }
  }

  const parts = token.split('.');
  if (parts.length !== 3 || !parts[0] || !parts[1] || !parts[2] || parts[2].trim().length < 4) {
    return {
      ok: false,
      statusCode: 401,
      code: 'INVALID_TOKEN',
      reasonCode: 'MALFORMED_OR_UNSIGNED_JWT',
      error: 'Tokeni ya uthibitisho si sahihi (Invalid authentication token).'
    };
  }

  const jwtHeader = decodeBase64UrlJson(parts[0]);
  const jwtPayload = decodeBase64UrlJson(parts[1]);

  if (
    !jwtHeader ||
    !jwtPayload ||
    typeof jwtHeader.alg !== 'string' ||
    jwtHeader.alg.toLowerCase() === 'none'
  ) {
    return {
      ok: false,
      statusCode: 401,
      code: 'INVALID_TOKEN',
      reasonCode: 'INVALID_JWT_HEADER_OR_PAYLOAD',
      error: 'Tokeni ya uthibitisho si sahihi (Invalid authentication token).'
    };
  }

  // Verify cryptographic signature in test mode (rejects forged or invalid-signature JWTs)
  const expectedSig = computeTestHmacSignature(parts[0], parts[1], TEST_ONLY_JWT_HMAC_SECRET);
  const actualSigBuf = Buffer.from(parts[2], 'utf8');
  const expectedSigBuf = Buffer.from(expectedSig, 'utf8');

  if (
    actualSigBuf.length !== expectedSigBuf.length ||
    !crypto.timingSafeEqual(actualSigBuf, expectedSigBuf)
  ) {
    return {
      ok: false,
      statusCode: 401,
      code: 'INVALID_TOKEN',
      reasonCode: 'INVALID_OR_FORGED_JWT_SIGNATURE',
      error: 'Sahihi ya tokeni ya uthibitisho si sahihi (Forged or invalid JWT signature rejected).'
    };
  }

  if (jwtPayload.revoked === true) {
    return {
      ok: false,
      statusCode: 401,
      code: 'TOKEN_REVOKED',
      reasonCode: 'REVOKED_FIREBASE_ID_TOKEN',
      error: 'Tokeni ya uthibitisho imebatilishwa (Token revoked).'
    };
  }

  if (typeof jwtPayload.exp === 'number') {
    const expMs = jwtPayload.exp * 1000;
    if (expMs <= nowMs) {
      return {
        ok: false,
        statusCode: 401,
        code: 'TOKEN_EXPIRED',
        reasonCode: 'EXPIRED_JWT_TOKEN',
        error: 'Muda wa tokeni ya uthibitisho umeisha (Token expired).'
      };
    }
  }

  return { ok: true, claims: jwtPayload };
}

/**
 * Verifies an administrative request for `/api/admin/daktari/*`.
 *
 * Security Invariants:
 * 1. Fails closed (`503`) if authorization service or Firebase Admin SDK is unavailable.
 * 2. Enforces rate limiting on repeated failed auth attempts (`429`).
 * 3. Requires a Bearer Firebase ID token verified via Firebase Admin SDK `verifyIdToken()`
 *    in production (never falling back to decoding JWT payloads).
 * 4. Resolves `actorAdminUid` strictly from the verified token claims — NEVER from client
 *    headers (`x-user-id`, `x-is-admin`, `x-user-role`, `x-user-email`) or request body fields.
 * 5. Rejects unauthenticated, forged, invalid-signature, revoked, or expired tokens with HTTP 401.
 * 6. Rejects authenticated non-admin accounts (`farmer`, `pro`, `vet`, `seller`) with HTTP 403.
 * 7. Enforces consistent bootstrap admin configuration (`mkomwasaid53@gmail.com`) and disables
 *    email bootstrap automatically if conflicting configuration is detected.
 */
export async function verifyDaktariAdminRequest(input: {
  headers?: Record<string, any>;
  body?: Record<string, any>;
  clientIp?: string;
  requestId?: string;
  action?: string;
  nowMs?: number;
  nodeEnv?: string;
}): Promise<DaktariAdminAuthResult> {
  const reqId = input.requestId || generateRequestId();
  const action = input.action || 'ADMIN_DAKTARI_REQUEST';
  const nowMs = input.nowMs ?? Date.now();
  const effectiveNodeEnv = input.nodeEnv || process.env.NODE_ENV || 'production';
  const headers = input.headers || {};
  const clientKey = input.clientIp || String(headers['x-forwarded-for'] || 'local_client');

  // 1. Check failed-auth rate limit first
  const rateCheck = checkFailedAuthRateLimit(clientKey, nowMs);
  if (!rateCheck.allowed) {
    logDaktariSecurityEvent({
      requestId: reqId,
      action,
      outcome: 'RATE_LIMITED_429',
      reasonCode: 'AUTH_RATE_LIMIT_EXCEEDED',
      safeSummary: `Too many failed authentication attempts from client key.`
    });
    return {
      authorized: false,
      statusCode: 429,
      code: 'RATE_LIMIT_EXCEEDED',
      error: 'Maombi mengi yaliyoshindwa. Tafadhali subiri kidogo kabla ya kujaribu tena.'
    };
  }

  // 2. Fail closed if authorization service is unavailable
  if (!isAuthServiceAvailable) {
    logDaktariSecurityEvent({
      requestId: reqId,
      action,
      outcome: 'DENIED_403',
      reasonCode: 'AUTH_SERVICE_UNAVAILABLE_FAIL_CLOSED',
      safeSummary: 'Authorization service unavailable; failing closed.'
    });
    return {
      authorized: false,
      statusCode: 503,
      code: 'AUTH_SERVICE_UNAVAILABLE',
      error: 'Huduma ya uthibitisho wa msimamizi haipatikani kwa sasa (Fail-Closed).'
    };
  }

  // 3. Extract Bearer token (ignore all x-is-admin, x-user-role, x-user-id, x-user-email headers)
  const rawAuth = headers['authorization'] || headers['Authorization'];
  const authHeader =
    typeof rawAuth === 'string'
      ? rawAuth.trim()
      : Array.isArray(rawAuth) && typeof rawAuth[0] === 'string'
      ? rawAuth[0].trim()
      : '';

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    recordFailedAuthAttempt(clientKey, nowMs);
    logDaktariSecurityEvent({
      requestId: reqId,
      action,
      outcome: 'DENIED_401',
      reasonCode: 'MISSING_BEARER_TOKEN',
      safeSummary: 'Missing Authorization Bearer token.'
    });
    return {
      authorized: false,
      statusCode: 401,
      code: 'UNAUTHENTICATED',
      error: 'Tokeni ya uthibitisho inahitajika (Authentication required).'
    };
  }

  const token = authHeader.slice(7).trim();
  if (!token) {
    recordFailedAuthAttempt(clientKey, nowMs);
    logDaktariSecurityEvent({
      requestId: reqId,
      action,
      outcome: 'DENIED_401',
      reasonCode: 'EMPTY_BEARER_TOKEN',
      safeSummary: 'Empty Bearer token.'
    });
    return {
      authorized: false,
      statusCode: 401,
      code: 'UNAUTHENTICATED',
      error: 'Tokeni ya uthibitisho inahitajika (Authentication required).'
    };
  }

  // 4. Verify Firebase ID Token (Firebase Admin verifyIdToken in production; signed verifier in test)
  const verification = await verifyFirebaseBearerToken({
    token,
    effectiveNodeEnv,
    nowMs
  });

  if (verification.ok === false) {
    const failedVerification = verification as {
      ok: false;
      statusCode: 401 | 503;
      code: string;
      reasonCode: string;
      error: string;
    };
    if (failedVerification.statusCode === 503) {
      logDaktariSecurityEvent({
        requestId: reqId,
        action,
        outcome: 'DENIED_403',
        reasonCode: failedVerification.reasonCode,
        safeSummary: 'Firebase Admin verification unavailable; failing closed.'
      });
      return {
        authorized: false,
        statusCode: 503,
        code: failedVerification.code,
        error: failedVerification.error
      };
    }

    recordFailedAuthAttempt(clientKey, nowMs);
    logDaktariSecurityEvent({
      requestId: reqId,
      action,
      outcome: 'DENIED_401',
      reasonCode: failedVerification.reasonCode,
      safeSummary: `Bearer token verification failed (${failedVerification.reasonCode}).`
    });
    return {
      authorized: false,
      statusCode: 401,
      code: failedVerification.code,
      error: failedVerification.error
    };
  }

  const verifiedClaims = (verification as { ok: true; claims: Record<string, any> }).claims;

  // 5. Resolve authenticated UID strictly from verified token claims
  const rawUid = verifiedClaims.uid || verifiedClaims.user_id || verifiedClaims.sub;
  const resolvedUid = typeof rawUid === 'string' ? rawUid.trim() : '';

  if (!resolvedUid || !VALID_ID_REGEX.test(resolvedUid)) {
    recordFailedAuthAttempt(clientKey, nowMs);
    logDaktariSecurityEvent({
      requestId: reqId,
      action,
      outcome: 'DENIED_401',
      reasonCode: 'MISSING_TOKEN_UID',
      safeSummary: 'Verified token missing valid subject/UID claim.'
    });
    return {
      authorized: false,
      statusCode: 401,
      code: 'INVALID_TOKEN',
      error: 'Kitambulisho cha mtumiaji hakikupatikana kwenye tokeni.'
    };
  }

  const tokenEmail =
    typeof verifiedClaims.email === 'string' ? verifiedClaims.email.trim().toLowerCase() : null;
  const emailVerified = verifiedClaims.email_verified === true;
  const tokenRole =
    typeof verifiedClaims.role === 'string' ? verifiedClaims.role.trim().toLowerCase() : null;
  const hasVerifiedAdminClaim = verifiedClaims.admin === true || tokenRole === 'admin';

  // 6. Check disabled/suspended status on trusted server user record first
  const serverUserRecord = trustedServerUsers.get(resolvedUid);
  if (serverUserRecord && (serverUserRecord.disabled || serverUserRecord.isSuspended)) {
    recordFailedAuthAttempt(clientKey, nowMs);
    logDaktariSecurityEvent({
      requestId: reqId,
      action,
      actorAdminUid: resolvedUid,
      outcome: 'DENIED_403',
      reasonCode: 'ACCOUNT_DISABLED',
      safeSummary: `Disabled/suspended user account ${resolvedUid} denied admin access.`
    });
    return {
      authorized: false,
      statusCode: 403,
      code: 'FORBIDDEN',
      error: 'Ruhusa imekataliwa: Akaunti imezuiwa.'
    };
  }

  // 6b. Enforce verified Firebase Auth email claim strictly from verified ID token
  //     (never trusts request body, custom headers, or Firestore /users/{uid}.emailVerified).
  if (!emailVerified) {
    recordFailedAuthAttempt(clientKey, nowMs);
    logDaktariSecurityEvent({
      requestId: reqId,
      action,
      actorAdminUid: resolvedUid,
      outcome: 'DENIED_403',
      reasonCode: 'EMAIL_VERIFICATION_REQUIRED',
      safeSummary: `Authenticated user ${resolvedUid} with unverified email denied admin access.`
    });
    return {
      authorized: false,
      statusCode: 403,
      code: 'EMAIL_VERIFICATION_REQUIRED',
      error:
        'Barua pepe yako haijathibitishwa bado. Tafadhali thibitisha barua pepe yako ili kuendelea.'
    };
  }

  // 7. Authoritative multi-Admin lookup in server-only `/platformAdminGrants/{uid}`
  //    - Supports multiple distinct Firebase Auth UIDs without mutating `/users/{uid}.role` (farmer stays farmer).
  //    - Revoked grants take effect immediately on the next server check (even if stale claims exist).
  let grantLookup: { available: boolean; grant: any };
  try {
    grantLookup = await platformAdminGovernanceService.getGrantByUidForAuthorization(resolvedUid);
  } catch {
    logDaktariSecurityEvent({
      requestId: reqId,
      action,
      actorAdminUid: resolvedUid,
      outcome: 'DENIED_403',
      reasonCode: 'ADMIN_GRANT_REGISTRY_UNAVAILABLE',
      safeSummary: 'Server-only /platformAdminGrants lookup unavailable; failing closed.'
    });
    return {
      authorized: false,
      statusCode: 503,
      code: 'AUTH_SERVICE_UNAVAILABLE',
      error: 'Huduma ya uthibitisho wa mamlaka ya wasimamizi haipatikani kwa sasa (Fail-Closed).'
    };
  }

  if (grantLookup.available && grantLookup.grant) {
    if (grantLookup.grant.status === 'REVOKED') {
      recordFailedAuthAttempt(clientKey, nowMs);
      logDaktariSecurityEvent({
        requestId: reqId,
        action,
        actorAdminUid: resolvedUid,
        outcome: 'DENIED_403',
        reasonCode: 'ADMIN_GRANT_REVOKED',
        safeSummary: `Revoked administrator ${resolvedUid} denied access immediately.`
      });
      return {
        authorized: false,
        statusCode: 403,
        code: 'ADMIN_GRANT_REVOKED',
        error: 'Ruhusa imekataliwa: Mamlaka yako ya msimamizi yameondolewa.'
      };
    }

    if (grantLookup.grant.status === 'ACTIVE') {
      const grantedLevel: PlatformAdminLevel =
        grantLookup.grant.adminLevel === 'SUPER_ADMIN' ? 'SUPER_ADMIN' : 'ADMIN';
      logDaktariSecurityEvent({
        requestId: reqId,
        action,
        actorAdminUid: resolvedUid,
        outcome: 'ALLOWED',
        reasonCode: 'PLATFORM_ADMIN_GRANT_VERIFIED',
        safeSummary: `Verified ${grantedLevel} (${resolvedUid}) authorized via /platformAdminGrants.`
      });
      return {
        authorized: true,
        statusCode: 200,
        code: 'AUTHORIZED',
        actorAdminUid: resolvedUid,
        actorEmail: tokenEmail ?? grantLookup.grant.email ?? null,
        adminLevel: grantedLevel,
        isSuperAdmin: grantedLevel === 'SUPER_ADMIN',
        authSource: 'PLATFORM_ADMIN_GRANT'
      };
    }
  }

  // 8. Primary Bootstrap SUPER_ADMIN & Verified Firebase Custom Claims (when no grant doc overrides)
  const bootstrapConfig = resolveBootstrapAdminConfig();
  const isVerifiedBootstrapAdmin =
    bootstrapConfig.emailBootstrapEnabled &&
    !bootstrapConfig.conflictDetected &&
    bootstrapConfig.authoritativeEmail !== null &&
    tokenEmail === bootstrapConfig.authoritativeEmail &&
    emailVerified === true;

  let resolvedAdminLevel: PlatformAdminLevel | null = null;
  let resolvedAuthSource: PlatformAdminAuthSource | null = null;

  if (serverUserRecord) {
    // Explicit trusted server user override (isolated server tests): never elevates farmer/pro/vet/seller
    if (serverUserRecord.role !== 'admin') {
      recordFailedAuthAttempt(clientKey, nowMs);
      logDaktariSecurityEvent({
        requestId: reqId,
        action,
        actorAdminUid: resolvedUid,
        outcome: 'DENIED_403',
        reasonCode: `NON_ADMIN_SERVER_ROLE_${serverUserRecord.role.toUpperCase()}`,
        safeSummary: `Authenticated non-admin role "${serverUserRecord.role}" rejected.`
      });
      return {
        authorized: false,
        statusCode: 403,
        code: 'FORBIDDEN_NON_ADMIN',
        error: 'Ruhusa imekataliwa: Mamlaka ya Msimamizi (Admin) yanahitajika.'
      };
    }
    resolvedAdminLevel = isVerifiedBootstrapAdmin ? 'SUPER_ADMIN' : 'ADMIN';
    resolvedAuthSource = isVerifiedBootstrapAdmin ? 'BOOTSTRAP_PRIMARY' : 'TRUSTED_TEST_OVERRIDE';
  } else {
    if (tokenRole && tokenRole !== 'admin') {
      // Explicitly reject 'farmer', 'pro', 'vet', 'seller', etc. without an active /platformAdminGrants record
      recordFailedAuthAttempt(clientKey, nowMs);
      logDaktariSecurityEvent({
        requestId: reqId,
        action,
        actorAdminUid: resolvedUid,
        outcome: 'DENIED_403',
        reasonCode: `NON_ADMIN_TOKEN_ROLE_${tokenRole.toUpperCase()}`,
        safeSummary: `Authenticated user with role "${tokenRole}" denied admin access.`
      });
      return {
        authorized: false,
        statusCode: 403,
        code: 'FORBIDDEN_NON_ADMIN',
        error: 'Ruhusa imekataliwa: Mamlaka ya Msimamizi (Admin) yanahitajika.'
      };
    }

    if (isVerifiedBootstrapAdmin) {
      resolvedAdminLevel = 'SUPER_ADMIN';
      resolvedAuthSource = 'BOOTSTRAP_PRIMARY';
    } else if (hasVerifiedAdminClaim) {
      resolvedAdminLevel = verifiedClaims.superAdmin === true ? 'SUPER_ADMIN' : 'ADMIN';
      resolvedAuthSource = 'VERIFIED_CUSTOM_CLAIM';
    } else {
      recordFailedAuthAttempt(clientKey, nowMs);
      logDaktariSecurityEvent({
        requestId: reqId,
        action,
        actorAdminUid: resolvedUid,
        outcome: 'DENIED_403',
        reasonCode: bootstrapConfig.conflictDetected
          ? 'BOOTSTRAP_EMAIL_CONFLICT_DISABLED'
          : 'MISSING_ADMIN_PRIVILEGE',
        safeSummary: bootstrapConfig.conflictDetected
          ? `Conflicting bootstrap admin email configuration detected; email bootstrap disabled for ${resolvedUid}.`
          : `Authenticated user ${resolvedUid} lacks verified admin privileges.`
      });
      return {
        authorized: false,
        statusCode: 403,
        code: 'FORBIDDEN_NON_ADMIN',
        error: 'Ruhusa imekataliwa: Mamlaka ya Msimamizi (Admin) yanahitajika.'
      };
    }
  }

  logDaktariSecurityEvent({
    requestId: reqId,
    action,
    actorAdminUid: resolvedUid,
    outcome: 'ALLOWED',
    reasonCode: 'ADMIN_VERIFIED',
    safeSummary: `Verified administrator ${resolvedUid} (${resolvedAdminLevel}) authorized.`
  });

  return {
    authorized: true,
    statusCode: 200,
    code: 'AUTHORIZED',
    actorAdminUid: resolvedUid,
    actorEmail: tokenEmail,
    adminLevel: resolvedAdminLevel,
    isSuperAdmin: resolvedAdminLevel === 'SUPER_ADMIN',
    authSource: resolvedAuthSource
  };
}

/**
 * Resolves the server-authoritative Admin status for ANY authenticated Firebase user
 * (used by `GET /api/admin/governance/me` so frontend AdminRoute & Admin UI never trust
 * localStorage or `User.role` alone).
 *
 * - Missing, malformed, forged, local-only mock, expired, or revoked Bearer tokens -> HTTP 401.
 * - Valid authenticated Farmer / non-admin -> HTTP 200 with `{ isAdmin: false, isSuperAdmin: false }`.
 * - Valid authenticated Admin / Super Admin -> HTTP 200 with `{ isAdmin: true, isSuperAdmin, adminLevel }`.
 */
export async function resolveAuthenticatedPlatformAdminStatus(input: {
  headers?: Record<string, any>;
  clientIp?: string;
  requestId?: string;
  nowMs?: number;
  nodeEnv?: string;
}): Promise<
  | {
      authenticated: true;
      statusCode: 200;
      uid: string;
      email: string | null;
      emailVerified: boolean;
      isAdmin: boolean;
      isSuperAdmin: boolean;
      adminLevel: PlatformAdminLevel | null;
      authSource: PlatformAdminAuthSource | null;
    }
  | {
      authenticated: false;
      statusCode: 401 | 429 | 503;
      code: string;
      error: string;
    }
> {
  const effectiveNodeEnv = input.nodeEnv || process.env.NODE_ENV || 'production';
  const nowMs = input.nowMs ?? Date.now();
  const headers = input.headers || {};

  if (!isAuthServiceAvailable) {
    return {
      authenticated: false,
      statusCode: 503,
      code: 'AUTH_SERVICE_UNAVAILABLE',
      error: 'Huduma ya uthibitisho haipatikani kwa sasa (Fail-Closed).'
    };
  }

  const rawAuth = headers['authorization'] || headers['Authorization'];
  const authHeader =
    typeof rawAuth === 'string'
      ? rawAuth.trim()
      : Array.isArray(rawAuth) && typeof rawAuth[0] === 'string'
      ? rawAuth[0].trim()
      : '';

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    return {
      authenticated: false,
      statusCode: 401,
      code: 'UNAUTHENTICATED',
      error: 'Tokeni ya uthibitisho inahitajika (Authentication required).'
    };
  }

  const token = authHeader.slice(7).trim();
  if (!token) {
    return {
      authenticated: false,
      statusCode: 401,
      code: 'UNAUTHENTICATED',
      error: 'Tokeni ya uthibitisho inahitajika (Authentication required).'
    };
  }

  const verification = await verifyFirebaseBearerToken({
    token,
    effectiveNodeEnv,
    nowMs
  });

  if (verification.ok === false) {
    const failedVerification = verification as {
      ok: false;
      statusCode: 401 | 503;
      code: string;
      error: string;
    };
    return {
      authenticated: false,
      statusCode: failedVerification.statusCode,
      code: failedVerification.code,
      error: failedVerification.error
    };
  }

  const claims = (verification as { ok: true; claims: Record<string, any> }).claims;
  const rawUid = claims.uid || claims.user_id || claims.sub;
  const uid = typeof rawUid === 'string' ? rawUid.trim() : '';
  if (!uid || !VALID_ID_REGEX.test(uid)) {
    return {
      authenticated: false,
      statusCode: 401,
      code: 'INVALID_TOKEN',
      error: 'Kitambulisho cha mtumiaji hakikupatikana kwenye tokeni.'
    };
  }
  const email = typeof claims.email === 'string' ? claims.email.trim().toLowerCase() : null;
  const emailVerified = claims.email_verified === true;

  // Unverified Firebase Auth accounts NEVER receive Admin or SUPER_ADMIN privileges.
  if (!emailVerified) {
    return {
      authenticated: true,
      statusCode: 200,
      uid,
      email,
      emailVerified: false,
      isAdmin: false,
      isSuperAdmin: false,
      adminLevel: null,
      authSource: null
    };
  }

  const adminCheck = await verifyDaktariAdminRequest({
    headers,
    clientIp: input.clientIp,
    requestId: input.requestId,
    action: 'GET /api/admin/governance/me',
    nowMs,
    nodeEnv: effectiveNodeEnv
  });

  if (adminCheck.statusCode === 503 || adminCheck.statusCode === 429 || adminCheck.statusCode === 401) {
    return {
      authenticated: false,
      statusCode: adminCheck.statusCode,
      code: adminCheck.code,
      error: adminCheck.error || 'Uthibitisho umeshindikana.'
    };
  }

  if (adminCheck.authorized && adminCheck.actorAdminUid) {
    return {
      authenticated: true,
      statusCode: 200,
      uid: adminCheck.actorAdminUid,
      email: adminCheck.actorEmail ?? email,
      emailVerified: true,
      isAdmin: true,
      isSuperAdmin: Boolean(adminCheck.isSuperAdmin),
      adminLevel: adminCheck.adminLevel ?? 'ADMIN',
      authSource: adminCheck.authSource ?? null
    };
  }

  return {
    authenticated: true,
    statusCode: 200,
    uid,
    email,
    emailVerified: true,
    isAdmin: false,
    isSuperAdmin: false,
    adminLevel: null,
    authSource: null
  };
}

/**
 * Phase 1D Step 2: Dedicated Ordinary Authenticated User Verification Helper.
 *
 * Strictly separate from `verifyDaktariAdminRequest()` — NEVER checks or grants
 * admin privileges, NEVER mutates `/users/{uid}` or `User.role`, and keeps an
 * ordinary farmer strictly `role: 'farmer'`.
 *
 * Security Invariants:
 * 1. Fails closed (`503`) if Firebase Admin Auth or Firestore Admin is unavailable.
 * 2. Requires `Authorization: Bearer <token>` verified via Firebase Admin SDK
 *    `verifyIdToken(token, true)` in production (rejects client mock/unsigned JWTs).
 * 3. Strictly ignores spoofed headers (`x-user-id`, `x-is-admin`, `x-user-role`,
 *    `x-user-email`), query params, and request body UID/role fields.
 * 4. Confirms the Firebase Auth user exists and is NOT disabled (`getUser(uid)`).
 * 5. Confirms the authoritative `/users/{uid}` Firestore document exists and is NOT
 *    disabled or suspended (`disabled !== true && isSuspended !== true`).
 * 6. Never logs raw Bearer tokens or sensitive secrets.
 */
export async function verifyAuthenticatedFirebaseUser(input: {
  headers?: Record<string, any>;
  clientIp?: string;
  requestId?: string;
  action?: string;
  nowMs?: number;
  nodeEnv?: string;
}): Promise<DaktariAuthenticatedUserResult> {
  const reqId = input.requestId || generateRequestId();
  const action = input.action || 'AUTHENTICATED_USER_REQUEST';
  const nowMs = input.nowMs ?? Date.now();
  const effectiveNodeEnv = input.nodeEnv || process.env.NODE_ENV || 'production';
  const headers = input.headers || {};
  const clientKey = input.clientIp || String(headers['x-forwarded-for'] || 'local_client');

  // 1. Failed-auth rate limiting
  const rateCheck = checkFailedAuthRateLimit(clientKey, nowMs);
  if (!rateCheck.allowed) {
    logDaktariSecurityEvent({
      requestId: reqId,
      action,
      outcome: 'RATE_LIMITED_429',
      reasonCode: 'AUTH_RATE_LIMIT_EXCEEDED',
      safeSummary: 'Too many failed user authentication attempts from client key.'
    });
    return {
      authenticated: false,
      statusCode: 429,
      code: 'RATE_LIMIT_EXCEEDED',
      error: 'Maombi mengi yaliyoshindwa. Tafadhali subiri kidogo kabla ya kujaribu tena.'
    };
  }

  // 2. Fail closed if auth service is marked unavailable
  if (!isAuthServiceAvailable) {
    logDaktariSecurityEvent({
      requestId: reqId,
      action,
      outcome: 'ERROR',
      reasonCode: 'AUTH_SERVICE_UNAVAILABLE_FAIL_CLOSED',
      safeSummary: 'Firebase user authentication service unavailable; failing closed.'
    });
    return {
      authenticated: false,
      statusCode: 503,
      code: 'AUTH_SERVICE_UNAVAILABLE',
      error: 'Huduma ya uthibitisho wa mtumiaji haipatikani kwa sasa (Fail-Closed).'
    };
  }

  // 3. Extract ONLY Authorization Bearer token (ignore x-user-id / x-user-role / query / body)
  const rawAuth = headers['authorization'] || headers['Authorization'];
  const authHeader =
    typeof rawAuth === 'string'
      ? rawAuth.trim()
      : Array.isArray(rawAuth) && typeof rawAuth[0] === 'string'
      ? rawAuth[0].trim()
      : '';

  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    recordFailedAuthAttempt(clientKey, nowMs);
    logDaktariSecurityEvent({
      requestId: reqId,
      action,
      outcome: 'DENIED_401',
      reasonCode: 'MISSING_BEARER_TOKEN',
      safeSummary: 'Missing Authorization Bearer token for user authentication.'
    });
    return {
      authenticated: false,
      statusCode: 401,
      code: 'UNAUTHENTICATED',
      error: 'Tokeni ya uthibitisho inahitajika (Authentication required).'
    };
  }

  const token = authHeader.slice(7).trim();
  if (!token) {
    recordFailedAuthAttempt(clientKey, nowMs);
    logDaktariSecurityEvent({
      requestId: reqId,
      action,
      outcome: 'DENIED_401',
      reasonCode: 'EMPTY_BEARER_TOKEN',
      safeSummary: 'Empty Bearer token for user authentication.'
    });
    return {
      authenticated: false,
      statusCode: 401,
      code: 'UNAUTHENTICATED',
      error: 'Tokeni ya uthibitisho inahitajika (Authentication required).'
    };
  }

  // 4. Verify Firebase ID Token (Firebase Admin verifyIdToken(token, true) in production)
  const verification = await verifyFirebaseBearerToken({
    token,
    effectiveNodeEnv,
    nowMs
  });

  if (verification.ok === false) {
    const failed = verification as {
      ok: false;
      statusCode: 401 | 503;
      code: string;
      reasonCode: string;
      error: string;
    };
    if (failed.statusCode === 503) {
      logDaktariSecurityEvent({
        requestId: reqId,
        action,
        outcome: 'ERROR',
        reasonCode: failed.reasonCode,
        safeSummary: 'Firebase Admin ID token verification unavailable; failing closed.'
      });
      return {
        authenticated: false,
        statusCode: 503,
        code: failed.code,
        error: failed.error
      };
    }

    recordFailedAuthAttempt(clientKey, nowMs);
    logDaktariSecurityEvent({
      requestId: reqId,
      action,
      outcome: 'DENIED_401',
      reasonCode: failed.reasonCode,
      safeSummary: `User Bearer token verification failed (${failed.reasonCode}).`
    });
    return {
      authenticated: false,
      statusCode: 401,
      code: failed.code,
      error: failed.error
    };
  }

  const verifiedClaims = (verification as { ok: true; claims: Record<string, any> }).claims;
  const rawUid = verifiedClaims.uid || verifiedClaims.user_id || verifiedClaims.sub;
  const resolvedUid = typeof rawUid === 'string' ? rawUid.trim() : '';

  if (!resolvedUid || !VALID_ID_REGEX.test(resolvedUid)) {
    recordFailedAuthAttempt(clientKey, nowMs);
    logDaktariSecurityEvent({
      requestId: reqId,
      action,
      outcome: 'DENIED_401',
      reasonCode: 'MISSING_TOKEN_UID',
      safeSummary: 'Verified user token missing valid UID claim.'
    });
    return {
      authenticated: false,
      statusCode: 401,
      code: 'INVALID_TOKEN',
      error: 'Kitambulisho cha mtumiaji hakikupatikana kwenye tokeni.'
    };
  }

  // 5. Verify Firebase Auth account exists and is NOT disabled via getUser(uid)
  let authUser: AuthenticatedFirebaseAuthUserRecord | null = null;
  if (authenticatedUserAuthLookupOverride) {
    try {
      authUser = await authenticatedUserAuthLookupOverride(resolvedUid);
    } catch (err: any) {
      const errCode = String(err?.code || err?.message || '');
      if (errCode.includes('user-not-found')) {
        authUser = null;
      } else {
        logDaktariSecurityEvent({
          requestId: reqId,
          action,
          outcome: 'ERROR',
          reasonCode: 'FIREBASE_AUTH_GET_USER_FAILED',
          safeSummary: 'Firebase Admin getUser lookup failed; failing closed.'
        });
        return {
          authenticated: false,
          statusCode: 503,
          code: 'AUTH_SERVICE_UNAVAILABLE',
          error: 'Imeshindwa kuthibitisha akaunti ya mtumiaji kwenye Firebase Auth (Fail-Closed).'
        };
      }
    }
  } else if (firebaseAdminAuthInstance) {
    try {
      const record = await firebaseAdminAuthInstance.getUser(resolvedUid);
      authUser = {
        uid: record.uid,
        email: record.email ?? null,
        emailVerified: record.emailVerified,
        disabled: record.disabled
      };
    } catch (err: any) {
      const errCode = String(err?.code || err?.message || '');
      if (errCode.includes('user-not-found')) {
        authUser = null;
      } else {
        logDaktariSecurityEvent({
          requestId: reqId,
          action,
          outcome: 'ERROR',
          reasonCode: 'FIREBASE_AUTH_GET_USER_FAILED',
          safeSummary: 'Firebase Admin getUser failed; failing closed.'
        });
        return {
          authenticated: false,
          statusCode: 503,
          code: 'AUTH_SERVICE_UNAVAILABLE',
          error: 'Imeshindwa kuthibitisha akaunti ya mtumiaji kwenye Firebase Auth (Fail-Closed).'
        };
      }
    }
  } else {
    logDaktariSecurityEvent({
      requestId: reqId,
      action,
      outcome: 'ERROR',
      reasonCode: 'FIREBASE_ADMIN_AUTH_UNAVAILABLE_FAIL_CLOSED',
      safeSummary: 'Firebase Admin Auth getUser unavailable; failing closed.'
    });
    return {
      authenticated: false,
      statusCode: 503,
      code: 'AUTH_SERVICE_UNAVAILABLE',
      error: 'Huduma ya Firebase Admin Auth haipatikani (Fail-Closed).'
    };
  }

  if (!authUser) {
    recordFailedAuthAttempt(clientKey, nowMs);
    logDaktariSecurityEvent({
      requestId: reqId,
      action,
      outcome: 'DENIED_403',
      reasonCode: 'USER_AUTH_ACCOUNT_NOT_FOUND',
      safeSummary: 'Verified UID does not exist in Firebase Auth.'
    });
    return {
      authenticated: false,
      statusCode: 403,
      code: 'USER_AUTH_ACCOUNT_NOT_FOUND',
      error: 'Akaunti ya mtumiaji haikupatikana kwenye mfumo wa uthibitisho.'
    };
  }

  if (authUser.uid !== resolvedUid) {
    recordFailedAuthAttempt(clientKey, nowMs);
    logDaktariSecurityEvent({
      requestId: reqId,
      action,
      outcome: 'DENIED_403',
      reasonCode: 'USER_IDENTITY_MISMATCH',
      safeSummary: 'Firebase Auth user record UID mismatch; failing closed.'
    });
    return {
      authenticated: false,
      statusCode: 403,
      code: 'USER_IDENTITY_MISMATCH',
      error: 'Utambulisho wa akaunti haukulingana.'
    };
  }

  if (authUser.disabled === true) {
    recordFailedAuthAttempt(clientKey, nowMs);
    logDaktariSecurityEvent({
      requestId: reqId,
      action,
      outcome: 'DENIED_403',
      reasonCode: 'USER_ACCOUNT_DISABLED',
      safeSummary: 'Disabled Firebase Auth user rejected.'
    });
    return {
      authenticated: false,
      statusCode: 403,
      code: 'USER_ACCOUNT_DISABLED',
      error: 'Akaunti ya mtumiaji imezuiwa (Disabled).'
    };
  }

  // 6. Verify authoritative /users/{uid} Firestore document exists & is active
  let userDoc: AuthenticatedUserFirestoreProfileDoc | null = null;
  if (authenticatedUserFirestoreReaderOverride) {
    try {
      userDoc = await authenticatedUserFirestoreReaderOverride(resolvedUid);
    } catch {
      logDaktariSecurityEvent({
        requestId: reqId,
        action,
        outcome: 'ERROR',
        reasonCode: 'USER_FIRESTORE_READ_FAILED',
        safeSummary: 'Authoritative /users/{uid} Firestore read failed; failing closed.'
      });
      return {
        authenticated: false,
        statusCode: 503,
        code: 'FIRESTORE_UNAVAILABLE',
        error: 'Huduma ya Firestore haipatikani kuthibitisha wasifu wa mtumiaji (Fail-Closed).'
      };
    }
  } else {
    const fsInit = initDaktariFirebaseAdminFirestore();
    if (!fsInit.available || !fsInit.firestore) {
      logDaktariSecurityEvent({
        requestId: reqId,
        action,
        outcome: 'ERROR',
        reasonCode: 'FIRESTORE_ADMIN_UNAVAILABLE_FAIL_CLOSED',
        safeSummary: 'Firebase Admin Firestore unavailable for /users/{uid} verification; failing closed.'
      });
      return {
        authenticated: false,
        statusCode: 503,
        code: 'FIRESTORE_UNAVAILABLE',
        error: 'Huduma ya Firestore haipatikani kuthibitisha wasifu wa mtumiaji (Fail-Closed).'
      };
    }
    try {
      const snap = await fsInit.firestore.collection('users').doc(resolvedUid).get();
      userDoc = snap.exists
        ? ((snap.data() as AuthenticatedUserFirestoreProfileDoc) ?? null)
        : null;
    } catch {
      logDaktariSecurityEvent({
        requestId: reqId,
        action,
        outcome: 'ERROR',
        reasonCode: 'USER_FIRESTORE_READ_FAILED',
        safeSummary: 'Firestore read of /users/{uid} failed; failing closed.'
      });
      return {
        authenticated: false,
        statusCode: 503,
        code: 'FIRESTORE_UNAVAILABLE',
        error: 'Imeshindwa kusoma wasifu wa mtumiaji kutoka Firestore (Fail-Closed).'
      };
    }
  }

  if (!userDoc) {
    recordFailedAuthAttempt(clientKey, nowMs);
    logDaktariSecurityEvent({
      requestId: reqId,
      action,
      outcome: 'DENIED_403',
      reasonCode: 'USER_PROFILE_NOT_FOUND',
      safeSummary: 'Authoritative /users/{uid} document not found.'
    });
    return {
      authenticated: false,
      statusCode: 403,
      code: 'USER_PROFILE_NOT_FOUND',
      error: 'Wasifu wa akaunti ya mtumiaji haikupatikana kwenye mfumo.'
    };
  }

  if (userDoc.disabled === true || userDoc.isSuspended === true) {
    recordFailedAuthAttempt(clientKey, nowMs);
    logDaktariSecurityEvent({
      requestId: reqId,
      action,
      outcome: 'DENIED_403',
      reasonCode: 'USER_ACCOUNT_DISABLED_OR_SUSPENDED',
      safeSummary: 'Disabled or suspended /users/{uid} account rejected.'
    });
    return {
      authenticated: false,
      statusCode: 403,
      code: 'USER_ACCOUNT_DISABLED_OR_SUSPENDED',
      error: 'Akaunti ya mtumiaji imezuiwa au imesimamishwa.'
    };
  }

  // Read-only role resolution — NEVER mutates /users/{uid} or grants privileged roles
  const resolvedRole =
    typeof userDoc.role === 'string' && userDoc.role.trim()
      ? userDoc.role.trim().toLowerCase()
      : 'farmer';
  const resolvedEmail =
    typeof authUser.email === 'string'
      ? authUser.email.trim().toLowerCase()
      : typeof verifiedClaims.email === 'string'
      ? verifiedClaims.email.trim().toLowerCase()
      : null;

  logDaktariSecurityEvent({
    requestId: reqId,
    action,
    outcome: 'ALLOWED',
    reasonCode: 'AUTHENTICATED_USER_VERIFIED',
    safeSummary: 'Authenticated Firebase user verified without role elevation.'
  });

  // Authoritative email verification status strictly from verified Firebase ID token AND Firebase Auth user record.
  // NEVER trusts Firestore `/users/{uid}.emailVerified`, request body, or custom headers.
  const tokenEmailVerified = verifiedClaims.email_verified === true;
  const authRecordEmailVerified =
    typeof authUser.emailVerified === 'boolean' ? authUser.emailVerified : true;

  return {
    authenticated: true,
    statusCode: 200,
    code: 'AUTHENTICATED',
    uid: resolvedUid,
    email: resolvedEmail,
    emailVerified: tokenEmailVerified && authRecordEmailVerified,
    role: resolvedRole,
    authTimeSeconds:
      typeof verifiedClaims.auth_time === 'number' ? verifiedClaims.auth_time : null
  };
}

// ============================================================================
// 5. PERSISTENCE ADAPTER & ATOMIC TRANSACTION ENGINE
// ============================================================================

export interface PrivateProfessionalCredentialsRecord {
  professionalId: string;
  currentEvidenceId: string | null;
  evidenceStatus: VerificationEvidenceStatus;
  evidenceEntries: ProfessionalCredentialEvidenceEntry[];
  evidenceSummary?: string | null;
  internalAdminNotes?: string | null;
  updatedByAdminUid: string;
  updatedAt: string;
}

export interface DaktariRegistryPersistenceAdapter {
  commitAtomicMutation: (params: {
    record: ProfessionalRegistryRecord;
    credentials?: PrivateProfessionalCredentialsRecord | null;
    auditEvent: ProfessionalRegistryAuditEvent;
  }) => Promise<void>;
}

export type DaktariRegistrySupportedPersistenceAdapter =
  | DaktariRegistryPersistenceAdapter
  | DurableDaktariRegistryPersistenceContract;

function isDurablePersistenceAdapter(
  adapter: DaktariRegistrySupportedPersistenceAdapter | null | undefined
): adapter is DurableDaktariRegistryPersistenceContract {
  return Boolean(
    adapter &&
      (adapter as DurableDaktariRegistryPersistenceContract).mode ===
        'SERVER_ONLY_DURABLE_ADAPTER' &&
      typeof (adapter as DurableDaktariRegistryPersistenceContract).createProfessionalAtomically ===
        'function' &&
      typeof (adapter as DurableDaktariRegistryPersistenceContract).updateProfessionalAtomically ===
        'function' &&
      typeof (adapter as DurableDaktariRegistryPersistenceContract).isReady === 'function'
  );
}

/**
 * Explicit test persistence adapter factory for automated test suites.
 * Never implicitly enabled; tests must explicitly call `setPersistenceAdapter(...)`.
 */
export function createExplicitTestPersistenceAdapter(
  optionsOrCallback?:
    | {
        onCommit?: (params: {
          record: ProfessionalRegistryRecord;
          credentials?: PrivateProfessionalCredentialsRecord | null;
          auditEvent: ProfessionalRegistryAuditEvent;
        }) => Promise<void> | void;
      }
    | ((params: {
        record: ProfessionalRegistryRecord;
        credentials?: PrivateProfessionalCredentialsRecord | null;
        auditEvent: ProfessionalRegistryAuditEvent;
      }) => Promise<void> | void)
): DaktariRegistryPersistenceAdapter {
  const onCommit =
    typeof optionsOrCallback === 'function' ? optionsOrCallback : optionsOrCallback?.onCommit;
  return {
    commitAtomicMutation: async (params) => {
      if (onCommit) {
        await onCommit(params);
      }
    }
  };
}

// ============================================================================
// 6. SERVER-SIDE PROFESSIONAL REGISTRY SERVICE
// ============================================================================

export interface ListProfessionalsQuery {
  category?: string;
  verificationStatus?: string;
  registrationStatus?: string;
  region?: string;
  district?: string;
  classification?: LegacyRecordClassification;
  includeDemo?: boolean;
  limit?: number;
  offset?: number;
}

export class DaktariRegistryBackendService {
  private records = new Map<string, ProfessionalRegistryRecord>();
  private privateCredentials = new Map<string, PrivateProfessionalCredentialsRecord>();
  private publicProjections = new Map<string, PublicDirectoryProfessionalDocument>();
  private verificationAuthorities = new Map<string, VerificationAuthorityConfig>();
  private authoritiesHydratedFromFirestore = false;
  private auditEvents: ProfessionalRegistryAuditEvent[] = [];
  private persistenceAdapter: DaktariRegistrySupportedPersistenceAdapter | null = null;
  private simulateAuditWriteFailure = false;
  private readinessState: DaktariRegistryReadinessState = 'INITIALIZING';
  private readinessSource: 'FIRESTORE_ADMIN' | 'TEST_ADAPTER' | 'NONE' = 'NONE';
  private lastHydratedAt: string | null = null;
  private lastReadinessTransitionAt: string = new Date().toISOString();
  private readinessReasonCode = 'AWAITING_INITIALIZATION';
  private readinessMessage = 'Daftari la wataalamu linaanzishwa.';

  public getReadinessStatus(): DaktariRegistryReadinessStatus {
    return {
      state: this.readinessState,
      ready: this.readinessState === 'READY',
      source: this.readinessSource,
      hydratedProfessionalCount: this.records.size,
      hydratedAuthorityCount: this.authoritiesHydratedFromFirestore
        ? this.verificationAuthorities.size
        : 0,
      lastHydratedAt: this.lastHydratedAt,
      lastTransitionAt: this.lastReadinessTransitionAt,
      reasonCode: this.readinessReasonCode,
      message: this.readinessMessage
    };
  }

  public isRegistryReady(): boolean {
    return this.readinessState === 'READY';
  }

  public setReadinessState(
    state: DaktariRegistryReadinessState,
    meta?: {
      reasonCode?: string;
      message?: string;
      source?: 'FIRESTORE_ADMIN' | 'TEST_ADAPTER' | 'NONE';
    }
  ): void {
    this.readinessState = state;
    this.lastReadinessTransitionAt = new Date().toISOString();
    if (meta?.reasonCode) this.readinessReasonCode = meta.reasonCode;
    if (meta?.message) this.readinessMessage = meta.message;
    if (meta?.source) this.readinessSource = meta.source;
  }

  /**
   * Clears hydrated runtime caches so stale in-memory data can never be served
   * when Firestore hydration fails or a post-startup Firestore outage occurs.
   */
  public clearHydratedRuntimeState(): void {
    this.records.clear();
    this.privateCredentials.clear();
    this.publicProjections.clear();
    this.verificationAuthorities.clear();
    this.authoritiesHydratedFromFirestore = false;
    this.lastHydratedAt = null;
  }

  /**
   * Marks the registry UNAVAILABLE after a post-startup Firestore outage and clears
   * stale in-memory state so public directory reads fail closed instead of falling back
   * to stale memory.
   */
  public markPersistenceUnavailable(reasonCode = 'POST_STARTUP_FIRESTORE_OUTAGE', message?: string): void {
    this.clearHydratedRuntimeState();
    this.setReadinessState('UNAVAILABLE', {
      reasonCode,
      message:
        message ||
        'Muunganisho wa Firestore umepotea; data ya zamani ya kumbukumbu imefutwa na daftari liko katika hali ya UNAVAILABLE.',
      source: this.persistenceAdapter && isDurablePersistenceAdapter(this.persistenceAdapter)
        ? 'FIRESTORE_ADMIN'
        : 'NONE'
    });
  }

  /**
   * Atomically replaces hydrated runtime professional and verification authority maps
   * from authoritative Firestore snapshots and transitions readiness to READY.
   * Preserves all existing statuses, IDs, expiry dates, subscriptions, and demo/legacy flags
   * without mutating any record, and never attaches private credentials or unique key hashes.
   */
  public applyAuthoritativeHydrationSnapshot(snapshot: {
    professionals: readonly ProfessionalRegistryRecord[];
    authorities: readonly VerificationAuthorityConfig[];
    publicProjections?: readonly PublicDirectoryProfessionalDocument[];
    hydratedAt: string;
  }): void {
    const nextRecords = new Map<string, ProfessionalRegistryRecord>();
    for (const prof of snapshot.professionals) {
      if (!prof || typeof prof.professionalId !== 'string' || !prof.professionalId.trim()) {
        continue;
      }
      const cleanRecord: Record<string, any> = { ...prof };
      delete cleanRecord.credentials;
      delete cleanRecord.privateCredentials;
      delete cleanRecord.evidenceEntries;
      delete cleanRecord.currentEvidenceId;
      delete cleanRecord.evidenceSummary;
      delete cleanRecord.internalAdminNotes;
      delete cleanRecord.documentReferenceCode;
      delete cleanRecord.keyHash;
      delete cleanRecord.keyId;
      delete cleanRecord.uniqueKeyId;
      delete cleanRecord.uniqueRegistryKey;
      delete cleanRecord.canonicalCompositeKey;
      nextRecords.set(prof.professionalId, cleanRecord as ProfessionalRegistryRecord);
    }

    const nextAuthorities = new Map<string, VerificationAuthorityConfig>();
    for (const auth of snapshot.authorities) {
      if (!auth || typeof auth.authorityId !== 'string' || !auth.authorityId.trim()) {
        continue;
      }
      nextAuthorities.set(auth.authorityId, {
        ...auth,
        applicableCategories: Array.isArray(auth.applicableCategories)
          ? [...auth.applicableCategories]
          : []
      });
    }

    const nextProjections = new Map<string, PublicDirectoryProfessionalDocument>();
    if (Array.isArray(snapshot.publicProjections)) {
      for (const proj of snapshot.publicProjections) {
        if (proj && typeof proj.professionalId === 'string' && proj.professionalId.trim()) {
          nextProjections.set(proj.professionalId, {
            ...proj,
            serviceArea: { ...proj.serviceArea },
            livestockSpecialties: [...proj.livestockSpecialties],
            services: [...proj.services]
          });
        }
      }
    }

    this.records = nextRecords;
    this.verificationAuthorities = nextAuthorities;
    this.publicProjections = nextProjections;
    this.authoritiesHydratedFromFirestore = true;
    this.lastHydratedAt = snapshot.hydratedAt;
    this.setReadinessState('READY', {
      reasonCode: 'HYDRATION_COMPLETED',
      message: 'Daftari la wataalamu liko tayari baada ya kupakia data kutoka Firestore.',
      source: 'FIRESTORE_ADMIN'
    });
  }

  public getPublicProjectionSnapshot(
    professionalId: string
  ): PublicDirectoryProfessionalDocument | null {
    const existing = this.publicProjections.get(professionalId);
    if (!existing) return null;
    return {
      ...existing,
      serviceArea: { ...existing.serviceArea },
      livestockSpecialties: [...existing.livestockSpecialties],
      services: [...existing.services]
    };
  }

  public listPublicProjectionSnapshots(): PublicDirectoryProfessionalDocument[] {
    return Array.from(this.publicProjections.values()).map((proj) => ({
      ...proj,
      serviceArea: { ...proj.serviceArea },
      livestockSpecialties: [...proj.livestockSpecialties],
      services: [...proj.services]
    }));
  }

  /**
   * Reconciles `/publicDirectoryProfessionals` against the authoritative internal
   * `/professionals` records, `/verificationAuthorities`, accepted credentials, and `referenceTime`.
   *
   * Used when:
   * - A verification authority changes status (e.g. ACTIVE -> INACTIVE/UNCONFIGURED)
   * - Verification or platform subscription expires
   * - Server runs scheduled or post-hydration projection consistency verification
   *
   * Fails closed on directory exposure if any projection write/delete fails.
   */
  public async reconcilePublicDirectoryProjections(options?: {
    referenceTime?: FirestoreTimestampValue;
    policy?: ProfessionalEligibilityPolicy;
    professionalIds?: string[];
  }): Promise<PublicProjectionRebuildSummary> {
    this.assertRegistryReadyForRead();
    const effectivePolicy = this.getAuthoritativePolicy(options?.policy);
    const nowIso =
      options?.referenceTime !== undefined
        ? new Date(parseFirestoreTimestampToMs(options.referenceTime) ?? Date.now()).toISOString()
        : new Date().toISOString();

    const targetIds =
      Array.isArray(options?.professionalIds) && options!.professionalIds.length > 0
        ? options!.professionalIds
        : Array.from(new Set([...this.records.keys(), ...this.publicProjections.keys()]));

    let rebuiltEligibleCount = 0;
    let removedStaleCount = 0;
    let failedCount = 0;

    const durableAdapter =
      this.persistenceAdapter && isDurablePersistenceAdapter(this.persistenceAdapter)
        ? this.persistenceAdapter
        : null;

    for (const profId of targetIds) {
      const record = this.records.get(profId);
      const requireAcceptedEvidence = effectivePolicy?.requireAcceptedEvidence !== false;
      const credCheck =
        record && requireAcceptedEvidence
          ? this.hasValidAcceptedCredentialEvidence(profId, record, { policy: effectivePolicy })
          : { valid: Boolean(record) };

      const buildRes = buildAuthoritativePublicDirectoryProjection(record, {
        hasAcceptedCredentialEvidence: credCheck.valid,
        referenceTime: options?.referenceTime,
        policy: effectivePolicy,
        nowIso
      });
      const syncInput = buildProjectionSyncInput(buildRes);

      if (
        durableAdapter &&
        typeof durableAdapter.syncPublicDirectoryProjectionAtomically === 'function'
      ) {
        const syncRes = await durableAdapter.syncPublicDirectoryProjectionAtomically(
          profId,
          syncInput
        );
        if (syncRes.ok === false) {
          failedCount += 1;
          // Fail closed for directory exposure: never keep a potentially stale projection visible
          this.publicProjections.delete(profId);
          logDaktariSecurityEvent({
            requestId: generateRequestId(),
            action: 'RECONCILE_PUBLIC_PROJECTION',
            professionalId: profId,
            actorAdminUid: null,
            outcome: 'ERROR',
            reasonCode: syncRes.errorCode,
            safeSummary: `Public directory projection sync failed for ${profId}; failed closed.`
          });
          if (syncRes.errorCode === 'PERSISTENCE_UNAVAILABLE') {
            this.markPersistenceUnavailable('POST_STARTUP_FIRESTORE_OUTAGE', syncRes.message);
            throw new DaktariRegistryHttpError(503, 'PERSISTENCE_UNAVAILABLE', syncRes.message);
          }
          throw new DaktariRegistryHttpError(
            syncRes.httpStatus,
            syncRes.errorCode,
            syncRes.message
          );
        }
        if (syncRes.action === 'DELETED') {
          removedStaleCount += 1;
        }
      } else if (syncInput.action === 'DELETE' && this.publicProjections.has(profId)) {
        removedStaleCount += 1;
      }

      if (buildRes.eligible) {
        this.publicProjections.set(profId, buildRes.projection);
        rebuiltEligibleCount += 1;
      } else {
        this.publicProjections.delete(profId);
      }
    }

    return {
      rebuiltEligibleCount,
      removedStaleCount,
      failedCount,
      rebuiltAt: nowIso
    };
  }

  /**
   * Updates an authoritative verification authority configuration in runtime state and
   * immediately reconciles all affected `/publicDirectoryProfessionals` projections so
   * deactivating an authority (ACTIVE -> INACTIVE / UNCONFIGURED) removes affected
   * professionals from the public directory atomically.
   */
  public async updateVerificationAuthorityConfig(
    actorAdminUid: string,
    authorityConfig: VerificationAuthorityConfig,
    options?: { referenceTime?: FirestoreTimestampValue }
  ): Promise<{
    authority: VerificationAuthorityConfig;
    reconciliation: PublicProjectionRebuildSummary;
  }> {
    if (!actorAdminUid || !VALID_ID_REGEX.test(actorAdminUid)) {
      throw new DaktariRegistryHttpError(
        401,
        'INVALID_ACTOR_UID',
        'Verified server-side actorAdminUid is required.'
      );
    }
    this.assertRegistryReadyForRead();

    if (!this.authoritiesHydratedFromFirestore) {
      for (const defAuth of DEFAULT_VERIFICATION_AUTHORITY_CONFIGS) {
        this.verificationAuthorities.set(defAuth.authorityId, {
          ...defAuth,
          applicableCategories: [...defAuth.applicableCategories]
        });
      }
      this.authoritiesHydratedFromFirestore = true;
    }

    const updatedAuthority: VerificationAuthorityConfig = {
      ...authorityConfig,
      applicableCategories: [...authorityConfig.applicableCategories],
      updatedAt:
        options?.referenceTime !== undefined
          ? new Date(parseFirestoreTimestampToMs(options.referenceTime) ?? Date.now()).toISOString()
          : new Date().toISOString()
    };

    const previousAuthority = this.verificationAuthorities.get(updatedAuthority.authorityId);
    this.verificationAuthorities.set(updatedAuthority.authorityId, updatedAuthority);

    try {
      const reconciliation = await this.reconcilePublicDirectoryProjections({
        referenceTime: options?.referenceTime
      });
      return { authority: updatedAuthority, reconciliation };
    } catch (err) {
      // Fail closed on directory exposure and restore authority snapshot if persistence remained READY
      if (this.readinessState === 'READY') {
        if (previousAuthority) {
          this.verificationAuthorities.set(updatedAuthority.authorityId, previousAuthority);
        } else {
          this.verificationAuthorities.delete(updatedAuthority.authorityId);
        }
      }
      throw err;
    }
  }

  /**
   * Returns hydrated Firestore verification authorities when hydrated, or canonical
   * defaults when running in non-hydrated standalone unit test mode.
   */
  public getVerificationAuthorities(): VerificationAuthorityConfig[] {
    if (this.authoritiesHydratedFromFirestore) {
      return Array.from(this.verificationAuthorities.values()).map((a) => ({
        ...a,
        applicableCategories: [...a.applicableCategories]
      }));
    }
    return DEFAULT_VERIFICATION_AUTHORITY_CONFIGS.map((a) => ({
      ...a,
      applicableCategories: [...a.applicableCategories]
    }));
  }

  private getAuthoritativePolicy(
    policy?: ProfessionalEligibilityPolicy
  ): ProfessionalEligibilityPolicy | undefined {
    if (policy?.authorities) {
      return policy;
    }
    if (this.authoritiesHydratedFromFirestore) {
      return {
        ...policy,
        authorities: this.getVerificationAuthorities()
      };
    }
    return policy;
  }

  /**
   * Fail-closed readiness guard for registry reads and mutations.
   * Ensures requests before READY (INITIALIZING), after failed hydration (HYDRATION_FAILED),
   * or during Firestore outage (UNAVAILABLE) receive HTTP 503 instead of stale memory.
   */
  public assertRegistryReadyForRead(): void {
    if (
      this.persistenceAdapter &&
      isDurablePersistenceAdapter(this.persistenceAdapter) &&
      !this.persistenceAdapter.isReady()
    ) {
      throw new DaktariRegistryHttpError(
        503,
        'PERSISTENCE_UNAVAILABLE',
        'Huduma ya hifadhidata ya daftari la wataalamu haipatikani kwa sasa (PERSISTENCE_UNAVAILABLE).'
      );
    }
    if (this.readinessState === 'READY') {
      return;
    }
    if (this.readinessState === 'INITIALIZING') {
      throw new DaktariRegistryHttpError(
        503,
        'REGISTRY_INITIALIZING',
        'Daftari la wataalamu bado linaanzishwa kutoka hifadhidata. Tafadhali jaribu tena baada ya muda mfupi.'
      );
    }
    if (this.readinessState === 'HYDRATION_FAILED') {
      throw new DaktariRegistryHttpError(
        503,
        'REGISTRY_HYDRATION_FAILED',
        'Imeshindwa kupakia daftari la wataalamu kutoka hifadhidata (HYDRATION_FAILED). Hakuna data ya zamani inayotolewa.'
      );
    }
    throw new DaktariRegistryHttpError(
      503,
      'PERSISTENCE_UNAVAILABLE',
      'Huduma ya daftari la wataalamu haipatikani kwa sasa (PERSISTENCE_UNAVAILABLE).'
    );
  }

  public setPersistenceAdapter(
    adapter: DaktariRegistrySupportedPersistenceAdapter | null,
    options?: { requireHydration?: boolean }
  ): void {
    this.persistenceAdapter = adapter;
    if (!adapter || (isDurablePersistenceAdapter(adapter) && !adapter.isReady())) {
      this.setReadinessState('UNAVAILABLE', {
        reasonCode: 'PERSISTENCE_UNAVAILABLE',
        message: 'Huduma ya kuhifadhi kumbukumbu za daftari haipatikani kwa sasa.',
        source: 'NONE'
      });
      return;
    }

    const source = isDurablePersistenceAdapter(adapter) ? 'FIRESTORE_ADMIN' : 'TEST_ADAPTER';
    if (options?.requireHydration === true) {
      this.setReadinessState('INITIALIZING', {
        reasonCode: 'AWAITING_HYDRATION',
        message: 'Daftari la wataalamu linasubiri upakiaji wa data kutoka Firestore.',
        source
      });
      return;
    }

    this.setReadinessState('READY', {
      reasonCode: 'ADAPTER_READY',
      message: 'Registry persistence adapter iko tayari.',
      source
    });
  }

  public hasPersistenceAdapter(): boolean {
    if (!this.persistenceAdapter) return false;
    if (isDurablePersistenceAdapter(this.persistenceAdapter)) {
      return this.persistenceAdapter.isReady();
    }
    return typeof this.persistenceAdapter.commitAtomicMutation === 'function';
  }

  /**
   * Read-only accessor returning the active server-only durable Firestore persistence
   * adapter (or `null` if unavailable). Used by Phase 1D Step 3 HTTP routes so all
   * account-link reads and transactions go straight to authoritative Firestore.
   */
  public getDurablePersistenceAdapter(): DurableDaktariRegistryPersistenceContract | null {
    if (this.persistenceAdapter && isDurablePersistenceAdapter(this.persistenceAdapter)) {
      return this.persistenceAdapter;
    }
    return null;
  }

  /**
   * Test hook to verify that if an atomic audit write fails,
   * the corresponding registry mutation is rolled back and never committed.
   */
  public setSimulateAuditWriteFailure(shouldFail: boolean): void {
    this.simulateAuditWriteFailure = shouldFail;
  }

  public resetStoreForTesting(): void {
    this.records.clear();
    this.privateCredentials.clear();
    this.publicProjections.clear();
    this.verificationAuthorities.clear();
    this.authoritiesHydratedFromFirestore = false;
    this.auditEvents = [];
    this.lastHydratedAt = null;
    this.simulateAuditWriteFailure = false;
  }

  public cacheRecordFromFirestore(raw: Record<string, any>): ProfessionalRegistryRecord {
    const mapped = mapLegacyRecordToRegistryRecord(raw);
    this.records.set(mapped.professionalId, mapped);
    return mapped;
  }

  /**
   * Test-only helper to inject a malformed or mismatched credential record so tests can
   * verify that `acceptCredentialEvidence`, `grantVerification`, and public queries fail closed.
   */
  public setRawCredentialRecordForTesting(
    keyProfessionalId: string,
    rawCred: PrivateProfessionalCredentialsRecord | null
  ): void {
    if (rawCred === null) {
      this.privateCredentials.delete(keyProfessionalId);
    } else {
      this.privateCredentials.set(keyProfessionalId, rawCred);
    }
  }

  public getAuditEventsForProfessional(professionalId: string): ProfessionalRegistryAuditEvent[] {
    return this.auditEvents
      .filter((e) => e.professionalId === professionalId)
      .sort((a, b) => String(b.timestamp).localeCompare(String(a.timestamp)));
  }

  public getAllAuditEvents(): ProfessionalRegistryAuditEvent[] {
    return [...this.auditEvents];
  }

  private cloneCredentialsRecord(
    cred: PrivateProfessionalCredentialsRecord
  ): PrivateProfessionalCredentialsRecord {
    return {
      ...cred,
      evidenceEntries: Array.isArray(cred.evidenceEntries)
        ? cred.evidenceEntries.map((entry) => ({ ...entry }))
        : []
    };
  }

  /**
   * Step 3.5 Corrective Fix:
   * Because cold-start hydration intentionally skips bulk-loading `/professionalCredentials`,
   * admin operations that inspect or mutate a single professional's credentials after a
   * server restart must load that single credential document on demand from the durable
   * Firestore adapter (never bulk-reading the collection) and fail closed (HTTP 503) on outage.
   */
  private async ensurePrivateCredentialsLoaded(
    professionalId: string
  ): Promise<PrivateProfessionalCredentialsRecord | null> {
    const cached = this.privateCredentials.get(professionalId);
    if (cached) {
      return this.cloneCredentialsRecord(cached);
    }

    const adapter = this.persistenceAdapter;
    if (
      !adapter ||
      !isDurablePersistenceAdapter(adapter) ||
      typeof adapter.getCredentialsByProfessionalId !== 'function'
    ) {
      return null;
    }

    if (!adapter.isReady()) {
      throw new DaktariRegistryHttpError(
        503,
        'PERSISTENCE_UNAVAILABLE',
        'Hifadhidata ya Firestore Admin haipatikani kupata rekodi ya vyeti (PERSISTENCE_UNAVAILABLE).'
      );
    }

    try {
      const liveCred = await adapter.getCredentialsByProfessionalId(professionalId);
      if (liveCred) {
        const cloned = this.cloneCredentialsRecord(liveCred);
        this.privateCredentials.set(professionalId, cloned);
        return this.cloneCredentialsRecord(cloned);
      }
      return null;
    } catch {
      this.markPersistenceUnavailable(
        'ON_DEMAND_CREDENTIALS_READ_FAILED',
        'Imeshindwa kusoma rekodi binafsi ya vyeti kutoka Firestore; maombi yamekataliwa kwa usalama.'
      );
      throw new DaktariRegistryHttpError(
        503,
        'PERSISTENCE_UNAVAILABLE',
        'Imeshindwa kusoma rekodi ya vyeti kutoka Firestore (PERSISTENCE_UNAVAILABLE).'
      );
    }
  }

  /**
   * Validates that a real, well-formed, accepted credential evidence entry exists in
   * `privateCredentials`, is associated with `professionalId`, and supports the
   * professional's category, verification authority, registration number, and expiry date.
   */
  public hasValidAcceptedCredentialEvidence(
    professionalId: string,
    record: Partial<ProfessionalRegistryRecord> | null | undefined,
    options?: {
      policy?: ProfessionalEligibilityPolicy;
      overrideCredentials?: PrivateProfessionalCredentialsRecord | null;
    }
  ): {
    valid: boolean;
    reasonCode: string;
    entry?: ProfessionalCredentialEvidenceEntry;
  } {
    if (!professionalId || !record || typeof record !== 'object') {
      return { valid: false, reasonCode: 'INVALID_PROFESSIONAL_RECORD' };
    }

    if (record.verificationEvidenceStatus !== 'ACCEPTED') {
      return { valid: false, reasonCode: 'RECORD_EVIDENCE_STATUS_NOT_ACCEPTED' };
    }

    const cred =
      options?.overrideCredentials !== undefined
        ? options.overrideCredentials
        : this.privateCredentials.get(professionalId);
    if (!cred || typeof cred !== 'object') {
      return { valid: false, reasonCode: 'MISSING_CREDENTIAL_RECORD' };
    }

    if (cred.professionalId !== professionalId) {
      return { valid: false, reasonCode: 'CREDENTIAL_PROFESSIONAL_ID_MISMATCH' };
    }

    if (cred.evidenceStatus !== 'ACCEPTED') {
      return { valid: false, reasonCode: 'CREDENTIAL_STATUS_NOT_ACCEPTED' };
    }

    if (
      typeof cred.currentEvidenceId !== 'string' ||
      !cred.currentEvidenceId.trim() ||
      !Array.isArray(cred.evidenceEntries) ||
      cred.evidenceEntries.length === 0
    ) {
      return { valid: false, reasonCode: 'MISSING_CURRENT_EVIDENCE_ENTRY' };
    }

    const activeEntry = cred.evidenceEntries.find(
      (e) => e && e.evidenceId === cred.currentEvidenceId
    );
    if (!activeEntry || typeof activeEntry !== 'object') {
      return { valid: false, reasonCode: 'CURRENT_EVIDENCE_ENTRY_NOT_FOUND' };
    }

    if (activeEntry.professionalId !== professionalId) {
      return { valid: false, reasonCode: 'EVIDENCE_ENTRY_PROFESSIONAL_ID_MISMATCH' };
    }

    if (activeEntry.status !== 'ACCEPTED' || activeEntry.invalidatedAt) {
      return { valid: false, reasonCode: 'EVIDENCE_ENTRY_NOT_ACCEPTED_OR_INVALIDATED' };
    }

    if (
      !isValidCredentialEvidenceType(activeEntry.evidenceType) ||
      typeof activeEntry.documentReferenceCode !== 'string' ||
      activeEntry.documentReferenceCode.trim().length < 3 ||
      /^(https?:\/\/|data:|blob:|gs:\/\/)/i.test(activeEntry.documentReferenceCode.trim()) ||
      typeof activeEntry.reviewedByAdminUid !== 'string' ||
      !activeEntry.reviewedByAdminUid.trim() ||
      typeof activeEntry.reviewedAt !== 'string' ||
      parseFirestoreTimestampToMs(activeEntry.reviewedAt) === null
    ) {
      return { valid: false, reasonCode: 'MALFORMED_ACCEPTED_EVIDENCE_ENTRY' };
    }

    if (
      record.professionalCategory &&
      activeEntry.supportedCategory !== record.professionalCategory
    ) {
      return { valid: false, reasonCode: 'EVIDENCE_CATEGORY_MISMATCH' };
    }

    if (record.verificationAuthority && record.authorityRegistrationNumber) {
      const recordKey = normalizeAuthorityRegistrationKey(
        record.verificationAuthority,
        record.authorityRegistrationNumber
      );
      const evidenceKey = normalizeAuthorityRegistrationKey(
        activeEntry.verificationAuthority,
        activeEntry.authorityRegistrationNumber
      );
      if (!recordKey || !evidenceKey || recordKey !== evidenceKey) {
        return { valid: false, reasonCode: 'EVIDENCE_AUTHORITY_OR_REG_NUMBER_MISMATCH' };
      }
    }

    // Fail-closed Verification Expiry Integrity Check (Blocker 2A):
    // 1. Validate any present expiry values first (empty, unparseable, or unsupported values fail closed).
    // 2. Determine whether expiry is required by category/authority policy.
    // 3. If expiry is required: both evidence expiry and record expiry MUST be present, valid, and equal.
    // 4. If expiry is not required: null/null is allowed, one-sided null is rejected, and if both are present they must match.
    const rawEntryExpiry = activeEntry.supportedVerificationExpiryDate;
    const rawRecordExpiry = record.verificationExpiryDate;

    const hasEntryExpiry = rawEntryExpiry !== null && rawEntryExpiry !== undefined;
    const hasRecordExpiry = rawRecordExpiry !== null && rawRecordExpiry !== undefined;

    let entryExpMs: number | null = null;
    if (hasEntryExpiry) {
      if (typeof rawEntryExpiry === 'string' && rawEntryExpiry.trim() === '') {
        return { valid: false, reasonCode: 'INVALID_VERIFICATION_EXPIRY' };
      }
      entryExpMs = parseFirestoreTimestampToMs(rawEntryExpiry);
      if (entryExpMs === null) {
        return { valid: false, reasonCode: 'INVALID_VERIFICATION_EXPIRY' };
      }
    }

    let recordExpMs: number | null = null;
    if (hasRecordExpiry) {
      if (typeof rawRecordExpiry === 'string' && rawRecordExpiry.trim() === '') {
        return { valid: false, reasonCode: 'INVALID_VERIFICATION_EXPIRY' };
      }
      recordExpMs = parseFirestoreTimestampToMs(rawRecordExpiry);
      if (recordExpMs === null) {
        return { valid: false, reasonCode: 'INVALID_VERIFICATION_EXPIRY' };
      }
    }

    const expiryRequired = isVerificationExpiryRequiredByPolicy({
      category: record.professionalCategory ?? activeEntry.supportedCategory,
      authorityId: record.verificationAuthority ?? activeEntry.verificationAuthority,
      policy: options?.policy
    });

    if (expiryRequired) {
      if (!hasEntryExpiry || !hasRecordExpiry) {
        return { valid: false, reasonCode: 'EVIDENCE_EXPIRY_REQUIRED' };
      }
      if (entryExpMs !== recordExpMs) {
        return { valid: false, reasonCode: 'EVIDENCE_EXPIRY_MISMATCH' };
      }
    } else {
      if (hasEntryExpiry !== hasRecordExpiry) {
        return { valid: false, reasonCode: 'EVIDENCE_EXPIRY_MISMATCH' };
      }
      if (hasEntryExpiry && hasRecordExpiry && entryExpMs !== recordExpMs) {
        return { valid: false, reasonCode: 'EVIDENCE_EXPIRY_MISMATCH' };
      }
    }

    return {
      valid: true,
      reasonCode: 'VALID_ACCEPTED_CREDENTIAL_EVIDENCE',
      entry: { ...activeEntry }
    };
  }

  /**
   * Executes a registry mutation and its append-only audit event atomically.
   *
   * Fail-closed invariants (Blocker 1A):
   * - If `this.persistenceAdapter === null` or unconfigured, immediately rejects with
   *   HTTP 503 (`PERSISTENCE_UNAVAILABLE`) without mutating `records`, `privateCredentials`, or `auditEvents`.
   * - If audit validation or adapter commit fails, restores all state and aborts.
   */
  private async executeAtomicMutation(params: {
    actorAdminUid: string;
    professionalId: string;
    operation?: 'CREATE' | 'UPDATE';
    evidenceId?: string | null;
    action?: string | null;
    eventType: ProfessionalRegistryAuditEventType;
    reason: string;
    changedFields: string[];
    previousValues?: Record<string, unknown>;
    newValues?: Record<string, unknown>;
    nextRecord: ProfessionalRegistryRecord;
    nextCredentials?: PrivateProfessionalCredentialsRecord | null;
  }): Promise<{
    record: ProfessionalRegistryRecord;
    auditEvent: ProfessionalRegistryAuditEvent;
  }> {
    if (!params.actorAdminUid || !VALID_ID_REGEX.test(params.actorAdminUid)) {
      throw new DaktariRegistryHttpError(
        401,
        'INVALID_ACTOR_UID',
        'Verified server-side actorAdminUid is required.'
      );
    }

    if (!this.hasPersistenceAdapter() || !this.persistenceAdapter) {
      throw new DaktariRegistryHttpError(
        503,
        'PERSISTENCE_UNAVAILABLE',
        'Huduma ya kuhifadhi kumbukumbu za daftari haipatikani kwa sasa (PERSISTENCE_UNAVAILABLE). Hakuna mabadiliko yaliyohifadhiwa.'
      );
    }

    this.assertRegistryReadyForRead();

    const nowIso = new Date().toISOString();
    const auditEvent: ProfessionalRegistryAuditEvent = {
      eventId: `aud_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`,
      professionalId: params.professionalId,
      ...(params.evidenceId !== undefined ? { evidenceId: params.evidenceId } : {}),
      ...(params.action !== undefined ? { action: params.action } : { action: params.eventType }),
      actorAdminUid: params.actorAdminUid,
      eventType: params.eventType,
      timestamp: nowIso,
      reason: params.reason.trim(),
      changedFields: params.changedFields.filter((f) => !isForbiddenAuditFieldKey(f)),
      previousValues: sanitizeAuditValueMap(params.previousValues),
      newValues: sanitizeAuditValueMap(params.newValues)
    };

    const validation = validateRegistryAuditEvent(auditEvent);
    if (!validation.valid) {
      throw new DaktariRegistryHttpError(
        400,
        'AUDIT_CONTRACT_VIOLATION',
        `Audit validation failed: ${validation.errors.join('; ')}`
      );
    }

    // Snapshot previous state for atomic rollback if audit or adapter write fails
    const prevRecord = this.records.get(params.professionalId)
      ? { ...this.records.get(params.professionalId)! }
      : undefined;
    const effectiveOperation: 'CREATE' | 'UPDATE' =
      params.operation ?? (prevRecord ? 'UPDATE' : 'CREATE');
    if (
      effectiveOperation === 'UPDATE' &&
      params.nextCredentials === undefined &&
      !this.privateCredentials.has(params.professionalId)
    ) {
      await this.ensurePrivateCredentialsLoaded(params.professionalId);
    }
    const prevCred = this.privateCredentials.get(params.professionalId)
      ? this.cloneCredentialsRecord(this.privateCredentials.get(params.professionalId)!)
      : undefined;
    const prevProjection = this.publicProjections.get(params.professionalId)
      ? {
          ...this.publicProjections.get(params.professionalId)!,
          serviceArea: { ...this.publicProjections.get(params.professionalId)!.serviceArea },
          livestockSpecialties: [
            ...this.publicProjections.get(params.professionalId)!.livestockSpecialties
          ],
          services: [...this.publicProjections.get(params.professionalId)!.services]
        }
      : undefined;
    const prevAuditLen = this.auditEvents.length;

    // Compute authoritative public directory projection sync strictly from Option A eligibility
    const effectivePolicy = this.getAuthoritativePolicy();
    const candidateCredForProjection =
      params.nextCredentials !== undefined ? params.nextCredentials : prevCred ?? null;
    const evidenceCheckForProjection = this.hasValidAcceptedCredentialEvidence(
      params.professionalId,
      params.nextRecord,
      {
        policy: effectivePolicy,
        overrideCredentials: candidateCredForProjection
      }
    );
    const projectionBuild = buildAuthoritativePublicDirectoryProjection(params.nextRecord, {
      hasAcceptedCredentialEvidence: evidenceCheckForProjection.valid,
      policy: effectivePolicy,
      nowIso
    });
    const publicProjectionSync = buildProjectionSyncInput(projectionBuild);

    try {
      if (this.simulateAuditWriteFailure) {
        throw new Error('SIMULATED_ATOMIC_AUDIT_WRITE_FAILURE');
      }

      if (isDurablePersistenceAdapter(this.persistenceAdapter)) {
        if (effectiveOperation === 'CREATE') {
          let uniqueRegistryKey: ProfessionalUniqueRegistryKey | null = null;
          if (
            params.nextRecord.verificationAuthority &&
            params.nextRecord.authorityRegistrationNumber
          ) {
            const builtKey = buildProfessionalUniqueRegistryKeyRecord({
              keyInput: {
                verificationAuthority: params.nextRecord.verificationAuthority,
                professionalCategory: params.nextRecord.professionalCategory,
                authorityRegistrationNumber: params.nextRecord.authorityRegistrationNumber
              },
              professionalId: params.professionalId,
              timestamp: nowIso,
              actorAdminUid: params.actorAdminUid,
              status: 'ACTIVE'
            });
            if (builtKey.ok === false) {
              throw new DaktariRegistryHttpError(400, builtKey.errorCode, builtKey.message);
            }
            uniqueRegistryKey = builtKey.record;
          }

          const commitResult = await this.persistenceAdapter.createProfessionalAtomically({
            professional: params.nextRecord,
            credentials: params.nextCredentials ?? null,
            auditEvent,
            uniqueRegistryKey,
            publicProjectionSync
          });
          if (commitResult.ok === false) {
            if (commitResult.errorCode === 'PERSISTENCE_UNAVAILABLE') {
              this.markPersistenceUnavailable('POST_STARTUP_FIRESTORE_OUTAGE', commitResult.message);
            }
            throw new DaktariRegistryHttpError(
              commitResult.httpStatus,
              commitResult.errorCode,
              commitResult.message
            );
          }
        } else {
          let prevKeyId: string | null = null;
          if (prevRecord?.verificationAuthority && prevRecord?.authorityRegistrationNumber) {
            const prevKeyRes = generateProfessionalUniqueRegistryKey({
              verificationAuthority: prevRecord.verificationAuthority,
              professionalCategory: prevRecord.professionalCategory,
              authorityRegistrationNumber: prevRecord.authorityRegistrationNumber
            });
            if (prevKeyRes.ok) {
              prevKeyId = prevKeyRes.documentId;
            }
          }

          let nextKeyRecord: ProfessionalUniqueRegistryKey | null = null;
          if (
            params.nextRecord.verificationAuthority &&
            params.nextRecord.authorityRegistrationNumber
          ) {
            const builtNextKey = buildProfessionalUniqueRegistryKeyRecord({
              keyInput: {
                verificationAuthority: params.nextRecord.verificationAuthority,
                professionalCategory: params.nextRecord.professionalCategory,
                authorityRegistrationNumber: params.nextRecord.authorityRegistrationNumber
              },
              professionalId: params.professionalId,
              timestamp: nowIso,
              actorAdminUid: params.actorAdminUid,
              status: 'ACTIVE'
            });
            if (builtNextKey.ok === false) {
              throw new DaktariRegistryHttpError(
                400,
                builtNextKey.errorCode,
                builtNextKey.message
              );
            }
            nextKeyRecord = builtNextKey.record;
          }

          const nextKeyId = nextKeyRecord?.keyId ?? null;
          const uniqueRegistryKeyTransition: RegistryUniqueKeyTransition | null =
            prevKeyId !== nextKeyId
              ? {
                  releasePreviousKeyId: prevKeyId,
                  reserveNewKey: nextKeyRecord
                }
              : null;

          const commitResult = await this.persistenceAdapter.updateProfessionalAtomically({
            professional: params.nextRecord,
            credentials: params.nextCredentials ?? null,
            auditEvent,
            uniqueRegistryKeyTransition,
            publicProjectionSync,
            expectedPreviousUpdatedAt: prevRecord?.updatedAt ?? null
          });
          if (commitResult.ok === false) {
            if (commitResult.errorCode === 'PERSISTENCE_UNAVAILABLE') {
              this.markPersistenceUnavailable('POST_STARTUP_FIRESTORE_OUTAGE', commitResult.message);
            }
            throw new DaktariRegistryHttpError(
              commitResult.httpStatus,
              commitResult.errorCode,
              commitResult.message
            );
          }
        }
      } else {
        await this.persistenceAdapter.commitAtomicMutation({
          record: params.nextRecord,
          credentials: params.nextCredentials,
          auditEvent
        });
      }

      this.records.set(params.professionalId, { ...params.nextRecord });
      if (params.nextCredentials) {
        this.privateCredentials.set(
          params.professionalId,
          this.cloneCredentialsRecord(params.nextCredentials)
        );
      }
      if (projectionBuild.eligible) {
        this.publicProjections.set(params.professionalId, projectionBuild.projection);
      } else {
        this.publicProjections.delete(params.professionalId);
      }
      this.auditEvents.push(auditEvent);

      return {
        record: { ...params.nextRecord },
        auditEvent
      };
    } catch (err: any) {
      // Atomic Rollback: restore previous state ONLY if persistence is still available.
      // On a post-startup Firestore outage (`PERSISTENCE_UNAVAILABLE`), stale memory remains cleared!
      if (this.readinessState === 'READY') {
        if (prevRecord) {
          this.records.set(params.professionalId, prevRecord);
        } else {
          this.records.delete(params.professionalId);
        }
        if (prevCred) {
          this.privateCredentials.set(params.professionalId, prevCred);
        } else {
          this.privateCredentials.delete(params.professionalId);
        }
        // Fail closed for public directory exposure when a revocation/ineligible transition failed
        if (projectionBuild.eligible === false) {
          this.publicProjections.delete(params.professionalId);
        } else if (prevProjection) {
          this.publicProjections.set(params.professionalId, prevProjection);
        } else {
          this.publicProjections.delete(params.professionalId);
        }
      }
      this.auditEvents.length = prevAuditLen;

      logDaktariSecurityEvent({
        requestId: generateRequestId(),
        action: params.eventType,
        professionalId: params.professionalId,
        actorAdminUid: params.actorAdminUid,
        outcome: 'ERROR',
        reasonCode:
          err instanceof DaktariRegistryHttpError ? err.errorCode : 'ATOMIC_MUTATION_ABORTED',
        safeSummary: `Atomic mutation aborted for ${params.professionalId}; state rolled back without leaking private data.`
      });

      if (err instanceof DaktariRegistryHttpError) {
        throw err;
      }

      throw new DaktariRegistryHttpError(
        500,
        'ATOMIC_MUTATION_ABORTED',
        'Mabadiliko yamesitishwa kwa usalama kwa sababu muamala wa kuhifadhi kumbukumbu za daftari na ukaguzi umeshindikana.'
      );
    }
  }

  // Phase 1D Step 2: Generic `validateOptionalUserIdLink` intentionally removed.
  // Account ownership (`userId`, `accountLinkStatus`, etc.) can NEVER be assigned
  // or modified via generic create/update paths; it is exclusively controlled by
  // dedicated atomic linking/unlinking transactions.

  // --------------------------------------------------------------------------
  // A. CREATE PROFESSIONAL (POST /api/admin/daktari/professionals)
  // --------------------------------------------------------------------------
  public async createProfessional(
    actorAdminUid: string,
    payload: Record<string, any>
  ): Promise<{
    record: ProfessionalRegistryRecord;
    auditEvent: ProfessionalRegistryAuditEvent;
  }> {
    if (!payload || typeof payload !== 'object') {
      throw new DaktariRegistryHttpError(400, 'INVALID_PAYLOAD', 'Taarifa za mtaalamu zinahitajika.');
    }

    // 1. Reject client attempts to set pre-verified state, active registration, or admin fields
    if (
      payload.verificationStatus !== undefined &&
      payload.verificationStatus !== 'UNVERIFIED'
    ) {
      throw new DaktariRegistryHttpError(
        400,
        'PRE_VERIFIED_CREATION_FORBIDDEN',
        'Huruhusiwi kuunda rekodi ya mtaalamu ikiwa tayari imethibitishwa (must start as UNVERIFIED).'
      );
    }

    if (
      payload.registrationStatus !== undefined &&
      payload.registrationStatus !== 'DRAFT'
    ) {
      throw new DaktariRegistryHttpError(
        400,
        'NON_DRAFT_CREATION_FORBIDDEN',
        'Rekodi mpya lazima ianze kama DRAFT (registrationStatus: DRAFT).'
      );
    }

    if (
      payload.verificationEvidenceStatus !== undefined &&
      payload.verificationEvidenceStatus !== 'NOT_PROVIDED'
    ) {
      throw new DaktariRegistryHttpError(
        400,
        'EVIDENCE_STATUS_OVERRIDE_FORBIDDEN',
        'Rekodi mpya lazima ianze na verificationEvidenceStatus: NOT_PROVIDED.'
      );
    }

    if (
      (payload.platformSubscriptionStatus !== undefined &&
        payload.platformSubscriptionStatus !== 'NONE') ||
      (payload.platformSubscriptionExpiresAt !== undefined &&
        payload.platformSubscriptionExpiresAt !== null) ||
      (payload.platformSubscriptionExpiryTimeMs !== undefined &&
        payload.platformSubscriptionExpiryTimeMs !== null)
    ) {
      throw new DaktariRegistryHttpError(
        400,
        'SUBSCRIPTION_STATUS_OVERRIDE_FORBIDDEN',
        'Rekodi mpya lazima ianze na platformSubscriptionStatus: NONE na platformSubscriptionExpiresAt: null.'
      );
    }

    if (
      payload.verifiedByAdminUid !== undefined ||
      payload.verifiedAt !== undefined ||
      payload.publicVerificationBadge === true ||
      payload.professionalId !== undefined
    ) {
      throw new DaktariRegistryHttpError(
        400,
        'GOVERNANCE_OVERRIDE_FORBIDDEN',
        'Seva pekee ndiyo inayozalisha professionalId, verifiedByAdminUid, na verifiedAt.'
      );
    }

    // Phase 1D Step 2: Account-linking ownership fields cannot be assigned on generic create.
    // `userId` must be omitted or explicitly `null`; linking occurs only through one-time code redemption.
    if (
      (payload.userId !== undefined && payload.userId !== null) ||
      (payload.accountLinkStatus !== undefined && payload.accountLinkStatus !== 'UNLINKED') ||
      (payload.accountLinkedAt !== undefined && payload.accountLinkedAt !== null) ||
      (payload.accountUnlinkedAt !== undefined && payload.accountUnlinkedAt !== null) ||
      (payload.accountLinkMethod !== undefined && payload.accountLinkMethod !== null) ||
      (payload.accountLinkedByActorUid !== undefined && payload.accountLinkedByActorUid !== null) ||
      (payload.activeLinkTokenId !== undefined && payload.activeLinkTokenId !== null) ||
      (payload.activeLinkTokenHash !== undefined && payload.activeLinkTokenHash !== null) ||
      payload.tokenId !== undefined ||
      payload.codeHash !== undefined ||
      payload.tokenHash !== undefined ||
      payload.rawCode !== undefined ||
      payload.rawSecret !== undefined ||
      payload.linkingCode !== undefined ||
      payload.normalizedCode !== undefined ||
      payload.normalizedSecret !== undefined ||
      payload.canonicalSecret !== undefined ||
      payload.secret !== undefined
    ) {
      throw new DaktariRegistryHttpError(
        400,
        'ACCOUNT_LINK_FIELD_FORBIDDEN',
        'Huruhusiwi kuweka userId au hali ya muunganisho wa akaunti wakati wa kuunda rekodi ya mtaalamu. Tumia mfumo rasmi wa kodi ya kuunganisha akaunti.'
      );
    }

    // 2. Validate required profile fields
    const fullName = typeof payload.fullName === 'string' ? payload.fullName.trim() : '';
    if (!fullName || fullName.length < 2 || fullName.length > 160) {
      throw new DaktariRegistryHttpError(
        400,
        'INVALID_FULL_NAME',
        'Jina kamili la mtaalamu linahitajika (herufi 2 hadi 160).'
      );
    }

    const category = payload.professionalCategory;
    if (!isStandardProfessionalCategory(category)) {
      throw new DaktariRegistryHttpError(
        400,
        'INVALID_CATEGORY',
        'Kundi la mtaalamu lazima liwe VETERINARIAN, ANIMAL_HEALTH_PARAPROFESSIONAL, au LIVESTOCK_EXTENSION_OFFICER.'
      );
    }

    const region = typeof payload.region === 'string' ? payload.region.trim() : '';
    const district = typeof payload.district === 'string' ? payload.district.trim() : '';
    const phone = typeof payload.phone === 'string' ? payload.phone.trim() : '';

    if (!region || !district || !phone) {
      throw new DaktariRegistryHttpError(
        400,
        'MISSING_REQUIRED_FIELDS',
        'Mkoa (region), Wilaya (district), na Namba ya Simu (phone) vinahitajika.'
      );
    }

    // 3. Validate optional verificationAuthority compatibility if supplied
    const authoritativeAuthorities = this.getVerificationAuthorities();
    let verificationAuthority: string | null = null;
    if (payload.verificationAuthority !== undefined && payload.verificationAuthority !== null && payload.verificationAuthority !== '') {
      if (
        typeof payload.verificationAuthority !== 'string' ||
        !isAuthorityCompatibleWithCategory(
          payload.verificationAuthority,
          category,
          authoritativeAuthorities
        )
      ) {
        throw new DaktariRegistryHttpError(
          400,
          'INCOMPATIBLE_AUTHORITY',
          `Mamlaka ya uthibitisho "${String(
            payload.verificationAuthority
          )}" haiendani na kundi "${category}".`
        );
      }
      verificationAuthority = payload.verificationAuthority.trim();
    }

    const authorityRegistrationNumber =
      typeof payload.authorityRegistrationNumber === 'string' &&
      payload.authorityRegistrationNumber.trim()
        ? payload.authorityRegistrationNumber.trim()
        : null;

    // 4. Phase 1D Step 2: Every newly created professional starts strictly unlinked
    const validatedUserId: string | null = null;

    // 5. Generate server-side independent professionalId
    const professionalId = generateProfessionalRegistryId();
    const nowIso = new Date().toISOString();

    const animalTypesServed = Array.isArray(payload.animalTypesServed)
      ? payload.animalTypesServed
          .filter((s: unknown): s is string => typeof s === 'string' && s.trim().length > 0)
          .slice(0, 25)
      : [];

    const specialization = Array.isArray(payload.specialization)
      ? payload.specialization
          .filter((s: unknown): s is string => typeof s === 'string' && s.trim().length > 0)
          .slice(0, 25)
      : [];

    const newRecord: ProfessionalRegistryRecord = {
      professionalId,
      userId: validatedUserId,
      accountLinkStatus: 'UNLINKED',
      accountLinkedAt: null,
      accountUnlinkedAt: null,
      accountLinkMethod: null,
      accountLinkedByActorUid: null,
      activeLinkTokenId: null,
      activeLinkTokenHash: null,
      fullName,
      professionalTitle:
        typeof payload.professionalTitle === 'string' && payload.professionalTitle.trim()
          ? payload.professionalTitle.trim()
          : getProfessionalCategoryLabelSw(category),
      professionalCategory: category,
      legacyProfessionalType: getProfessionalCategoryLabelEn(category),
      region,
      district,
      wardOrArea: typeof payload.wardOrArea === 'string' ? payload.wardOrArea.trim() : '',
      locationDescription:
        typeof payload.locationDescription === 'string'
          ? payload.locationDescription.trim()
          : '',
      animalTypesServed,
      specialization,
      emergencyAvailable: Boolean(payload.emergencyAvailable),
      availability:
        typeof payload.availability === 'string' && payload.availability.trim()
          ? payload.availability.trim()
          : 'available_today',
      phone,
      whatsapp:
        typeof payload.whatsapp === 'string' && payload.whatsapp.trim()
          ? payload.whatsapp.trim()
          : phone,
      publicContactSharingApproved:
        typeof payload.publicContactSharingApproved === 'boolean'
          ? payload.publicContactSharingApproved
          : true,
      bio: typeof payload.bio === 'string' ? payload.bio.trim().slice(0, 2000) : '',
      profileImage:
        typeof payload.profileImage === 'string' ? payload.profileImage.trim() : '',
      verificationStatus: 'UNVERIFIED',
      registrationStatus: 'DRAFT',
      verificationAuthority,
      authorityRegistrationNumber,
      verifiedByAdminUid: null,
      verifiedAt: null,
      verificationExpiryDate: null,
      verificationExpiryTimeMs: null,
      verificationEvidenceStatus: 'NOT_PROVIDED',
      platformSubscriptionStatus: 'NONE',
      platformSubscriptionExpiresAt: null,
      platformSubscriptionExpiryTimeMs: null,
      platformSubscriptionPlanCode: null,
      recordClassification: 'STANDARD_REGISTRY',
      isDemoRecord: false,
      isRestricted: false,
      authorityStatus: 'ACTIVE',
      createdAt: nowIso,
      updatedAt: nowIso
    };

    const initialCred: PrivateProfessionalCredentialsRecord = {
      professionalId,
      currentEvidenceId: null,
      evidenceStatus: 'NOT_PROVIDED',
      evidenceEntries: [],
      evidenceSummary: null,
      internalAdminNotes: null,
      updatedByAdminUid: actorAdminUid,
      updatedAt: nowIso
    };

    return this.executeAtomicMutation({
      actorAdminUid,
      professionalId,
      operation: 'CREATE',
      eventType: 'PROFESSIONAL_CREATED',
      reason:
        typeof payload.reason === 'string' && payload.reason.trim()
          ? payload.reason.trim()
          : 'Rekodi mpya ya mtaalamu imeundwa kwenye daftari (DRAFT / UNVERIFIED).',
      changedFields: [
        'professionalId',
        'fullName',
        'professionalCategory',
        'region',
        'district',
        'verificationStatus',
        'registrationStatus'
      ],
      newValues: {
        professionalId,
        fullName,
        professionalCategory: category,
        region,
        district,
        verificationStatus: 'UNVERIFIED',
        registrationStatus: 'DRAFT',
        userId: validatedUserId
      },
      nextRecord: newRecord,
      nextCredentials: initialCred
    });
  }

  // --------------------------------------------------------------------------
  // B. LIST REGISTRY RECORDS (GET /api/admin/daktari/professionals)
  // --------------------------------------------------------------------------
  public listProfessionals(query?: ListProfessionalsQuery): {
    professionals: ProfessionalRegistryRecord[];
    total: number;
    limit: number;
    offset: number;
  } {
    let items = Array.from(this.records.values());

    if (query?.includeDemo === false) {
      items = items.filter(
        (r) => !isDemoProfessionalRecord(r) && r.recordClassification !== 'DEMO_ARCHIVE'
      );
    }

    if (query?.classification) {
      items = items.filter((r) => r.recordClassification === query.classification);
    }

    if (query?.category) {
      items = items.filter((r) => r.professionalCategory === query.category);
    }

    if (query?.verificationStatus) {
      items = items.filter((r) => r.verificationStatus === query.verificationStatus);
    }

    if (query?.registrationStatus) {
      items = items.filter((r) => r.registrationStatus === query.registrationStatus);
    }

    if (query?.region) {
      const regLower = query.region.trim().toLowerCase();
      items = items.filter((r) => (r.region || '').toLowerCase() === regLower);
    }

    if (query?.district) {
      const distLower = query.district.trim().toLowerCase();
      items = items.filter((r) => (r.district || '').toLowerCase() === distLower);
    }

    items.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));

    const total = items.length;
    const limit = Math.min(Math.max(Number(query?.limit) || 50, 1), 100);
    const offset = Math.max(Number(query?.offset) || 0, 0);

    // Return clean copies without private credentials or raw evidence
    const paginated = items.slice(offset, offset + limit).map((r) => ({ ...r }));

    return {
      professionals: paginated,
      total,
      limit,
      offset
    };
  }

  // --------------------------------------------------------------------------
  // B.2 SERVER-MEDIATED PUBLIC ELIGIBLE READS (GET /api/daktari/professionals)
  // --------------------------------------------------------------------------
  public listPublicEligibleProfessionals(query?: {
    category?: string;
    region?: string;
    district?: string;
    referenceTime?: FirestoreTimestampValue;
    policy?: ProfessionalEligibilityPolicy;
    limit?: number;
    offset?: number;
  }): {
    professionals: SafePublicDirectoryProfessional[];
    total: number;
    limit: number;
    offset: number;
  } {
    // Fail-closed readiness check: never serve stale memory during INITIALIZING / UNAVAILABLE / HYDRATION_FAILED
    this.assertRegistryReadyForRead();

    const effectivePolicy = this.getAuthoritativePolicy(query?.policy);
    const requireAcceptedEvidence = effectivePolicy?.requireAcceptedEvidence !== false;

    const projections: PublicDirectoryProfessionalDocument[] = [];
    for (const rec of this.records.values()) {
      const credCheck = requireAcceptedEvidence
        ? this.hasValidAcceptedCredentialEvidence(rec.professionalId, rec, {
            policy: effectivePolicy
          })
        : { valid: true };

      const buildRes = buildAuthoritativePublicDirectoryProjection(rec, {
        hasAcceptedCredentialEvidence: credCheck.valid,
        referenceTime: query?.referenceTime,
        policy: effectivePolicy
      });

      if (buildRes.eligible) {
        projections.push(buildRes.projection);
      }
    }

    let filtered = projections;
    if (query?.category) {
      filtered = filtered.filter((p) => p.category === query.category);
    }
    if (query?.region) {
      const regLower = query.region.trim().toLowerCase();
      filtered = filtered.filter((p) => (p.serviceArea.region || '').toLowerCase() === regLower);
    }
    if (query?.district) {
      const distLower = query.district.trim().toLowerCase();
      filtered = filtered.filter((p) => (p.serviceArea.district || '').toLowerCase() === distLower);
    }

    filtered.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));

    const total = filtered.length;
    const limit = Math.min(Math.max(Number(query?.limit) || 50, 1), 100);
    const offset = Math.max(Number(query?.offset) || 0, 0);

    // Strictly build public API response exclusively from validated allowlisted public projections
    const paginated = filtered
      .slice(offset, offset + limit)
      .map((proj) => projectToPublicDirectoryApiResponse(proj));

    return {
      professionals: paginated,
      total,
      limit,
      offset
    };
  }

  public getPublicEligibleProfessionalById(
    professionalId: string,
    options?: {
      referenceTime?: FirestoreTimestampValue;
      policy?: ProfessionalEligibilityPolicy;
    }
  ): SafePublicDirectoryProfessional {
    // Fail-closed readiness check: never serve stale memory during INITIALIZING / UNAVAILABLE / HYDRATION_FAILED
    this.assertRegistryReadyForRead();

    if (!professionalId || !VALID_ID_REGEX.test(professionalId)) {
      throw new DaktariRegistryHttpError(400, 'INVALID_PROFESSIONAL_ID', 'professionalId si sahihi.');
    }

    const record = this.records.get(professionalId);
    if (!record) {
      throw new DaktariRegistryHttpError(
        404,
        'PROFESSIONAL_NOT_FOUND',
        `Rekodi ya mtaalamu "${professionalId}" haikupatikana.`
      );
    }

    const effectivePolicy = this.getAuthoritativePolicy(options?.policy);
    const requireAcceptedEvidence = effectivePolicy?.requireAcceptedEvidence !== false;
    const credCheck = requireAcceptedEvidence
      ? this.hasValidAcceptedCredentialEvidence(professionalId, record, {
          policy: effectivePolicy
        })
      : { valid: true, reasonCode: 'SKIPPED_BY_POLICY' };

    const buildRes = buildAuthoritativePublicDirectoryProjection(record, {
      hasAcceptedCredentialEvidence: credCheck.valid,
      referenceTime: options?.referenceTime,
      policy: effectivePolicy
    });

    if (!buildRes.eligible) {
      throw new DaktariRegistryHttpError(
        403,
        'PUBLIC_ACCESS_DENIED',
        `Rekodi ya mtaalamu hairuhusiwi kusomwa hadharani (${buildRes.reasons.join(', ')}).`
      );
    }

    return projectToPublicDirectoryApiResponse(buildRes.projection);
  }

  /**
   * Step 3.4A Corrective — Authoritative Firestore-backed helper:
   * Fetches all live `/verificationAuthorities` configurations from Firestore Admin adapter.
   * Fails closed with HTTP 503 if Firestore cannot be queried.
   */
  private async readAuthoritativeAuthoritiesFromFirestore(
    adapter: DurableDaktariRegistryPersistenceContract
  ): Promise<VerificationAuthorityConfig[]> {
    if (typeof adapter.listVerificationAuthoritiesPaginated !== 'function') {
      throw new DaktariRegistryHttpError(
        503,
        'PERSISTENCE_UNAVAILABLE',
        'Hifadhidata ya Firestore Admin haipatikani kwa kuthibitisha mamlaka za uhakiki.'
      );
    }

    const authorities: VerificationAuthorityConfig[] = [];
    let cursor: unknown = null;
    for (let page = 0; page < 50; page++) {
      const res = await adapter.listVerificationAuthoritiesPaginated({
        pageSize: 200,
        cursor
      });
      if (Array.isArray(res.items)) {
        for (const item of res.items) {
          if (item && typeof item === 'object' && typeof item.authorityId === 'string') {
            authorities.push({
              ...item,
              applicableCategories: Array.isArray(item.applicableCategories)
                ? [...item.applicableCategories]
                : []
            });
          }
        }
      }
      if (!res.hasMore || res.nextCursor === null || res.nextCursor === undefined) {
        break;
      }
      cursor = res.nextCursor;
    }
    return authorities;
  }

  /**
   * Step 3.4A Corrective — Authoritative Firestore-backed helper:
   * Fetches all live `/professionals` documents from Firestore Admin adapter.
   * NEVER reads `/publicDirectoryProfessionals` as source of truth.
   */
  private async readAuthoritativeProfessionalsFromFirestore(
    adapter: DurableDaktariRegistryPersistenceContract
  ): Promise<ProfessionalRegistryRecord[]> {
    if (typeof adapter.listProfessionalsPaginated !== 'function') {
      throw new DaktariRegistryHttpError(
        503,
        'PERSISTENCE_UNAVAILABLE',
        'Hifadhidata ya Firestore Admin haipatikani kwa kuthibitisha rekodi za wataalamu.'
      );
    }

    const records: ProfessionalRegistryRecord[] = [];
    let cursor: unknown = null;
    for (let page = 0; page < 200; page++) {
      const res = await adapter.listProfessionalsPaginated({
        pageSize: 200,
        cursor
      });
      if (Array.isArray(res.items)) {
        for (const raw of res.items) {
          if (raw && typeof raw === 'object') {
            records.push(mapLegacyRecordToRegistryRecord(raw));
          }
        }
      }
      if (!res.hasMore || res.nextCursor === null || res.nextCursor === undefined) {
        break;
      }
      cursor = res.nextCursor;
    }
    return records;
  }

  /**
   * Step 3.4A Corrective — Authoritative Server-Side Public Directory List
   * Used by `GET /api/daktari/professionals`.
   *
   * Guarantees:
   * 1. Fails closed with HTTP 503 (`PERSISTENCE_UNAVAILABLE`) if Firestore adapter is absent,
   *    unready, or any authoritative Firestore read fails (never serves stale cached results).
   * 2. Reads authoritative `/professionals`, `/verificationAuthorities`, and targeted
   *    `/professionalCredentials/{id}` live from Firestore—never trusts stale
   *    `/publicDirectoryProfessionals` projections or `directoryVisibility: PUBLIC_ELIGIBLE`.
   * 3. Evaluates EVERY Option A rule in real time (VERIFIED, ACTIVE, ACCEPTED evidence,
   *    ACTIVE category-compatible authority, unexpired verification, ACTIVE unexpired
   *    subscription, and not DEMO/ARCHIVE/SUSPENDED/REJECTED/RESTRICTED).
   * 4. Returns strictly allowlisted `SafePublicDirectoryProfessional` payloads with zero leaks.
   */
  public async listPublicEligibleProfessionalsAuthoritative(query?: {
    category?: string;
    region?: string;
    district?: string;
    referenceTime?: FirestoreTimestampValue;
    policy?: ProfessionalEligibilityPolicy;
    limit?: number;
    offset?: number;
  }): Promise<{
    professionals: SafePublicDirectoryProfessional[];
    total: number;
    limit: number;
    offset: number;
  }> {
    this.assertRegistryReadyForRead();

    const adapter = this.persistenceAdapter;
    if (!adapter || !isDurablePersistenceAdapter(adapter) || !adapter.isReady()) {
      throw new DaktariRegistryHttpError(
        503,
        'PERSISTENCE_UNAVAILABLE',
        'Hifadhidata ya Firestore Admin haipatikani kuthibitisha orodha ya wataalamu (PERSISTENCE_UNAVAILABLE).'
      );
    }

    if (typeof adapter.getCredentialsByProfessionalId !== 'function') {
      throw new DaktariRegistryHttpError(
        503,
        'PERSISTENCE_UNAVAILABLE',
        'Hifadhidata ya Firestore Admin haina uwezo wa kuthibitisha vyeti vya wataalamu (PERSISTENCE_UNAVAILABLE).'
      );
    }

    const referenceTime = query?.referenceTime ?? new Date();
    let liveAuthorities: VerificationAuthorityConfig[];
    let liveRecords: ProfessionalRegistryRecord[];

    try {
      [liveAuthorities, liveRecords] = await Promise.all([
        this.readAuthoritativeAuthoritiesFromFirestore(adapter),
        this.readAuthoritativeProfessionalsFromFirestore(adapter)
      ]);
    } catch (err: any) {
      if (err instanceof DaktariRegistryHttpError) {
        throw err;
      }
      this.markPersistenceUnavailable(
        'AUTHORITATIVE_PUBLIC_READ_FAILED',
        'Imeshindwa kuthibitisha hali halisi ya daftari kutoka Firestore; maombi yamekataliwa kwa usalama.'
      );
      throw new DaktariRegistryHttpError(
        503,
        'PERSISTENCE_UNAVAILABLE',
        'Imeshindwa kuthibitisha orodha ya wataalamu kutoka Firestore kwa sasa (PERSISTENCE_UNAVAILABLE).'
      );
    }

    const effectivePolicy: ProfessionalEligibilityPolicy = {
      ...(query?.policy || {}),
      authorities: query?.policy?.authorities ?? liveAuthorities
    };
    const requireAcceptedEvidence = effectivePolicy.requireAcceptedEvidence !== false;

    const projections: PublicDirectoryProfessionalDocument[] = [];

    for (const record of liveRecords) {
      // Pre-filter with non-evidence Option A checks so we never bulk-read credentials for ineligible records
      const preCheck = evaluateProfessionalPublicEligibility(record, {
        referenceTime,
        policy: {
          ...effectivePolicy,
          requireAcceptedEvidence: false
        }
      });
      if (!preCheck.eligible) {
        continue;
      }

      let hasAcceptedEvidence = true;
      if (requireAcceptedEvidence) {
        let liveCreds: PrivateProfessionalCredentialsRecord | null = null;
        try {
          liveCreds = await adapter.getCredentialsByProfessionalId(record.professionalId);
        } catch {
          this.markPersistenceUnavailable(
            'AUTHORITATIVE_CREDENTIAL_VERIFY_FAILED',
            'Imeshindwa kuthibitisha ushahidi wa vyeti kutoka Firestore; maombi yamekataliwa kwa usalama.'
          );
          throw new DaktariRegistryHttpError(
            503,
            'PERSISTENCE_UNAVAILABLE',
            'Imeshindwa kuthibitisha ushahidi wa vyeti kutoka Firestore (PERSISTENCE_UNAVAILABLE).'
          );
        }
        const credCheck = this.hasValidAcceptedCredentialEvidence(record.professionalId, record, {
          policy: effectivePolicy,
          overrideCredentials: liveCreds
        });
        hasAcceptedEvidence = credCheck.valid;
      }

      const buildRes = buildAuthoritativePublicDirectoryProjection(record, {
        hasAcceptedCredentialEvidence: hasAcceptedEvidence,
        referenceTime,
        policy: effectivePolicy
      });

      if (buildRes.eligible) {
        projections.push(buildRes.projection);
      }
    }

    let filtered = projections;
    if (query?.category) {
      filtered = filtered.filter((p) => p.category === query.category);
    }
    if (query?.region) {
      const regLower = query.region.trim().toLowerCase();
      filtered = filtered.filter((p) => (p.serviceArea.region || '').toLowerCase() === regLower);
    }
    if (query?.district) {
      const distLower = query.district.trim().toLowerCase();
      filtered = filtered.filter((p) => (p.serviceArea.district || '').toLowerCase() === distLower);
    }

    filtered.sort((a, b) => String(b.updatedAt).localeCompare(String(a.updatedAt)));

    const total = filtered.length;
    const limit = Math.min(Math.max(Number(query?.limit) || 50, 1), 100);
    const offset = Math.max(Number(query?.offset) || 0, 0);

    const paginated = filtered
      .slice(offset, offset + limit)
      .map((proj) => projectToPublicDirectoryApiResponse(proj));

    return {
      professionals: paginated,
      total,
      limit,
      offset
    };
  }

  /**
   * Step 3.4A Corrective — Authoritative Server-Side Public Directory Single-Record Read
   * Used by `GET /api/daktari/professionals/:professionalId`.
   *
   * Reads live `/professionals/{id}`, `/verificationAuthorities`, and `/professionalCredentials/{id}`
   * from Firestore, evaluates all Option A rules in real time, ignores stale projections, and
   * fails closed with HTTP 503 if Firestore is unavailable.
   */
  public async getPublicEligibleProfessionalByIdAuthoritative(
    professionalId: string,
    options?: {
      referenceTime?: FirestoreTimestampValue;
      policy?: ProfessionalEligibilityPolicy;
    }
  ): Promise<SafePublicDirectoryProfessional> {
    this.assertRegistryReadyForRead();

    if (!professionalId || !VALID_ID_REGEX.test(professionalId)) {
      throw new DaktariRegistryHttpError(400, 'INVALID_PROFESSIONAL_ID', 'professionalId si sahihi.');
    }

    const adapter = this.persistenceAdapter;
    if (
      !adapter ||
      !isDurablePersistenceAdapter(adapter) ||
      !adapter.isReady() ||
      typeof adapter.getProfessionalById !== 'function' ||
      typeof adapter.getCredentialsByProfessionalId !== 'function'
    ) {
      throw new DaktariRegistryHttpError(
        503,
        'PERSISTENCE_UNAVAILABLE',
        'Hifadhidata ya Firestore Admin haipatikani kuthibitisha mtaalamu (PERSISTENCE_UNAVAILABLE).'
      );
    }

    const referenceTime = options?.referenceTime ?? new Date();
    let rawRecord: ProfessionalRegistryRecord | null;
    let liveAuthorities: VerificationAuthorityConfig[];

    try {
      [rawRecord, liveAuthorities] = await Promise.all([
        adapter.getProfessionalById(professionalId),
        this.readAuthoritativeAuthoritiesFromFirestore(adapter)
      ]);
    } catch (err: any) {
      if (err instanceof DaktariRegistryHttpError) {
        throw err;
      }
      this.markPersistenceUnavailable(
        'AUTHORITATIVE_PUBLIC_READ_FAILED',
        'Imeshindwa kuthibitisha wasifu wa mtaalamu kutoka Firestore; maombi yamekataliwa kwa usalama.'
      );
      throw new DaktariRegistryHttpError(
        503,
        'PERSISTENCE_UNAVAILABLE',
        'Imeshindwa kuthibitisha wasifu wa mtaalamu kutoka Firestore (PERSISTENCE_UNAVAILABLE).'
      );
    }

    if (!rawRecord) {
      throw new DaktariRegistryHttpError(
        404,
        'PROFESSIONAL_NOT_FOUND',
        `Rekodi ya mtaalamu "${professionalId}" haikupatikana.`
      );
    }

    const liveRecord = mapLegacyRecordToRegistryRecord(rawRecord);
    const effectivePolicy: ProfessionalEligibilityPolicy = {
      ...(options?.policy || {}),
      authorities: options?.policy?.authorities ?? liveAuthorities
    };
    const requireAcceptedEvidence = effectivePolicy.requireAcceptedEvidence !== false;

    let hasAcceptedEvidence = true;
    if (requireAcceptedEvidence) {
      let liveCreds: PrivateProfessionalCredentialsRecord | null = null;
      try {
        liveCreds = await adapter.getCredentialsByProfessionalId(professionalId);
      } catch {
        this.markPersistenceUnavailable(
          'AUTHORITATIVE_CREDENTIAL_VERIFY_FAILED',
          'Imeshindwa kuthibitisha ushahidi wa vyeti kutoka Firestore; maombi yamekataliwa kwa usalama.'
        );
        throw new DaktariRegistryHttpError(
          503,
          'PERSISTENCE_UNAVAILABLE',
          'Imeshindwa kuthibitisha ushahidi wa vyeti kutoka Firestore (PERSISTENCE_UNAVAILABLE).'
        );
      }
      const credCheck = this.hasValidAcceptedCredentialEvidence(professionalId, liveRecord, {
        policy: effectivePolicy,
        overrideCredentials: liveCreds
      });
      hasAcceptedEvidence = credCheck.valid;
    }

    const buildRes = buildAuthoritativePublicDirectoryProjection(liveRecord, {
      hasAcceptedCredentialEvidence: hasAcceptedEvidence,
      referenceTime,
      policy: effectivePolicy
    });

    if (!buildRes.eligible) {
      throw new DaktariRegistryHttpError(
        403,
        'PUBLIC_ACCESS_DENIED',
        `Rekodi ya mtaalamu hairuhusiwi kusomwa hadharani (${buildRes.reasons.join(', ')}).`
      );
    }

    return projectToPublicDirectoryApiResponse(buildRes.projection);
  }

  // --------------------------------------------------------------------------
  // C. GET ONE PROFESSIONAL (GET /api/admin/daktari/professionals/:professionalId)
  // --------------------------------------------------------------------------
  public getProfessionalById(professionalId: string): {
    professional: ProfessionalRegistryRecord;
    credentialsMetadata: {
      hasPrivateNotes: boolean;
      verificationEvidenceStatus: VerificationEvidenceStatus;
      currentEvidenceId: string | null;
      evidenceCount: number;
      updatedByAdminUid: string | null;
      updatedAt: string | null;
    };
  } {
    if (!professionalId || !VALID_ID_REGEX.test(professionalId)) {
      throw new DaktariRegistryHttpError(400, 'INVALID_PROFESSIONAL_ID', 'professionalId si sahihi.');
    }

    const record = this.records.get(professionalId);
    if (!record) {
      throw new DaktariRegistryHttpError(
        404,
        'PROFESSIONAL_NOT_FOUND',
        `Rekodi ya mtaalamu "${professionalId}" haikupatikana.`
      );
    }

    const cred = this.privateCredentials.get(professionalId);

    return {
      professional: { ...record },
      credentialsMetadata: {
        hasPrivateNotes: Boolean(
          cred?.internalAdminNotes ||
            cred?.evidenceSummary ||
            (Array.isArray(cred?.evidenceEntries) && cred!.evidenceEntries.length > 0)
        ),
        verificationEvidenceStatus: record.verificationEvidenceStatus,
        currentEvidenceId: cred?.currentEvidenceId ?? null,
        evidenceCount: Array.isArray(cred?.evidenceEntries) ? cred!.evidenceEntries.length : 0,
        updatedByAdminUid: cred?.updatedByAdminUid ?? null,
        updatedAt: cred?.updatedAt ?? null
      }
    };
  }

  // --------------------------------------------------------------------------
  // C.2 EVIDENCE LIFECYCLE & REVIEW (PHASE 1C.1 — STEP 2)
  // --------------------------------------------------------------------------

  /**
   * Retrieves private credential evidence metadata for authorized Admin review ONLY
   * (`GET /api/admin/daktari/professionals/:professionalId/evidence`).
   * Never exposed on public directory or AI endpoints.
   */
  public getCredentialEvidenceForAdmin(
    actorAdminUidOrProfessionalId: string,
    maybeProfessionalId?: string
  ): {
    professionalId: string;
    verificationEvidenceStatus: VerificationEvidenceStatus;
    currentEvidenceId: string | null;
    currentEvidence: ProfessionalCredentialEvidenceEntry | null;
    evidenceEntries: ProfessionalCredentialEvidenceEntry[];
    credentialsRecord: PrivateProfessionalCredentialsRecord | null;
    updatedByAdminUid: string | null;
    updatedAt: string | null;
  } {
    let professionalId = actorAdminUidOrProfessionalId;
    if (maybeProfessionalId !== undefined) {
      const actorAdminUid = actorAdminUidOrProfessionalId;
      if (!actorAdminUid || !VALID_ID_REGEX.test(actorAdminUid)) {
        throw new DaktariRegistryHttpError(
          401,
          'ADMIN_AUTH_REQUIRED',
          'Verified server-side actorAdminUid is required.'
        );
      }
      professionalId = maybeProfessionalId;
    }

    const { professional } = this.getProfessionalById(professionalId);
    const cred = this.privateCredentials.get(professionalId);
    const entries = Array.isArray(cred?.evidenceEntries)
      ? cred!.evidenceEntries.map((entry) => ({ ...entry }))
      : [];
    const currentEvidence =
      (cred?.currentEvidenceId
        ? entries.find((e) => e.evidenceId === cred.currentEvidenceId) ?? null
        : entries[entries.length - 1] ?? null) || null;

    return {
      professionalId,
      verificationEvidenceStatus: professional.verificationEvidenceStatus,
      currentEvidenceId: cred?.currentEvidenceId ?? null,
      currentEvidence,
      evidenceEntries: entries,
      credentialsRecord: cred ? { ...cred, evidenceEntries: entries } : null,
      updatedByAdminUid: cred?.updatedByAdminUid ?? null,
      updatedAt: cred?.updatedAt ?? null
    };
  }

  /**
   * Async authoritative wrapper for admin evidence inspection that performs single-document
   * on-demand credential loading from Firestore after cold start before returning metadata.
   */
  public async getCredentialEvidenceForAdminAuthoritative(
    actorAdminUid: string,
    professionalId: string
  ): Promise<{
    professionalId: string;
    verificationEvidenceStatus: VerificationEvidenceStatus;
    currentEvidenceId: string | null;
    currentEvidence: ProfessionalCredentialEvidenceEntry | null;
    evidenceEntries: ProfessionalCredentialEvidenceEntry[];
    credentialsRecord: PrivateProfessionalCredentialsRecord | null;
    updatedByAdminUid: string | null;
    updatedAt: string | null;
  }> {
    this.assertRegistryReadyForRead();
    if (!actorAdminUid || !VALID_ID_REGEX.test(actorAdminUid)) {
      throw new DaktariRegistryHttpError(
        401,
        'ADMIN_AUTH_REQUIRED',
        'Verified server-side actorAdminUid is required.'
      );
    }
    // Validate professional exists first before fetching credentials
    this.getProfessionalById(professionalId);
    await this.ensurePrivateCredentialsLoaded(professionalId);
    return this.getCredentialEvidenceForAdmin(actorAdminUid, professionalId);
  }

  /**
   * Registers a new professional credential evidence entry in `PENDING_REVIEW` state
   * (`POST /api/admin/daktari/professionals/:professionalId/evidence`).
   *
   * Security & integrity rules:
   * - Never accepts client-supplied `ACCEPTED` status or review fields.
   * - Never accepts arbitrary public URLs (`http://`, `https://`, `data:`, `blob:`, `gs://`) as proof of evidence.
   * - Never claims a file was uploaded to Firebase Storage (live Storage upload is deferred pending billing).
   * - Transitions `NOT_PROVIDED` or `REJECTED` (or supersedes prior evidence) to `PENDING_REVIEW`.
   * - Preserves all historical evidence entries in `evidenceEntries`.
   */
  public async registerCredentialEvidence(
    actorAdminUid: string,
    professionalId: string,
    payload: Record<string, any>
  ): Promise<{
    record: ProfessionalRegistryRecord;
    evidenceEntry: ProfessionalCredentialEvidenceEntry;
    auditEvent: ProfessionalRegistryAuditEvent;
  }> {
    if (!actorAdminUid || !VALID_ID_REGEX.test(actorAdminUid)) {
      throw new DaktariRegistryHttpError(
        401,
        'INVALID_ACTOR_UID',
        'Verified server-side actorAdminUid is required.'
      );
    }

    if (!payload || typeof payload !== 'object') {
      throw new DaktariRegistryHttpError(
        400,
        'INVALID_PAYLOAD',
        'Taarifa za ushahidi (evidence payload) zinahitajika.'
      );
    }

    const existing = this.getProfessionalById(professionalId).professional;

    if (isDemoProfessionalRecord(existing) || existing.recordClassification === 'DEMO_ARCHIVE') {
      throw new DaktariRegistryHttpError(
        400,
        'DEMO_RECORD_IMMUTABLE',
        'Rekodi za mfano (DEMO_ARCHIVE) haziruhusiwi kusajiliwa ushahidi.'
      );
    }

    if (existing.registrationStatus === 'ARCHIVED') {
      throw new DaktariRegistryHttpError(
        400,
        'INVALID_STATE_TRANSITION',
        'Rekodi iliyohifadhiwa kumbukumbu (ARCHIVED) haiwezi kuongezewa ushahidi.'
      );
    }

    if (
      payload.professionalId !== undefined &&
      payload.professionalId !== null &&
      payload.professionalId !== professionalId
    ) {
      throw new DaktariRegistryHttpError(
        400,
        'EVIDENCE_PROFESSIONAL_ID_MISMATCH',
        'professionalId kwenye mwili wa ombi hailingani na mtaalamu anayehusika.'
      );
    }

    // 1. Reject client attempts to inject ACCEPTED status or review attribution
    if (
      (payload.status !== undefined && payload.status !== 'PENDING_REVIEW') ||
      (payload.evidenceStatus !== undefined && payload.evidenceStatus !== 'PENDING_REVIEW') ||
      (payload.verificationEvidenceStatus !== undefined &&
        payload.verificationEvidenceStatus !== 'PENDING_REVIEW') ||
      payload.reviewedByAdminUid !== undefined ||
      payload.reviewedAt !== undefined ||
      payload.accepted === true ||
      payload.isAccepted === true
    ) {
      throw new DaktariRegistryHttpError(
        400,
        'EVIDENCE_STATUS_OVERRIDE_FORBIDDEN',
        'Huruhusiwi kuweka ushahidi kwenye hali ya ACCEPTED moja kwa moja; ushahidi mpya lazima uanze kama PENDING_REVIEW.'
      );
    }

    // 2. Reject fake/claimed Storage file uploads (live Firebase Storage is deferred pending billing)
    const deferredStorageFields = [
      'fileBuffer',
      'base64File',
      'rawFile',
      'storagePath',
      'storageBucket',
      'storageUploaded',
      'firebaseStorageUrl'
    ];
    for (const field of deferredStorageFields) {
      if (payload[field] !== undefined && payload[field] !== null && payload[field] !== false) {
        throw new DaktariRegistryHttpError(
          400,
          'LIVE_STORAGE_UPLOAD_DEFERRED',
          `Upakiaji wa faili kwenye Firebase Storage ("${field}") umeahirishwa hadi malipo ya bili yakamilike; sajili rejea rasmi ya ushahidi (metadata/reference) pekee.`
        );
      }
    }

    // 3. Reject arbitrary public URLs supplied as proof of evidence
    const forbiddenUrlFields = [
      'publicUrl',
      'externalUrl',
      'documentUrl',
      'documentUrls',
      'fileUrl',
      'downloadUrl',
      'evidenceUrl',
      'url'
    ];
    for (const urlField of forbiddenUrlFields) {
      if (payload[urlField] !== undefined && payload[urlField] !== null && payload[urlField] !== '') {
        throw new DaktariRegistryHttpError(
          400,
          'ARBITRARY_URL_EVIDENCE_FORBIDDEN',
          `Viungo vya hadharani au URL ("${urlField}") havikubaliwi kama uthibitisho wa ushahidi.`
        );
      }
    }

    const evidenceTypeRaw = payload.evidenceType;
    if (!isValidCredentialEvidenceType(evidenceTypeRaw)) {
      throw new DaktariRegistryHttpError(
        400,
        'INVALID_EVIDENCE_TYPE',
        `Aina ya ushahidi (evidenceType) lazima iwe mojawapo ya: ${CREDENTIAL_EVIDENCE_TYPES.join(
          ', '
        )}.`
      );
    }

    const documentReferenceCode =
      typeof payload.documentReferenceCode === 'string'
        ? payload.documentReferenceCode.trim()
        : '';
    if (!documentReferenceCode || documentReferenceCode.length < 3 || documentReferenceCode.length > 160) {
      throw new DaktariRegistryHttpError(
        400,
        'INVALID_DOCUMENT_REFERENCE_CODE',
        'Namba au kodi rasmi ya rejea ya cheti/ushahidi (documentReferenceCode) inahitajika (herufi 3 hadi 160).'
      );
    }

    if (/(https?:\/\/|data:|blob:|gs:\/\/|ftp:\/\/)/i.test(documentReferenceCode)) {
      throw new DaktariRegistryHttpError(
        400,
        'ARBITRARY_URL_EVIDENCE_FORBIDDEN',
        'documentReferenceCode haiwezi kuwa URL ya hadharani.'
      );
    }

    const evidenceSummary =
      typeof payload.evidenceSummary === 'string' ? payload.evidenceSummary.trim() : '';
    if (!evidenceSummary || evidenceSummary.length < 5 || evidenceSummary.length > 1000) {
      throw new DaktariRegistryHttpError(
        400,
        'INVALID_EVIDENCE_SUMMARY',
        'Muhtasari wa ushahidi uliokaguliwa (evidenceSummary) unahitajika (herufi 5 hadi 1000).'
      );
    }

    if (/(https?:\/\/|data:|blob:|gs:\/\/|ftp:\/\/)/i.test(evidenceSummary)) {
      throw new DaktariRegistryHttpError(
        400,
        'ARBITRARY_URL_EVIDENCE_FORBIDDEN',
        'evidenceSummary haiwezi kuwa na URL ya hadharani.'
      );
    }

    const authority =
      typeof payload.verificationAuthority === 'string' && payload.verificationAuthority.trim()
        ? payload.verificationAuthority.trim()
        : existing.verificationAuthority;

    if (
      !authority ||
      !isAuthorityCompatibleWithCategory(
        authority,
        existing.professionalCategory,
        this.getVerificationAuthorities()
      )
    ) {
      throw new DaktariRegistryHttpError(
        400,
        'INCOMPATIBLE_AUTHORITY',
        `Mamlaka ya uthibitisho "${String(authority || '')}" haiendani na kundi "${
          existing.professionalCategory
        }".`
      );
    }

    const regNumber =
      typeof payload.authorityRegistrationNumber === 'string' &&
      payload.authorityRegistrationNumber.trim()
        ? payload.authorityRegistrationNumber.trim()
        : existing.authorityRegistrationNumber;

    if (!regNumber || regNumber.length < 2) {
      throw new DaktariRegistryHttpError(
        400,
        'MISSING_AUTHORITY_REGISTRATION_NUMBER',
        'Namba ya usajili wa mamlaka (authorityRegistrationNumber) inahitajika kwenye ushahidi.'
      );
    }

    let supportedExpiryIso: string | null = null;
    const rawSupportedExpiry = payload.supportedVerificationExpiryDate;
    if (rawSupportedExpiry !== null && rawSupportedExpiry !== undefined) {
      if (typeof rawSupportedExpiry === 'string' && rawSupportedExpiry.trim() === '') {
        throw new DaktariRegistryHttpError(
          400,
          'INVALID_VERIFICATION_EXPIRY',
          'supportedVerificationExpiryDate haiwezi kuwa tupu (empty string).'
        );
      }
      const expMs = parseFirestoreTimestampToMs(rawSupportedExpiry);
      if (expMs === null) {
        throw new DaktariRegistryHttpError(
          400,
          'INVALID_VERIFICATION_EXPIRY',
          'supportedVerificationExpiryDate si sahihi.'
        );
      }
      supportedExpiryIso = new Date(expMs).toISOString();
    }

    const issuingInstitutionOrOffice =
      typeof payload.issuingInstitutionOrOffice === 'string' &&
      payload.issuingInstitutionOrOffice.trim()
        ? payload.issuingInstitutionOrOffice.trim().slice(0, 200)
        : null;

    const nowIso =
      payload.referenceTime !== undefined
        ? new Date(parseFirestoreTimestampToMs(payload.referenceTime) ?? Date.now()).toISOString()
        : new Date().toISOString();
    const evidenceId = `evd_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 9)}`;

    const newEntry: ProfessionalCredentialEvidenceEntry = {
      evidenceId,
      professionalId,
      evidenceType: evidenceTypeRaw,
      verificationAuthority: authority,
      authorityRegistrationNumber: regNumber,
      supportedCategory: existing.professionalCategory,
      supportedVerificationExpiryDate: supportedExpiryIso,
      documentReferenceCode,
      issuingInstitutionOrOffice,
      evidenceSummary,
      storageMode: 'METADATA_REFERENCE_ONLY',
      status: 'PENDING_REVIEW',
      submittedByAdminUid: actorAdminUid,
      submittedAt: nowIso,
      reviewedByAdminUid: null,
      reviewedAt: null,
      reviewReason: null
    };

    const existingCred =
      (await this.ensurePrivateCredentialsLoaded(professionalId)) ??
      this.privateCredentials.get(professionalId);
    const priorEntries: ProfessionalCredentialEvidenceEntry[] = Array.isArray(
      existingCred?.evidenceEntries
    )
      ? existingCred!.evidenceEntries.map((entry) => {
          if (entry.status === 'PENDING_REVIEW' || entry.status === 'ACCEPTED') {
            return {
              ...entry,
              invalidatedAt: entry.invalidatedAt || nowIso,
              invalidationReason:
                entry.invalidationReason || `Superseded by new evidence ${evidenceId}`
            };
          }
          return { ...entry };
        })
      : [];

    const nextCredentials: PrivateProfessionalCredentialsRecord = {
      professionalId,
      currentEvidenceId: evidenceId,
      evidenceStatus: 'PENDING_REVIEW',
      evidenceEntries: [...priorEntries, newEntry],
      evidenceSummary,
      internalAdminNotes:
        typeof payload.internalAdminNotes === 'string'
          ? payload.internalAdminNotes.trim().slice(0, 1000)
          : existingCred?.internalAdminNotes ?? null,
      updatedByAdminUid: actorAdminUid,
      updatedAt: nowIso
    };

    const wasVerified = existing.verificationStatus === 'VERIFIED';
    const nextVerificationStatus: RegistryVerificationStatus = wasVerified
      ? 'PENDING'
      : existing.verificationStatus;
    const nextRegistrationStatus: RegistryRegistrationStatus = wasVerified
      ? 'INACTIVE'
      : existing.registrationStatus;

    const nextRecord: ProfessionalRegistryRecord = {
      ...existing,
      verificationAuthority: authority,
      authorityRegistrationNumber: regNumber,
      verificationEvidenceStatus: 'PENDING_REVIEW',
      verificationStatus: nextVerificationStatus,
      registrationStatus: nextRegistrationStatus,
      verifiedByAdminUid: wasVerified ? null : existing.verifiedByAdminUid,
      verifiedAt: wasVerified ? null : existing.verifiedAt,
      updatedAt: nowIso
    };

    const changedFields = ['verificationEvidenceStatus', 'evidenceId'];
    if (existing.verificationAuthority !== authority) {
      changedFields.push('verificationAuthority');
    }
    if (existing.authorityRegistrationNumber !== regNumber) {
      changedFields.push('authorityRegistrationNumber');
    }
    if (wasVerified) {
      changedFields.push(
        'verificationStatus',
        'registrationStatus',
        'verifiedByAdminUid',
        'verifiedAt'
      );
    }

    const reason =
      typeof payload.reason === 'string' && payload.reason.trim().length >= 3
        ? payload.reason.trim()
        : `Ushahidi mpya (${evidenceTypeRaw}) umesajiliwa kwa ukaguzi (PENDING_REVIEW).`;

    const mutationResult = await this.executeAtomicMutation({
      actorAdminUid,
      professionalId,
      evidenceId,
      action: 'REGISTER_EVIDENCE',
      eventType: 'EVIDENCE_REGISTERED',
      reason,
      changedFields,
      previousValues: {
        verificationEvidenceStatus: existing.verificationEvidenceStatus,
        evidenceId: existingCred?.currentEvidenceId ?? null,
        verificationStatus: existing.verificationStatus,
        registrationStatus: existing.registrationStatus
      },
      newValues: {
        verificationEvidenceStatus: 'PENDING_REVIEW',
        evidenceId,
        evidenceType: evidenceTypeRaw,
        verificationStatus: nextVerificationStatus,
        registrationStatus: nextRegistrationStatus
      },
      nextRecord,
      nextCredentials
    });

    return {
      record: mutationResult.record,
      evidenceEntry: { ...newEntry },
      auditEvent: mutationResult.auditEvent
    };
  }

  /**
   * Accepts a pending credential evidence entry after authorized Admin review
   * (`POST /api/admin/daktari/professionals/:professionalId/evidence/accept`).
   *
   * Enforces:
   * - Real credential record must exist and belong to `professionalId`.
   * - Target evidence entry must be in `PENDING_REVIEW` state (never `NOT_PROVIDED` or `REJECTED`).
   * - Repeated acceptance on already `ACCEPTED` evidence returns HTTP 409 (`EVIDENCE_STATE_CONFLICT`).
   * - Evidence must match the professional's category, verificationAuthority, and authorityRegistrationNumber.
   */
  public async acceptCredentialEvidence(
    actorAdminUid: string,
    professionalId: string,
    input: {
      evidenceId?: string;
      reason?: string;
      referenceTime?: FirestoreTimestampValue;
      policy?: ProfessionalEligibilityPolicy;
    }
  ): Promise<{
    record: ProfessionalRegistryRecord;
    evidenceEntry: ProfessionalCredentialEvidenceEntry;
    auditEvent: ProfessionalRegistryAuditEvent;
  }> {
    if (!actorAdminUid || !VALID_ID_REGEX.test(actorAdminUid)) {
      throw new DaktariRegistryHttpError(
        401,
        'INVALID_ACTOR_UID',
        'Verified server-side actorAdminUid is required.'
      );
    }

    const existing = this.getProfessionalById(professionalId).professional;

    if (isDemoProfessionalRecord(existing) || existing.recordClassification === 'DEMO_ARCHIVE') {
      throw new DaktariRegistryHttpError(
        400,
        'DEMO_RECORD_IMMUTABLE',
        'Rekodi za mfano (DEMO_ARCHIVE) haziruhusiwi.'
      );
    }

    if (existing.registrationStatus === 'ARCHIVED') {
      throw new DaktariRegistryHttpError(
        400,
        'INVALID_STATE_TRANSITION',
        'Rekodi iliyohifadhiwa kumbukumbu (ARCHIVED) haiwezi kukaguliwa.'
      );
    }

    const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
    if (!reason || reason.length < 3) {
      throw new DaktariRegistryHttpError(
        400,
        'REASON_REQUIRED',
        'Sababu au maelezo ya kukubali ushahidi (reason) yanahitajika.'
      );
    }

    const cred =
      (await this.ensurePrivateCredentialsLoaded(professionalId)) ??
      this.privateCredentials.get(professionalId);
    if (
      !cred ||
      typeof cred !== 'object' ||
      !Array.isArray(cred.evidenceEntries) ||
      cred.evidenceEntries.length === 0
    ) {
      throw new DaktariRegistryHttpError(
        400,
        'MISSING_CREDENTIAL_EVIDENCE',
        'Ushahidi hauwezi kukubaliwa (ACCEPTED) bila rekodi halisi ya uthibitisho (credential record) iliyosajiliwa.'
      );
    }

    if (cred.professionalId !== professionalId) {
      throw new DaktariRegistryHttpError(
        400,
        'EVIDENCE_PROFESSIONAL_ID_MISMATCH',
        'Rekodi ya uthibitisho haihusiani na mtaalamu huyu.'
      );
    }

    const requestedEvidenceId =
      typeof input?.evidenceId === 'string' && input.evidenceId.trim()
        ? input.evidenceId.trim()
        : cred.currentEvidenceId;

    if (!requestedEvidenceId) {
      throw new DaktariRegistryHttpError(
        400,
        'MISSING_CREDENTIAL_EVIDENCE',
        'Kitambulisho cha ushahidi (evidenceId) kinahitajika.'
      );
    }

    const targetIndex = cred.evidenceEntries.findIndex(
      (e) => e && e.evidenceId === requestedEvidenceId
    );
    if (targetIndex < 0) {
      throw new DaktariRegistryHttpError(
        400,
        'EVIDENCE_RECORD_NOT_FOUND',
        `Rekodi ya ushahidi "${requestedEvidenceId}" haikupatikana kwa mtaalamu huyu.`
      );
    }

    const targetEntry = cred.evidenceEntries[targetIndex];
    if (!targetEntry || targetEntry.professionalId !== professionalId) {
      throw new DaktariRegistryHttpError(
        400,
        'EVIDENCE_PROFESSIONAL_ID_MISMATCH',
        'Rekodi ya ushahidi haihusiani na professionalId hii.'
      );
    }

    if (
      !isValidCredentialEvidenceType(targetEntry.evidenceType) ||
      typeof targetEntry.documentReferenceCode !== 'string' ||
      targetEntry.documentReferenceCode.trim().length < 3 ||
      /^(https?:\/\/|data:|blob:|gs:\/\/)/i.test(targetEntry.documentReferenceCode.trim()) ||
      !targetEntry.verificationAuthority ||
      !targetEntry.authorityRegistrationNumber
    ) {
      throw new DaktariRegistryHttpError(
        400,
        'MALFORMED_CREDENTIAL_EVIDENCE',
        'Rekodi ya ushahidi ina kasoro au haina taarifa za lazima.'
      );
    }

    // Repeated identical action check -> HTTP 409 Conflict
    if (
      targetEntry.status === 'ACCEPTED' &&
      existing.verificationEvidenceStatus === 'ACCEPTED' &&
      cred.currentEvidenceId === targetEntry.evidenceId &&
      !targetEntry.invalidatedAt
    ) {
      throw new DaktariRegistryHttpError(
        409,
        'EVIDENCE_STATE_CONFLICT',
        'Ushahidi huu tayari umekubaliwa (ACCEPTED).'
      );
    }

    if (
      targetEntry.status !== 'PENDING_REVIEW' ||
      existing.verificationEvidenceStatus !== 'PENDING_REVIEW' ||
      cred.currentEvidenceId !== targetEntry.evidenceId
    ) {
      throw new DaktariRegistryHttpError(
        400,
        'INVALID_EVIDENCE_TRANSITION',
        `Ushahidi unaweza kukubaliwa tu ukiwa kwenye hali ya PENDING_REVIEW (hali ya sasa: ${targetEntry.status} / ${existing.verificationEvidenceStatus}).`
      );
    }

    // Verify evidence supports the professional's current category, authority, and registration number
    if (targetEntry.supportedCategory !== existing.professionalCategory) {
      throw new DaktariRegistryHttpError(
        400,
        'EVIDENCE_MISMATCH_WITH_RECORD',
        'Ushahidi uliosajiliwa hauendani na kundi la sasa la mtaalamu; sajili ushahidi mpya.'
      );
    }

    const recordKey = normalizeAuthorityRegistrationKey(
      existing.verificationAuthority,
      existing.authorityRegistrationNumber
    );
    const evidenceKey = normalizeAuthorityRegistrationKey(
      targetEntry.verificationAuthority,
      targetEntry.authorityRegistrationNumber
    );
    if (!recordKey || !evidenceKey || recordKey !== evidenceKey) {
      throw new DaktariRegistryHttpError(
        400,
        'EVIDENCE_MISMATCH_WITH_RECORD',
        'Ushahidi uliosajiliwa hauendani na mamlaka au namba ya usajili ya sasa ya mtaalamu; sajili ushahidi mpya.'
      );
    }

    // Blocker 2B — Strict Evidence Expiry Validation (NEVER silently overwrite from existing.verificationExpiryDate):
    const expiryRequired = isVerificationExpiryRequiredByPolicy({
      category: existing.professionalCategory,
      authorityId: targetEntry.verificationAuthority || existing.verificationAuthority,
      policy: input?.policy
    });

    const rawEvExpiry = targetEntry.supportedVerificationExpiryDate;
    const hasEvExpiry = rawEvExpiry !== null && rawEvExpiry !== undefined;
    let evExpMs: number | null = null;
    if (hasEvExpiry) {
      if (typeof rawEvExpiry === 'string' && rawEvExpiry.trim() === '') {
        throw new DaktariRegistryHttpError(
          400,
          'INVALID_VERIFICATION_EXPIRY',
          'Tarehe ya mwisho wa uthibitisho kwenye ushahidi (supportedVerificationExpiryDate) si sahihi.'
        );
      }
      evExpMs = parseFirestoreTimestampToMs(rawEvExpiry);
      if (evExpMs === null) {
        throw new DaktariRegistryHttpError(
          400,
          'INVALID_VERIFICATION_EXPIRY',
          'Tarehe ya mwisho wa uthibitisho kwenye ushahidi (supportedVerificationExpiryDate) si sahihi.'
        );
      }
    } else if (expiryRequired) {
      throw new DaktariRegistryHttpError(
        400,
        'EVIDENCE_EXPIRY_REQUIRED',
        'Ushahidi hauwezi kukubaliwa bila tarehe ya mwisho wa uthibitisho (supportedVerificationExpiryDate) kwa kundi/mamlaka hii.'
      );
    }

    const rawRecExpiry = existing.verificationExpiryDate;
    const hasRecExpiry = rawRecExpiry !== null && rawRecExpiry !== undefined;
    if (hasRecExpiry) {
      if (typeof rawRecExpiry === 'string' && rawRecExpiry.trim() === '') {
        throw new DaktariRegistryHttpError(
          400,
          'INVALID_VERIFICATION_EXPIRY',
          'Tarehe ya mwisho wa uthibitisho kwenye rekodi ya mtaalamu si sahihi.'
        );
      }
      const recExpMs = parseFirestoreTimestampToMs(rawRecExpiry);
      if (recExpMs === null) {
        throw new DaktariRegistryHttpError(
          400,
          'INVALID_VERIFICATION_EXPIRY',
          'Tarehe ya mwisho wa uthibitisho kwenye rekodi ya mtaalamu si sahihi.'
        );
      }
      if (!hasEvExpiry || evExpMs !== recExpMs) {
        throw new DaktariRegistryHttpError(
          400,
          'EVIDENCE_EXPIRY_MISMATCH',
          'Tarehe ya mwisho wa uthibitisho kwenye ushahidi hailingani na tarehe ya mwisho wa uthibitisho iliyopo kwenye rekodi ya mtaalamu.'
        );
      }
    }

    const nowIso =
      input?.referenceTime !== undefined
        ? new Date(parseFirestoreTimestampToMs(input.referenceTime) ?? Date.now()).toISOString()
        : new Date().toISOString();
    const updatedEntry: ProfessionalCredentialEvidenceEntry = {
      ...targetEntry,
      supportedVerificationExpiryDate:
        hasEvExpiry && evExpMs !== null ? new Date(evExpMs).toISOString() : null,
      status: 'ACCEPTED',
      reviewedByAdminUid: actorAdminUid,
      reviewedAt: nowIso,
      reviewReason: reason,
      invalidatedAt: null,
      invalidationReason: null
    };

    const nextEntries = cred.evidenceEntries.map((entry, idx) =>
      idx === targetIndex ? updatedEntry : { ...entry }
    );

    const nextCredentials: PrivateProfessionalCredentialsRecord = {
      ...cred,
      currentEvidenceId: updatedEntry.evidenceId,
      evidenceStatus: 'ACCEPTED',
      evidenceEntries: nextEntries,
      updatedByAdminUid: actorAdminUid,
      updatedAt: nowIso
    };

    const nextRecord: ProfessionalRegistryRecord = {
      ...existing,
      verificationEvidenceStatus: 'ACCEPTED',
      updatedAt: nowIso
    };

    const mutationResult = await this.executeAtomicMutation({
      actorAdminUid,
      professionalId,
      evidenceId: updatedEntry.evidenceId,
      action: 'ACCEPT_EVIDENCE',
      eventType: 'EVIDENCE_ACCEPTED',
      reason,
      changedFields: ['verificationEvidenceStatus', 'evidenceId'],
      previousValues: {
        verificationEvidenceStatus: existing.verificationEvidenceStatus,
        evidenceId: updatedEntry.evidenceId,
        evidenceStatus: targetEntry.status
      },
      newValues: {
        verificationEvidenceStatus: 'ACCEPTED',
        evidenceId: updatedEntry.evidenceId,
        evidenceStatus: 'ACCEPTED'
      },
      nextRecord,
      nextCredentials
    });

    return {
      record: mutationResult.record,
      evidenceEntry: { ...updatedEntry },
      auditEvent: mutationResult.auditEvent
    };
  }

  /**
   * Rejects a pending or previously accepted credential evidence entry
   * (`POST /api/admin/daktari/professionals/:professionalId/evidence/reject`).
   *
   * Safeguards for verified professionals (Requirement 5):
   * - If the professional is currently `VERIFIED` (or `registrationStatus === 'ACTIVE'`),
   *   rejecting accepted evidence immediately sets:
   *   - `verificationStatus = 'NEEDS_CORRECTION'`
   *   - `registrationStatus = 'INACTIVE'`
   *   - `verifiedByAdminUid = null`
   *   - `verifiedAt = null`
   *   removing public and AI eligibility immediately while preserving the record and
   *   historical evidence for Admin review.
   */
  public async rejectCredentialEvidence(
    actorAdminUid: string,
    professionalId: string,
    input: {
      evidenceId?: string;
      reason?: string;
      referenceTime?: FirestoreTimestampValue;
    }
  ): Promise<{
    record: ProfessionalRegistryRecord;
    evidenceEntry: ProfessionalCredentialEvidenceEntry;
    verificationSafeguardTriggered: boolean;
    auditEvent: ProfessionalRegistryAuditEvent;
  }> {
    if (!actorAdminUid || !VALID_ID_REGEX.test(actorAdminUid)) {
      throw new DaktariRegistryHttpError(
        401,
        'INVALID_ACTOR_UID',
        'Verified server-side actorAdminUid is required.'
      );
    }

    const existing = this.getProfessionalById(professionalId).professional;

    if (isDemoProfessionalRecord(existing) || existing.recordClassification === 'DEMO_ARCHIVE') {
      throw new DaktariRegistryHttpError(
        400,
        'DEMO_RECORD_IMMUTABLE',
        'Rekodi za mfano (DEMO_ARCHIVE) haziruhusiwi.'
      );
    }

    if (existing.registrationStatus === 'ARCHIVED') {
      throw new DaktariRegistryHttpError(
        400,
        'INVALID_STATE_TRANSITION',
        'Rekodi iliyohifadhiwa kumbukumbu (ARCHIVED) haiwezi kukataliwa tena.'
      );
    }

    const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
    if (!reason || reason.length < 3) {
      throw new DaktariRegistryHttpError(
        400,
        'REASON_REQUIRED',
        'Sababu ya kukataa ushahidi (reason) inahitajika.'
      );
    }

    const cred =
      (await this.ensurePrivateCredentialsLoaded(professionalId)) ??
      this.privateCredentials.get(professionalId);
    if (
      !cred ||
      typeof cred !== 'object' ||
      !Array.isArray(cred.evidenceEntries) ||
      cred.evidenceEntries.length === 0
    ) {
      throw new DaktariRegistryHttpError(
        400,
        'MISSING_CREDENTIAL_EVIDENCE',
        'Hakuna rekodi halisi ya ushahidi ya kukataa.'
      );
    }

    if (cred.professionalId !== professionalId) {
      throw new DaktariRegistryHttpError(
        400,
        'EVIDENCE_PROFESSIONAL_ID_MISMATCH',
        'Rekodi ya uthibitisho haihusiani na mtaalamu huyu.'
      );
    }

    const requestedEvidenceId =
      typeof input?.evidenceId === 'string' && input.evidenceId.trim()
        ? input.evidenceId.trim()
        : cred.currentEvidenceId;

    if (!requestedEvidenceId) {
      throw new DaktariRegistryHttpError(
        400,
        'MISSING_CREDENTIAL_EVIDENCE',
        'Kitambulisho cha ushahidi (evidenceId) kinahitajika.'
      );
    }

    const targetIndex = cred.evidenceEntries.findIndex(
      (e) => e && e.evidenceId === requestedEvidenceId
    );
    if (targetIndex < 0) {
      throw new DaktariRegistryHttpError(
        400,
        'EVIDENCE_RECORD_NOT_FOUND',
        `Rekodi ya ushahidi "${requestedEvidenceId}" haikupatikana.`
      );
    }

    const targetEntry = cred.evidenceEntries[targetIndex];
    if (!targetEntry || targetEntry.professionalId !== professionalId) {
      throw new DaktariRegistryHttpError(
        400,
        'EVIDENCE_PROFESSIONAL_ID_MISMATCH',
        'Rekodi ya ushahidi haihusiani na professionalId hii.'
      );
    }

    // Repeated identical action check -> HTTP 409 Conflict
    if (
      targetEntry.status === 'REJECTED' &&
      existing.verificationEvidenceStatus === 'REJECTED'
    ) {
      throw new DaktariRegistryHttpError(
        409,
        'EVIDENCE_STATE_CONFLICT',
        'Ushahidi huu tayari umekataliwa (REJECTED).'
      );
    }

    if (targetEntry.status !== 'PENDING_REVIEW' && targetEntry.status !== 'ACCEPTED') {
      throw new DaktariRegistryHttpError(
        400,
        'INVALID_EVIDENCE_TRANSITION',
        `Ushahidi katika hali ya "${targetEntry.status}" hauwezi kukataliwa.`
      );
    }

    const nowIso =
      input?.referenceTime !== undefined
        ? new Date(parseFirestoreTimestampToMs(input.referenceTime) ?? Date.now()).toISOString()
        : new Date().toISOString();
    const updatedEntry: ProfessionalCredentialEvidenceEntry = {
      ...targetEntry,
      status: 'REJECTED',
      reviewedByAdminUid: actorAdminUid,
      reviewedAt: nowIso,
      reviewReason: reason,
      invalidatedAt: nowIso,
      invalidationReason: reason
    };

    const nextEntries = cred.evidenceEntries.map((entry, idx) =>
      idx === targetIndex ? updatedEntry : { ...entry }
    );

    const nextCredentials: PrivateProfessionalCredentialsRecord = {
      ...cred,
      currentEvidenceId: updatedEntry.evidenceId,
      evidenceStatus: 'REJECTED',
      evidenceEntries: nextEntries,
      updatedByAdminUid: actorAdminUid,
      updatedAt: nowIso
    };

    // Verification safeguards when accepted evidence on a verified professional is rejected
    const wasVerified = existing.verificationStatus === 'VERIFIED';
    const wasActive = existing.registrationStatus === 'ACTIVE';
    const verificationSafeguardTriggered = Boolean(wasVerified || wasActive);
    const nextVerificationStatus: RegistryVerificationStatus = wasVerified
      ? 'NEEDS_CORRECTION'
      : existing.verificationStatus;
    const nextRegistrationStatus: RegistryRegistrationStatus =
      wasVerified || wasActive ? 'INACTIVE' : existing.registrationStatus;

    const nextRecord: ProfessionalRegistryRecord = {
      ...existing,
      verificationEvidenceStatus: 'REJECTED',
      verificationStatus: nextVerificationStatus,
      registrationStatus: nextRegistrationStatus,
      verifiedByAdminUid: wasVerified ? null : existing.verifiedByAdminUid,
      verifiedAt: wasVerified ? null : existing.verifiedAt,
      updatedAt: nowIso
    };

    const changedFields = ['verificationEvidenceStatus', 'evidenceId'];
    if (nextVerificationStatus !== existing.verificationStatus) {
      changedFields.push('verificationStatus');
    }
    if (nextRegistrationStatus !== existing.registrationStatus) {
      changedFields.push('registrationStatus');
    }
    if (wasVerified) {
      changedFields.push('verifiedByAdminUid', 'verifiedAt');
    }

    const mutationResult = await this.executeAtomicMutation({
      actorAdminUid,
      professionalId,
      evidenceId: updatedEntry.evidenceId,
      action: 'REJECT_EVIDENCE',
      eventType: 'EVIDENCE_REJECTED',
      reason,
      changedFields,
      previousValues: {
        verificationEvidenceStatus: existing.verificationEvidenceStatus,
        evidenceId: updatedEntry.evidenceId,
        evidenceStatus: targetEntry.status,
        verificationStatus: existing.verificationStatus,
        registrationStatus: existing.registrationStatus,
        verifiedByAdminUid: existing.verifiedByAdminUid,
        verifiedAt: existing.verifiedAt ? String(existing.verifiedAt) : null
      },
      newValues: {
        verificationEvidenceStatus: 'REJECTED',
        evidenceId: updatedEntry.evidenceId,
        evidenceStatus: 'REJECTED',
        verificationStatus: nextVerificationStatus,
        registrationStatus: nextRegistrationStatus,
        verifiedByAdminUid: nextRecord.verifiedByAdminUid,
        verifiedAt: nextRecord.verifiedAt ? String(nextRecord.verifiedAt) : null
      },
      nextRecord,
      nextCredentials
    });

    return {
      record: mutationResult.record,
      evidenceEntry: { ...updatedEntry },
      verificationSafeguardTriggered,
      auditEvent: mutationResult.auditEvent
    };
  }

  /**
   * Returns credential evidence for correction
   * (`POST /api/admin/daktari/professionals/:professionalId/evidence/request-correction`).
   */
  public async returnCredentialEvidenceForCorrection(
    actorAdminUid: string,
    professionalId: string,
    input: {
      evidenceId?: string;
      reason?: string;
      referenceTime?: FirestoreTimestampValue;
    }
  ): Promise<{
    record: ProfessionalRegistryRecord;
    evidenceEntry: ProfessionalCredentialEvidenceEntry;
    verificationSafeguardTriggered: boolean;
    auditEvent: ProfessionalRegistryAuditEvent;
  }> {
    if (!actorAdminUid || !VALID_ID_REGEX.test(actorAdminUid)) {
      throw new DaktariRegistryHttpError(
        401,
        'INVALID_ACTOR_UID',
        'Verified server-side actorAdminUid is required.'
      );
    }

    const existing = this.getProfessionalById(professionalId).professional;
    const reason = typeof input?.reason === 'string' ? input.reason.trim() : '';
    if (!reason || reason.length < 3) {
      throw new DaktariRegistryHttpError(
        400,
        'REASON_REQUIRED',
        'Sababu ya kurudisha ushahidi kwa marekebisho (reason) inahitajika.'
      );
    }

    const cred =
      (await this.ensurePrivateCredentialsLoaded(professionalId)) ??
      this.privateCredentials.get(professionalId);
    if (
      !cred ||
      typeof cred !== 'object' ||
      !Array.isArray(cred.evidenceEntries) ||
      cred.evidenceEntries.length === 0
    ) {
      throw new DaktariRegistryHttpError(
        400,
        'MISSING_CREDENTIAL_EVIDENCE',
        'Hakuna rekodi ya ushahidi ya kurudisha kwa marekebisho.'
      );
    }

    const requestedEvidenceId =
      typeof input?.evidenceId === 'string' && input.evidenceId.trim()
        ? input.evidenceId.trim()
        : cred.currentEvidenceId;

    const targetIndex = cred.evidenceEntries.findIndex(
      (e) => e && e.evidenceId === requestedEvidenceId
    );
    if (targetIndex < 0) {
      throw new DaktariRegistryHttpError(
        400,
        'EVIDENCE_RECORD_NOT_FOUND',
        `Rekodi ya ushahidi "${String(requestedEvidenceId)}" haikupatikana.`
      );
    }

    const targetEntry = cred.evidenceEntries[targetIndex];
    if (targetEntry.status === 'REJECTED' && existing.verificationStatus === 'NEEDS_CORRECTION') {
      throw new DaktariRegistryHttpError(
        409,
        'EVIDENCE_STATE_CONFLICT',
        'Ushahidi huu tayari umerudishwa kwa marekebisho.'
      );
    }

    const nowIso =
      input?.referenceTime !== undefined
        ? new Date(parseFirestoreTimestampToMs(input.referenceTime) ?? Date.now()).toISOString()
        : new Date().toISOString();
    const updatedEntry: ProfessionalCredentialEvidenceEntry = {
      ...targetEntry,
      status: 'REJECTED',
      reviewedByAdminUid: actorAdminUid,
      reviewedAt: nowIso,
      reviewReason: reason,
      invalidatedAt: nowIso,
      invalidationReason: reason
    };

    const nextEntries = cred.evidenceEntries.map((entry, idx) =>
      idx === targetIndex ? updatedEntry : { ...entry }
    );

    const nextCredentials: PrivateProfessionalCredentialsRecord = {
      ...cred,
      currentEvidenceId: updatedEntry.evidenceId,
      evidenceStatus: 'REJECTED',
      evidenceEntries: nextEntries,
      updatedByAdminUid: actorAdminUid,
      updatedAt: nowIso
    };

    const wasVerified = existing.verificationStatus === 'VERIFIED';
    const verificationSafeguardTriggered = Boolean(
      wasVerified || existing.registrationStatus === 'ACTIVE'
    );
    const nextRegStatus: RegistryRegistrationStatus =
      existing.registrationStatus === 'ACTIVE' || wasVerified
        ? 'INACTIVE'
        : existing.registrationStatus;

    const nextRecord: ProfessionalRegistryRecord = {
      ...existing,
      verificationEvidenceStatus: 'REJECTED',
      verificationStatus: 'NEEDS_CORRECTION',
      registrationStatus: nextRegStatus,
      verifiedByAdminUid: wasVerified ? null : existing.verifiedByAdminUid,
      verifiedAt: wasVerified ? null : existing.verifiedAt,
      updatedAt: nowIso
    };

    const mutationResult = await this.executeAtomicMutation({
      actorAdminUid,
      professionalId,
      evidenceId: updatedEntry.evidenceId,
      action: 'RETURN_EVIDENCE_FOR_CORRECTION',
      eventType: 'EVIDENCE_RETURNED_FOR_CORRECTION',
      reason,
      changedFields: [
        'verificationEvidenceStatus',
        'verificationStatus',
        'registrationStatus',
        'evidenceId'
      ],
      previousValues: {
        verificationEvidenceStatus: existing.verificationEvidenceStatus,
        verificationStatus: existing.verificationStatus,
        registrationStatus: existing.registrationStatus,
        evidenceId: updatedEntry.evidenceId
      },
      newValues: {
        verificationEvidenceStatus: 'REJECTED',
        verificationStatus: 'NEEDS_CORRECTION',
        registrationStatus: nextRegStatus,
        evidenceId: updatedEntry.evidenceId
      },
      nextRecord,
      nextCredentials
    });

    return {
      record: mutationResult.record,
      evidenceEntry: { ...updatedEntry },
      verificationSafeguardTriggered,
      auditEvent: mutationResult.auditEvent
    };
  }

  // --------------------------------------------------------------------------
  // D. UPDATE PROFESSIONAL PROFILE (PATCH /api/admin/daktari/professionals/:professionalId)
  // --------------------------------------------------------------------------
  public async updateProfessionalProfile(
    actorAdminUid: string,
    professionalId: string,
    patch: Record<string, any>
  ): Promise<{
    record: ProfessionalRegistryRecord;
    auditEvent: ProfessionalRegistryAuditEvent;
  }> {
    if (!professionalId || !VALID_ID_REGEX.test(professionalId)) {
      throw new DaktariRegistryHttpError(400, 'INVALID_PROFESSIONAL_ID', 'professionalId si sahihi.');
    }
    if (!patch || typeof patch !== 'object') {
      throw new DaktariRegistryHttpError(400, 'INVALID_PAYLOAD', 'Taarifa za mabadiliko zinahitajika.');
    }

    const existing = this.records.get(professionalId);
    if (!existing) {
      throw new DaktariRegistryHttpError(
        404,
        'PROFESSIONAL_NOT_FOUND',
        `Rekodi ya mtaalamu "${professionalId}" haikupatikana.`
      );
    }

    if (isDemoProfessionalRecord(existing) || existing.recordClassification === 'DEMO_ARCHIVE') {
      throw new DaktariRegistryHttpError(
        400,
        'DEMO_RECORD_IMMUTABLE',
        'Rekodi za mfano (DEMO_ARCHIVE) haziwezi kuhaririwa kama rekodi rasmi.'
      );
    }

    const incomingKeys = Object.keys(patch).filter((k) => k !== 'reason');
    if (incomingKeys.length === 0) {
      throw new DaktariRegistryHttpError(
        400,
        'EMPTY_UPDATE_PAYLOAD',
        'Hakuna sehemu iliyotumwa kwa ajili ya kuhaririwa.'
      );
    }

    // 1. Strict mass-assignment & immutable field guard
    for (const key of incomingKeys) {
      if (
        (FORBIDDEN_MASS_ASSIGNMENT_FIELDS as readonly string[]).includes(key) ||
        !(ALLOWED_PROFESSIONAL_PATCH_FIELDS as readonly string[]).includes(key)
      ) {
        throw new DaktariRegistryHttpError(
          400,
          'IMMUTABLE_OR_GOVERNANCE_FIELD_FORBIDDEN',
          `Sehemu "${key}" haiwezi kubadilishwa kupitia PATCH ya wasifu.`
        );
      }
    }

    const nextRecord: ProfessionalRegistryRecord = { ...existing };
    const changedFields: string[] = [];
    const previousValues: Record<string, unknown> = {};
    const newValues: Record<string, unknown> = {};

    const recordChange = (field: keyof ProfessionalRegistryRecord, newVal: any) => {
      const oldVal = existing[field];
      if (JSON.stringify(oldVal) !== JSON.stringify(newVal)) {
        if (!changedFields.includes(String(field))) {
          changedFields.push(String(field));
        }
        previousValues[String(field)] = oldVal as SafeAuditValue;
        newValues[String(field)] = newVal as SafeAuditValue;
        (nextRecord as any)[field] = newVal;
      }
    };

    // Normalize optional `category` alias into `professionalCategory`
    const rawPatchCategory =
      patch.professionalCategory !== undefined ? patch.professionalCategory : patch.category;

    // 2. Validate category & authority compatibility if either is modified
    const nextCategory: StandardProfessionalCategory =
      rawPatchCategory !== undefined ? rawPatchCategory : existing.professionalCategory;

    if (!isStandardProfessionalCategory(nextCategory)) {
      throw new DaktariRegistryHttpError(
        400,
        'INVALID_CATEGORY',
        'Kundi la mtaalamu si sahihi.'
      );
    }

    let nextAuthority: string | null =
      patch.verificationAuthority !== undefined
        ? typeof patch.verificationAuthority === 'string' && patch.verificationAuthority.trim()
          ? patch.verificationAuthority.trim()
          : null
        : existing.verificationAuthority;

    if (
      nextAuthority !== null &&
      !isAuthorityCompatibleWithCategory(
        nextAuthority,
        nextCategory,
        this.getVerificationAuthorities()
      )
    ) {
      if (rawPatchCategory !== undefined && patch.verificationAuthority === undefined) {
        // Category changed without specifying a new authority; clear the old incompatible authority as part of the reset
        nextAuthority = null;
      } else {
        throw new DaktariRegistryHttpError(
          400,
          'INCOMPATIBLE_AUTHORITY',
          `Mamlaka "${nextAuthority}" haiendani na kundi "${nextCategory}".`
        );
      }
    }

    if (rawPatchCategory !== undefined) {
      recordChange('professionalCategory', nextCategory);
    }
    if (patch.verificationAuthority !== undefined || nextAuthority !== existing.verificationAuthority) {
      recordChange('verificationAuthority', nextAuthority);
    }

    if (patch.fullName !== undefined) {
      const fn = typeof patch.fullName === 'string' ? patch.fullName.trim() : '';
      if (fn.length < 2 || fn.length > 160) {
        throw new DaktariRegistryHttpError(400, 'INVALID_FULL_NAME', 'Jina kamili si sahihi.');
      }
      recordChange('fullName', fn);
    }

    if (patch.professionalTitle !== undefined && typeof patch.professionalTitle === 'string') {
      recordChange('professionalTitle', patch.professionalTitle.trim());
    }

    if (patch.region !== undefined) {
      const reg = typeof patch.region === 'string' ? patch.region.trim() : '';
      if (!reg) throw new DaktariRegistryHttpError(400, 'INVALID_REGION', 'Mkoa unahitajika.');
      recordChange('region', reg);
    }

    if (patch.district !== undefined) {
      const dist = typeof patch.district === 'string' ? patch.district.trim() : '';
      if (!dist) throw new DaktariRegistryHttpError(400, 'INVALID_DISTRICT', 'Wilaya inahitajika.');
      recordChange('district', dist);
    }

    if (patch.wardOrArea !== undefined && typeof patch.wardOrArea === 'string') {
      recordChange('wardOrArea', patch.wardOrArea.trim());
    }

    if (patch.locationDescription !== undefined && typeof patch.locationDescription === 'string') {
      recordChange('locationDescription', patch.locationDescription.trim());
    }

    if (patch.phone !== undefined) {
      const ph = typeof patch.phone === 'string' ? patch.phone.trim() : '';
      if (!ph) throw new DaktariRegistryHttpError(400, 'INVALID_PHONE', 'Namba ya simu inahitajika.');
      recordChange('phone', ph);
    }

    if (patch.whatsapp !== undefined && typeof patch.whatsapp === 'string') {
      recordChange('whatsapp', patch.whatsapp.trim());
    }

    if (patch.publicContactSharingApproved !== undefined) {
      if (typeof patch.publicContactSharingApproved !== 'boolean') {
        throw new DaktariRegistryHttpError(
          400,
          'INVALID_CONTACT_SHARING_FLAG',
          'publicContactSharingApproved lazima iwe true au false.'
        );
      }
      recordChange('publicContactSharingApproved', patch.publicContactSharingApproved);
    }

    if (patch.bio !== undefined && typeof patch.bio === 'string') {
      recordChange('bio', patch.bio.trim().slice(0, 2000));
    }

    if (patch.profileImage !== undefined && typeof patch.profileImage === 'string') {
      recordChange('profileImage', patch.profileImage.trim());
    }

    if (patch.emergencyAvailable !== undefined) {
      recordChange('emergencyAvailable', Boolean(patch.emergencyAvailable));
    }

    if (patch.availability !== undefined && typeof patch.availability === 'string') {
      recordChange('availability', patch.availability.trim());
    }

    if (patch.animalTypesServed !== undefined) {
      if (!Array.isArray(patch.animalTypesServed)) {
        throw new DaktariRegistryHttpError(400, 'INVALID_ANIMAL_TYPES', 'animalTypesServed lazima iwe orodha.');
      }
      recordChange(
        'animalTypesServed',
        patch.animalTypesServed
          .filter((s: unknown): s is string => typeof s === 'string' && s.trim().length > 0)
          .slice(0, 25)
      );
    }

    if (patch.specialization !== undefined) {
      if (!Array.isArray(patch.specialization)) {
        throw new DaktariRegistryHttpError(400, 'INVALID_SPECIALIZATION', 'specialization lazima iwe orodha.');
      }
      recordChange(
        'specialization',
        patch.specialization
          .filter((s: unknown): s is string => typeof s === 'string' && s.trim().length > 0)
          .slice(0, 25)
      );
    }

    if (patch.authorityRegistrationNumber !== undefined) {
      const regNum =
        typeof patch.authorityRegistrationNumber === 'string' &&
        patch.authorityRegistrationNumber.trim()
          ? patch.authorityRegistrationNumber.trim()
          : null;
      recordChange('authorityRegistrationNumber', regNum);
    }

    if (patch.verificationExpiryDate !== undefined) {
      if (patch.verificationExpiryDate === null || patch.verificationExpiryDate === '') {
        recordChange('verificationExpiryDate', null);
        nextRecord.verificationExpiryTimeMs = null;
      } else {
        const expMs = parseFirestoreTimestampToMs(patch.verificationExpiryDate);
        if (expMs === null) {
          throw new DaktariRegistryHttpError(
            400,
            'INVALID_EXPIRY_DATE',
            'Tarehe ya mwisho wa uthibitisho (verificationExpiryDate) si sahihi.'
          );
        }
        recordChange('verificationExpiryDate', new Date(expMs).toISOString());
        nextRecord.verificationExpiryTimeMs = expMs;
      }
    }

    // Phase 1D Step 2: `userId` and account-linking fields are strictly rejected
    // by the mass-assignment guard above and can never be modified via generic PATCH.

    if (changedFields.length === 0) {
      throw new DaktariRegistryHttpError(
        400,
        'NO_EFFECTIVE_CHANGES',
        'Hakuna mabadiliko mapya yaliyogunduliwa kwenye taarifa za mtaalamu.'
      );
    }

    const nowIso = new Date().toISOString();

    // 3. Verified Record Protection (Phase 1C.1 — Step 2, Requirement 4):
    //    Inspect whether any protected regulatory/identity field changed:
    //    - professionalCategory (or category)
    //    - verificationAuthority
    //    - authorityRegistrationNumber
    //    - verificationExpiryDate
    const protectedRegulatoryFields = [
      'professionalCategory',
      'verificationAuthority',
      'authorityRegistrationNumber',
      'verificationExpiryDate'
    ] as const;

    const changedProtectedFields = changedFields.filter((f) =>
      (protectedRegulatoryFields as readonly string[]).includes(f)
    );

    let nextCredentials: PrivateProfessionalCredentialsRecord | undefined;
    let eventType: ProfessionalRegistryAuditEventType = 'PROFESSIONAL_UPDATED';
    let auditAction = 'UPDATE_PROFESSIONAL_PROFILE';
    let auditEvidenceId: string | null | undefined = undefined;

    if (changedProtectedFields.length > 0) {
      const existingCred =
        (await this.ensurePrivateCredentialsLoaded(professionalId)) ??
        this.privateCredentials.get(professionalId);

      if (existing.verificationStatus === 'VERIFIED' || existing.verificationEvidenceStatus === 'ACCEPTED') {
        if (existingCred && Array.isArray(existingCred.evidenceEntries)) {
          const invalidatedEntries = existingCred.evidenceEntries.map((entry) => {
            if (entry.status === 'ACCEPTED') {
              return {
                ...entry,
                status: 'PENDING_REVIEW' as const,
                reviewedByAdminUid: null,
                reviewedAt: null,
                invalidatedAt: nowIso,
                invalidationReason: `Protected verification field(s) changed (${changedProtectedFields.join(
                  ', '
                )}); requires fresh evidence review.`
              };
            }
            return { ...entry };
          });
          nextCredentials = {
            ...existingCred,
            evidenceStatus: 'PENDING_REVIEW',
            evidenceEntries: invalidatedEntries,
            updatedByAdminUid: actorAdminUid,
            updatedAt: nowIso
          };
          auditEvidenceId = existingCred.currentEvidenceId;
          recordChange('verificationEvidenceStatus', 'PENDING_REVIEW');
        } else {
          recordChange('verificationEvidenceStatus', 'NOT_PROVIDED');
        }
      }

      if (existing.verificationStatus === 'VERIFIED') {
        recordChange('verificationStatus', 'PENDING');
        recordChange('registrationStatus', 'INACTIVE');
        recordChange('verifiedByAdminUid', null);
        recordChange('verifiedAt', null);
        eventType = 'VERIFICATION_RESET';
        auditAction = 'RESET_VERIFICATION_ON_PROTECTED_CHANGE';
      }
    }

    nextRecord.updatedAt = nowIso;

    return this.executeAtomicMutation({
      actorAdminUid,
      professionalId,
      ...(auditEvidenceId !== undefined ? { evidenceId: auditEvidenceId } : {}),
      action: auditAction,
      eventType,
      reason:
        typeof patch.reason === 'string' && patch.reason.trim()
          ? patch.reason.trim()
          : eventType === 'VERIFICATION_RESET'
          ? `Uthibitisho umewekwa upya (PENDING / INACTIVE) baada ya kubadilisha taarifa nyeti za usajili (${changedProtectedFields.join(
              ', '
            )}).`
          : `Wasifu wa mtaalamu umehaririwa (${changedFields.join(', ')}).`,
      changedFields,
      previousValues,
      newValues,
      nextRecord,
      nextCredentials
    });
  }

  // --------------------------------------------------------------------------
  // E.1 GRANT VERIFICATION (POST /api/admin/daktari/professionals/:professionalId/verify)
  // --------------------------------------------------------------------------
  public async grantVerification(
    actorAdminUid: string,
    professionalId: string,
    input: {
      verificationAuthority?: string;
      authorityRegistrationNumber?: string;
      verificationExpiryDate?: FirestoreTimestampValue | null;
      verificationEvidenceStatus?: VerificationEvidenceStatus;
      reason?: string;
      referenceTime?: FirestoreTimestampValue;
      policy?: ProfessionalEligibilityPolicy;
    }
  ): Promise<{
    record: ProfessionalRegistryRecord;
    auditEvent: ProfessionalRegistryAuditEvent;
  }> {
    const existing = this.getProfessionalById(professionalId).professional;

    if (isDemoProfessionalRecord(existing) || existing.recordClassification === 'DEMO_ARCHIVE') {
      throw new DaktariRegistryHttpError(
        400,
        'DEMO_RECORD_VERIFICATION_FORBIDDEN',
        'Rekodi za mfano (DEMO_ARCHIVE) haziwezi kuthibitishwa.'
      );
    }

    if (existing.registrationStatus === 'ARCHIVED') {
      throw new DaktariRegistryHttpError(
        400,
        'INVALID_STATE_TRANSITION',
        'Rekodi iliyohifadhiwa kumbukumbu (ARCHIVED) haiwezi kuthibitishwa.'
      );
    }

    if (existing.verificationStatus === 'SUSPENDED') {
      throw new DaktariRegistryHttpError(
        400,
        'INVALID_STATE_TRANSITION',
        'Rekodi iliyosimamishwa (SUSPENDED) lazima irudishwe kupitia hatua ya reinstate.'
      );
    }

    // Reject client attempts to force or override verificationEvidenceStatus in grantVerification
    if (
      input.verificationEvidenceStatus !== undefined &&
      input.verificationEvidenceStatus !== existing.verificationEvidenceStatus
    ) {
      throw new DaktariRegistryHttpError(
        400,
        'EVIDENCE_STATUS_OVERRIDE_FORBIDDEN',
        'Huruhusiwi kubadilisha verificationEvidenceStatus moja kwa moja kupitia grantVerification; tumia hatua rasmi za ukaguzi wa ushahidi.'
      );
    }

    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (!reason || reason.length < 3) {
      throw new DaktariRegistryHttpError(
        400,
        'REASON_REQUIRED',
        'Sababu au maelezo ya uthibitisho (reason) yanahitajika.'
      );
    }

    const authority =
      typeof input.verificationAuthority === 'string' && input.verificationAuthority.trim()
        ? input.verificationAuthority.trim()
        : existing.verificationAuthority;

    const effectivePolicy = this.getAuthoritativePolicy(input.policy);
    const effectiveAuthorities =
      effectivePolicy?.authorities ?? this.getVerificationAuthorities();

    if (
      !authority ||
      !isAuthorityCompatibleWithCategory(
        authority,
        existing.professionalCategory,
        effectiveAuthorities
      )
    ) {
      throw new DaktariRegistryHttpError(
        400,
        'INCOMPATIBLE_AUTHORITY',
        `Mamlaka ya uthibitisho "${String(authority || '')}" haiendani na kundi "${
          existing.professionalCategory
        }" au haiko hai (INACTIVE).`
      );
    }

    const regNumber =
      typeof input.authorityRegistrationNumber === 'string' &&
      input.authorityRegistrationNumber.trim()
        ? input.authorityRegistrationNumber.trim()
        : existing.authorityRegistrationNumber;

    const categoryDef = getProfessionalCategoryDefinition(existing.professionalCategory);
    if (categoryDef?.requiresAuthorityRegistrationNumber && !regNumber) {
      throw new DaktariRegistryHttpError(
        400,
        'MISSING_AUTHORITY_REGISTRATION_NUMBER',
        'Namba ya usajili wa mamlaka (authorityRegistrationNumber) inahitajika.'
      );
    }

    const refTimeMs =
      input.referenceTime !== undefined
        ? parseFirestoreTimestampToMs(input.referenceTime) ?? Date.now()
        : Date.now();

    const rawExpiry =
      input.verificationExpiryDate !== undefined
        ? input.verificationExpiryDate
        : existing.verificationExpiryDate;

    const expiryRequired = isVerificationExpiryRequiredByPolicy({
      category: existing.professionalCategory,
      authorityId: authority,
      policy: effectivePolicy
    });

    let normalizedExpiryIso: string | null = null;
    let normalizedExpiryMs: number | null = null;
    if (rawExpiry === null || rawExpiry === undefined) {
      if (expiryRequired) {
        throw new DaktariRegistryHttpError(
          400,
          'EVIDENCE_EXPIRY_REQUIRED',
          'Tarehe ya mwisho wa uthibitisho (verificationExpiryDate) inahitajika.'
        );
      }
    } else if (typeof rawExpiry === 'string' && rawExpiry.trim() === '') {
      throw new DaktariRegistryHttpError(
        400,
        'INVALID_VERIFICATION_EXPIRY',
        'Tarehe ya mwisho wa uthibitisho (verificationExpiryDate) haiwezi kuwa tupu.'
      );
    } else {
      const expMs = parseFirestoreTimestampToMs(rawExpiry);
      if (expMs === null) {
        throw new DaktariRegistryHttpError(
          400,
          'INVALID_VERIFICATION_EXPIRY',
          'Tarehe ya mwisho wa uthibitisho si sahihi.'
        );
      }
      if (expMs <= refTimeMs) {
        throw new DaktariRegistryHttpError(
          400,
          'VERIFICATION_EXPIRED',
          'Tarehe ya mwisho wa uthibitisho tayari imepita (expired).'
        );
      }
      normalizedExpiryIso = new Date(expMs).toISOString();
      normalizedExpiryMs = expMs;
    }

    if (
      existing.verificationExpiryDate !== null &&
      existing.verificationExpiryDate !== undefined
    ) {
      if (
        typeof existing.verificationExpiryDate === 'string' &&
        existing.verificationExpiryDate.trim() === ''
      ) {
        throw new DaktariRegistryHttpError(
          400,
          'INVALID_VERIFICATION_EXPIRY',
          'Tarehe ya mwisho wa uthibitisho kwenye rekodi si sahihi.'
        );
      }
      const existingRecExpMs = parseFirestoreTimestampToMs(existing.verificationExpiryDate);
      if (existingRecExpMs === null) {
        throw new DaktariRegistryHttpError(
          400,
          'INVALID_VERIFICATION_EXPIRY',
          'Tarehe ya mwisho wa uthibitisho kwenye rekodi si sahihi.'
        );
      }
      if (normalizedExpiryMs !== existingRecExpMs) {
        throw new DaktariRegistryHttpError(
          400,
          'EVIDENCE_EXPIRY_MISMATCH',
          'Tarehe ya mwisho wa uthibitisho inayotolewa kwenye ombi hailingani na tarehe iliyopo kwenye rekodi ya mtaalamu.'
        );
      }
    }

    // Phase 1C.1 Step 2 Acceptance & Expiry Integrity Gate:
    // grantVerification() MUST NEVER silently convert NOT_PROVIDED / PENDING_REVIEW / REJECTED to ACCEPTED.
    // A real, accepted credential record associated with `professionalId` and matching the
    // category, authority, registration number, and expiry date MUST exist.
    const candidateForEvidenceCheck: ProfessionalRegistryRecord = {
      ...existing,
      verificationAuthority: authority,
      authorityRegistrationNumber: regNumber,
      verificationExpiryDate: normalizedExpiryIso,
      verificationExpiryTimeMs: normalizedExpiryMs
    };

    await this.ensurePrivateCredentialsLoaded(professionalId);
    const evidenceIntegrity = this.hasValidAcceptedCredentialEvidence(
      professionalId,
      candidateForEvidenceCheck,
      { policy: effectivePolicy }
    );
    if (!evidenceIntegrity.valid) {
      if (
        ['EVIDENCE_EXPIRY_REQUIRED', 'EVIDENCE_EXPIRY_MISMATCH', 'INVALID_VERIFICATION_EXPIRY'].includes(
          evidenceIntegrity.reasonCode
        )
      ) {
        throw new DaktariRegistryHttpError(
          400,
          evidenceIntegrity.reasonCode,
          `Uthibitisho wa mtaalamu umekataliwa kutokana na kasoro ya tarehe ya mwisho wa uthibitisho (${evidenceIntegrity.reasonCode}).`
        );
      }
      throw new DaktariRegistryHttpError(
        400,
        'EVIDENCE_NOT_ACCEPTED',
        `Uthibitisho wa mtaalamu hauwezi kutolewa bila rekodi halisi ya ushahidi iliyokaguliwa na kukubaliwa (${evidenceIntegrity.reasonCode}).`
      );
    }

    const nowIso = new Date().toISOString();

    const nextRecord: ProfessionalRegistryRecord = {
      ...existing,
      verificationStatus: 'VERIFIED',
      verificationAuthority: authority,
      authorityRegistrationNumber: regNumber,
      verifiedByAdminUid: actorAdminUid,
      verifiedAt: nowIso,
      verificationExpiryDate: normalizedExpiryIso,
      verificationExpiryTimeMs: normalizedExpiryMs,
      verificationEvidenceStatus: 'ACCEPTED',
      authorityStatus: 'ACTIVE',
      isRestricted: false,
      updatedAt: nowIso
    };

    return this.executeAtomicMutation({
      actorAdminUid,
      professionalId,
      evidenceId: evidenceIntegrity.entry?.evidenceId ?? null,
      action: 'GRANT_VERIFICATION',
      eventType: 'VERIFICATION_GRANTED',
      reason,
      changedFields: [
        'verificationStatus',
        'verificationAuthority',
        'authorityRegistrationNumber',
        'verifiedByAdminUid',
        'verifiedAt',
        'verificationExpiryDate',
        'verificationEvidenceStatus'
      ],
      previousValues: {
        verificationStatus: existing.verificationStatus,
        verificationAuthority: existing.verificationAuthority,
        authorityRegistrationNumber: existing.authorityRegistrationNumber,
        verifiedByAdminUid: existing.verifiedByAdminUid,
        verificationExpiryDate: existing.verificationExpiryDate
          ? String(existing.verificationExpiryDate)
          : null
      },
      newValues: {
        verificationStatus: 'VERIFIED',
        verificationAuthority: authority,
        authorityRegistrationNumber: regNumber,
        verifiedByAdminUid: actorAdminUid,
        verifiedAt: nowIso,
        verificationExpiryDate: normalizedExpiryIso
      },
      nextRecord
    });
  }

  // --------------------------------------------------------------------------
  // E.2 REQUEST CORRECTION (POST /api/admin/daktari/professionals/:professionalId/request-correction)
  // --------------------------------------------------------------------------
  public async requestCorrection(
    actorAdminUid: string,
    professionalId: string,
    input: { reason?: string }
  ): Promise<{
    record: ProfessionalRegistryRecord;
    auditEvent: ProfessionalRegistryAuditEvent;
  }> {
    const existing = this.getProfessionalById(professionalId).professional;

    if (existing.registrationStatus === 'ARCHIVED') {
      throw new DaktariRegistryHttpError(
        400,
        'INVALID_STATE_TRANSITION',
        'Rekodi iliyohifadhiwa kumbukumbu (ARCHIVED) haiwezi kubadilishwa.'
      );
    }

    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (!reason || reason.length < 3) {
      throw new DaktariRegistryHttpError(
        400,
        'REASON_REQUIRED',
        'Sababu ya kuhitaji marekebisho (reason) inahitajika.'
      );
    }

    const nowIso = new Date().toISOString();
    const nextRegStatus: RegistryRegistrationStatus =
      existing.registrationStatus === 'ACTIVE' ? 'INACTIVE' : existing.registrationStatus;

    const nextRecord: ProfessionalRegistryRecord = {
      ...existing,
      verificationStatus: 'NEEDS_CORRECTION',
      registrationStatus: nextRegStatus,
      updatedAt: nowIso
    };

    return this.executeAtomicMutation({
      actorAdminUid,
      professionalId,
      eventType: 'VERIFICATION_CORRECTED',
      reason,
      changedFields: ['verificationStatus', 'registrationStatus'],
      previousValues: {
        verificationStatus: existing.verificationStatus,
        registrationStatus: existing.registrationStatus
      },
      newValues: {
        verificationStatus: 'NEEDS_CORRECTION',
        registrationStatus: nextRegStatus
      },
      nextRecord
    });
  }

  // --------------------------------------------------------------------------
  // E.3 REJECT VERIFICATION (POST /api/admin/daktari/professionals/:professionalId/reject)
  // --------------------------------------------------------------------------
  public async rejectVerification(
    actorAdminUid: string,
    professionalId: string,
    input: { reason?: string }
  ): Promise<{
    record: ProfessionalRegistryRecord;
    auditEvent: ProfessionalRegistryAuditEvent;
  }> {
    const existing = this.getProfessionalById(professionalId).professional;

    if (existing.registrationStatus === 'ARCHIVED') {
      throw new DaktariRegistryHttpError(
        400,
        'INVALID_STATE_TRANSITION',
        'Rekodi iliyohifadhiwa kumbukumbu (ARCHIVED) haiwezi kukataliwa tena.'
      );
    }

    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (!reason || reason.length < 3) {
      throw new DaktariRegistryHttpError(
        400,
        'REASON_REQUIRED',
        'Sababu ya kukataa uthibitisho (reason) inahitajika.'
      );
    }

    const nowIso = new Date().toISOString();
    const nextRegStatus: RegistryRegistrationStatus =
      existing.registrationStatus === 'ACTIVE' ? 'INACTIVE' : existing.registrationStatus;

    const existingCred =
      (await this.ensurePrivateCredentialsLoaded(professionalId)) ??
      this.privateCredentials.get(professionalId);
    let nextCredentials: PrivateProfessionalCredentialsRecord | undefined;
    if (existingCred && Array.isArray(existingCred.evidenceEntries)) {
      nextCredentials = {
        ...existingCred,
        evidenceStatus: 'REJECTED',
        evidenceEntries: existingCred.evidenceEntries.map((entry) =>
          entry.evidenceId === existingCred.currentEvidenceId
            ? {
                ...entry,
                status: 'REJECTED',
                reviewedByAdminUid: actorAdminUid,
                reviewedAt: nowIso,
                reviewReason: reason,
                invalidatedAt: nowIso,
                invalidationReason: reason
              }
            : { ...entry }
        ),
        updatedByAdminUid: actorAdminUid,
        updatedAt: nowIso
      };
    }

    const nextRecord: ProfessionalRegistryRecord = {
      ...existing,
      verificationStatus: 'REJECTED',
      registrationStatus: nextRegStatus,
      verificationEvidenceStatus: 'REJECTED',
      verifiedByAdminUid: null,
      verifiedAt: null,
      updatedAt: nowIso
    };

    return this.executeAtomicMutation({
      actorAdminUid,
      professionalId,
      evidenceId: existingCred?.currentEvidenceId ?? null,
      eventType: 'VERIFICATION_REJECTED',
      reason,
      changedFields: [
        'verificationStatus',
        'registrationStatus',
        'verificationEvidenceStatus'
      ],
      previousValues: {
        verificationStatus: existing.verificationStatus,
        registrationStatus: existing.registrationStatus,
        verificationEvidenceStatus: existing.verificationEvidenceStatus
      },
      newValues: {
        verificationStatus: 'REJECTED',
        registrationStatus: nextRegStatus,
        verificationEvidenceStatus: 'REJECTED'
      },
      nextRecord,
      nextCredentials
    });
  }

  // --------------------------------------------------------------------------
  // E.4 SUSPEND VERIFICATION (POST /api/admin/daktari/professionals/:professionalId/suspend)
  // --------------------------------------------------------------------------
  public async suspendVerification(
    actorAdminUid: string,
    professionalId: string,
    input: { reason?: string }
  ): Promise<{
    record: ProfessionalRegistryRecord;
    auditEvent: ProfessionalRegistryAuditEvent;
  }> {
    const existing = this.getProfessionalById(professionalId).professional;

    if (existing.registrationStatus === 'ARCHIVED') {
      throw new DaktariRegistryHttpError(
        400,
        'INVALID_STATE_TRANSITION',
        'Rekodi iliyohifadhiwa kumbukumbu (ARCHIVED) haiwezi kusimamishwa.'
      );
    }

    if (existing.verificationStatus === 'SUSPENDED') {
      throw new DaktariRegistryHttpError(
        400,
        'INVALID_STATE_TRANSITION',
        'Rekodi hii tayari imesimamishwa (SUSPENDED).'
      );
    }

    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (!reason || reason.length < 3) {
      throw new DaktariRegistryHttpError(
        400,
        'REASON_REQUIRED',
        'Sababu ya kusimamisha uthibitisho (reason) inahitajika.'
      );
    }

    const nowIso = new Date().toISOString();
    const nextRecord: ProfessionalRegistryRecord = {
      ...existing,
      verificationStatus: 'SUSPENDED',
      registrationStatus: 'INACTIVE',
      updatedAt: nowIso
    };

    return this.executeAtomicMutation({
      actorAdminUid,
      professionalId,
      eventType: 'VERIFICATION_SUSPENDED',
      reason,
      changedFields: ['verificationStatus', 'registrationStatus'],
      previousValues: {
        verificationStatus: existing.verificationStatus,
        registrationStatus: existing.registrationStatus
      },
      newValues: {
        verificationStatus: 'SUSPENDED',
        registrationStatus: 'INACTIVE'
      },
      nextRecord
    });
  }

  // --------------------------------------------------------------------------
  // E.5 REINSTATE VERIFICATION (POST /api/admin/daktari/professionals/:professionalId/reinstate)
  // --------------------------------------------------------------------------
  public async reinstateVerification(
    actorAdminUid: string,
    professionalId: string,
    input: {
      reason?: string;
      verificationExpiryDate?: FirestoreTimestampValue | null;
      referenceTime?: FirestoreTimestampValue;
      policy?: ProfessionalEligibilityPolicy;
    }
  ): Promise<{
    record: ProfessionalRegistryRecord;
    auditEvent: ProfessionalRegistryAuditEvent;
  }> {
    const existing = this.getProfessionalById(professionalId).professional;

    if (
      existing.verificationStatus !== 'SUSPENDED' &&
      existing.verificationStatus !== 'EXPIRED'
    ) {
      throw new DaktariRegistryHttpError(
        400,
        'INVALID_STATE_TRANSITION',
        `Reinstate inaruhusiwa tu kwa rekodi zilizo SUSPENDED au EXPIRED (hali ya sasa: ${existing.verificationStatus}).`
      );
    }

    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (!reason || reason.length < 3) {
      throw new DaktariRegistryHttpError(
        400,
        'REASON_REQUIRED',
        'Sababu ya kurudisha uthibitisho (reason) inahitajika.'
      );
    }

    const effectivePolicy = this.getAuthoritativePolicy(input.policy);
    const effectiveAuthorities =
      effectivePolicy?.authorities ?? this.getVerificationAuthorities();

    if (
      !existing.verificationAuthority ||
      !isAuthorityCompatibleWithCategory(
        existing.verificationAuthority,
        existing.professionalCategory,
        effectiveAuthorities
      )
    ) {
      throw new DaktariRegistryHttpError(
        400,
        'INCOMPATIBLE_AUTHORITY',
        'Mamlaka halali ya uthibitisho inahitajika kabla ya kurudisha uthibitisho.'
      );
    }

    if (!existing.authorityRegistrationNumber) {
      throw new DaktariRegistryHttpError(
        400,
        'MISSING_AUTHORITY_REGISTRATION_NUMBER',
        'Namba ya usajili wa mamlaka inahitajika.'
      );
    }

    const refTimeMs =
      input.referenceTime !== undefined
        ? parseFirestoreTimestampToMs(input.referenceTime) ?? Date.now()
        : Date.now();

    const rawExpiry =
      input.verificationExpiryDate !== undefined
        ? input.verificationExpiryDate
        : existing.verificationExpiryDate;

    const expiryRequired = isVerificationExpiryRequiredByPolicy({
      category: existing.professionalCategory,
      authorityId: existing.verificationAuthority,
      policy: effectivePolicy
    });

    let nextExpiryIso: string | null = null;
    let nextExpiryMs: number | null = null;
    if (rawExpiry === null || rawExpiry === undefined) {
      if (expiryRequired) {
        throw new DaktariRegistryHttpError(
          400,
          'EVIDENCE_EXPIRY_REQUIRED',
          'Tarehe ya mwisho wa uthibitisho (verificationExpiryDate) inahitajika.'
        );
      }
    } else if (typeof rawExpiry === 'string' && rawExpiry.trim() === '') {
      throw new DaktariRegistryHttpError(
        400,
        'INVALID_VERIFICATION_EXPIRY',
        'Tarehe ya mwisho wa uthibitisho (verificationExpiryDate) haiwezi kuwa tupu.'
      );
    } else {
      const expMs = parseFirestoreTimestampToMs(rawExpiry);
      if (expMs === null) {
        throw new DaktariRegistryHttpError(
          400,
          'INVALID_VERIFICATION_EXPIRY',
          'Tarehe ya mwisho wa uthibitisho si sahihi.'
        );
      }
      if (expMs <= refTimeMs) {
        throw new DaktariRegistryHttpError(
          400,
          'VERIFICATION_EXPIRED',
          'Tarehe halali ya baadaye ya mwisho wa uthibitisho (verificationExpiryDate) inahitajika.'
        );
      }
      nextExpiryIso = new Date(expMs).toISOString();
      nextExpiryMs = expMs;
    }

    if (
      existing.verificationExpiryDate !== null &&
      existing.verificationExpiryDate !== undefined
    ) {
      if (
        typeof existing.verificationExpiryDate === 'string' &&
        existing.verificationExpiryDate.trim() === ''
      ) {
        throw new DaktariRegistryHttpError(
          400,
          'INVALID_VERIFICATION_EXPIRY',
          'Tarehe ya mwisho wa uthibitisho kwenye rekodi si sahihi.'
        );
      }
      const existingRecExpMs = parseFirestoreTimestampToMs(existing.verificationExpiryDate);
      if (existingRecExpMs === null) {
        throw new DaktariRegistryHttpError(
          400,
          'INVALID_VERIFICATION_EXPIRY',
          'Tarehe ya mwisho wa uthibitisho kwenye rekodi si sahihi.'
        );
      }
    }

    const nowIso = new Date().toISOString();

    const candidateForReinstate: ProfessionalRegistryRecord = {
      ...existing,
      verificationExpiryDate: nextExpiryIso,
      verificationExpiryTimeMs: nextExpiryMs
    };

    await this.ensurePrivateCredentialsLoaded(professionalId);
    const evidenceIntegrity = this.hasValidAcceptedCredentialEvidence(
      professionalId,
      candidateForReinstate,
      { policy: effectivePolicy }
    );
    if (!evidenceIntegrity.valid) {
      if (
        ['EVIDENCE_EXPIRY_REQUIRED', 'EVIDENCE_EXPIRY_MISMATCH', 'INVALID_VERIFICATION_EXPIRY'].includes(
          evidenceIntegrity.reasonCode
        )
      ) {
        throw new DaktariRegistryHttpError(
          400,
          evidenceIntegrity.reasonCode,
          `Uthibitisho hauwezi kurudishwa kutokana na kasoro ya tarehe ya mwisho wa uthibitisho (${evidenceIntegrity.reasonCode}).`
        );
      }
      throw new DaktariRegistryHttpError(
        400,
        'EVIDENCE_NOT_ACCEPTED',
        `Uthibitisho hauwezi kurudishwa bila rekodi halisi ya ushahidi iliyokubaliwa (${evidenceIntegrity.reasonCode}).`
      );
    }

    const nextRecord: ProfessionalRegistryRecord = {
      ...existing,
      verificationStatus: 'VERIFIED',
      verifiedByAdminUid: actorAdminUid,
      verifiedAt: nowIso,
      verificationExpiryDate: nextExpiryIso,
      verificationExpiryTimeMs: nextExpiryMs,
      authorityStatus: 'ACTIVE',
      isRestricted: false,
      updatedAt: nowIso
    };

    return this.executeAtomicMutation({
      actorAdminUid,
      professionalId,
      evidenceId: evidenceIntegrity.entry?.evidenceId ?? null,
      eventType: 'VERIFICATION_REINSTATED',
      reason,
      changedFields: [
        'verificationStatus',
        'verifiedByAdminUid',
        'verifiedAt',
        'verificationExpiryDate'
      ],
      previousValues: {
        verificationStatus: existing.verificationStatus,
        verificationExpiryDate: existing.verificationExpiryDate
          ? String(existing.verificationExpiryDate)
          : null
      },
      newValues: {
        verificationStatus: 'VERIFIED',
        verifiedByAdminUid: actorAdminUid,
        verifiedAt: nowIso,
        verificationExpiryDate: nextExpiryIso
      },
      nextRecord
    });
  }

  // --------------------------------------------------------------------------
  // E.6 ACTIVATE / DEACTIVATE REGISTRATION (POST /api/admin/daktari/professionals/:professionalId/registration)
  // --------------------------------------------------------------------------
  public async updateRegistrationStatus(
    actorAdminUid: string,
    professionalId: string,
    input: {
      action: 'ACTIVATE' | 'DEACTIVATE';
      reason?: string;
      referenceTime?: FirestoreTimestampValue;
      policy?: ProfessionalEligibilityPolicy;
    }
  ): Promise<{
    record: ProfessionalRegistryRecord;
    auditEvent: ProfessionalRegistryAuditEvent;
  }> {
    const existing = this.getProfessionalById(professionalId).professional;

    if (isDemoProfessionalRecord(existing) || existing.recordClassification === 'DEMO_ARCHIVE') {
      throw new DaktariRegistryHttpError(
        400,
        'DEMO_RECORD_ACTIVATION_FORBIDDEN',
        'Rekodi za mfano (DEMO_ARCHIVE) haziwezi kuwashwa.'
      );
    }

    if (existing.registrationStatus === 'ARCHIVED') {
      throw new DaktariRegistryHttpError(
        400,
        'INVALID_STATE_TRANSITION',
        'Rekodi iliyohifadhiwa kumbukumbu (ARCHIVED) haiwezi kuwashwa au kuzimwa.'
      );
    }

    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (!reason || reason.length < 3) {
      throw new DaktariRegistryHttpError(
        400,
        'REASON_REQUIRED',
        'Sababu ya kubadilisha hali ya usajili (reason) inahitajika.'
      );
    }

    if (input.action === 'ACTIVATE') {
      if (existing.registrationStatus === 'ACTIVE') {
        throw new DaktariRegistryHttpError(
          400,
          'INVALID_STATE_TRANSITION',
          'Rekodi hii tayari iko kwenye hali ya ACTIVE.'
        );
      }

      // Candidate must pass all verification, authority, evidence, & expiry checks when simulated as ACTIVE.
      // Narrowly scoped internal exception: an authority-verified professional may have registrationStatus
      // set to ACTIVE in the Admin Registry while platformSubscriptionStatus is still NONE,
      // but remains strictly ineligible for public directory and AI recommendations until subscribed.
      const candidateForActivation: ProfessionalRegistryRecord = {
        ...existing,
        registrationStatus: 'ACTIVE'
      };
      const eligibility = evaluateProfessionalPublicEligibility(candidateForActivation, {
        referenceTime: input.referenceTime,
        policy: {
          ...input.policy,
          ignoreSubscriptionForInternalRegistrationActivation: true
        }
      });

      const credCheck = this.hasValidAcceptedCredentialEvidence(
        professionalId,
        candidateForActivation,
        { policy: input.policy }
      );

      if (!eligibility.eligible || !credCheck.valid) {
        const reasons = [...eligibility.reasons];
        if (!credCheck.valid && !reasons.includes('EVIDENCE_NOT_ACCEPTED')) {
          reasons.push('EVIDENCE_NOT_ACCEPTED');
        }
        throw new DaktariRegistryHttpError(
          400,
          'INELIGIBLE_FOR_ACTIVATION',
          `Rekodi haiwezi kuwekwa ACTIVE kabla ya kukidhi vigezo vyote vya uthibitisho: ${reasons.join(
            ', '
          )}`
        );
      }

      const nowIso = new Date().toISOString();
      const nextRecord: ProfessionalRegistryRecord = {
        ...existing,
        registrationStatus: 'ACTIVE',
        updatedAt: nowIso
      };

      return this.executeAtomicMutation({
        actorAdminUid,
        professionalId,
        eventType: 'REGISTRATION_ACTIVATED',
        reason,
        changedFields: ['registrationStatus'],
        previousValues: { registrationStatus: existing.registrationStatus },
        newValues: { registrationStatus: 'ACTIVE' },
        nextRecord
      });
    } else if (input.action === 'DEACTIVATE') {
      if (existing.registrationStatus === 'INACTIVE') {
        throw new DaktariRegistryHttpError(
          400,
          'INVALID_STATE_TRANSITION',
          'Rekodi hii tayari iko kwenye hali ya INACTIVE.'
        );
      }

      const nowIso = new Date().toISOString();
      const nextRecord: ProfessionalRegistryRecord = {
        ...existing,
        registrationStatus: 'INACTIVE',
        updatedAt: nowIso
      };

      return this.executeAtomicMutation({
        actorAdminUid,
        professionalId,
        eventType: 'REGISTRATION_DEACTIVATED',
        reason,
        changedFields: ['registrationStatus'],
        previousValues: { registrationStatus: existing.registrationStatus },
        newValues: { registrationStatus: 'INACTIVE' },
        nextRecord
      });
    } else {
      throw new DaktariRegistryHttpError(
        400,
        'INVALID_ACTION',
        'Hatua lazima iwe ACTIVATE au DEACTIVATE.'
      );
    }
  }

  // --------------------------------------------------------------------------
  // E.7 ARCHIVE PROFESSIONAL (POST /api/admin/daktari/professionals/:professionalId/archive)
  // --------------------------------------------------------------------------
  public async archiveProfessional(
    actorAdminUid: string,
    professionalId: string,
    input: { reason?: string }
  ): Promise<{
    record: ProfessionalRegistryRecord;
    auditEvent: ProfessionalRegistryAuditEvent;
  }> {
    const existing = this.getProfessionalById(professionalId).professional;

    if (existing.registrationStatus === 'ARCHIVED') {
      throw new DaktariRegistryHttpError(
        400,
        'INVALID_STATE_TRANSITION',
        'Rekodi hii tayari iko kwenye kumbukumbu (ARCHIVED).'
      );
    }

    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    if (!reason || reason.length < 3) {
      throw new DaktariRegistryHttpError(
        400,
        'REASON_REQUIRED',
        'Sababu ya kuhifadhi kwenye kumbukumbu (reason) inahitajika.'
      );
    }

    const nowIso = new Date().toISOString();
    const nextRecord: ProfessionalRegistryRecord = {
      ...existing,
      registrationStatus: 'ARCHIVED',
      updatedAt: nowIso
    };

    return this.executeAtomicMutation({
      actorAdminUid,
      professionalId,
      eventType: 'PROFESSIONAL_ARCHIVED',
      reason,
      changedFields: ['registrationStatus'],
      previousValues: { registrationStatus: existing.registrationStatus },
      newValues: { registrationStatus: 'ARCHIVED' },
      nextRecord
    });
  }
}

export const daktariRegistryBackendService = new DaktariRegistryBackendService();

// ============================================================================
// 7. USER ROLE & AUTHORIZATION SELF-PROMOTION PROTECTION
// ============================================================================

/**
 * Strictly allowlisted profile fields that an authenticated user may edit
 * on their own `/users/{uid}` document.
 */
export const SAFE_USER_PROFILE_EDITABLE_FIELDS: readonly string[] = [
  'name',
  'fullName',
  'phone',
  'whatsapp',
  'region',
  'district',
  'ward',
  'village',
  'location',
  'bio',
  'avatar',
  'photoURL',
  'livestockTypes',
  'farmSize',
  'preferredLanguage',
  'notificationsEnabled',
  'onboardingCompleted',
  'updatedAt'
] as const;

/**
 * Trusted admin and privilege fields on `/users/{uid}` that must NEVER be created
 * or modified by an ordinary user from the client.
 * Only trusted server-side administrative processes may grant or revoke admin roles.
 */
export const FORBIDDEN_USER_AUTH_FIELDS: readonly string[] = [
  'role',
  'isAdmin',
  'admin',
  'customClaims',
  'permissions',
  'isSuperAdmin',
  'adminGrantedBy',
  'adminGrantedAt',
  'disabled',
  'isSuspended',
  'email',
  'uid',
  'emailVerified',
  'verifiedByAdminUid'
] as const;

/**
 * Strips any forbidden authorization/role fields from a client-side profile update
 * payload so an ordinary user can never promote themselves or tamper with privileges.
 */
export function sanitizeClientUserProfilePayload(
  payload: Record<string, any>
): Record<string, any> {
  if (!payload || typeof payload !== 'object') return {};
  const sanitized: Record<string, any> = {};
  for (const [key, value] of Object.entries(payload)) {
    if (
      !(FORBIDDEN_USER_AUTH_FIELDS as readonly string[]).includes(key) &&
      (SAFE_USER_PROFILE_EDITABLE_FIELDS as readonly string[]).includes(key)
    ) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

/**
 * Validates a client-initiated mutation against `/users/{userId}`.
 * Enforces that:
 * 1. An ordinary user cannot set `role: 'admin'` on create or update.
 * 2. An ordinary user cannot change their `role` on update.
 * 3. An ordinary user cannot write or modify any `FORBIDDEN_USER_AUTH_FIELDS`
 *    (`isAdmin`, `admin`, `customClaims`, `permissions`, `isSuperAdmin`, `disabled`, `isSuspended`, etc.).
 * 4. Even client-side admin UI calls cannot grant `role: 'admin'` directly via client Firestore writes;
 *    admin role grants/revocations require trusted server-side execution.
 */
export function validateClientUserProfileMutation(params: {
  operation: 'create' | 'update';
  actorUid: string | null;
  targetUserId: string;
  actorIsVerifiedServerAdmin?: boolean;
  existingDoc?: Record<string, any> | null;
  incomingDoc: Record<string, any>;
}): { allowed: boolean; reasonCode: string; error?: string } {
  const {
    operation,
    actorUid,
    targetUserId,
    actorIsVerifiedServerAdmin = false,
    existingDoc,
    incomingDoc
  } = params;

  if (!actorUid || typeof actorUid !== 'string' || !actorUid.trim()) {
    return {
      allowed: false,
      reasonCode: 'UNAUTHENTICATED_USER_WRITE',
      error: 'Authentication required.'
    };
  }

  if (!incomingDoc || typeof incomingDoc !== 'object') {
    return {
      allowed: false,
      reasonCode: 'INVALID_USER_PAYLOAD',
      error: 'Invalid user document payload.'
    };
  }

  // Self-promotion to admin is ALWAYS forbidden from client writes
  if (incomingDoc.role === 'admin' && (!existingDoc || existingDoc.role !== 'admin')) {
    return {
      allowed: false,
      reasonCode: 'ADMIN_ROLE_SELF_PROMOTION_FORBIDDEN',
      error: 'Huruhusiwi kujipandisha cheo kuwa Msimamizi (admin role self-promotion forbidden).'
    };
  }

  // Check privilege/authorization fields
  const privilegeFields = [
    'isAdmin',
    'admin',
    'customClaims',
    'permissions',
    'isSuperAdmin',
    'adminGrantedBy',
    'adminGrantedAt',
    'verifiedByAdminUid'
  ];

  for (const field of privilegeFields) {
    const prevVal = existingDoc ? existingDoc[field] : undefined;
    const nextVal = incomingDoc[field];
    if (nextVal !== undefined && JSON.stringify(nextVal) !== JSON.stringify(prevVal)) {
      return {
        allowed: false,
        reasonCode: `FORBIDDEN_AUTH_FIELD_${field.toUpperCase()}`,
        error: `Huruhusiwi kubadilisha sehemu ya mamlaka ya usalama: "${field}".`
      };
    }
  }

  if (!actorIsVerifiedServerAdmin) {
    if (actorUid !== targetUserId) {
      return {
        allowed: false,
        reasonCode: 'CROSS_USER_MUTATION_FORBIDDEN',
        error: 'Huruhusiwi kubadilisha wasifu wa mtumiaji mwingine.'
      };
    }

    if (operation === 'create') {
      const allowedInitialRoles = ['farmer', 'pro', 'vet', 'seller'];
      if (
        incomingDoc.role !== undefined &&
        !allowedInitialRoles.includes(String(incomingDoc.role))
      ) {
        return {
          allowed: false,
          reasonCode: 'ADMIN_ROLE_SELF_PROMOTION_FORBIDDEN',
          error: 'Role ya awali haiwezi kuwa admin.'
        };
      }
      if (incomingDoc.disabled === true || incomingDoc.isSuspended === true) {
        return {
          allowed: false,
          reasonCode: 'FORBIDDEN_AUTH_FIELD_STATUS',
          error: 'Invalid account status flags on creation.'
        };
      }
    } else {
      // operation === 'update' by ordinary user on their own profile
      if (!existingDoc) {
        return {
          allowed: false,
          reasonCode: 'USER_DOC_NOT_FOUND',
          error: 'Existing user document required for update.'
        };
      }

      if (incomingDoc.role !== undefined && incomingDoc.role !== existingDoc.role) {
        return {
          allowed: false,
          reasonCode:
            incomingDoc.role === 'admin'
              ? 'ADMIN_ROLE_SELF_PROMOTION_FORBIDDEN'
              : 'USER_ROLE_MUTATION_FORBIDDEN',
          error: 'Mtumiaji wa kawaida haruhusiwi kubadilisha role yake.'
        };
      }

      const immutableSelfFields = ['uid', 'email', 'disabled', 'isSuspended', 'emailVerified'];
      for (const field of immutableSelfFields) {
        if (
          incomingDoc[field] !== undefined &&
          JSON.stringify(incomingDoc[field]) !== JSON.stringify(existingDoc[field])
        ) {
          return {
            allowed: false,
            reasonCode: `FORBIDDEN_AUTH_FIELD_${field.toUpperCase()}`,
            error: `Sehemu "${field}" haiwezi kubadilishwa na mtumiaji.`
          };
        }
      }
    }
  }

  return {
    allowed: true,
    reasonCode: 'ALLOWED'
  };
}

// ============================================================================
// 8. PROGRAMMATIC FIRESTORE & STORAGE RULE PREDICATE EVALUATORS
// ============================================================================

/**
 * Evaluates the exact public read eligibility predicate enforced by
 * `firestore.rules` (`match /professionals/{professionalId}`) against a
 * concrete document resource and request context.
 *
 * Used by both server-side preflight validation and automated regression tests.
 */
export function evaluateFirestoreProfessionalReadRule(params: {
  professionalId: string;
  resourceData: Record<string, any> | null | undefined;
  requestTimeMs?: number;
  requestAuth?: {
    uid?: string;
    token?: {
      admin?: boolean;
      role?: string;
      email?: string;
      email_verified?: boolean;
    };
  } | null;
  authorityDocData?: Record<string, any> | null;
}): {
  allowed: boolean;
  matchedBy: 'ADMIN' | 'PUBLIC_ELIGIBLE' | 'DENIED';
  reasons: string[];
} {
  const {
    professionalId,
    resourceData,
    requestTimeMs = Date.now(),
    requestAuth,
    authorityDocData
  } = params;

  // 1. Check if caller is a verified admin
  if (requestAuth?.uid) {
    const token = requestAuth.token || {};
    const bootstrapConfig = resolveBootstrapAdminConfig();
    const isBootstrap =
      bootstrapConfig.emailBootstrapEnabled &&
      !bootstrapConfig.conflictDetected &&
      typeof token.email === 'string' &&
      token.email.toLowerCase() === AUTHORITATIVE_BOOTSTRAP_ADMIN_EMAIL &&
      token.email_verified === true;
    if (token.admin === true || token.role === 'admin' || isBootstrap) {
      return { allowed: true, matchedBy: 'ADMIN', reasons: [] };
    }
  }

  if (!resourceData || typeof resourceData !== 'object') {
    return { allowed: false, matchedBy: 'DENIED', reasons: ['MISSING_RESOURCE'] };
  }

  const reasons: string[] = [];

  // 2. Demo & classification checks (canonical `recordClassification` + all legacy aliases)
  if (resourceData.recordClassification !== 'STANDARD_REGISTRY') {
    reasons.push('NON_STANDARD_RECORD_CLASSIFICATION');
  }
  if (resourceData.isDemoRecord === true || resourceData.isDemo === true) {
    reasons.push('DEMO_BOOLEAN_FLAG');
  }
  const legacyDemoValues = ['DEMO', 'DEMO_ARCHIVE', 'SAMPLE', 'MOCK', 'TEST', 'SEED'];
  for (const aliasField of ['recordOrigin', 'recordSource', 'source']) {
    const val = resourceData[aliasField];
    if (val !== undefined && val !== null && val !== 'STANDARD_REGISTRY') {
      if (typeof val === 'string' && legacyDemoValues.includes(val.trim().toUpperCase())) {
        reasons.push(`DEMO_LEGACY_ALIAS_${aliasField}`);
      } else {
        reasons.push(`NON_STANDARD_LEGACY_ALIAS_${aliasField}`);
      }
    }
  }
  if (/^(demo_vet_|demo_|vet-|test_vet_|sample_vet_)/i.test(professionalId)) {
    reasons.push('DEMO_PROFESSIONAL_ID_PATTERN');
  }

  // 3. Strict uppercase verificationStatus & registrationStatus (no lowercase legacy bypass!)
  if (resourceData.verificationStatus !== 'VERIFIED') {
    reasons.push('NOT_VERIFIED');
  }
  if (resourceData.registrationStatus !== 'ACTIVE') {
    reasons.push('NOT_ACTIVE_REGISTRATION');
  }

  // 4. Restriction, suspension, rejection, and archive flags
  if (resourceData.isRestricted === true) {
    reasons.push('RESTRICTED_RECORD');
  }
  if (resourceData.isSuspended === true) {
    reasons.push('SUSPENDED_FLAG');
  }
  if (resourceData.isRejected === true) {
    reasons.push('REJECTED_FLAG');
  }
  if (resourceData.isArchived === true) {
    reasons.push('ARCHIVED_FLAG');
  }
  if (
    typeof resourceData.suspensionReason === 'string' &&
    resourceData.suspensionReason.trim().length > 0
  ) {
    reasons.push('HAS_SUSPENSION_REASON');
  }
  if (
    typeof resourceData.rejectionReason === 'string' &&
    resourceData.rejectionReason.trim().length > 0
  ) {
    reasons.push('HAS_REJECTION_REASON');
  }

  // 5. Category & authority compatibility + mandatory authorityStatus + existing ACTIVE authority document
  const category = resourceData.professionalCategory;
  const authority = resourceData.verificationAuthority;
  const validCategoryAuthorityPair =
    isStandardProfessionalCategory(category) &&
    typeof authority === 'string' &&
    isAuthorityCompatibleWithCategory(authority, category);

  if (!validCategoryAuthorityPair) {
    reasons.push('INCOMPATIBLE_OR_MISSING_AUTHORITY');
  }

  // Mandatory authorityStatus == 'ACTIVE' on professional record (no default 'ACTIVE' when missing)
  if (
    !('authorityStatus' in resourceData) ||
    resourceData.authorityStatus === undefined ||
    resourceData.authorityStatus === null
  ) {
    reasons.push('MISSING_PROFESSIONAL_AUTHORITY_STATUS');
  } else if (resourceData.authorityStatus !== 'ACTIVE') {
    reasons.push('INACTIVE_AUTHORITY_STATUS_ON_RECORD');
  }

  // Authority document /verificationAuthorities/{authorityCode} MUST exist and be ACTIVE (no fail-open)
  if (!authorityDocData || typeof authorityDocData !== 'object') {
    reasons.push('MISSING_AUTHORITY_DOCUMENT');
  } else {
    if (authorityDocData.status !== 'ACTIVE') {
      reasons.push('INACTIVE_AUTHORITY_DOCUMENT');
    }
    if (
      Array.isArray(authorityDocData.applicableCategories) &&
      !authorityDocData.applicableCategories.includes(category) &&
      !reasons.includes('INCOMPATIBLE_OR_MISSING_AUTHORITY')
    ) {
      reasons.push('INCOMPATIBLE_OR_MISSING_AUTHORITY');
    }
  }

  // 6. Required registration number and admin verification attribution
  if (
    typeof resourceData.authorityRegistrationNumber !== 'string' ||
    resourceData.authorityRegistrationNumber.trim().length === 0
  ) {
    reasons.push('MISSING_AUTHORITY_REGISTRATION_NUMBER');
  }
  if (
    typeof resourceData.verifiedByAdminUid !== 'string' ||
    resourceData.verifiedByAdminUid.trim().length === 0
  ) {
    reasons.push('MISSING_VERIFIED_BY_ADMIN_UID');
  }

  // 7. Single canonical expiry field: verificationExpiryDate
  //    - Must be present, valid timestamp, and strictly > request.time
  //    - Never falls back to verificationExpiryTimeMs
  //    - If verificationExpiryTimeMs is also present and conflicts/is inconsistent, read is denied
  const hasCanonicalExpiryField =
    'verificationExpiryDate' in resourceData &&
    resourceData.verificationExpiryDate !== null &&
    resourceData.verificationExpiryDate !== undefined &&
    resourceData.verificationExpiryDate !== '';

  const canonicalExpMs =
    hasCanonicalExpiryField && typeof resourceData.verificationExpiryDate !== 'number'
      ? parseFirestoreTimestampToMs(resourceData.verificationExpiryDate)
      : null;

  if (!hasCanonicalExpiryField || canonicalExpMs === null) {
    reasons.push('MISSING_VERIFICATION_EXPIRY_DATE');
  } else if (canonicalExpMs <= requestTimeMs) {
    reasons.push('VERIFICATION_EXPIRED');
  }

  if (
    'verificationExpiryTimeMs' in resourceData &&
    resourceData.verificationExpiryTimeMs !== null &&
    resourceData.verificationExpiryTimeMs !== undefined
  ) {
    if (
      typeof resourceData.verificationExpiryTimeMs !== 'number' ||
      !Number.isFinite(resourceData.verificationExpiryTimeMs) ||
      canonicalExpMs === null ||
      resourceData.verificationExpiryTimeMs !== canonicalExpMs ||
      resourceData.verificationExpiryTimeMs <= requestTimeMs
    ) {
      reasons.push('INCONSISTENT_EXPIRY_FIELDS');
    }
  }

  return {
    allowed: reasons.length === 0,
    matchedBy: reasons.length === 0 ? 'PUBLIC_ELIGIBLE' : 'DENIED',
    reasons
  };
}

/**
 * Evaluates the exact storage rule predicate enforced by `storage.rules`
 * (`match /professional_verification_evidence/{userId}/{fileName}`).
 */
export function evaluateStorageEvidenceRule(params: {
  operation: 'read' | 'write' | 'delete';
  pathUserId: string;
  requestAuth?: {
    uid?: string;
    token?: {
      admin?: boolean;
      role?: string;
      email?: string;
      email_verified?: boolean;
    };
  } | null;
  existingResource?: { size: number; contentType: string } | null;
  incomingResource?: { size: number; contentType: string } | null;
}): { allowed: boolean; reasonCode: string } {
  const { operation, pathUserId, requestAuth, existingResource, incomingResource } = params;

  const isAdmin =
    Boolean(requestAuth?.uid) &&
    (requestAuth?.token?.admin === true ||
      requestAuth?.token?.role === 'admin' ||
      (requestAuth?.token?.email?.toLowerCase() === AUTHORITATIVE_BOOTSTRAP_ADMIN_EMAIL &&
        requestAuth?.token?.email_verified === true));

  if (operation === 'read') {
    if (!requestAuth?.uid) {
      return { allowed: false, reasonCode: 'PUBLIC_READ_DENIED' };
    }
    if (isAdmin || requestAuth.uid === pathUserId) {
      return { allowed: true, reasonCode: 'ALLOWED' };
    }
    return { allowed: false, reasonCode: 'CROSS_USER_READ_DENIED' };
  }

  if (operation === 'delete' || incomingResource === null) {
    if (isAdmin) {
      return { allowed: true, reasonCode: 'ALLOWED_ADMIN_DELETE' };
    }
    return { allowed: false, reasonCode: 'CLIENT_DELETE_DENIED' };
  }

  // Write (create or update)
  if (!requestAuth?.uid) {
    return { allowed: false, reasonCode: 'UNAUTHENTICATED_WRITE_DENIED' };
  }

  // No client overwrite once existingResource != null
  if (existingResource !== null && existingResource !== undefined && !isAdmin) {
    return { allowed: false, reasonCode: 'CLIENT_OVERWRITE_DENIED' };
  }

  if (!isAdmin && requestAuth.uid !== pathUserId) {
    return { allowed: false, reasonCode: 'CROSS_USER_WRITE_DENIED' };
  }

  if (!incomingResource) {
    return { allowed: false, reasonCode: 'MISSING_RESOURCE_METADATA' };
  }

  const maxBytes = 5 * 1024 * 1024;
  if (incomingResource.size > maxBytes) {
    return { allowed: false, reasonCode: 'FILE_SIZE_EXCEEDS_5MB' };
  }

  const allowedMimeTypes = [
    'application/pdf',
    'image/jpeg',
    'image/png',
    'image/webp'
  ];
  if (!allowedMimeTypes.includes(incomingResource.contentType)) {
    return { allowed: false, reasonCode: 'INVALID_CONTENT_TYPE' };
  }

  return { allowed: true, reasonCode: 'ALLOWED' };
}

