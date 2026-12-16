/**
 * Ufugaji Update — Daktari Mtaani Kwako V2.1
 * Phase 1C.1 — Step 3.4: Server-Authoritative Public Directory Projection Service
 *
 * Enforces strict public/private data separation:
 * 1. Builds allowlisted `/publicDirectoryProfessionals/{professionalId}` projection
 *    documents ONLY when every Option A eligibility condition holds:
 *    - verificationStatus === 'VERIFIED' with non-empty verifiedByAdminUid
 *    - registrationStatus === 'ACTIVE'
 *    - verificationEvidenceStatus === 'ACCEPTED' AND verified private accepted evidence exists
 *    - Authority configuration exists, status === 'ACTIVE', and compatible with category
 *    - Verification is not expired
 *    - platformSubscriptionStatus === 'ACTIVE' and not expired
 *    - Not DEMO_ARCHIVE, suspended, rejected, archived, or restricted
 * 2. Strips ALL private, internal, administrative, subscription, credential, UID,
 *    and unique-key fields using a strict field allowlist + forbidden-field guard.
 * 3. Produces `SafePublicDirectoryProfessional` API responses exclusively from the
 *    validated public projection so unexpected fields on internal records can never leak.
 */

import {
  evaluateProfessionalPublicEligibility,
  getProfessionalCategoryLabelEn,
  getProfessionalCategoryLabelSw,
  isStandardProfessionalCategory
} from './daktariRegistryFoundation';
import {
  DAKTARI_PUBLIC_DIRECTORY_COLLECTION,
  DAKTARI_PUBLIC_DIRECTORY_COLLECTION_PATH,
  buildPublicDirectoryProfessionalDocumentPath
} from './daktariRegistryPersistenceFoundation';
import type {
  FirestoreTimestampValue,
  ProfessionalEligibilityPolicy,
  ProfessionalRegistryRecord,
  PublicDirectoryProfessionalDocument,
  RegistryPublicProjectionSyncInput,
  SafePublicDirectoryProfessional
} from '../types/daktari';

export {
  DAKTARI_PUBLIC_DIRECTORY_COLLECTION,
  DAKTARI_PUBLIC_DIRECTORY_COLLECTION_PATH,
  buildPublicDirectoryProfessionalDocumentPath
};

// ============================================================================
// 1. STRICT ALLOWLIST & FORBIDDEN FIELD INVENTORIES
// ============================================================================

export const PUBLIC_DIRECTORY_ALLOWED_FIELDS: readonly (keyof PublicDirectoryProfessionalDocument)[] =
  Object.freeze([
    'professionalId',
    'category',
    'publicDisplayName',
    'professionalTitle',
    'serviceArea',
    'livestockSpecialties',
    'services',
    'publicBio',
    'profileImage',
    'availability',
    'emergencyAvailable',
    'publicContactSharingApproved',
    'publicPhone',
    'publicWhatsapp',
    'directoryVisibility',
    'verifiedBadgeEligible',
    'publishedByServer',
    'projectionVersion',
    'updatedAt'
  ] as const);

export const PUBLIC_DIRECTORY_ALLOWED_FIELD_SET = new Set<string>(
  PUBLIC_DIRECTORY_ALLOWED_FIELDS
);

/**
 * Private, credential, governance, subscription, audit, UID, and unique-key fields
 * that MUST NEVER appear in `/publicDirectoryProfessionals` or public directory API responses.
 */
