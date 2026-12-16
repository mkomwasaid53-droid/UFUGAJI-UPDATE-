/**
 * Ufugaji Update — Daktari Mtaani Kwako V2.1
 * Phase 1A: Professional Registry Data Foundation
 *
 * Provides the schema helpers, standardized professional categories, verification
 * authority model, deterministic public eligibility contract, legacy data compatibility
 * mapping, demo-record classification, and append-only audit event validation.
 *
 * IMPORTANT SCOPE & SECURITY NOTES (Phase 1A):
 * - This module prepares the data foundation and eligibility contract only.
 * - Public directory and AI retrieval are NOT yet rewired in Phase 1A.
 * - Frontend checks must NEVER be relied upon as the final security boundary;
 *   server-side enforcement and Firestore/Storage rules will be implemented in subsequent phases.
 */

import {
  PROFESSIONAL_CATEGORY_DEFINITIONS,
  STANDARD_PROFESSIONAL_CATEGORIES
} from '../data/daktariData';
import type {
  DoctorVerificationStatus,
  FirestoreTimestampLike,
  FirestoreTimestampValue,
  LegacyRecordClassification,
  PlatformSubscriptionStatus,
  ProfessionalCategoryDefinition,
  ProfessionalCredentialEvidenceType,
  ProfessionalEligibilityPolicy,
  ProfessionalEligibilityResult,
  ProfessionalIneligibilityReason,
  ProfessionalProfile,
  ProfessionalRegistryAuditEvent,
  ProfessionalRegistryAuditEventType,
  ProfessionalRegistryRecord,
  RegistrationStatus,
  RegistryRegistrationStatus,
  RegistryVerificationStatus,
  SafeAuditValue,
  StandardProfessionalCategory,
  SubscriptionStatus,
  VerificationAuthorityConfig,
  VerificationEvidenceStatus
} from '../types/daktari';

export {
  STANDARD_PROFESSIONAL_CATEGORIES,
  PROFESSIONAL_CATEGORY_DEFINITIONS
};

// ============================================================================
// 1. STATUS & AUDIT CONSTANTS
// ============================================================================

export const REGISTRY_VERIFICATION_STATUSES: readonly RegistryVerificationStatus[] = [
  'UNVERIFIED',
  'PENDING',
  'VERIFIED',
  'NEEDS_CORRECTION',
  'REJECTED',
  'SUSPENDED',
  'EXPIRED'
] as const;

export const REGISTRY_REGISTRATION_STATUSES: readonly RegistryRegistrationStatus[] = [
  'DRAFT',
  'ACTIVE',
  'INACTIVE',
  'ARCHIVED'
] as const;

export const VERIFICATION_EVIDENCE_STATUSES: readonly VerificationEvidenceStatus[] = [
  'NOT_PROVIDED',
  'PENDING_REVIEW',
  'ACCEPTED',
  'REJECTED'
] as const;

export const PLATFORM_SUBSCRIPTION_STATUSES: readonly PlatformSubscriptionStatus[] = [
  'NONE',
  'PENDING_PAYMENT',
  'ACTIVE',
  'EXPIRED',
  'SUSPENDED'
] as const;

export function isValidPlatformSubscriptionStatus(
  value: unknown
): value is PlatformSubscriptionStatus {
  return (
    typeof value === 'string' &&
    (PLATFORM_SUBSCRIPTION_STATUSES as readonly string[]).includes(value)
  );
}

export const CREDENTIAL_EVIDENCE_TYPES: readonly ProfessionalCredentialEvidenceType[] = [
  'AUTHORITY_REGISTRATION_CERTIFICATE',
  'OFFICIAL_REGISTRY_LOOKUP_RECORD',
  'MINISTRY_APPOINTMENT_LETTER',
  'LGA_EXTENSION_CONFIRMATION',
  'ACADEMIC_QUALIFICATION_RECORD',
  'OTHER_AUTHORITY_CONFIRMATION'
] as const;

export function isValidCredentialEvidenceType(
  value: unknown
): value is ProfessionalCredentialEvidenceType {
  return (
    typeof value === 'string' &&
    (CREDENTIAL_EVIDENCE_TYPES as readonly string[]).includes(value)
  );
}

export const REGISTRY_AUDIT_EVENT_TYPES: readonly ProfessionalRegistryAuditEventType[] = [
  'PROFESSIONAL_CREATED',
  'PROFESSIONAL_UPDATED',
  'EVIDENCE_REGISTERED',
  'EVIDENCE_ACCEPTED',
  'EVIDENCE_REJECTED',
  'EVIDENCE_RETURNED_FOR_CORRECTION',
  'VERIFICATION_RESET',
  'VERIFICATION_GRANTED',
  'VERIFICATION_REJECTED',
  'VERIFICATION_CORRECTED',
  'VERIFICATION_SUSPENDED',
  'VERIFICATION_REINSTATED',
  'REGISTRATION_ACTIVATED',
  'REGISTRATION_DEACTIVATED',
  'VERIFICATION_EXPIRED',
  'PROFESSIONAL_ARCHIVED',
  'ACCOUNT_LINK_CODE_ISSUED',
  'ACCOUNT_LINK_CODE_REVOKED',
  'ACCOUNT_LINK_FAILED_ATTEMPT',
  'ACCOUNT_LINKED',
  'ACCOUNT_UNLINKED_BY_USER',
  'ACCOUNT_UNLINKED_BY_ADMIN'
] as const;

export const ADMIN_ONLY_REGISTRY_AUDIT_EVENT_TYPES: ReadonlySet<ProfessionalRegistryAuditEventType> =
  new Set<ProfessionalRegistryAuditEventType>([
    'PROFESSIONAL_CREATED',
    'PROFESSIONAL_UPDATED',
    'EVIDENCE_REGISTERED',
    'EVIDENCE_ACCEPTED',
    'EVIDENCE_REJECTED',
    'EVIDENCE_RETURNED_FOR_CORRECTION',
    'VERIFICATION_RESET',
    'VERIFICATION_GRANTED',
    'VERIFICATION_REJECTED',
    'VERIFICATION_CORRECTED',
    'VERIFICATION_SUSPENDED',
    'VERIFICATION_REINSTATED',
    'REGISTRATION_ACTIVATED',
    'REGISTRATION_DEACTIVATED',
    'VERIFICATION_EXPIRED',
    'PROFESSIONAL_ARCHIVED',
    'ACCOUNT_LINK_CODE_ISSUED',
    'ACCOUNT_UNLINKED_BY_ADMIN'
  ]);

export const USER_INITIATED_REGISTRY_AUDIT_EVENT_TYPES: ReadonlySet<ProfessionalRegistryAuditEventType> =
  new Set<ProfessionalRegistryAuditEventType>([
    'ACCOUNT_LINKED',
    'ACCOUNT_UNLINKED_BY_USER',
    'ACCOUNT_LINK_FAILED_ATTEMPT'
  ]);

export const SYSTEM_ELIGIBLE_REGISTRY_AUDIT_EVENT_TYPES: ReadonlySet<ProfessionalRegistryAuditEventType> =
  new Set<ProfessionalRegistryAuditEventType>([
    'ACCOUNT_LINK_CODE_REVOKED',
    'ACCOUNT_LINK_FAILED_ATTEMPT'
  ]);

export const APPROVED_SYSTEM_AUDIT_ACTOR_UIDS: ReadonlySet<string> = new Set<string>([
  'SYSTEM_ACCOUNT_LINK_PROTECTION',
  'SYSTEM_REGISTRY_GOVERNANCE',
  'SYSTEM_TOKEN_EXPIRY'
]);

// ============================================================================
// 2. PROFESSIONAL CATEGORY HELPERS
// ============================================================================

/**
 * Type guard checking whether a value is one of the 3 standardized V2.1 categories.
 */
export function isStandardProfessionalCategory(
  value: unknown
): value is StandardProfessionalCategory {
  return (
    typeof value === 'string' &&
    (STANDARD_PROFESSIONAL_CATEGORIES as readonly string[]).includes(value)
  );
}

/**
 * Normalizes a standardized or legacy category string to a `StandardProfessionalCategory`.
 * Returns `null` if the input is unknown or invalid.
 *
 * NOTE: Mapping a legacy category string to a standardized category NEVER implies
 * that the professional is verified.
 */
