/**
 * Ufugaji Update — Daktari Mtaani Kwako V2.1
 * Phase 1C.1 — Step 3.1: Registry Persistence Foundation (Server-Side Only)
 *
 * Responsibilities (Foundation Only):
 * 1. Centralized canonical Firestore collection constants & document path builders:
 *    - /professionals
 *    - /professionalCredentials
 *    - /professionalRegistryAudits
 *    - /verificationAuthorities
 *    - /professionalUniqueRegistryKeys
 * 2. Canonical normalization of verification authority codes and registration numbers
 *    (strictly for uniqueness comparison — never alters stored display/audit numbers).
 * 3. Deterministic SHA-256 unique registration key generation scoped by:
 *    (verificationAuthority, professionalCategory, normalizedAuthorityRegistrationNumber).
 *    - Differentiates all 3 standard categories, different authorities, and different registration numbers.
 *    - Excludes personal information (name, phone, email, Firebase Auth UID).
 *    - Uses SHA-256 digest as document ID so raw registration numbers never appear in document IDs.
 * 4. PII-free ProfessionalUniqueRegistryKey record builder and DuplicateRegistrationConflict helper.
 *
 * Explicitly out of scope in Step 3.1:
 * - No Firebase Admin SDK initialization
 * - No getFirestore() / Admin Firestore adapter
 * - No transactional writes, cold-start hydration, authority seeding, or migration
 */

import crypto from 'node:crypto';
import { isValidLinkingTokenSelector } from './daktariAccountLinkCrypto';
import { isStandardProfessionalCategory } from './daktariRegistryFoundation';
import type {
  CanonicalRegistrationKeyInput,
  DaktariRegistryCollectionName,
  DaktariRegistryCollectionPath,
  DuplicateRegistrationConflict,
  ProfessionalAccountLinkDocument,
  ProfessionalAccountLinkMethod,
  ProfessionalAccountLinkStatus,
  ProfessionalLinkTokenDocument,
  ProfessionalLinkTokenStatus,
  ProfessionalRegistryAccountLinkState,
  ProfessionalRegistryRecord,
  ProfessionalUniqueRegistryKey,
  ProfessionalUniqueRegistryKeyStatus,
  RegistryVerificationStatus,
  StandardProfessionalCategory,
  UniqueRegistrationKeyGenerationFailure,
  UniqueRegistrationKeyGenerationResult,
  UniqueRegistrationKeyGenerationSuccess
} from '../types/daktari';

// ============================================================================
// 1. CANONICAL FIRESTORE COLLECTION CONSTANTS & PATH HELPERS
// ============================================================================

export const DAKTARI_PROFESSIONALS_COLLECTION = 'professionals' as const;
export const DAKTARI_PRIVATE_CREDENTIALS_COLLECTION = 'professionalCredentials' as const;
export const DAKTARI_REGISTRY_AUDITS_COLLECTION = 'professionalRegistryAudits' as const;
export const DAKTARI_VERIFICATION_AUTHORITIES_COLLECTION = 'verificationAuthorities' as const;
export const DAKTARI_UNIQUE_REGISTRY_KEYS_COLLECTION = 'professionalUniqueRegistryKeys' as const;
export const DAKTARI_ACCOUNT_LINKS_COLLECTION = 'professionalAccountLinks' as const;
export const DAKTARI_LINK_TOKENS_COLLECTION = 'professionalLinkTokens' as const;

/**
 * Canonical public directory projection collection (Phase 1C.1 — Step 3.4).
 *
 * Separate from internal `/professionals/{professionalId}` so direct Firestore reads
 * of public directory documents can NEVER expose private credentials, registration numbers,
 * Firebase Auth UIDs, admin verification metadata, subscription metadata, or unique key hashes.
 * Strictly server-written; public read allowed only for server-published `PUBLIC_ELIGIBLE` docs.
 */
export const DAKTARI_PUBLIC_DIRECTORY_COLLECTION = 'publicDirectoryProfessionals' as const;
export const DAKTARI_PUBLIC_DIRECTORY_COLLECTION_PATH =
  `/${DAKTARI_PUBLIC_DIRECTORY_COLLECTION}` as const;

/**
 * Canonical server-only distributed rate-limit counter collection (Phase 1D — Step 3).
 * Stores fixed-window atomic counters keyed strictly by HMAC-hashed subject identifiers
 * (never raw IP addresses, raw linking codes, Bearer tokens, or private credentials).
 * Strictly server-written/read via Firebase Admin SDK (`allow read, write: if false;` in Firestore rules).
 */
export const DAKTARI_ACCOUNT_LINK_RATE_LIMITS_COLLECTION =
  'professionalAccountLinkRateLimits' as const;