export const FORBIDDEN_PUBLIC_PROJECTION_FIELDS: readonly string[] = Object.freeze([
  // Authority & registration identifiers
  'authorityRegistrationNumber',
  'professionalRegistrationNumber',
  'registrationNumber',
  'normalizedRegistrationNumber',
  'verificationAuthority',
  'authorityStatus',
  // Credentials & raw evidence
  'credentials',
  'privateCredentials',
  'evidenceEntries',
  'currentEvidenceId',
  'evidenceId',
  'evidenceSummary',
  'evidenceStatus',
  'verificationEvidenceStatus',
  'documentReferenceCode',
  'documentUrls',
  'documentNotes',
  'issuingInstitutionOrOffice',
  'storageMode',
  // Auth UID & Admin attribution
  'userId',
  'authUid',
  'firebaseUid',
  'verifiedByAdminUid',
  'submittedByAdminUid',
  'reviewedByAdminUid',
  'actorAdminUid',
  'createdByAdminUid',
  'updatedByAdminUid',
  // Internal verification, notes & governance flags
  'verifiedAt',
  'verificationExpiryDate',
  'verificationExpiryTimeMs',
  'verificationSubmittedAt',
  'adminVerificationNotes',
  'internalAdminNotes',
  'reviewReason',
  'suspensionReason',
  'rejectionReason',
  'invalidationReason',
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
  // Private unapproved contacts / email
  'email',
  'privateEmail',
  'privatePhone',
  // Subscription & payment metadata
  'platformSubscriptionStatus',
  'platformSubscriptionExpiresAt',
  'platformSubscriptionExpiryTimeMs',
  'platformSubscriptionPlanCode',
  'subscriptionStatus',
  'subscriptionStart',
  'subscriptionEnd',
  'registrationFee',
  'registrationPaymentStatus',
  'freeTrialStart',
  'freeTrialEnd',
  'nextPaymentDue',
  // Audit details
  'auditEvents',
  'auditEventId',
  'previousValues',
  'newValues',
  'changedFields',
  // Unique registration key hashes
  'keyHash',
  'keyId',
  'uniqueKeyId',
  'uniqueRegistryKey',
  'canonicalCompositeKey',
  // Phase 1D Account-linking & one-time token fields (strictly private / server-only)
  'accountLinkStatus',
  'accountLinkedAt',
  'accountUnlinkedAt',
  'accountLinkMethod',
  'accountLinkedByActorUid',
  'activeLinkTokenId',
  'activeLinkTokenHash',
  'codeHash',
  'tokenHash',
  'tokenId',
  'rawCode',
  'rawSecret',
  'linkingCode',
  'normalizedCode',
  'normalizedSecret',
  'canonicalSecret',
  'secret'
]);

const FORBIDDEN_PUBLIC_PROJECTION_FIELD_SET = new Set<string>(
  FORBIDDEN_PUBLIC_PROJECTION_FIELDS
);

const ALLOWED_SERVICE_AREA_KEYS = new Set<string>([
  'region',
  'district',
  'wardOrArea',
  'locationDescription'
]);

const VALID_DOC_ID_REGEX = /^[a-zA-Z0-9_-]{3,128}$/;

function sanitizeSafePublicImageUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  if (/^https?:\/\//i.test(trimmed)) {
    return trimmed.slice(0, 1024);
  }
  return '';
}

function sanitizeSafeStringList(values: unknown, maxItems = 30, maxItemLen = 120): string[] {
  if (!Array.isArray(values)) return [];
  const result: string[] = [];
  const seen = new Set<string>();
  for (const item of values) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim().slice(0, maxItemLen);
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    result.push(trimmed);
    if (result.length >= maxItems) break;
  }
  return result;
}

/**
 * Inspects any candidate object recursively for forbidden private/internal fields.
 * Returns a list of violating field paths (empty array means clean).
 */
export function findForbiddenPublicProjectionFields(
  candidate: unknown,
  prefix = ''
): string[] {
  if (!candidate || typeof candidate !== 'object') {
    return [];
  }
  const violations: string[] = [];
  if (Array.isArray(candidate)) {
    candidate.forEach((item, idx) => {
      violations.push(...findForbiddenPublicProjectionFields(item, `${prefix}[${idx}]`));
    });
    return violations;
  }

  for (const [key, value] of Object.entries(candidate as Record<string, unknown>)) {
    const fullPath = prefix ? `${prefix}.${key}` : key;
    if (FORBIDDEN_PUBLIC_PROJECTION_FIELD_SET.has(key)) {
      violations.push(fullPath);
    }
    if (value && typeof value === 'object') {
      violations.push(...findForbiddenPublicProjectionFields(value, fullPath));
    }
  }
  return violations;
}

/**
 * Validates that a candidate object strictly conforms to `PublicDirectoryProfessionalDocument`
 * (exact allowlisted keys only, valid types, valid visibility state, and zero forbidden fields).
 */