export function normalizeProfessionalCategory(
  rawCategory: unknown
): StandardProfessionalCategory | null {
  if (typeof rawCategory !== 'string') return null;
  const trimmed = rawCategory.trim();
  if (!trimmed) return null;

  if (isStandardProfessionalCategory(trimmed)) {
    return trimmed;
  }

  const upper = trimmed.toUpperCase();
  if (isStandardProfessionalCategory(upper)) {
    return upper;
  }

  const lower = trimmed.toLowerCase();
  for (const code of STANDARD_PROFESSIONAL_CATEGORIES) {
    const def = PROFESSIONAL_CATEGORY_DEFINITIONS[code];
    if (
      def.labelEn.toLowerCase() === lower ||
      def.labelSw.toLowerCase() === lower ||
      def.shortLabelSw.toLowerCase() === lower ||
      def.legacyAliases.some((alias) => alias.toLowerCase() === lower)
    ) {
      return code;
    }
  }

  return null;
}

export function getProfessionalCategoryDefinition(
  category: StandardProfessionalCategory
): ProfessionalCategoryDefinition | null {
  return PROFESSIONAL_CATEGORY_DEFINITIONS[category] || null;
}

export function getProfessionalCategoryLabelSw(
  category: StandardProfessionalCategory | string
): string {
  const normalized = normalizeProfessionalCategory(category);
  if (!normalized) return 'Mtaalamu wa Mifugo';
  return PROFESSIONAL_CATEGORY_DEFINITIONS[normalized].labelSw;
}

export function getProfessionalCategoryLabelEn(
  category: StandardProfessionalCategory | string
): string {
  const normalized = normalizeProfessionalCategory(category);
  if (!normalized) return 'Livestock Professional';
  return PROFESSIONAL_CATEGORY_DEFINITIONS[normalized].labelEn;
}

// ============================================================================
// 3. VERIFICATION AUTHORITY MODEL & REGISTRATION KEY NORMALIZATION
// ============================================================================

/**
 * Default flexible authority reference configurations.
 *
 * IMPORTANT:
 * - Does NOT assume a single authority (such as VCT) verifies every category.
 * - Does NOT invent government partnership claims, official URLs, approval numbers,
 *   or authority contact details (`officialReferenceUrl` is left `null` until configured).
 */
export const DEFAULT_VERIFICATION_AUTHORITY_CONFIGS: readonly VerificationAuthorityConfig[] = [
  {
    authorityId: 'STATUTORY_VETERINARY_COUNCIL',
    displayName: 'Statutory Veterinary Regulatory Council',
    displayNameSw: 'Baraza la Kisheria la Usajili wa Madaktari wa Mifugo',
    authorityType: 'STATUTORY_COUNCIL',
    applicableCategories: ['VETERINARIAN'],
    requiresRegistrationNumber: true,
    requiresExpiryDate: true,
    officialReferenceUrl: null,
    status: 'ACTIVE'
  },
  {
    authorityId: 'PARAPROFESSIONAL_REGULATORY_AUTHORITY',
    displayName: 'Animal Health Paraprofessional Regulatory Authority',
    displayNameSw: 'Mamlaka ya Udhibiti na Uandikishaji wa Wataalamu Wasaidizi wa Afya ya Mifugo',
    authorityType: 'STATUTORY_COUNCIL',
    applicableCategories: ['ANIMAL_HEALTH_PARAPROFESSIONAL'],
    requiresRegistrationNumber: true,
    requiresExpiryDate: true,
    officialReferenceUrl: null,
    status: 'ACTIVE'
  },
  {
    authorityId: 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY',
    displayName: 'Ministry / Public Livestock Extension Authority',
    displayNameSw: 'Idara ya Huduma za Ugani wa Mifugo (Wizara / Mamlaka Husika)',
    authorityType: 'MINISTRY_DEPARTMENT',
    applicableCategories: ['LIVESTOCK_EXTENSION_OFFICER'],
    requiresRegistrationNumber: true,
    requiresExpiryDate: true,
    officialReferenceUrl: null,
    status: 'ACTIVE'
  },
  {
    authorityId: 'LGA_LIVESTOCK_EXTENSION_OFFICE',
    displayName: 'Local Government Authority (LGA) Livestock Extension Registry',
    displayNameSw: 'Ofisi ya Mifugo na Ugani ya Mamlaka ya Serikali za Mitaa (Halmashauri)',
    authorityType: 'LOCAL_GOVERNMENT_AUTHORITY',
    applicableCategories: ['LIVESTOCK_EXTENSION_OFFICER', 'ANIMAL_HEALTH_PARAPROFESSIONAL'],
    requiresRegistrationNumber: true,
    requiresExpiryDate: true,
    officialReferenceUrl: null,
    status: 'ACTIVE'
  }
] as const;

export function getVerificationAuthorityById(
  authorityId: string | null | undefined,
  authorities: readonly VerificationAuthorityConfig[] = DEFAULT_VERIFICATION_AUTHORITY_CONFIGS
): VerificationAuthorityConfig | null {
  if (!authorityId || typeof authorityId !== 'string') return null;
  const trimmed = authorityId.trim();
  if (!trimmed) return null;
  return authorities.find((a) => a.authorityId === trimmed) || null;
}

export function getActiveAuthoritiesForCategory(
  category: StandardProfessionalCategory,
  authorities: readonly VerificationAuthorityConfig[] = DEFAULT_VERIFICATION_AUTHORITY_CONFIGS
): VerificationAuthorityConfig[] {
  if (!isStandardProfessionalCategory(category)) return [];
  return authorities.filter(
    (auth) =>
      auth.status === 'ACTIVE' &&
      Array.isArray(auth.applicableCategories) &&
      auth.applicableCategories.includes(category)
  );
}

/**
 * Checks whether a given verification authority is active and configured to verify
 * the specified `StandardProfessionalCategory`.
 */
export function isAuthorityCompatibleWithCategory(
  authorityId: string | null | undefined,
  category: StandardProfessionalCategory,
  authorities: readonly VerificationAuthorityConfig[] = DEFAULT_VERIFICATION_AUTHORITY_CONFIGS
): boolean {
  if (!isStandardProfessionalCategory(category)) return false;
  const authority = getVerificationAuthorityById(authorityId, authorities);
  if (!authority) return false;
  if (authority.status !== 'ACTIVE') return false;
  return (
    Array.isArray(authority.applicableCategories) &&
    authority.applicableCategories.includes(category)
  );
}

/**
 * Determines whether a verification expiry date is required according to the
 * category definition, verification authority configuration, and optional policy overrides.
 *
 * Fail-closed rules:
 * - Unknown or invalid category always requires expiry (`true`).
 * - If `matchedAuthority.requiresExpiryDate === false` and `allowMissingExpiryByCategory[category] !== false`,
 *   returns `false`.
 * - If `policy?.allowMissingExpiryByCategory?.[category] === true` and no custom authority in `policy.authorities`
 *   explicitly forces `requiresExpiryDate === true`, returns `false`.
 * - Otherwise returns `true` (all 3 standard categories and all 4 default authorities require expiry).
 */
export function isVerificationExpiryRequiredByPolicy(params: {
  category?: StandardProfessionalCategory | string | null;
  authorityId?: string | null;
  policy?: ProfessionalEligibilityPolicy;
}): boolean {
  const { category, authorityId, policy } = params;
  if (!category || !isStandardProfessionalCategory(category)) {
    return true;
  }

  const authorities = policy?.authorities ?? DEFAULT_VERIFICATION_AUTHORITY_CONFIGS;
  const matchedAuthority = authorityId
    ? getVerificationAuthorityById(authorityId, authorities)
    : null;

  if (matchedAuthority && matchedAuthority.requiresExpiryDate === false) {
    if (policy?.allowMissingExpiryByCategory?.[category] === false) {
      return true;
    }
    return false;
  }

  if (policy?.allowMissingExpiryByCategory?.[category] === true) {
    if (
      matchedAuthority &&
      Array.isArray(policy?.authorities) &&
      matchedAuthority.requiresExpiryDate === true
    ) {
      return true;
    }
    return false;
  }

  if (matchedAuthority && matchedAuthority.requiresExpiryDate === true) {
    return true;
  }

  const catDef = getProfessionalCategoryDefinition(category);
  return catDef ? catDef.defaultRequiresExpiryDate !== false : true;
}

/**
 * Deterministically normalizes a `(verificationAuthority, authorityRegistrationNumber)` pair
 * into a canonical authority-scoped key (`"<AUTHORITY_ID>::<NORMALIZED_REG_NUMBER>"`).
 *
 * Design invariants:
 * 1. Scoped strictly to `authorityId` — never assumes different authorities share the same
 *    registration-number namespace or format.
 * 2. Case-insensitive and separator-normalized: collapses internal whitespace, slashes,
 *    dots, underscores, and hyphens (`[\s\-_./\\]+`) into a single canonical `'-'` separator
 *    while preserving all alphanumeric tokens in order.
 * 3. Returns `null` if either `authorityId` or `rawRegistrationNumber` is missing, non-string,
 *    or contains no alphanumeric characters.
 */