export const DAKTARI_ACCOUNT_LINK_RATE_LIMITS_COLLECTION_PATH =
  `/${DAKTARI_ACCOUNT_LINK_RATE_LIMITS_COLLECTION}` as const;

export const DAKTARI_REGISTRY_COLLECTIONS = Object.freeze({
  PROFESSIONALS: DAKTARI_PROFESSIONALS_COLLECTION,
  PROFESSIONAL_CREDENTIALS: DAKTARI_PRIVATE_CREDENTIALS_COLLECTION,
  PROFESSIONAL_REGISTRY_AUDITS: DAKTARI_REGISTRY_AUDITS_COLLECTION,
  VERIFICATION_AUTHORITIES: DAKTARI_VERIFICATION_AUTHORITIES_COLLECTION,
  PROFESSIONAL_UNIQUE_REGISTRY_KEYS: DAKTARI_UNIQUE_REGISTRY_KEYS_COLLECTION,
  PROFESSIONAL_ACCOUNT_LINKS: DAKTARI_ACCOUNT_LINKS_COLLECTION,
  PROFESSIONAL_LINK_TOKENS: DAKTARI_LINK_TOKENS_COLLECTION
} as const satisfies Record<string, DaktariRegistryCollectionName>);

export const DAKTARI_REGISTRY_COLLECTION_PATHS = Object.freeze({
  PROFESSIONALS: `/${DAKTARI_PROFESSIONALS_COLLECTION}` as const,
  PROFESSIONAL_CREDENTIALS: `/${DAKTARI_PRIVATE_CREDENTIALS_COLLECTION}` as const,
  PROFESSIONAL_REGISTRY_AUDITS: `/${DAKTARI_REGISTRY_AUDITS_COLLECTION}` as const,
  VERIFICATION_AUTHORITIES: `/${DAKTARI_VERIFICATION_AUTHORITIES_COLLECTION}` as const,
  PROFESSIONAL_UNIQUE_REGISTRY_KEYS: `/${DAKTARI_UNIQUE_REGISTRY_KEYS_COLLECTION}` as const,
  PROFESSIONAL_ACCOUNT_LINKS: `/${DAKTARI_ACCOUNT_LINKS_COLLECTION}` as const,
  PROFESSIONAL_LINK_TOKENS: `/${DAKTARI_LINK_TOKENS_COLLECTION}` as const
} as const satisfies Record<string, DaktariRegistryCollectionPath>);

function sanitizeDocumentPathSegment(rawId: string, label: string): string {
  if (typeof rawId !== 'string') {
    throw new Error(`Invalid ${label}: expected non-empty string.`);
  }
  const trimmed = rawId.trim();
  if (!trimmed || trimmed.includes('/') || trimmed === '.' || trimmed === '..') {
    throw new Error(`Invalid ${label}: must be a non-empty single Firestore document ID segment.`);
  }
  return trimmed;
}

export function buildProfessionalDocumentPath(professionalId: string): string {
  return `${DAKTARI_REGISTRY_COLLECTION_PATHS.PROFESSIONALS}/${sanitizeDocumentPathSegment(
    professionalId,
    'professionalId'
  )}`;
}

export function buildProfessionalCredentialsDocumentPath(professionalId: string): string {
  return `${DAKTARI_REGISTRY_COLLECTION_PATHS.PROFESSIONAL_CREDENTIALS}/${sanitizeDocumentPathSegment(
    professionalId,
    'professionalId'
  )}`;
}

export function buildProfessionalRegistryAuditDocumentPath(eventId: string): string {
  return `${DAKTARI_REGISTRY_COLLECTION_PATHS.PROFESSIONAL_REGISTRY_AUDITS}/${sanitizeDocumentPathSegment(
    eventId,
    'eventId'
  )}`;
}

export function buildVerificationAuthorityDocumentPath(authorityCode: string): string {
  return `${DAKTARI_REGISTRY_COLLECTION_PATHS.VERIFICATION_AUTHORITIES}/${sanitizeDocumentPathSegment(
    authorityCode,
    'authorityCode'
  )}`;
}

export function buildProfessionalUniqueRegistryKeyDocumentPath(keyId: string): string {
  return `${DAKTARI_REGISTRY_COLLECTION_PATHS.PROFESSIONAL_UNIQUE_REGISTRY_KEYS}/${sanitizeDocumentPathSegment(
    keyId,
    'keyId'
  )}`;
}

export function buildPublicDirectoryProfessionalDocumentPath(professionalId: string): string {
  return `${DAKTARI_PUBLIC_DIRECTORY_COLLECTION_PATH}/${sanitizeDocumentPathSegment(
    professionalId,
    'professionalId'
  )}`;
}