export function validatePublicDirectoryProjectionDocument(
  candidate: unknown
): { valid: boolean; errors: string[] } {
  const errors: string[] = [];

  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return { valid: false, errors: ['Projection must be a non-null plain object.'] };
  }

  const doc = candidate as Record<string, unknown>;
  const keys = Object.keys(doc);

  for (const requiredKey of PUBLIC_DIRECTORY_ALLOWED_FIELDS) {
    if (!(requiredKey in doc)) {
      errors.push(`Missing required public projection field: ${requiredKey}`);
    }
  }

  for (const key of keys) {
    if (!PUBLIC_DIRECTORY_ALLOWED_FIELD_SET.has(key)) {
      errors.push(`Disallowed field in public projection: ${key}`);
    }
  }

  const forbiddenFound = findForbiddenPublicProjectionFields(doc);
  for (const f of forbiddenFound) {
    errors.push(`Forbidden private/internal field in public projection: ${f}`);
  }

  if (typeof doc.professionalId !== 'string' || !VALID_DOC_ID_REGEX.test(doc.professionalId)) {
    errors.push('Invalid professionalId in public projection.');
  }
  if (!isStandardProfessionalCategory(doc.category)) {
    errors.push('Invalid category in public projection.');
  }
  if (typeof doc.publicDisplayName !== 'string' || !doc.publicDisplayName.trim()) {
    errors.push('Invalid publicDisplayName in public projection.');
  }
  if (typeof doc.professionalTitle !== 'string') {
    errors.push('Invalid professionalTitle in public projection.');
  }
  if (doc.directoryVisibility !== 'PUBLIC_ELIGIBLE') {
    errors.push('directoryVisibility must strictly equal PUBLIC_ELIGIBLE.');
  }
  if (doc.verifiedBadgeEligible !== true) {
    errors.push('verifiedBadgeEligible must strictly equal true.');
  }
  if (doc.publishedByServer !== true) {
    errors.push('publishedByServer must strictly equal true.');
  }
  if (doc.projectionVersion !== 1) {
    errors.push('projectionVersion must strictly equal 1.');
  }

  const serviceArea = doc.serviceArea;
  if (!serviceArea || typeof serviceArea !== 'object' || Array.isArray(serviceArea)) {
    errors.push('serviceArea must be an object.');
  } else {
    const saObj = serviceArea as Record<string, unknown>;
    for (const saKey of Object.keys(saObj)) {
      if (!ALLOWED_SERVICE_AREA_KEYS.has(saKey)) {
        errors.push(`Disallowed key in serviceArea: ${saKey}`);
      }
      if (typeof saObj[saKey] !== 'string') {
        errors.push(`serviceArea.${saKey} must be a string.`);
      }
    }
  }

  if (doc.publicContactSharingApproved === false) {
    if (doc.publicPhone !== null || doc.publicWhatsapp !== null) {
      errors.push(
        'publicPhone and publicWhatsapp must be null when publicContactSharingApproved is false.'
      );
    }
  } else if (doc.publicContactSharingApproved !== true) {
    errors.push('publicContactSharingApproved must be a boolean.');
  }

  if (!Array.isArray(doc.livestockSpecialties) || !Array.isArray(doc.services)) {
    errors.push('livestockSpecialties and services must be string arrays.');
  }

  return {
    valid: errors.length === 0,
    errors
  };
}

// ============================================================================
// 2. SERVER-AUTHORITATIVE PUBLIC PROJECTION BUILDER
// ============================================================================

export interface BuildPublicProjectionOptions {
  /**
   * Whether the server has verified an intact, matching, ACCEPTED credential evidence
   * document in `/professionalCredentials/{professionalId}`.
   * Fail-closed: defaults to `false` unless explicitly confirmed `true` (or skipped via
   * `policy.requireAcceptedEvidence === false`).
   */
  hasAcceptedCredentialEvidence: boolean;
  referenceTime?: FirestoreTimestampValue;
  policy?: ProfessionalEligibilityPolicy;
  nowIso?: string;
}