export function normalizeAuthorityRegistrationKey(
  authorityId: unknown,
  rawRegistrationNumber: unknown
): string | null {
  if (typeof authorityId !== 'string' || typeof rawRegistrationNumber !== 'string') {
    return null;
  }

  const normalizedAuthority = authorityId
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .toUpperCase()
    .replace(/[\s\-]+/g, '_')
    .replace(/^_+|_+$/g, '');

  if (!normalizedAuthority || !/[A-Z0-9]/.test(normalizedAuthority)) {
    return null;
  }

  const normalizedRegNumber = rawRegistrationNumber
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim()
    .toUpperCase()
    .replace(/[\s\-_./\\]+/g, '-')
    .replace(/[^A-Z0-9\-]/g, '')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');

  if (!normalizedRegNumber || !/[A-Z0-9]/.test(normalizedRegNumber)) {
    return null;
  }

  return `${normalizedAuthority}::${normalizedRegNumber}`;
}

// ============================================================================
// 4. TIMESTAMP & REGISTRY IDENTITY HELPERS
// ============================================================================

/**
 * Converts a FirestoreTimestampValue (ISO string, epoch ms, Date, or Firestore Timestamp-like)
 * into deterministic epoch milliseconds, or `null` if invalid/missing.
 */
export function parseFirestoreTimestampToMs(
  value: FirestoreTimestampValue | null | undefined
): number | null {
  if (value === null || value === undefined || value === '') return null;

  if (typeof value === 'number') {
    return Number.isFinite(value) && value > 0 ? value : null;
  }

  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }

  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Date.parse(trimmed);
    return Number.isFinite(parsed) ? parsed : null;
  }

  if (typeof value === 'object') {
    const tsLike = value as FirestoreTimestampLike;
    if (typeof tsLike.toMillis === 'function') {
      const ms = tsLike.toMillis();
      return typeof ms === 'number' && Number.isFinite(ms) ? ms : null;
    }
    if (typeof tsLike.toDate === 'function') {
      const date = tsLike.toDate();
      if (date instanceof Date && Number.isFinite(date.getTime())) {
        return date.getTime();
      }
    }
    if (typeof tsLike.seconds === 'number' && Number.isFinite(tsLike.seconds)) {
      const nanos =
        typeof tsLike.nanoseconds === 'number' && Number.isFinite(tsLike.nanoseconds)
          ? tsLike.nanoseconds
          : 0;
      return Math.floor(tsLike.seconds * 1000 + nanos / 1_000_000);
    }
  }

  return null;
}

/**
 * Generates an independent, stable `professionalId` (`prof_<timestamp>_<suffix>`)
 * that does NOT depend on a Firebase Auth UID.
 */
export function generateProfessionalRegistryId(customSuffix?: string): string {
  const cleanSuffix = (customSuffix || Math.random().toString(36).slice(2, 10))
    .replace(/[^a-zA-Z0-9_-]/g, '')
    .slice(0, 24);
  return `prof_${Date.now().toString(36)}_${cleanSuffix || 'reg'}`;
}

/**
 * Normalizes registry identity so `professionalId` is always an independent non-empty string
 * and `userId` is optional and nullable (`string | null`).
 * Never assumes `professionalId === userId`.
 */
export function resolveRegistryIdentity(input: {
  professionalId?: string | null;
  userId?: string | null;
  legacyUid?: string | null;
}): { professionalId: string; userId: string | null } {
  const rawProfId =
    typeof input.professionalId === 'string' && input.professionalId.trim()
      ? input.professionalId.trim()
      : typeof input.legacyUid === 'string' && input.legacyUid.trim()
      ? input.legacyUid.trim()
      : '';

  if (!rawProfId) {
    throw new Error('professionalId is required for a ProfessionalRegistryRecord.');
  }

  const rawUserId =
    typeof input.userId === 'string' && input.userId.trim()
      ? input.userId.trim()
      : null;

  return {
    professionalId: rawProfId,
    userId: rawUserId
  };
}

// ============================================================================
// 5. DEMO & LEGACY RECORD COMPATIBILITY MAPPING
// ============================================================================

export const CANONICAL_DEMO_CLASSIFICATION_FIELD = 'recordClassification' as const;

export const SUPPORTED_DEMO_LEGACY_ALIASES = [
  'recordOrigin',
  'recordSource',
  'source',
  'isDemoRecord',
  'isDemo'
] as const;

const KNOWN_DEMO_ID_PATTERNS = [
  /^demo_vet_/i,
  /^demo_/i,
  /^vet-\d+$/i,
  /^test_vet_/i,
  /^sample_vet_/i
];

const DEMO_CLASSIFICATION_STRING_VALUES = new Set([
  'demo_archive',
  'demo',
  'seed',
  'sample',
  'test',
  'mock'
]);

/**
 * Identifies whether a record is a demo/seed record that must be classified as
 * `DEMO_ARCHIVE` and never become eligible in the public registry.
 *
 * Canonical field: `recordClassification` (`'DEMO_ARCHIVE'`).
 * Also conservatively checks all supported legacy aliases (`recordOrigin`,
 * `recordSource`, `source`, `isDemoRecord`, `isDemo`) and demo ID patterns.
 */