export function buildProfessionalAccountLinkDocumentPath(userId: string): string {
  return `${DAKTARI_REGISTRY_COLLECTION_PATHS.PROFESSIONAL_ACCOUNT_LINKS}/${sanitizeDocumentPathSegment(
    userId,
    'userId'
  )}`;
}

export function buildProfessionalLinkTokenDocumentPath(tokenId: string): string {
  const segment = sanitizeDocumentPathSegment(tokenId, 'tokenId');
  if (!isValidLinkingTokenSelector(segment)) {
    throw new Error(
      'Invalid tokenId: must be a canonical 26-character Crockford Base32 opaque selector.'
    );
  }
  return `${DAKTARI_REGISTRY_COLLECTION_PATHS.PROFESSIONAL_LINK_TOKENS}/${segment}`;
}

/**
 * Backward-compatibility helper used exclusively when revoking a legacy Step 2
 * hash-keyed token referenced by deprecated `activeLinkTokenHash`.
 */
export function buildLegacyProfessionalLinkTokenDocumentPath(legacyCodeHash: string): string {
  const segment = sanitizeDocumentPathSegment(legacyCodeHash, 'legacyCodeHash');
  if (!/^[a-f0-9]{64}$/.test(segment)) {
    throw new Error('Invalid legacyCodeHash: must be a 64-character lowercase hex digest.');
  }
  return `${DAKTARI_REGISTRY_COLLECTION_PATHS.PROFESSIONAL_LINK_TOKENS}/${segment}`;
}

export function buildAccountLinkRateLimitDocumentPath(bucketKey: string): string {
  const segment = sanitizeDocumentPathSegment(bucketKey, 'bucketKey');
  if (!/^[A-Za-z0-9_-]{8,128}$/.test(segment)) {
    throw new Error(
      'Invalid bucketKey: must be an 8-128 character alphanumeric/underscore/hyphen key.'
    );
  }
  return `${DAKTARI_ACCOUNT_LINK_RATE_LIMITS_COLLECTION_PATH}/${segment}`;
}

// ============================================================================
// 2. CANONICAL AUTHORITY & REGISTRATION NUMBER NORMALIZATION
// ============================================================================

const CONTROL_CHARS_REGEX = /[\u0000-\u001F\u007F]/g;
const URI_SCHEME_REGEX = /^(https?:\/\/|data:|blob:|gs:\/\/|file:\/\/)/i;
const ALLOWED_RAW_AUTHORITY_CHARS_REGEX = /^[A-Z0-9_\-\s]+$/;
const ALLOWED_RAW_REG_NUMBER_CHARS_REGEX = /^[A-Z0-9\s\-_./\\]+$/;
const VALID_CANONICAL_AUTHORITY_REGEX = /^[A-Z0-9][A-Z0-9_]{1,127}$/;

/**
 * Normalizes a verification authority code into its canonical uppercase underscore form
 * (e.g. `" statutory-veterinary-council "` -> `"STATUTORY_VETERINARY_COUNCIL"`).
 *
 * Rejects empty, non-string, URL-like, symbol-only, or malformed authority codes with `null`.
 */