export type BuildPublicProjectionResult =
  | {
      eligible: true;
      action: 'UPSERT';
      projection: PublicDirectoryProfessionalDocument;
      reasons: [];
    }
  | {
      eligible: false;
      action: 'DELETE';
      projection: null;
      reasons: string[];
    };

/**
 * Evaluates full V2.1 Phase 1C.1 Option A eligibility on an authoritative internal
 * `ProfessionalRegistryRecord` and builds the strictly allowlisted
 * `PublicDirectoryProfessionalDocument` if and only if every requirement passes.
 *
 * If ANY condition fails, returns `{ eligible: false, action: 'DELETE', projection: null }`
 * so any previously published projection is removed.
 */
export function buildAuthoritativePublicDirectoryProjection(
  record: Partial<ProfessionalRegistryRecord> | null | undefined,
  options: BuildPublicProjectionOptions
): BuildPublicProjectionResult {
  const evalResult = evaluateProfessionalPublicEligibility(record, {
    referenceTime: options.referenceTime,
    policy: options.policy
  });

  const reasons: string[] = [...evalResult.reasons];
  const requireAcceptedEvidence = options.policy?.requireAcceptedEvidence !== false;

  if (requireAcceptedEvidence && options.hasAcceptedCredentialEvidence !== true) {
    if (!reasons.includes('EVIDENCE_NOT_ACCEPTED')) {
      reasons.push('EVIDENCE_NOT_ACCEPTED');
    }
  }

  if (!evalResult.eligible || reasons.length > 0 || !record || typeof record !== 'object') {
    return {
      eligible: false,
      action: 'DELETE',
      projection: null,
      reasons: reasons.length > 0 ? reasons : ['INVALID_RECORD']
    };
  }

  const professionalId =
    typeof record.professionalId === 'string' ? record.professionalId.trim() : '';
  const publicDisplayName =
    typeof record.fullName === 'string' ? record.fullName.trim().slice(0, 140) : '';

  if (
    !VALID_DOC_ID_REGEX.test(professionalId) ||
    !publicDisplayName ||
    !isStandardProfessionalCategory(record.professionalCategory)
  ) {
    return {
      eligible: false,
      action: 'DELETE',
      projection: null,
      reasons: ['INVALID_RECORD']
    };
  }

  // Contact sharing approval: private phone/WhatsApp are omitted unless approved for public sharing
  const publicContactSharingApproved = record.publicContactSharingApproved !== false;
  const rawPhone = typeof record.phone === 'string' ? record.phone.trim().slice(0, 40) : '';
  const rawWhatsapp =
    typeof record.whatsapp === 'string' && record.whatsapp.trim()
      ? record.whatsapp.trim().slice(0, 40)
      : rawPhone;

  const updatedAt =
    typeof options.nowIso === 'string' && options.nowIso.trim()
      ? options.nowIso.trim()
      : typeof record.updatedAt === 'string' && record.updatedAt.trim()
      ? record.updatedAt.trim()
      : new Date().toISOString();

  const projection: PublicDirectoryProfessionalDocument = {
    professionalId,
    category: record.professionalCategory,
    publicDisplayName,
    professionalTitle:
      typeof record.professionalTitle === 'string' && record.professionalTitle.trim()
        ? record.professionalTitle.trim().slice(0, 100)
        : getProfessionalCategoryLabelSw(record.professionalCategory),
    serviceArea: {
      region: typeof record.region === 'string' ? record.region.trim().slice(0, 80) : '',
      district: typeof record.district === 'string' ? record.district.trim().slice(0, 80) : '',
      wardOrArea:
        typeof record.wardOrArea === 'string' ? record.wardOrArea.trim().slice(0, 100) : '',
      locationDescription:
        typeof record.locationDescription === 'string'
          ? record.locationDescription.trim().slice(0, 240)
          : ''
    },
    livestockSpecialties: sanitizeSafeStringList(record.animalTypesServed),
    services: sanitizeSafeStringList(record.specialization),
    publicBio: typeof record.bio === 'string' ? record.bio.trim().slice(0, 1000) : '',
    profileImage: sanitizeSafePublicImageUrl(record.profileImage),
    availability:
      typeof record.availability === 'string' && record.availability.trim()
        ? record.availability.trim().slice(0, 50)
        : 'available_today',
    emergencyAvailable: Boolean(record.emergencyAvailable),
    publicContactSharingApproved,
    publicPhone: publicContactSharingApproved && rawPhone ? rawPhone : null,
    publicWhatsapp: publicContactSharingApproved && rawWhatsapp ? rawWhatsapp : null,
    directoryVisibility: 'PUBLIC_ELIGIBLE',
    verifiedBadgeEligible: true,
    publishedByServer: true,
    projectionVersion: 1,
    updatedAt
  };

  const validation = validatePublicDirectoryProjectionDocument(projection);
  if (!validation.valid) {
    return {
      eligible: false,
      action: 'DELETE',
      projection: null,
      reasons: ['PROJECTION_VALIDATION_FAILED']
    };
  }

  return {
    eligible: true,
    action: 'UPSERT',
    projection,
    reasons: []
  };
}