export function isDemoProfessionalRecord(raw: unknown): boolean {
  if (!raw || typeof raw !== 'object') return false;
  const rec = raw as Record<string, unknown>;

  // 1. Boolean demo flags (isDemoRecord, isDemo)
  if (
    rec.isDemoRecord === true ||
    rec.isDemoRecord === 'true' ||
    rec.isDemoRecord === 1 ||
    rec.isDemo === true ||
    rec.isDemo === 'true' ||
    rec.isDemo === 1
  ) {
    return true;
  }

  // 2. Canonical field (recordClassification) & legacy origin/source string aliases
  const classificationCandidates = [
    rec.recordClassification,
    rec.recordOrigin,
    rec.recordSource,
    rec.source
  ];

  for (const val of classificationCandidates) {
    if (typeof val === 'string' && val.trim()) {
      const normalized = val.trim().toLowerCase();
      if (DEMO_CLASSIFICATION_STRING_VALUES.has(normalized) || normalized.startsWith('demo')) {
        return true;
      }
    }
  }

  // 3. Known demo ID patterns
  const candidateIds = [rec.professionalId, rec.uid, rec.id];
  for (const cid of candidateIds) {
    if (typeof cid === 'string' && cid.trim()) {
      const trimmed = cid.trim();
      if (KNOWN_DEMO_ID_PATTERNS.some((regex) => regex.test(trimmed))) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Maps a raw verification status to `RegistryVerificationStatus`.
 *
 * CRITICAL SAFETY RULES:
 * - Never automatically upgrades a legacy lowercase `'verified'` record to `'VERIFIED'`
 *   unless `allowCanonicalVerified === true` AND full V2.1 authority metadata is present.
 * - Never infers verification from `User.role` (`'pro'`, `'vet'`), subscription status,
 *   payment status, `publicVerificationBadge`, or `registrationStatus`.
 * - Maps any unknown, missing, or ambiguous legacy status conservatively to `'UNVERIFIED'`.
 */
export function mapLegacyVerificationStatus(
  rawStatus: unknown,
  options?: {
    isDemo?: boolean;
    hasAuthoritativeV21Confirmation?: boolean;
    rawRegistrationStatus?: unknown;
  }
): RegistryVerificationStatus {
  if (options?.isDemo) {
    return 'UNVERIFIED';
  }

  // If legacy registrationStatus was 'suspended', surface 'SUSPENDED'
  if (
    typeof options?.rawRegistrationStatus === 'string' &&
    options.rawRegistrationStatus.trim().toLowerCase() === 'suspended'
  ) {
    return 'SUSPENDED';
  }

  if (typeof rawStatus !== 'string') {
    return 'UNVERIFIED';
  }

  const normalized = rawStatus.trim().toUpperCase();
  if (!normalized) {
    return 'UNVERIFIED';
  }

  switch (normalized) {
    case 'VERIFIED':
      // Only preserve 'VERIFIED' if explicitly confirmed under V2.1 authority requirements
      return options?.hasAuthoritativeV21Confirmation === true ? 'VERIFIED' : 'UNVERIFIED';
    case 'PENDING':
    case 'PENDING_VERIFICATION':
      return 'PENDING';
    case 'NEEDS_CORRECTION':
      return 'NEEDS_CORRECTION';
    case 'REJECTED':
      return 'REJECTED';
    case 'SUSPENDED':
      return 'SUSPENDED';
    case 'EXPIRED':
      return 'EXPIRED';
    case 'UNVERIFIED':
    case 'REGISTERED':
    case 'SUBMITTED':
    case 'ACTIVE':
    default:
      // Any unknown or ambiguous state maps conservatively to UNVERIFIED
      return 'UNVERIFIED';
  }
}

/**
 * Maps a raw registration status to `RegistryRegistrationStatus`.
 * Demo records are always mapped to `'ARCHIVED'`.
 */
export function mapLegacyRegistrationStatus(
  rawRegistrationStatus: unknown,
  options?: { isDemo?: boolean }
): RegistryRegistrationStatus {
  if (options?.isDemo) {
    return 'ARCHIVED';
  }

  if (typeof rawRegistrationStatus !== 'string') {
    return 'DRAFT';
  }

  const normalized = rawRegistrationStatus.trim().toUpperCase();
  switch (normalized) {
    case 'ACTIVE':
      return 'ACTIVE';
    case 'INACTIVE':
    case 'SUSPENDED':
      return 'INACTIVE';
    case 'ARCHIVED':
      return 'ARCHIVED';
    case 'DRAFT':
    case 'NOT_REGISTERED':
    case 'REGISTERED':
    case 'SUBMITTED':
    default:
      return 'DRAFT';
  }
}

/**
 * Maps an existing/legacy professional record into a strongly typed V2.1
 * `ProfessionalRegistryRecord` without mutating or deleting the original data.
 *
 * Enforces all Phase 1A & Phase 1C.1 legacy compatibility invariants:
 * 1. Preserves existing identifiers (`professionalId` from `professionalId || uid || id`).
 * 2. Never assumes `professionalId === userId` (only sets `userId` if explicitly non-demo).
 * 3. Never infers verification or V2.1 platform subscription from `role`, `'pro'`, `'vet'`,
 *    legacy `subscriptionStatus` (`'paid'`, `'free_trial'`), `registrationPaymentStatus`,
 *    `registrationFeePaid`, or `publicVerificationBadge`.
 * 4. Legacy records without explicit V2.1 `platformSubscriptionStatus` default strictly to
 *    `platformSubscriptionStatus: 'NONE'` and `platformSubscriptionExpiresAt: null`.
 * 5. Classifies demo records as `DEMO_ARCHIVE` (`isDemoRecord: true`, `registrationStatus: 'ARCHIVED'`,
 *    `verificationStatus: 'UNVERIFIED'`, `platformSubscriptionStatus: 'NONE'`).
 */
export function mapLegacyRecordToRegistryRecord(
  raw: Record<string, any>
): ProfessionalRegistryRecord {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Cannot map null or non-object professional record.');
  }

  const isDemo = isDemoProfessionalRecord(raw);

  const rawId =
    (typeof raw.professionalId === 'string' && raw.professionalId.trim()) ||
    (typeof raw.uid === 'string' && raw.uid.trim()) ||
    (typeof raw.id === 'string' && raw.id.trim()) ||
    generateProfessionalRegistryId();

  // Optional userId: null for demo records or records created without a user account
  const resolvedUserId: string | null = isDemo
    ? null
    : typeof raw.userId === 'string' && raw.userId.trim()
    ? raw.userId.trim()
    : typeof raw.uid === 'string' && raw.uid.trim() && !raw.professionalId
    ? raw.uid.trim()
    : null;

  const rawCategoryInput = raw.professionalCategory ?? raw.professionalType ?? '';
  const normalizedCategory =
    normalizeProfessionalCategory(rawCategoryInput) ?? 'VETERINARIAN';

  // Check if record already carries full V2.1 authority confirmation metadata
  const verificationAuthority =
    !isDemo && typeof raw.verificationAuthority === 'string' && raw.verificationAuthority.trim()
      ? raw.verificationAuthority.trim()
      : null;

  const authorityRegistrationNumber =
    !isDemo &&
    typeof raw.authorityRegistrationNumber === 'string' &&
    raw.authorityRegistrationNumber.trim()
      ? raw.authorityRegistrationNumber.trim()
      : null;

  const verifiedByAdminUid =
    !isDemo && typeof raw.verifiedByAdminUid === 'string' && raw.verifiedByAdminUid.trim()
      ? raw.verifiedByAdminUid.trim()
      : null;

  const verifiedAt = !isDemo && raw.verifiedAt ? raw.verifiedAt : null;

  const hasAuthoritativeV21Confirmation = Boolean(
    !isDemo &&
      raw.verificationStatus === 'VERIFIED' &&
      verificationAuthority &&
      authorityRegistrationNumber &&
      verifiedByAdminUid &&
      parseFirestoreTimestampToMs(verifiedAt) !== null
  );

  const verificationStatus = mapLegacyVerificationStatus(
    raw.registryVerificationStatus ?? raw.verificationStatus,
    {
      isDemo,
      hasAuthoritativeV21Confirmation,
      rawRegistrationStatus: raw.registrationStatus
    }
  );

  const registrationStatus = mapLegacyRegistrationStatus(
    raw.registryRegistrationStatus ?? raw.registrationStatus,
    { isDemo }
  );

  const animalTypesServed: string[] = Array.isArray(raw.animalTypesServed)
    ? raw.animalTypesServed.filter((s: unknown): s is string => typeof s === 'string')
    : Array.isArray(raw.livestockSpecialties)
    ? raw.livestockSpecialties.filter((s: unknown): s is string => typeof s === 'string')
    : Array.isArray(raw.specialties)
    ? raw.specialties.filter((s: unknown): s is string => typeof s === 'string')
    : [];

  const specialization: string[] = Array.isArray(raw.specialization)
    ? raw.specialization.filter((s: unknown): s is string => typeof s === 'string')
    : Array.isArray(raw.services)
    ? raw.services.filter((s: unknown): s is string => typeof s === 'string')
    : typeof raw.specialization === 'string' && raw.specialization.trim()
    ? [raw.specialization.trim()]
    : [];

  const rawEvidenceStatus = raw.verificationEvidenceStatus;
  const verificationEvidenceStatus: VerificationEvidenceStatus =
    !isDemo &&
    typeof rawEvidenceStatus === 'string' &&
    (VERIFICATION_EVIDENCE_STATUSES as readonly string[]).includes(rawEvidenceStatus)
      ? (rawEvidenceStatus as VerificationEvidenceStatus)
      : 'NOT_PROVIDED';

  const recordClassification: LegacyRecordClassification = isDemo
    ? 'DEMO_ARCHIVE'
    : hasAuthoritativeV21Confirmation
    ? 'STANDARD_REGISTRY'
    : 'LEGACY_MIGRATED';

  // Canonical V2.1 Platform Subscription mapping:
  // - Legacy records without explicit V2.1 `platformSubscriptionStatus` ALWAYS default to 'NONE'.
  // - Never infer 'ACTIVE' from legacy `subscriptionStatus: 'paid' | 'free_trial'` or `registrationPaymentStatus`.
  // - If `platformSubscriptionStatus === 'ACTIVE'`, a valid `platformSubscriptionExpiresAt` must also exist;
  //   otherwise fail closed to `'NONE'`.
  let platformSubscriptionStatus: PlatformSubscriptionStatus = 'NONE';
  let platformSubscriptionExpiresAt: FirestoreTimestampValue | null = null;
  let platformSubscriptionExpiryTimeMs: number | null = null;
  let platformSubscriptionPlanCode: string | null = null;

  if (
    !isDemo &&
    recordClassification === 'STANDARD_REGISTRY' &&
    isValidPlatformSubscriptionStatus(raw.platformSubscriptionStatus)
  ) {
    const rawSubExp =
      raw.platformSubscriptionExpiresAt !== undefined ? raw.platformSubscriptionExpiresAt : null;
    const parsedSubExpMs = parseFirestoreTimestampToMs(rawSubExp);

    if (raw.platformSubscriptionStatus === 'ACTIVE') {
      if (parsedSubExpMs !== null) {
        platformSubscriptionStatus = 'ACTIVE';
        platformSubscriptionExpiresAt = rawSubExp;
        platformSubscriptionExpiryTimeMs =
          typeof raw.platformSubscriptionExpiryTimeMs === 'number'
            ? raw.platformSubscriptionExpiryTimeMs
            : parsedSubExpMs;
        platformSubscriptionPlanCode =
          typeof raw.platformSubscriptionPlanCode === 'string' &&
          raw.platformSubscriptionPlanCode.trim()
            ? raw.platformSubscriptionPlanCode.trim()
            : null;
      } else {
        // Fail closed: ACTIVE without a valid expiry date is treated as NONE
        platformSubscriptionStatus = 'NONE';
        platformSubscriptionExpiresAt = null;
        platformSubscriptionExpiryTimeMs = null;
      }
    } else {
      platformSubscriptionStatus = raw.platformSubscriptionStatus;
      platformSubscriptionExpiresAt = parsedSubExpMs !== null ? rawSubExp : null;
      platformSubscriptionExpiryTimeMs =
        typeof raw.platformSubscriptionExpiryTimeMs === 'number'
          ? raw.platformSubscriptionExpiryTimeMs
          : parsedSubExpMs;
      platformSubscriptionPlanCode =
        typeof raw.platformSubscriptionPlanCode === 'string' &&
        raw.platformSubscriptionPlanCode.trim()
          ? raw.platformSubscriptionPlanCode.trim()
          : null;
    }
  }

  const nowIso = new Date().toISOString();

  return {
    professionalId: rawId,
    userId: resolvedUserId,
    fullName: typeof raw.fullName === 'string' ? raw.fullName.trim() : (raw.name || ''),
    professionalTitle:
      typeof raw.professionalTitle === 'string'
        ? raw.professionalTitle.trim()
        : typeof raw.title === 'string'
        ? raw.title.trim()
        : getProfessionalCategoryLabelSw(normalizedCategory),
    professionalCategory: normalizedCategory,
    legacyProfessionalType:
      typeof raw.professionalType === 'string' ? raw.professionalType : null,
    region: typeof raw.region === 'string' ? raw.region.trim() : '',
    district: typeof raw.district === 'string' ? raw.district.trim() : '',
    wardOrArea:
      typeof raw.wardOrArea === 'string'
        ? raw.wardOrArea.trim()
        : typeof raw.ward === 'string'
        ? raw.ward.trim()
        : '',
    locationDescription:
      typeof raw.locationDescription === 'string' ? raw.locationDescription.trim() : '',
    animalTypesServed,
    specialization,
    emergencyAvailable: Boolean(raw.emergencyAvailable ?? raw.isEmergencyAvailable ?? false),
    availability:
      typeof raw.availability === 'string' ? raw.availability : 'available_today',
    phone: typeof raw.phone === 'string' ? raw.phone.trim() : '',
    whatsapp:
      typeof raw.whatsapp === 'string' && raw.whatsapp.trim()
        ? raw.whatsapp.trim()
        : typeof raw.phone === 'string'
        ? raw.phone.trim()
        : '',
    ...(typeof raw.publicContactSharingApproved === 'boolean'
      ? { publicContactSharingApproved: raw.publicContactSharingApproved }
      : {}),
    bio: typeof raw.bio === 'string' ? raw.bio.trim() : '',
    profileImage:
      typeof raw.profileImage === 'string'
        ? raw.profileImage
        : typeof raw.avatar === 'string'
        ? raw.avatar
        : '',
    verificationStatus,
    registrationStatus,
    verificationAuthority,
    authorityRegistrationNumber,
    verifiedByAdminUid,
    verifiedAt: hasAuthoritativeV21Confirmation ? verifiedAt : null,
    verificationExpiryDate:
      !isDemo && raw.verificationExpiryDate ? raw.verificationExpiryDate : null,
    verificationExpiryTimeMs:
      typeof raw.verificationExpiryTimeMs === 'number'
        ? raw.verificationExpiryTimeMs
        : !isDemo && raw.verificationExpiryDate
        ? parseFirestoreTimestampToMs(raw.verificationExpiryDate)
        : null,
    verificationEvidenceStatus,
    platformSubscriptionStatus,
    platformSubscriptionExpiresAt,
    platformSubscriptionExpiryTimeMs,
    platformSubscriptionPlanCode,
    recordClassification,
    isDemoRecord: isDemo,
    isRestricted: Boolean(raw.isRestricted === true),
    authorityStatus:
      typeof raw.authorityStatus === 'string' ? (raw.authorityStatus as any) : undefined,
    accountLinkStatus:
      !isDemo && resolvedUserId && raw.accountLinkStatus === 'LINKED' ? 'LINKED' : 'UNLINKED',
    accountLinkedAt:
      !isDemo && resolvedUserId && raw.accountLinkStatus === 'LINKED'
        ? (raw.accountLinkedAt ?? null)
        : null,
    accountUnlinkedAt: !isDemo && raw.accountUnlinkedAt ? raw.accountUnlinkedAt : null,
    accountLinkMethod:
      !isDemo &&
      resolvedUserId &&
      raw.accountLinkStatus === 'LINKED' &&
      raw.accountLinkMethod === 'ONE_TIME_CODE'
        ? 'ONE_TIME_CODE'
        : null,
    accountLinkedByActorUid:
      !isDemo &&
      resolvedUserId &&
      raw.accountLinkStatus === 'LINKED' &&
      typeof raw.accountLinkedByActorUid === 'string' &&
      raw.accountLinkedByActorUid.trim()
        ? raw.accountLinkedByActorUid.trim()
        : null,
    activeLinkTokenId: null,
    activeLinkTokenHash: null,
    createdAt: raw.createdAt || nowIso,
    updatedAt: raw.updatedAt || nowIso
  };
}

/**
 * Converts a V2.1 `ProfessionalRegistryRecord` into a backward-compatible
 * `ProfessionalProfile` shape so existing UI components and services can consume it
 * without breaking changes.
 *
 * CRITICAL: Never accidentally grants subscription eligibility during conversion.
 * Unpaid or unsubscribed records always map to `platformSubscriptionStatus: 'NONE'`
 * and legacy `subscriptionStatus: 'unpaid'`.
 */
export function toCompatibleProfessionalProfile(
  record: ProfessionalRegistryRecord
): ProfessionalProfile {
  const legacyVerStatusMap: Record<RegistryVerificationStatus, DoctorVerificationStatus> = {
    UNVERIFIED: 'unverified',
    PENDING: 'pending',
    VERIFIED: 'verified',
    NEEDS_CORRECTION: 'needs_correction',
    REJECTED: 'rejected',
    SUSPENDED: 'rejected',
    EXPIRED: 'unverified'
  };

  const legacyRegStatusMap: Record<RegistryRegistrationStatus, RegistrationStatus> = {
    DRAFT: 'registered',
    ACTIVE: 'active',
    INACTIVE: 'suspended',
    ARCHIVED: 'suspended'
  };

  const createdMs = parseFirestoreTimestampToMs(record.createdAt);
  const updatedMs = parseFirestoreTimestampToMs(record.updatedAt);
  const verifiedMs = parseFirestoreTimestampToMs(record.verifiedAt);
  const subExpiryMs = parseFirestoreTimestampToMs(record.platformSubscriptionExpiresAt);

  const canonicalSubStatus: PlatformSubscriptionStatus = isValidPlatformSubscriptionStatus(
    record.platformSubscriptionStatus
  )
    ? record.platformSubscriptionStatus
    : 'NONE';

  let compatSubStatus: SubscriptionStatus = 'unpaid';
  if (canonicalSubStatus === 'ACTIVE' && subExpiryMs !== null && subExpiryMs > Date.now()) {
    compatSubStatus = 'paid';
  } else if (canonicalSubStatus === 'PENDING_PAYMENT') {
    compatSubStatus = 'pending';
  } else if (
    canonicalSubStatus === 'EXPIRED' ||
    (canonicalSubStatus === 'ACTIVE' && subExpiryMs !== null && subExpiryMs <= Date.now())
  ) {
    compatSubStatus = 'expired';
  } else {
    compatSubStatus = 'unpaid';
  }

  return {
    uid: record.userId || record.professionalId,
    professionalId: record.professionalId,
    userId: record.userId ?? null,
    fullName: record.fullName,
    professionalTitle:
      record.professionalTitle ||
      getProfessionalCategoryLabelSw(record.professionalCategory),
    professionalType:
      record.legacyProfessionalType ||
      getProfessionalCategoryLabelEn(record.professionalCategory),
    professionalCategory: record.professionalCategory,
    phone: record.phone,
    whatsapp: record.whatsapp || record.phone,
    region: record.region,
    district: record.district,
    wardOrArea: record.wardOrArea || '',
    locationDescription: record.locationDescription || '',
    livestockSpecialties: [...record.animalTypesServed],
    animalTypesServed: [...record.animalTypesServed],
    services: [...record.specialization],
    specialization: [...record.specialization],
    availability: record.availability || 'available_today',
    emergencyAvailable: record.emergencyAvailable,
    bio: record.bio,
    profileImage: record.profileImage || '',
    registrationStatus:
      record.verificationStatus === 'SUSPENDED'
        ? 'suspended'
        : legacyRegStatusMap[record.registrationStatus] || 'registered',
    verificationStatus: legacyVerStatusMap[record.verificationStatus] || 'unverified',
    verifiedAt: verifiedMs ? new Date(verifiedMs).toISOString() : null,
    registryVerificationStatus: record.verificationStatus,
    registryRegistrationStatus: record.registrationStatus,
    verificationAuthority: record.verificationAuthority,
    authorityRegistrationNumber: record.authorityRegistrationNumber,
    verifiedByAdminUid: record.verifiedByAdminUid,
    verificationExpiryDate: record.verificationExpiryDate,
    verificationEvidenceStatus: record.verificationEvidenceStatus,
    platformSubscriptionStatus: canonicalSubStatus,
    platformSubscriptionExpiresAt: record.platformSubscriptionExpiresAt ?? null,
    recordClassification: record.recordClassification,
    isDemoRecord: Boolean(record.isDemoRecord),
    registrationFee: 0,
    registrationPaymentStatus: 'unpaid',
    subscriptionStatus: compatSubStatus,
    subscriptionEnd: subExpiryMs !== null ? new Date(subExpiryMs).toISOString() : null,
    createdAt: createdMs ? new Date(createdMs).toISOString() : new Date().toISOString(),
    updatedAt: updatedMs ? new Date(updatedMs).toISOString() : new Date().toISOString()
  };
}

// ============================================================================
// 6. DETERMINISTIC PUBLIC ELIGIBILITY CONTRACT (PHASE 1C.1 — OPTION A)
// ============================================================================

export interface EvaluateEligibilityOptions {
  /**
   * Explicit reference time for deterministic expiry evaluation.
   * Defaults to `Date.now()` only when omitted.
   */
  referenceTime?: FirestoreTimestampValue;
  /**
   * Optional category expiry & authority policy overrides.
   */
  policy?: ProfessionalEligibilityPolicy;
}

/**
 * Evaluates whether a professional record satisfies all V2.1 Phase 1C.1 (Option A)
 * Public & AI Eligibility requirements:
 * 1. Record is valid, `recordClassification === 'STANDARD_REGISTRY'`, not a demo record
 *    (`DEMO_ARCHIVE`), not archived, not suspended, not rejected, and not restricted (`isRestricted`).
 * 2. `professionalCategory` is one of the 3 standardized categories:
 *    `VETERINARIAN`, `ANIMAL_HEALTH_PARAPROFESSIONAL`, `LIVESTOCK_EXTENSION_OFFICER`.
 * 3. `verificationStatus === 'VERIFIED'` with non-empty `verifiedByAdminUid`.
 * 4. `registrationStatus === 'ACTIVE'`.
 * 5. `verificationEvidenceStatus === 'ACCEPTED'` (enforced by default).
 * 6. `verificationAuthority` exists, is `ACTIVE`, has `authorityStatus === 'ACTIVE'` on the record,
 *    and is compatible with `professionalCategory`, with non-empty `authorityRegistrationNumber`.
 * 7. `verificationExpiryDate` is valid and strictly in the future (`expiryTimeMs > evaluatedAtMs`),
 *    unless the approved category policy explicitly permits a missing expiry date.
 * 8. Option A Platform Subscription Gate (enforced by default on all public & AI paths):
 *    - `platformSubscriptionStatus === 'ACTIVE'`
 *    - `platformSubscriptionExpiresAt` is valid and strictly later than `evaluatedAtMs`
 *      (`subscriptionExpiryTimeMs > evaluatedAtMs`).
 *    (An explicit, narrowly scoped internal exception `ignoreSubscriptionForInternalRegistrationActivation`
 *    is permitted ONLY when an administrator activates `registrationStatus = 'ACTIVE'` in the
 *    Admin Registry before the professional pays their subscription; it NEVER makes an unpaid
 *    professional publicly eligible).
 */
export function evaluateProfessionalPublicEligibility(
  record: Partial<ProfessionalRegistryRecord> | null | undefined,
  options?: EvaluateEligibilityOptions
): ProfessionalEligibilityResult {
  const evaluatedAtMs =
    options?.referenceTime !== undefined
      ? parseFirestoreTimestampToMs(options.referenceTime) ?? Date.now()
      : Date.now();

  const reasons: ProfessionalIneligibilityReason[] = [];

  if (!record || typeof record !== 'object') {
    return {
      eligible: false,
      reasons: ['INVALID_RECORD'],
      evaluatedAtMs,
      expiryTimeMs: null,
      subscriptionExpiryTimeMs: null
    };
  }

  // 1. Check canonical recordClassification and all supported legacy demo aliases.
  //    - Any indication that a record is a demo denies public eligibility.
  //    - Missing or ambiguous classification (anything other than 'STANDARD_REGISTRY')
  //      never grants public eligibility.
  const recAny = record as Record<string, unknown>;
  const hasAmbiguousLegacyOrigin =
    (recAny.recordOrigin !== undefined &&
      recAny.recordOrigin !== null &&
      recAny.recordOrigin !== '' &&
      recAny.recordOrigin !== 'STANDARD_REGISTRY') ||
    (recAny.recordSource !== undefined &&
      recAny.recordSource !== null &&
      recAny.recordSource !== '' &&
      recAny.recordSource !== 'STANDARD_REGISTRY') ||
    (recAny.source !== undefined &&
      recAny.source !== null &&
      recAny.source !== '' &&
      recAny.source !== 'STANDARD_REGISTRY');

  if (
    record.isDemoRecord === true ||
    recAny.isDemo === true ||
    record.recordClassification !== 'STANDARD_REGISTRY' ||
    hasAmbiguousLegacyOrigin ||
    isDemoProfessionalRecord(record)
  ) {
    reasons.push('DEMO_OR_ARCHIVED_RECORD');
  }

  // Check all restriction, suspension, rejection, and archive flags
  if (
    record.isRestricted === true ||
    recAny.isSuspended === true ||
    recAny.isRejected === true ||
    (typeof recAny.suspensionReason === 'string' && recAny.suspensionReason.trim().length > 0) ||
    (typeof recAny.rejectionReason === 'string' && recAny.rejectionReason.trim().length > 0)
  ) {
    reasons.push('RECORD_RESTRICTED');
  }

  if (recAny.isArchived === true && !reasons.includes('DEMO_OR_ARCHIVED_RECORD')) {
    reasons.push('DEMO_OR_ARCHIVED_RECORD');
  }

  // 2. Validate standardized category
  const category = record.professionalCategory;
  if (!isStandardProfessionalCategory(category)) {
    reasons.push('INVALID_CATEGORY');
  }

  // 3. Check verificationStatus === 'VERIFIED' and verifiedByAdminUid attribution
  if (
    record.verificationStatus !== 'VERIFIED' ||
    (recAny.registryVerificationStatus !== undefined &&
      recAny.registryVerificationStatus !== null &&
      recAny.registryVerificationStatus !== 'VERIFIED') ||
    typeof record.verifiedByAdminUid !== 'string' ||
    record.verifiedByAdminUid.trim().length === 0
  ) {
    reasons.push('VERIFICATION_NOT_VERIFIED');
  }

  // 4. Check registrationStatus === 'ACTIVE'
  if (record.registrationStatus === 'ARCHIVED' && !reasons.includes('DEMO_OR_ARCHIVED_RECORD')) {
    reasons.push('DEMO_OR_ARCHIVED_RECORD');
  }
  if (
    record.registrationStatus !== 'ACTIVE' ||
    (recAny.registryRegistrationStatus !== undefined &&
      recAny.registryRegistrationStatus !== null &&
      recAny.registryRegistrationStatus !== 'ACTIVE')
  ) {
    reasons.push('REGISTRATION_NOT_ACTIVE');
  }

  // 5. Check verification authority & category compatibility & mandatory active authorityStatus
  const authorities =
    options?.policy?.authorities ?? DEFAULT_VERIFICATION_AUTHORITY_CONFIGS;
  const authorityId =
    typeof record.verificationAuthority === 'string'
      ? record.verificationAuthority.trim()
      : '';

  const hasMandatoryActiveAuthorityStatus =
    typeof recAny.authorityStatus === 'string' && recAny.authorityStatus === 'ACTIVE';

  if (!authorityId) {
    reasons.push('MISSING_VERIFICATION_AUTHORITY');
  } else if (isStandardProfessionalCategory(category)) {
    const matchedAuthority = getVerificationAuthorityById(authorityId, authorities);

    if (
      !matchedAuthority ||
      matchedAuthority.status !== 'ACTIVE' ||
      !hasMandatoryActiveAuthorityStatus ||
      !matchedAuthority.applicableCategories.includes(category)
    ) {
      reasons.push('INCOMPATIBLE_OR_INACTIVE_AUTHORITY');
    } else if (
      matchedAuthority.requiresRegistrationNumber &&
      (!record.authorityRegistrationNumber ||
        typeof record.authorityRegistrationNumber !== 'string' ||
        !record.authorityRegistrationNumber.trim())
    ) {
      reasons.push('MISSING_AUTHORITY_REGISTRATION_NUMBER');
    }
  }

  // Also check category-level registration number requirement if not already flagged
  if (
    isStandardProfessionalCategory(category) &&
    PROFESSIONAL_CATEGORY_DEFINITIONS[category].requiresAuthorityRegistrationNumber &&
    (!record.authorityRegistrationNumber ||
      typeof record.authorityRegistrationNumber !== 'string' ||
      !record.authorityRegistrationNumber.trim()) &&
    !reasons.includes('MISSING_AUTHORITY_REGISTRATION_NUMBER')
  ) {
    reasons.push('MISSING_AUTHORITY_REGISTRATION_NUMBER');
  }

  // 6. Check canonical expiry date (verificationExpiryDate) against deterministic referenceTime
  //    - verificationExpiryDate is the single canonical expiry source.
  //    - Missing verificationExpiryDate is NEVER satisfied by verificationExpiryTimeMs;
  //      it is only permitted when explicit documented category policy allows it.
  //    - If both verificationExpiryDate and verificationExpiryTimeMs are present and conflict,
  //      the record is rejected as fail-closed.
  let expiryTimeMs: number | null = null;
  const rawExpiry = record.verificationExpiryDate;
  const rawExpiryTimeMs = recAny.verificationExpiryTimeMs;
  const hasSecondaryExpiryField =
    rawExpiryTimeMs !== undefined && rawExpiryTimeMs !== null;
  const allowMissingExpiry = !isVerificationExpiryRequiredByPolicy({
    category,
    authorityId,
    policy: options?.policy
  });

  if (rawExpiry === null || rawExpiry === undefined) {
    if (hasSecondaryExpiryField) {
      reasons.push('INVALID_VERIFICATION_EXPIRY_DATE');
    }
    if (!allowMissingExpiry) {
      reasons.push('MISSING_VERIFICATION_EXPIRY_DATE');
    }
  } else if (typeof rawExpiry === 'string' && rawExpiry.trim() === '') {
    reasons.push('INVALID_VERIFICATION_EXPIRY_DATE');
    if (!allowMissingExpiry) {
      reasons.push('MISSING_VERIFICATION_EXPIRY_DATE');
    }
  } else {
    expiryTimeMs = parseFirestoreTimestampToMs(rawExpiry);
    if (expiryTimeMs === null) {
      reasons.push('INVALID_VERIFICATION_EXPIRY_DATE');
    } else {
      if (expiryTimeMs <= evaluatedAtMs) {
        reasons.push('VERIFICATION_EXPIRED');
      }
      if (hasSecondaryExpiryField) {
        if (
          typeof rawExpiryTimeMs !== 'number' ||
          !Number.isFinite(rawExpiryTimeMs) ||
          rawExpiryTimeMs !== expiryTimeMs
        ) {
          reasons.push('INVALID_VERIFICATION_EXPIRY_DATE');
        }
        if (
          typeof rawExpiryTimeMs === 'number' &&
          rawExpiryTimeMs <= evaluatedAtMs &&
          !reasons.includes('VERIFICATION_EXPIRED')
        ) {
          reasons.push('VERIFICATION_EXPIRED');
        }
      }
    }
  }

  // 7. Mandatory evidence acceptance requirement (enforced by default in Phase 1C.1)
  const requireAcceptedEvidence = options?.policy?.requireAcceptedEvidence !== false;
  if (requireAcceptedEvidence && record.verificationEvidenceStatus !== 'ACCEPTED') {
    reasons.push('EVIDENCE_NOT_ACCEPTED');
  }

  // 8. Option A Platform Subscription requirement (enforced by default on all public/AI paths)
  let subscriptionExpiryTimeMs: number | null = null;
  const ignoreSubscription =
    options?.policy?.ignoreSubscriptionForInternalRegistrationActivation === true;

  if (!ignoreSubscription) {
    const subStatus = record.platformSubscriptionStatus;
    const rawSubExpiry = record.platformSubscriptionExpiresAt;
    const rawSubExpiryMs = recAny.platformSubscriptionExpiryTimeMs;
    const hasSecondarySubExpiryField =
      rawSubExpiryMs !== undefined && rawSubExpiryMs !== null;

    if (subStatus === 'EXPIRED') {
      reasons.push('SUBSCRIPTION_NOT_ACTIVE');
      reasons.push('SUBSCRIPTION_EXPIRED');
    } else if (subStatus !== 'ACTIVE') {
      reasons.push('SUBSCRIPTION_NOT_ACTIVE');
    }

    if (rawSubExpiry === null || rawSubExpiry === undefined || rawSubExpiry === '') {
      if (!reasons.includes('SUBSCRIPTION_NOT_ACTIVE')) {
        reasons.push('SUBSCRIPTION_NOT_ACTIVE');
      }
    } else {
      subscriptionExpiryTimeMs = parseFirestoreTimestampToMs(rawSubExpiry);
      if (subscriptionExpiryTimeMs === null) {
        if (!reasons.includes('SUBSCRIPTION_NOT_ACTIVE')) {
          reasons.push('SUBSCRIPTION_NOT_ACTIVE');
        }
      } else {
        if (subscriptionExpiryTimeMs <= evaluatedAtMs) {
          if (!reasons.includes('SUBSCRIPTION_EXPIRED')) {
            reasons.push('SUBSCRIPTION_EXPIRED');
          }
        }
        if (hasSecondarySubExpiryField) {
          if (
            typeof rawSubExpiryMs !== 'number' ||
            !Number.isFinite(rawSubExpiryMs) ||
            rawSubExpiryMs !== subscriptionExpiryTimeMs
          ) {
            if (!reasons.includes('SUBSCRIPTION_NOT_ACTIVE')) {
              reasons.push('SUBSCRIPTION_NOT_ACTIVE');
            }
          }
          if (
            typeof rawSubExpiryMs === 'number' &&
            rawSubExpiryMs <= evaluatedAtMs &&
            !reasons.includes('SUBSCRIPTION_EXPIRED')
          ) {
            reasons.push('SUBSCRIPTION_EXPIRED');
          }
        }
      }
    }
  }

  return {
    eligible: reasons.length === 0,
    reasons,
    evaluatedAtMs,
    expiryTimeMs,
    subscriptionExpiryTimeMs
  };
}

/**
 * Convenience boolean wrapper around `evaluateProfessionalPublicEligibility`.
 */
export function isProfessionalPubliclyEligible(
  record: Partial<ProfessionalRegistryRecord> | null | undefined,
  options?: EvaluateEligibilityOptions
): boolean {
  return evaluateProfessionalPublicEligibility(record, options).eligible;
}

// ============================================================================
// 7. APPEND-ONLY REGISTRY AUDIT CONTRACT & VALIDATION
// ============================================================================

const FORBIDDEN_AUDIT_KEY_PATTERNS = [
  /password/i,
  /token/i,
  /secret/i,
  /pepper/i,
  /bearer/i,
  /codehash/i,
  /rawcode/i,
  /linkcode/i,
  /linkingcode/i,
  /plaintextcode/i,
  /privatekey/i,
  /credential/i,
  /evidencefile/i,
  /evidencesummary/i,
  /evidenceentries/i,
  /internaladminnotes/i,
  /privateevidence/i,
  /documenturl/i,
  /rawfile/i,
  /filebuffer/i,
  /nationalid/i,
  /nida/i,
  /bankaccount/i,
  /cardnumber/i
];

export function isValidRegistryAuditEventType(
  value: unknown
): value is ProfessionalRegistryAuditEventType {
  return (
    typeof value === 'string' &&
    (REGISTRY_AUDIT_EVENT_TYPES as readonly string[]).includes(value)
  );
}

export function isForbiddenAuditFieldKey(fieldKey: string): boolean {
  if (!fieldKey || typeof fieldKey !== 'string') return true;
  return FORBIDDEN_AUDIT_KEY_PATTERNS.some((pattern) => pattern.test(fieldKey));
}

/**
 * Sanitizes a map of previous/new audit values so that forbidden sensitive keys
 * (such as private evidence files, passwords, access tokens, raw codes, or national IDs)
 * and unsafe nested objects are stripped.
 */
export function sanitizeAuditValueMap(
  input?: Record<string, unknown> | null
): Record<string, SafeAuditValue> | undefined {
  if (!input || typeof input !== 'object') return undefined;

  const sanitized: Record<string, SafeAuditValue> = {};
  for (const [key, val] of Object.entries(input)) {
    if (isForbiddenAuditFieldKey(key)) {
      continue;
    }
    if (val === null) {
      sanitized[key] = null;
    } else if (typeof val === 'string') {
      sanitized[key] = val;
    } else if (typeof val === 'number') {
      sanitized[key] = val;
    } else if (typeof val === 'boolean') {
      sanitized[key] = val;
    } else if (Array.isArray(val)) {
      const safeArr = val.filter(
        (item): item is string | number | boolean | null =>
          item === null ||
          typeof item === 'string' ||
          typeof item === 'number' ||
          typeof item === 'boolean'
      );
      sanitized[key] = safeArr;
    }
  }

  return Object.keys(sanitized).length > 0 ? sanitized : undefined;
}

export interface AuditValidationResult {
  valid: boolean;
  errors: string[];
}

const VALID_AUDIT_ACTOR_UID_REGEX = /^[a-zA-Z0-9_-]{3,128}$/;

/**
 * Validates that a `ProfessionalRegistryAuditEvent` conforms to the V2.1 append-only
 * audit data contract and does not contain forbidden private/sensitive fields.
 *
 * Event-specific actor validation (Phase 1D Step 2):
 * - All Phase 1C.1 admin events, `ACCOUNT_LINK_CODE_ISSUED`, and `ACCOUNT_UNLINKED_BY_ADMIN`
 *   strictly require a valid `actorAdminUid` (and if `actorType` is set, it must be `'ADMIN'`).
 * - `ACCOUNT_LINK_CODE_REVOKED` allows `'ADMIN'` (with valid `actorAdminUid`) OR `'SYSTEM'`
 *   (with an explicitly approved system actor UID).
 * - `ACCOUNT_LINKED` and `ACCOUNT_UNLINKED_BY_USER` strictly require `actorType === 'USER'`
 *   and a valid `actorUid` (with `actorAdminUid === null`).
 * - `ACCOUNT_LINK_FAILED_ATTEMPT` requires either `actorType === 'USER'` (valid `actorUid`)
 *   or `actorType === 'SYSTEM'` (approved system actor UID).
 */
export function validateRegistryAuditEvent(
  event: Partial<ProfessionalRegistryAuditEvent> | null | undefined
): AuditValidationResult {
  const errors: string[] = [];

  if (!event || typeof event !== 'object') {
    return { valid: false, errors: ['Audit event must be a non-null object.'] };
  }

  if (typeof event.eventId !== 'string' || !event.eventId.trim()) {
    errors.push('eventId is required.');
  }

  if (typeof event.professionalId !== 'string' || !event.professionalId.trim()) {
    errors.push('professionalId is required.');
  }

  const hasValidEventType = isValidRegistryAuditEventType(event.eventType);
  if (!hasValidEventType) {
    errors.push(`Invalid audit eventType: ${String(event.eventType)}`);
  }

  const eventType = hasValidEventType ? event.eventType! : null;
  const rawActorType = event.actorType;
  const effectiveActorType = rawActorType ?? 'ADMIN';
  const hasValidAdminUid =
    typeof event.actorAdminUid === 'string' &&
    VALID_AUDIT_ACTOR_UID_REGEX.test(event.actorAdminUid.trim());
  const hasValidActorUid =
    typeof event.actorUid === 'string' &&
    VALID_AUDIT_ACTOR_UID_REGEX.test(event.actorUid.trim());

  if (
    rawActorType !== undefined &&
    rawActorType !== 'ADMIN' &&
    rawActorType !== 'USER' &&
    rawActorType !== 'SYSTEM'
  ) {
    errors.push(`Invalid actorType: ${String(rawActorType)}`);
  } else if (eventType) {
    if (ADMIN_ONLY_REGISTRY_AUDIT_EVENT_TYPES.has(eventType)) {
      if (effectiveActorType !== 'ADMIN') {
        errors.push(`Audit event ${eventType} strictly requires actorType ADMIN.`);
      }
      if (!hasValidAdminUid) {
        errors.push(`actorAdminUid is required for admin audit event ${eventType}.`);
      }
      if (
        event.actorUid !== undefined &&
        event.actorUid !== null &&
        event.actorUid !== event.actorAdminUid
      ) {
        errors.push(`actorUid must match actorAdminUid for admin audit event ${eventType}.`);
      }
    } else if (eventType === 'ACCOUNT_LINK_CODE_REVOKED') {
      if (effectiveActorType === 'ADMIN') {
        if (!hasValidAdminUid) {
          errors.push('actorAdminUid is required for ADMIN ACCOUNT_LINK_CODE_REVOKED event.');
        }
      } else if (effectiveActorType === 'SYSTEM') {
        if (
          typeof event.actorUid !== 'string' ||
          !APPROVED_SYSTEM_AUDIT_ACTOR_UIDS.has(event.actorUid.trim())
        ) {
          errors.push('SYSTEM audit event requires an explicitly approved system actorUid.');
        }
        if (event.actorAdminUid !== null && event.actorAdminUid !== undefined) {
          errors.push('SYSTEM audit event must not set actorAdminUid.');
        }
      } else {
        errors.push('ACCOUNT_LINK_CODE_REVOKED requires actorType ADMIN or SYSTEM.');
      }
    } else if (
      eventType === 'ACCOUNT_LINKED' ||
      eventType === 'ACCOUNT_UNLINKED_BY_USER'
    ) {
      if (rawActorType !== 'USER') {
        errors.push(`${eventType} strictly requires actorType USER.`);
      }
      if (!hasValidActorUid) {
        errors.push(`${eventType} strictly requires a valid actorUid.`);
      }
      if (event.actorAdminUid !== null && event.actorAdminUid !== undefined) {
        errors.push(`${eventType} must have actorAdminUid = null.`);
      }
    } else if (eventType === 'ACCOUNT_LINK_FAILED_ATTEMPT') {
      if (rawActorType === 'USER') {
        if (!hasValidActorUid) {
          errors.push('USER ACCOUNT_LINK_FAILED_ATTEMPT requires a valid actorUid.');
        }
        if (event.actorAdminUid !== null && event.actorAdminUid !== undefined) {
          errors.push('USER ACCOUNT_LINK_FAILED_ATTEMPT must have actorAdminUid = null.');
        }
      } else if (rawActorType === 'SYSTEM') {
        if (
          typeof event.actorUid !== 'string' ||
          !APPROVED_SYSTEM_AUDIT_ACTOR_UIDS.has(event.actorUid.trim())
        ) {
          errors.push('SYSTEM ACCOUNT_LINK_FAILED_ATTEMPT requires an approved system actorUid.');
        }
        if (event.actorAdminUid !== null && event.actorAdminUid !== undefined) {
          errors.push('SYSTEM ACCOUNT_LINK_FAILED_ATTEMPT must have actorAdminUid = null.');
        }
      } else {
        errors.push('ACCOUNT_LINK_FAILED_ATTEMPT requires actorType USER or SYSTEM.');
      }
    }
  } else {
    // Unknown event type fallback: preserve strict actorAdminUid check
    if (!hasValidAdminUid) {
      errors.push('actorAdminUid is required.');
    }
  }

  // Reject any forbidden secret keys placed anywhere at top level of the audit object
  const rawEventKeys = Object.keys(event as Record<string, unknown>);
  for (const key of rawEventKeys) {
    if (
      key === 'rawCode' ||
      key === 'rawSecret' ||
      key === 'normalizedSecret' ||
      key === 'canonicalSecret' ||
      key === 'secret' ||
      key === 'codeHash' ||
      key === 'tokenHash' ||
      key === 'linkingCode' ||
      key === 'plaintextCode' ||
      key === 'pepper' ||
      key === 'bearerToken' ||
      key === 'idToken'
    ) {
      errors.push(`Forbidden secret field "${key}" is never permitted on audit events.`);
    }
  }

  if (
    event.tokenId !== undefined &&
    event.tokenId !== null &&
    (typeof event.tokenId !== 'string' || !VALID_AUDIT_ACTOR_UID_REGEX.test(event.tokenId.trim()))
  ) {
    errors.push('tokenId must be a valid non-secret identifier when provided.');
  }

  if (parseFirestoreTimestampToMs(event.timestamp) === null) {
    errors.push('Valid timestamp is required.');
  }

  if (typeof event.reason !== 'string' || !event.reason.trim()) {
    errors.push('Non-empty reason or summary is required.');
  }

  if (!Array.isArray(event.changedFields)) {
    errors.push('changedFields must be an array of field names.');
  } else {
    for (const field of event.changedFields) {
      if (typeof field !== 'string' || !field.trim()) {
        errors.push('changedFields must contain non-empty string field names.');
      } else if (isForbiddenAuditFieldKey(field)) {
        errors.push(`Forbidden sensitive field in changedFields: ${field}`);
      }
    }
  }

  const checkValueMap = (
    map: Record<string, unknown> | undefined,
    mapName: string
  ) => {
    if (!map) return;
    for (const key of Object.keys(map)) {
      if (isForbiddenAuditFieldKey(key)) {
        errors.push(`Forbidden sensitive field key "${key}" in ${mapName}.`);
      }
    }
  };

  checkValueMap(event.previousValues as Record<string, unknown> | undefined, 'previousValues');
  checkValueMap(event.newValues as Record<string, unknown> | undefined, 'newValues');

  return {
    valid: errors.length === 0,
    errors
  };
}