export function normalizeCanonicalAuthorityCode(rawAuthorityCode: unknown): string | null {
  if (typeof rawAuthorityCode !== 'string') {
    return null;
  }

  const cleaned = rawAuthorityCode.replace(CONTROL_CHARS_REGEX, '').trim();
  if (!cleaned || URI_SCHEME_REGEX.test(cleaned)) {
    return null;
  }

  const upper = cleaned.toUpperCase();
  if (!ALLOWED_RAW_AUTHORITY_CHARS_REGEX.test(upper)) {
    return null;
  }

  const normalized = upper
    .replace(/[\s\-]+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');

  if (
    !normalized ||
    !VALID_CANONICAL_AUTHORITY_REGEX.test(normalized) ||
    !/[A-Z]/.test(normalized)
  ) {
    return null;
  }

  return normalized;
}

/**
 * Normalizes an authority registration number strictly for uniqueness comparison.
 *
 * Canonical rule (aligned with `normalizeAuthorityRegistrationKey` in Phase 1C.1 Step 1):
 * 1. Trims leading/trailing whitespace and removes control characters.
 * 2. Converts casing to uppercase.
 * 3. Rejects URLs/URI schemes and unsupported characters outside `[A-Z0-9\s\-_./\\]`.
 * 4. Collapses internal whitespace and separators (`-`, `_`, `.`, `/`, `\`) into a single `'-'`.
 * 5. Strips leading/trailing `'-'` and verifies at least one alphanumeric character (and length <= 128).
 *
 * IMPORTANT: Never overwrite the displayed or audited `authorityRegistrationNumber` with this value.
 * Use strictly for deterministic uniqueness comparison and SHA-256 key generation.
 */
export function normalizeCanonicalRegistrationNumber(
  rawRegistrationNumber: unknown
): string | null {
  if (typeof rawRegistrationNumber !== 'string') {
    return null;
  }

  const cleaned = rawRegistrationNumber.replace(CONTROL_CHARS_REGEX, '').trim();
  if (!cleaned || URI_SCHEME_REGEX.test(cleaned)) {
    return null;
  }

  const upper = cleaned.toUpperCase();
  if (!ALLOWED_RAW_REG_NUMBER_CHARS_REGEX.test(upper)) {
    return null;
  }

  const normalized = upper
    .replace(/[\s\-_./\\]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (!normalized || normalized.length > 128 || !/[A-Z0-9]/.test(normalized)) {
    return null;
  }

  return normalized;
}

// ============================================================================
// 3. DETERMINISTIC SHA-256 UNIQUE REGISTRATION KEY GENERATOR
// ============================================================================

/**
 * Computes a deterministic SHA-256 unique registration key from:
 * - canonical verification authority code
 * - canonical professional category (`VETERINARIAN` | `ANIMAL_HEALTH_PARAPROFESSIONAL` | `LIVESTOCK_EXTENSION_OFFICER`)
 * - normalized authority registration number
 *
 * Security & privacy invariants:
 * - Strictly ignores/excludes name, phone, email, and Firebase Auth UID.
 * - Uses SHA-256 hex digest as `documentId` so raw registration numbers never appear in Firestore document IDs.
 * - Deterministic across runs for identical canonical inputs.
 * - Fails cleanly with structured error codes for invalid authority, category, or registration number.
 */
export function generateProfessionalUniqueRegistryKey(
  input: CanonicalRegistrationKeyInput | Record<string, unknown> | null | undefined
): UniqueRegistrationKeyGenerationResult {
  if (!input || typeof input !== 'object') {
    return {
      ok: false,
      errorCode: 'INVALID_VERIFICATION_AUTHORITY',
      message: 'Taarifa za mamlaka, kategoria na namba ya usajili zinahitajika kutengeneza unique registry key.'
    };
  }

  const rawAuthority = (input as Record<string, unknown>).verificationAuthority;
  const normalizedAuthority = normalizeCanonicalAuthorityCode(rawAuthority);
  if (!normalizedAuthority) {
    return {
      ok: false,
      errorCode: 'INVALID_VERIFICATION_AUTHORITY',
      message: 'Msimbo wa mamlaka ya uthibitishaji (verificationAuthority) si sahihi au haupo.'
    };
  }

  const rawCategory = (input as Record<string, unknown>).professionalCategory;
  if (!isStandardProfessionalCategory(rawCategory)) {
    return {
      ok: false,
      errorCode: 'INVALID_PROFESSIONAL_CATEGORY',
      message:
        'Kategoria ya mtaalamu lazima iwe VETERINARIAN, ANIMAL_HEALTH_PARAPROFESSIONAL, au LIVESTOCK_EXTENSION_OFFICER.'
    };
  }
  const canonicalCategory: StandardProfessionalCategory = rawCategory;

  const rawRegNumber = (input as Record<string, unknown>).authorityRegistrationNumber;
  const normalizedRegistrationNumber = normalizeCanonicalRegistrationNumber(rawRegNumber);
  if (!normalizedRegistrationNumber) {
    return {
      ok: false,
      errorCode: 'INVALID_AUTHORITY_REGISTRATION_NUMBER',
      message: 'Namba ya usajili wa mamlaka (authorityRegistrationNumber) si sahihi au iko tupu.'
    };
  }

  // Canonical composite strictly scoped to authority + category + normalized registration number.
  // Never incorporates personal info (name, phone, email, Firebase Auth UID).
  const canonicalCompositeKey = `${normalizedAuthority}::${canonicalCategory}::${normalizedRegistrationNumber}`;

  // Deterministic 64-character lowercase SHA-256 hex digest as document ID.
  // Guarantees raw registration numbers never appear in /professionalUniqueRegistryKeys/{documentId}.
  const keyHash = crypto
    .createHash('sha256')
    .update(canonicalCompositeKey, 'utf8')
    .digest('hex');

  const documentId = keyHash;

  return {
    ok: true,
    documentId,
    keyHash,
    canonicalCompositeKey,
    verificationAuthority: normalizedAuthority,
    professionalCategory: canonicalCategory,
    normalizedRegistrationNumber,
    collectionName: DAKTARI_UNIQUE_REGISTRY_KEYS_COLLECTION,
    documentPath: buildProfessionalUniqueRegistryKeyDocumentPath(documentId)
  };
}

// ============================================================================
// 4. PII-FREE UNIQUE REGISTRY KEY RECORD & CONFLICT HELPERS
// ============================================================================

/**
 * Fields strictly forbidden from ever appearing inside a
 * `/professionalUniqueRegistryKeys/{keyId}` document.
 */
export const FORBIDDEN_UNIQUE_KEY_PII_FIELDS: readonly string[] = Object.freeze([
  'fullName',
  'name',
  'professionalTitle',
  'phone',
  'whatsapp',
  'email',
  'userId',
  'uid',
  'authUid',
  'firebaseUid',
  'authorityRegistrationNumber',
  'rawRegistrationNumber',
  'registrationNumber',
  'normalizedRegistrationNumber',
  'canonicalCompositeKey'
]);

/**
 * Checks whether a candidate unique-key document accidentally contains forbidden PII
 * or raw registration number fields. Returns the list of violating keys (empty if safe).
 */
export function findForbiddenUniqueKeyFields(
  candidate: Record<string, unknown> | null | undefined
): string[] {
  if (!candidate || typeof candidate !== 'object') {
    return [];
  }
  const forbiddenSet = new Set(FORBIDDEN_UNIQUE_KEY_PII_FIELDS);
  return Object.keys(candidate).filter((key) => forbiddenSet.has(key));
}

export type BuildUniqueRegistryKeyRecordResult =
  | {
      ok: true;
      record: ProfessionalUniqueRegistryKey;
      keyResult: UniqueRegistrationKeyGenerationSuccess;
    }
  | UniqueRegistrationKeyGenerationFailure;

/**
 * Builds a canonical, PII-free `ProfessionalUniqueRegistryKey` document ready for
 * server-side transactional reservation in `/professionalUniqueRegistryKeys/{keyId}`.
 */
export function buildProfessionalUniqueRegistryKeyRecord(params: {
  keyInput: CanonicalRegistrationKeyInput;
  professionalId: string;
  timestamp: string;
  actorAdminUid?: string | null;
  status?: ProfessionalUniqueRegistryKeyStatus;
}): BuildUniqueRegistryKeyRecordResult {
  const professionalId =
    typeof params.professionalId === 'string' ? params.professionalId.trim() : '';
  if (!professionalId || professionalId.includes('/')) {
    return {
      ok: false,
      errorCode: 'INVALID_PROFESSIONAL_ID',
      message: 'professionalId sahihi inahitajika kutengeneza rekodi ya unique registry key.'
    };
  }

  const keyResult = generateProfessionalUniqueRegistryKey(params.keyInput);
  if (keyResult.ok === false) {
    return keyResult;
  }

  const timestamp =
    typeof params.timestamp === 'string' && params.timestamp.trim()
      ? params.timestamp.trim()
      : new Date().toISOString();

  const actorAdminUid =
    typeof params.actorAdminUid === 'string' && params.actorAdminUid.trim()
      ? params.actorAdminUid.trim()
      : null;

  const status: ProfessionalUniqueRegistryKeyStatus =
    params.status === 'RELEASED' ? 'RELEASED' : 'ACTIVE';

  const record: ProfessionalUniqueRegistryKey = {
    keyId: keyResult.documentId,
    keyHash: keyResult.keyHash,
    professionalId,
    verificationAuthority: keyResult.verificationAuthority,
    professionalCategory: keyResult.professionalCategory,
    status,
    createdAt: timestamp,
    updatedAt: timestamp,
    createdByAdminUid: actorAdminUid,
    updatedByAdminUid: actorAdminUid
  };

  return {
    ok: true,
    record,
    keyResult
  };
}

/**
 * Constructs a canonical 409 duplicate registration conflict object when an active
 * `/professionalUniqueRegistryKeys/{keyId}` reservation already belongs to another professional.
 */
export function buildDuplicateRegistrationConflict(params: {
  existingKey: Pick<
    ProfessionalUniqueRegistryKey,
    'keyId' | 'professionalId' | 'verificationAuthority' | 'professionalCategory'
  >;
  message?: string;
}): DuplicateRegistrationConflict {
  return {
    ok: false,
    httpStatus: 409,
    errorCode: 'DUPLICATE_AUTHORITY_REGISTRATION',
    uniqueKeyId: params.existingKey.keyId,
    existingProfessionalId: params.existingKey.professionalId,
    verificationAuthority: params.existingKey.verificationAuthority,
    professionalCategory: params.existingKey.professionalCategory,
    message:
      params.message ||
      'Namba hii ya usajili chini ya mamlaka na kategoria husika tayari imesajiliwa kwa mtaalamu mwingine.'
  };
}

// ============================================================================
// 5. PHASE 1D — STEP 2: ACCOUNT-LINKING VALIDATION & ELIGIBILITY HELPERS
// ============================================================================

export const ACCOUNT_LINK_ALLOWED_VERIFICATION_STATUSES: readonly RegistryVerificationStatus[] =
  Object.freeze(['VERIFIED', 'PENDING', 'NEEDS_CORRECTION', 'EXPIRED'] as const);

export const ACCOUNT_LINK_STATUS_VALUES: readonly ProfessionalAccountLinkStatus[] = Object.freeze([
  'ACTIVE',
  'UNLINKED'
] as const);

export const ACCOUNT_LINK_METHOD_VALUES: readonly ProfessionalAccountLinkMethod[] = Object.freeze([
  'ONE_TIME_CODE'
] as const);

export const LINK_TOKEN_STATUS_VALUES: readonly ProfessionalLinkTokenStatus[] = Object.freeze([
  'ACTIVE',
  'CONSUMED',
  'REVOKED',
  'EXPIRED',
  'LOCKED'
] as const);

export const FORBIDDEN_PERSISTED_LINK_TOKEN_FIELDS: readonly string[] = Object.freeze([
  'rawCode',
  'rawSecret',
  'linkingCode',
  'normalizedCode',
  'normalizedSecret',
  'canonicalSecret',
  'plaintextCode',
  'code',
  'pepper',
  'secret',
  'bearerToken',
  'idToken'
]);

const VALID_LINK_DOC_ID_REGEX = /^[a-zA-Z0-9_-]{3,128}$/;
const VALID_HASH_ID_REGEX = /^[a-f0-9]{64}$/;

export interface AccountLinkDocValidationResult {
  valid: boolean;
  errors: string[];
}

export function validateProfessionalAccountLinkDocument(
  candidate: unknown,
  expectedDocumentId?: string
): AccountLinkDocValidationResult {
  const errors: string[] = [];
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return { valid: false, errors: ['Account link document must be a non-null plain object.'] };
  }

  const doc = candidate as Record<string, unknown>;
  const forbiddenSet = new Set(FORBIDDEN_PERSISTED_LINK_TOKEN_FIELDS);
  for (const key of Object.keys(doc)) {
    if (forbiddenSet.has(key)) {
      errors.push(`Forbidden secret field in account link document: ${key}`);
    }
  }

  if (typeof doc.userId !== 'string' || !VALID_LINK_DOC_ID_REGEX.test(doc.userId)) {
    errors.push('userId must be a valid Firebase Auth UID.');
  }
  if (expectedDocumentId && doc.userId !== expectedDocumentId) {
    errors.push('Document ID must strictly match userId.');
  }
  if (typeof doc.professionalId !== 'string' || !VALID_LINK_DOC_ID_REGEX.test(doc.professionalId)) {
    errors.push('professionalId must be a valid registry identifier.');
  }
  if (
    typeof doc.status !== 'string' ||
    !(ACCOUNT_LINK_STATUS_VALUES as readonly string[]).includes(doc.status)
  ) {
    errors.push('status must be ACTIVE or UNLINKED.');
  }
  if (
    typeof doc.linkMethod !== 'string' ||
    !(ACCOUNT_LINK_METHOD_VALUES as readonly string[]).includes(doc.linkMethod)
  ) {
    errors.push('linkMethod must be ONE_TIME_CODE.');
  }
  if (typeof doc.linkedAt !== 'string' || !doc.linkedAt.trim()) {
    errors.push('linkedAt ISO timestamp is required.');
  }
  if (
    typeof doc.linkedByActorUid !== 'string' ||
    !VALID_LINK_DOC_ID_REGEX.test(doc.linkedByActorUid)
  ) {
    errors.push('linkedByActorUid must be a valid actor UID.');
  }
  if (typeof doc.updatedAt !== 'string' || !doc.updatedAt.trim()) {
    errors.push('updatedAt ISO timestamp is required.');
  }

  if (doc.status === 'ACTIVE') {
    if (doc.unlinkedAt !== null && doc.unlinkedAt !== undefined) {
      errors.push('ACTIVE account link must have unlinkedAt = null.');
    }
    if (doc.unlinkedByActorUid !== null && doc.unlinkedByActorUid !== undefined) {
      errors.push('ACTIVE account link must have unlinkedByActorUid = null.');
    }
    if (doc.unlinkReason !== null && doc.unlinkReason !== undefined) {
      errors.push('ACTIVE account link must have unlinkReason = null.');
    }
  } else if (doc.status === 'UNLINKED') {
    if (typeof doc.unlinkedAt !== 'string' || !doc.unlinkedAt.trim()) {
      errors.push('UNLINKED account link requires unlinkedAt timestamp.');
    }
    if (
      typeof doc.unlinkedByActorUid !== 'string' ||
      !VALID_LINK_DOC_ID_REGEX.test(doc.unlinkedByActorUid)
    ) {
      errors.push('UNLINKED account link requires valid unlinkedByActorUid.');
    }
    if (typeof doc.unlinkReason !== 'string' || !doc.unlinkReason.trim()) {
      errors.push('UNLINKED account link requires non-empty unlinkReason.');
    }
  }

  return { valid: errors.length === 0, errors };
}

export function validateProfessionalLinkTokenDocument(
  candidate: unknown,
  expectedDocumentId?: string
): AccountLinkDocValidationResult {
  const errors: string[] = [];
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return { valid: false, errors: ['Link token document must be a non-null plain object.'] };
  }

  const doc = candidate as Record<string, unknown>;
  const forbiddenSet = new Set(FORBIDDEN_PERSISTED_LINK_TOKEN_FIELDS);
  for (const key of Object.keys(doc)) {
    if (forbiddenSet.has(key)) {
      errors.push(`Forbidden secret field in link token document: ${key}`);
    }
  }

  if (typeof doc.tokenId !== 'string' || !isValidLinkingTokenSelector(doc.tokenId)) {
    errors.push('tokenId must be a valid 26-character Crockford Base32 opaque selector.');
  }
  if (typeof doc.codeHash !== 'string' || !VALID_HASH_ID_REGEX.test(doc.codeHash)) {
    errors.push('codeHash must be a 64-character lowercase hex digest.');
  }
  if (expectedDocumentId && doc.tokenId !== expectedDocumentId) {
    errors.push('Document ID must strictly match tokenId.');
  }
  if (typeof doc.professionalId !== 'string' || !VALID_LINK_DOC_ID_REGEX.test(doc.professionalId)) {
    errors.push('professionalId must be a valid registry identifier.');
  }
  if (
    typeof doc.status !== 'string' ||
    !(LINK_TOKEN_STATUS_VALUES as readonly string[]).includes(doc.status)
  ) {
    errors.push('status must be ACTIVE, CONSUMED, REVOKED, EXPIRED, or LOCKED.');
  }
  if (
    typeof doc.issuedByAdminUid !== 'string' ||
    !VALID_LINK_DOC_ID_REGEX.test(doc.issuedByAdminUid)
  ) {
    errors.push('issuedByAdminUid must be a valid admin UID.');
  }
  if (typeof doc.issuedAt !== 'string' || !doc.issuedAt.trim()) {
    errors.push('issuedAt timestamp is required.');
  }
  if (typeof doc.expiresAt !== 'string' || !doc.expiresAt.trim()) {
    errors.push('expiresAt timestamp is required.');
  }
  if (typeof doc.expiresAtMs !== 'number' || !Number.isFinite(doc.expiresAtMs)) {
    errors.push('expiresAtMs must be a finite epoch millisecond timestamp.');
  }
  if (
    typeof doc.failedAttempts !== 'number' ||
    !Number.isInteger(doc.failedAttempts) ||
    doc.failedAttempts < 0
  ) {
    errors.push('failedAttempts must be a non-negative integer.');
  }
  if (
    typeof doc.maxAttempts !== 'number' ||
    !Number.isInteger(doc.maxAttempts) ||
    doc.maxAttempts < 1 ||
    doc.maxAttempts > 10
  ) {
    errors.push('maxAttempts must be an integer between 1 and 10.');
  }

  if (doc.status === 'CONSUMED') {
    if (
      typeof doc.consumedByUserId !== 'string' ||
      !VALID_LINK_DOC_ID_REGEX.test(doc.consumedByUserId)
    ) {
      errors.push('CONSUMED token requires consumedByUserId.');
    }
    if (typeof doc.consumedAt !== 'string' || !doc.consumedAt.trim()) {
      errors.push('CONSUMED token requires consumedAt timestamp.');
    }
  }

  if (doc.status === 'REVOKED') {
    if (typeof doc.revokedAt !== 'string' || !doc.revokedAt.trim()) {
      errors.push('REVOKED token requires revokedAt timestamp.');
    }
    if (typeof doc.revokeReason !== 'string' || !doc.revokeReason.trim()) {
      errors.push('REVOKED token requires non-empty revokeReason.');
    }
  }

  return { valid: errors.length === 0, errors };
}