export function buildProjectionSyncInput(
  buildResult: BuildPublicProjectionResult
): RegistryPublicProjectionSyncInput {
  if (buildResult.eligible) {
    return {
      action: 'UPSERT',
      projection: buildResult.projection
    };
  }
  return {
    action: 'DELETE',
    reasons: buildResult.reasons
  };
}

// ============================================================================
// 3. SAFE PUBLIC DIRECTORY API RESPONSE SERIALIZER
// ============================================================================

/**
 * Serializes a validated `PublicDirectoryProfessionalDocument` into a strictly safe
 * public API payload for `/api/daktari/professionals` and directory UI components.
 *
 * Guarantees:
 * - Constructs every property exclusively from the allowlisted public projection.
 * - `uid` is ALWAYS set to `projection.professionalId` (NEVER Firebase Auth UID).
 * - Never emits `userId`, `authorityRegistrationNumber`, `verifiedByAdminUid`,
 *   evidence metadata, internal notes, subscription metadata, or unique key hashes.
 */
export function projectToPublicDirectoryApiResponse(
  projection: PublicDirectoryProfessionalDocument
): SafePublicDirectoryProfessional {
  const validation = validatePublicDirectoryProjectionDocument(projection);
  if (!validation.valid) {
    throw new Error(
      `Cannot serialize invalid public directory projection: ${validation.errors.join('; ')}`
    );
  }

  const publicPhone = projection.publicContactSharingApproved ? projection.publicPhone : null;
  const publicWhatsapp = projection.publicContactSharingApproved
    ? projection.publicWhatsapp
    : null;

  return {
    uid: projection.professionalId,
    professionalId: projection.professionalId,
    category: projection.category,
    professionalCategory: projection.category,
    professionalType: getProfessionalCategoryLabelEn(projection.category),
    publicDisplayName: projection.publicDisplayName,
    fullName: projection.publicDisplayName,
    professionalTitle: projection.professionalTitle,
    serviceArea: {
      region: projection.serviceArea.region,
      district: projection.serviceArea.district,
      wardOrArea: projection.serviceArea.wardOrArea,
      locationDescription: projection.serviceArea.locationDescription
    },
    region: projection.serviceArea.region,
    district: projection.serviceArea.district,
    wardOrArea: projection.serviceArea.wardOrArea,
    locationDescription: projection.serviceArea.locationDescription,
    livestockSpecialties: [...projection.livestockSpecialties],
    animalTypesServed: [...projection.livestockSpecialties],
    services: [...projection.services],
    specialization: [...projection.services],
    publicBio: projection.publicBio,
    bio: projection.publicBio,
    profileImage: projection.profileImage,
    availability: projection.availability,
    emergencyAvailable: projection.emergencyAvailable,
    publicContactSharingApproved: projection.publicContactSharingApproved,
    publicPhone,
    publicWhatsapp,
    phone: publicPhone ?? '',
    whatsapp: publicWhatsapp ?? '',
    directoryVisibility: 'PUBLIC_ELIGIBLE',
    verifiedBadgeEligible: true,
    verificationStatus: 'verified',
    registryVerificationStatus: 'VERIFIED',
    registrationStatus: 'active',
    registryRegistrationStatus: 'ACTIVE',
    updatedAt: projection.updatedAt
  };
}