/**
 * Safely normalizes backward-compatible account-link metadata on an existing
 * `ProfessionalRegistryRecord` without altering verification, registration,
 * or subscription status.
 */
export function normalizeProfessionalLinkingMetadata(
  record: Partial<ProfessionalRegistryRecord> | null | undefined
): {
  userId: string | null;
  accountLinkStatus: ProfessionalRegistryAccountLinkState;
  accountLinkedAt: ProfessionalRegistryRecord['accountLinkedAt'];
  accountUnlinkedAt: ProfessionalRegistryRecord['accountUnlinkedAt'];
  accountLinkMethod: ProfessionalAccountLinkMethod | null;
  accountLinkedByActorUid: string | null;
  activeLinkTokenId: string | null;
  activeLinkTokenHash: string | null;
} {
  const rawUserId =
    typeof record?.userId === 'string' && record.userId.trim() ? record.userId.trim() : null;

  const isExplicitlyLinked =
    rawUserId !== null &&
    (record?.accountLinkStatus === 'LINKED' || record?.accountLinkStatus === undefined);

  const accountLinkStatus: ProfessionalRegistryAccountLinkState = isExplicitlyLinked
    ? 'LINKED'
    : 'UNLINKED';

  const accountLinkMethod: ProfessionalAccountLinkMethod | null =
    isExplicitlyLinked && record?.accountLinkMethod === 'ONE_TIME_CODE'
      ? 'ONE_TIME_CODE'
      : null;

  const activeLinkTokenId =
    !isExplicitlyLinked &&
    typeof record?.activeLinkTokenId === 'string' &&
    isValidLinkingTokenSelector(record.activeLinkTokenId.trim())
      ? record.activeLinkTokenId.trim()
      : null;

  const activeLinkTokenHash =
    !isExplicitlyLinked &&
    typeof record?.activeLinkTokenHash === 'string' &&
    VALID_HASH_ID_REGEX.test(record.activeLinkTokenHash.trim())
      ? record.activeLinkTokenHash.trim()
      : null;

  return {
    userId: isExplicitlyLinked ? rawUserId : null,
    accountLinkStatus,
    accountLinkedAt: isExplicitlyLinked ? (record?.accountLinkedAt ?? null) : null,
    accountUnlinkedAt: record?.accountUnlinkedAt ?? null,
    accountLinkMethod,
    accountLinkedByActorUid:
      isExplicitlyLinked &&
      typeof record?.accountLinkedByActorUid === 'string' &&
      record.accountLinkedByActorUid.trim()
        ? record.accountLinkedByActorUid.trim()
        : null,
    activeLinkTokenId,
    activeLinkTokenHash
  };
}

/**
 * Authoritative eligibility check for issuing or redeeming a one-time account-linking code.
 *
 * Allowed verification states: VERIFIED, PENDING, NEEDS_CORRECTION, EXPIRED.
 * Strictly blocked: UNVERIFIED, REJECTED, SUSPENDED, ARCHIVED, DEMO_ARCHIVE,
 * isDemoRecord, isDemo, isRestricted, isSuspended, isRejected, isArchived.
 */
export function evaluateProfessionalAccountLinkEligibility(
  record: Partial<ProfessionalRegistryRecord> | null | undefined
): { eligible: boolean; reasons: string[] } {
  const reasons: string[] = [];
  if (!record || typeof record !== 'object') {
    return { eligible: false, reasons: ['INVALID_RECORD'] };
  }

  if (
    record.recordClassification === 'DEMO_ARCHIVE' ||
    record.isDemoRecord === true ||
    record.isDemo === true
  ) {
    reasons.push('DEMO_RECORD_FORBIDDEN');
  }

  if (record.isRestricted === true) {
    reasons.push('RECORD_RESTRICTED');
  }

  if (record.isSuspended === true || record.verificationStatus === 'SUSPENDED') {
    reasons.push('RECORD_SUSPENDED');
  }

  if (record.isRejected === true || record.verificationStatus === 'REJECTED') {
    reasons.push('RECORD_REJECTED');
  }

  if (record.isArchived === true || record.registrationStatus === 'ARCHIVED') {
    reasons.push('RECORD_ARCHIVED');
  }

  if (
    typeof record.verificationStatus !== 'string' ||
    !(ACCOUNT_LINK_ALLOWED_VERIFICATION_STATUSES as readonly string[]).includes(
      record.verificationStatus
    )
  ) {
    reasons.push(`VERIFICATION_STATUS_NOT_LINKABLE:${String(record.verificationStatus ?? 'MISSING')}`);
  }

  return {
    eligible: reasons.length === 0,
    reasons
  };
}

