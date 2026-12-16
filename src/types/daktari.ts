/**
 * Ufugaji Update — Daktari Mtaani Kwako Types
 *
 * Includes:
 * 1. V2.1 Phase 1A Professional Registry Data Foundation (standardized categories,
 *    independent professionalId & optional userId, verification & registration states,
 *    authority model, eligibility contract types, legacy classification, and append-only audit contract).
 * 2. Legacy / existing compatibility types preserved so current UI, services, and AI modules
 *    continue operating without breaking changes during Phase 1A.
 */

/**
 * V2.1 Standardized Professional Categories
 */
export type StandardProfessionalCategory =
  | 'VETERINARIAN'
  | 'ANIMAL_HEALTH_PARAPROFESSIONAL'
  | 'LIVESTOCK_EXTENSION_OFFICER';

/**
 * Legacy category values preserved for backward compatibility.
 * NOTE: Legacy category values must NEVER be treated as proof of verification.
 */
export type LegacyProfessionalType =
  | 'Veterinarian' // Daktari wa Mifugo (BVM / DVM)
  | 'Animal Health Professional' // Afisa Afya ya Mifugo (AH)
  | 'Livestock Extension Professional'; // Afisa Ugani wa Mifugo (LEA)

export type ProfessionalType =
  | StandardProfessionalCategory
  | LegacyProfessionalType
  | string;

/**
 * V2.1 Registry Verification States
 * Distinguishes official credential verification from registry lifecycle state.
 */
export type RegistryVerificationStatus =
  | 'UNVERIFIED'
  | 'PENDING'
  | 'VERIFIED'
  | 'NEEDS_CORRECTION'
  | 'REJECTED'
  | 'SUSPENDED'
  | 'EXPIRED';

/**
 * V2.1 Registry Registration States
 */
export type RegistryRegistrationStatus =
  | 'DRAFT'
  | 'ACTIVE'
  | 'INACTIVE'
  | 'ARCHIVED';

/**
 * V2.1 Verification Evidence States
 */
export type VerificationEvidenceStatus =
  | 'NOT_PROVIDED'
  | 'PENDING_REVIEW'
  | 'ACCEPTED'
  | 'REJECTED';

/**
 * V2.1 Canonical Platform Subscription States (Phase 1C.1 — Option A Public Visibility)
 *
 * Strictly distinct from `verificationStatus` and `registrationStatus`:
 * - Authority verification confirms professional credentials.
 * - Platform subscription (TSh 3,000 for 30 days across all 3 categories) is required
 *   alongside verification, active registration, and accepted evidence for public directory
 *   and AI recommendation visibility under Option A.
 * - Newly created and legacy unsubscribed records default to `'NONE'`.
 */
export type PlatformSubscriptionStatus =
  | 'NONE'
  | 'PENDING_PAYMENT'
  | 'ACTIVE'
  | 'EXPIRED'
  | 'SUSPENDED';

/**
 * Legacy registration & verification status unions preserved for backward compatibility
 */
export type RegistrationStatus =
  | 'not_registered'
  | 'registered'
  | 'submitted'
  | 'active'
  | 'suspended';

export type DoctorVerificationStatus =
  | 'unverified'
  | 'pending'
  | 'verified'
  | 'rejected'
  | 'needs_correction';

export type VerificationStatus = DoctorVerificationStatus;

export type SubscriptionStatus =
  | 'unpaid'
  | 'free_trial'
  | 'pending'
  | 'paid'
  | 'expired';

export type RegistrationPaymentStatus =
  | 'unpaid'
  | 'pending'
  | 'paid';

/**
 * Consistent timestamp representation compatible with Firebase/Firestore conventions
 * (ISO-8601 strings, epoch milliseconds, Date objects, or Firestore Timestamp-like objects).
 */
export interface FirestoreTimestampLike {
  seconds: number;
  nanoseconds?: number;
  toDate?: () => Date;
  toMillis?: () => number;
}

export type FirestoreTimestampValue =
  | string
  | number
  | Date
  | FirestoreTimestampLike;

/**
 * V2.1 Category Metadata Definition
 */
export interface ProfessionalCategoryDefinition {
  code: StandardProfessionalCategory;
  labelEn: string;
  labelSw: string;
  shortLabelSw: string;
  descriptionSw: string;
  requiresAuthorityRegistrationNumber: boolean;
  defaultRequiresExpiryDate: boolean;
  legacyAliases: string[];
}

/**
 * V2.1 Verification Authority Model
 * Does NOT hardcode an assumption that a single authority (e.g. VCT) verifies every category.
 */
export type VerificationAuthorityType =
  | 'STATUTORY_COUNCIL'
  | 'MINISTRY_DEPARTMENT'
  | 'LOCAL_GOVERNMENT_AUTHORITY'
  | 'ACCREDITED_INSTITUTION'
  | 'OTHER_AUTHORIZED_BODY';

export type AuthorityConfigurationStatus = 'ACTIVE' | 'INACTIVE' | 'UNCONFIGURED';

export interface VerificationAuthorityConfig {
  authorityId: string;
  displayName: string;
  displayNameSw: string;
  authorityType: VerificationAuthorityType;
  applicableCategories: StandardProfessionalCategory[];
  requiresRegistrationNumber: boolean;
  requiresExpiryDate: boolean;
  officialReferenceUrl?: string | null;
  status: AuthorityConfigurationStatus;
  seededBySystem?: boolean;
  createdAt?: FirestoreTimestampValue;
  updatedAt?: FirestoreTimestampValue;
}

/**
 * Legacy / Demo Record Classification
 */
export type LegacyRecordClassification =
  | 'STANDARD_REGISTRY'
  | 'LEGACY_MIGRATED'
  | 'DEMO_ARCHIVE';

/**
 * V2.1 Canonical Professional Registry Record
 *
 * Identity design:
 * - `professionalId` is an independent, stable registry identifier.
 * - `userId` is optional and nullable because an authority-confirmed professional
 *   may be added to the registry before creating a platform account.
 * - Never assumes `professionalId === Firebase Auth UID`.
 */
export interface ProfessionalRegistryRecord {
  professionalId: string;
  userId?: string | null;

  // Core professional identity & profile
  fullName: string;
  professionalTitle?: string;
  professionalCategory: StandardProfessionalCategory;
  legacyProfessionalType?: string | null;

  // Location & service coverage
  region: string;
  district: string;
  wardOrArea?: string;
  locationDescription?: string;

  // Services, species & availability (preserves compatibility field names)
  animalTypesServed: string[];
  specialization: string[];
  emergencyAvailable: boolean;
  availability?: 'available_today' | 'weekdays' | 'by_appointment' | 'always' | string;

  // Contact & presentation
  phone: string;
  whatsapp?: string;
  /**
   * Explicit professional consent / admin approval for sharing contact details publicly.
   * When explicitly `false`, `publicPhone` and `publicWhatsapp` are omitted (`null`) from
   * public directory projections and public API responses.
   */
  publicContactSharingApproved?: boolean;
  bio: string;
  profileImage?: string;

  // Strongly typed V2.1 Verification & Registration governance model
  verificationStatus: RegistryVerificationStatus;
  registrationStatus: RegistryRegistrationStatus;
  verificationAuthority: string | null;
  authorityRegistrationNumber: string | null;
  verifiedByAdminUid: string | null;
  verifiedAt: FirestoreTimestampValue | null;
  verificationExpiryDate: FirestoreTimestampValue | null;
  verificationExpiryTimeMs?: number | null;
  verificationEvidenceStatus: VerificationEvidenceStatus;

  // Canonical V2.1 Platform Subscription state (Phase 1C.1 — Option A Public Visibility)
  // Defaults strictly to platformSubscriptionStatus = 'NONE' and platformSubscriptionExpiresAt = null.
  platformSubscriptionStatus?: PlatformSubscriptionStatus;
  platformSubscriptionExpiresAt?: FirestoreTimestampValue | null;
  platformSubscriptionExpiryTimeMs?: number | null;
  platformSubscriptionPlanCode?: string | null;

  // Classification & safety flags (Canonical field: recordClassification)
  recordClassification?: LegacyRecordClassification;
  isDemoRecord?: boolean;
  isDemo?: boolean;
  recordOrigin?: string | null;
  recordSource?: string | null;
  source?: string | null;
  isRestricted?: boolean;
  isSuspended?: boolean;
  isRejected?: boolean;
  isArchived?: boolean;
  suspensionReason?: string | null;
  rejectionReason?: string | null;
  authorityStatus?: AuthorityConfigurationStatus;

  // V2.1 Phase 1D Account-Linking Metadata (Server-only; never exposed on public projections)
  accountLinkStatus?: ProfessionalRegistryAccountLinkState;
  accountLinkedAt?: FirestoreTimestampValue | null;
  accountUnlinkedAt?: FirestoreTimestampValue | null;
  accountLinkMethod?: ProfessionalAccountLinkMethod | null;
  accountLinkedByActorUid?: string | null;
  activeLinkTokenId?: string | null;
  /** @deprecated Legacy Step 2 pointer retained for backward compatibility; always cleared to null on Step 2A mutations. */
  activeLinkTokenHash?: string | null;

  // Timestamps
  createdAt: FirestoreTimestampValue;
  updatedAt: FirestoreTimestampValue;
}

/**
 * Public Eligibility Contract Types (V2.1 Phase 1A / Phase 1C.1 Option A)
 */
export interface ProfessionalEligibilityPolicy {
  /**
   * Maps a category to whether a missing `verificationExpiryDate` is explicitly permitted.
   * Defaults to `false` for all categories (meaning a valid future expiry date is required
   * unless explicitly allowed by approved category policy).
   */
  allowMissingExpiryByCategory?: Partial<Record<StandardProfessionalCategory, boolean>>;
  /**
   * Optional registry of active verification authorities to validate category-authority compatibility.
   */
  authorities?: VerificationAuthorityConfig[];
  /**
   * Defaults to `true` in Phase 1C.1: requires `verificationEvidenceStatus === 'ACCEPTED'`.
   * Only skipped when explicitly set to `false`.
   */
  requireAcceptedEvidence?: boolean;
  /**
   * Narrowly scoped internal flag used ONLY by `updateRegistrationStatus('ACTIVATE')`
   * so an authorized administrator can activate `registrationStatus = 'ACTIVE'` for an
   * authority-verified professional whose `platformSubscriptionStatus` is still `'NONE'`.
   * Must NEVER be enabled on public directory or AI recommendation paths.
   */
  ignoreSubscriptionForInternalRegistrationActivation?: boolean;
}

export type ProfessionalIneligibilityReason =
  | 'INVALID_RECORD'
  | 'DEMO_OR_ARCHIVED_RECORD'
  | 'RECORD_RESTRICTED'
  | 'INVALID_CATEGORY'
  | 'VERIFICATION_NOT_VERIFIED'
  | 'REGISTRATION_NOT_ACTIVE'
  | 'MISSING_VERIFICATION_AUTHORITY'
  | 'INCOMPATIBLE_OR_INACTIVE_AUTHORITY'
  | 'MISSING_AUTHORITY_REGISTRATION_NUMBER'
  | 'MISSING_VERIFICATION_EXPIRY_DATE'
  | 'INVALID_VERIFICATION_EXPIRY_DATE'
  | 'VERIFICATION_EXPIRED'
  | 'EVIDENCE_NOT_ACCEPTED'
  | 'SUBSCRIPTION_NOT_ACTIVE'
  | 'SUBSCRIPTION_EXPIRED';

export interface ProfessionalEligibilityResult {
  eligible: boolean;
  reasons: ProfessionalIneligibilityReason[];
  evaluatedAtMs: number;
  expiryTimeMs: number | null;
  subscriptionExpiryTimeMs?: number | null;
}

/**
 * V2.1 Phase 1C.1 Step 2 — Private Credential Evidence Types
 *
 * Stored exclusively in `/professionalCredentials/{professionalId}`.
 * Never exposed on public directory or AI endpoints.
 * Live Firebase Storage upload remains deferred pending billing; only safe
 * authority/certificate metadata references (`METADATA_REFERENCE_ONLY`) are persisted.
 */
export type ProfessionalCredentialEvidenceType =
  | 'AUTHORITY_REGISTRATION_CERTIFICATE'
  | 'OFFICIAL_REGISTRY_LOOKUP_RECORD'
  | 'MINISTRY_APPOINTMENT_LETTER'
  | 'LGA_EXTENSION_CONFIRMATION'
  | 'ACADEMIC_QUALIFICATION_RECORD'
  | 'OTHER_AUTHORITY_CONFIRMATION';

export interface ProfessionalCredentialEvidenceEntry {
  evidenceId: string;
  professionalId: string;
  evidenceType: ProfessionalCredentialEvidenceType;
  verificationAuthority: string;
  authorityRegistrationNumber: string;
  supportedCategory: StandardProfessionalCategory;
  supportedVerificationExpiryDate: FirestoreTimestampValue | null;
  documentReferenceCode: string;
  issuingInstitutionOrOffice: string | null;
  evidenceSummary: string;
  storageMode: 'METADATA_REFERENCE_ONLY';
  status: 'PENDING_REVIEW' | 'ACCEPTED' | 'REJECTED';
  submittedByAdminUid: string;
  submittedAt: string;
  reviewedByAdminUid: string | null;
  reviewedAt: string | null;
  reviewReason: string | null;
  invalidatedAt?: string | null;
  invalidationReason?: string | null;
}

/**
 * V2.1 Append-Only Registry Audit Data Contract
 */
export type ProfessionalRegistryAuditEventType =
  | 'PROFESSIONAL_CREATED'
  | 'PROFESSIONAL_UPDATED'
  | 'EVIDENCE_REGISTERED'
  | 'EVIDENCE_ACCEPTED'
  | 'EVIDENCE_REJECTED'
  | 'EVIDENCE_RETURNED_FOR_CORRECTION'
  | 'VERIFICATION_RESET'
  | 'VERIFICATION_GRANTED'
  | 'VERIFICATION_REJECTED'
  | 'VERIFICATION_CORRECTED'
  | 'VERIFICATION_SUSPENDED'
  | 'VERIFICATION_REINSTATED'
  | 'REGISTRATION_ACTIVATED'
  | 'REGISTRATION_DEACTIVATED'
  | 'VERIFICATION_EXPIRED'
  | 'PROFESSIONAL_ARCHIVED'
  | 'ACCOUNT_LINK_CODE_ISSUED'
  | 'ACCOUNT_LINK_CODE_REVOKED'
  | 'ACCOUNT_LINK_FAILED_ATTEMPT'
  | 'ACCOUNT_LINKED'
  | 'ACCOUNT_UNLINKED_BY_USER'
  | 'ACCOUNT_UNLINKED_BY_ADMIN';

export type ProfessionalAuditActorType = 'ADMIN' | 'USER' | 'SYSTEM';

export type SafeAuditPrimitive = string | number | boolean | null;
export type SafeAuditValue = SafeAuditPrimitive | SafeAuditPrimitive[];

export interface ProfessionalRegistryAuditEvent {
  eventId: string;
  professionalId: string;
  evidenceId?: string | null;
  action?: string | null;
  actorType?: ProfessionalAuditActorType;
  actorUid?: string | null;
  actorAdminUid: string | null;
  eventType: ProfessionalRegistryAuditEventType;
  timestamp: FirestoreTimestampValue;
  reason: string;
  changedFields: string[];
  tokenId?: string | null;
  targetUserId?: string | null;
  linkMethod?: ProfessionalAccountLinkMethod | null;
  previousValues?: Record<string, SafeAuditValue>;
  newValues?: Record<string, SafeAuditValue>;
}

/**
 * Existing / Backward-Compatible ProfessionalProfile Interface
 * Preserves all existing properties expected by Daktari.tsx, DoctorCard.tsx,
 * DoctorDetailModal.tsx, DoctorRegistrationModal.tsx, AdminDoctorReview.tsx,
 * daktariService.ts, and aiDaktariLoopService.ts, while allowing optional V2.1 fields.
 */
export interface ProfessionalProfile {
  uid: string;
  professionalId?: string;
  userId?: string | null;
  fullName: string;
  professionalTitle: string; // e.g. "Dkt. Juma Ally", "Afisa Ugani Grace Mwangi"
  professionalType: ProfessionalType;
  professionalCategory?: StandardProfessionalCategory;
  phone: string;
  whatsapp: string;
  region: string;
  district: string;
  wardOrArea: string;
  locationDescription?: string;
  livestockSpecialties: string[]; // e.g. ['Kuku', 'Ng\'ombe wa Maziwa', 'Mbuzi']
  animalTypesServed?: string[]; // V2.1 canonical alias
  services: string[]; // e.g. ['Ziara ya Shamba', 'Ushauri wa Afya', 'Chanjo']
  specialization?: string[]; // V2.1 canonical alias
  availability: 'available_today' | 'weekdays' | 'by_appointment' | 'always' | string;
  emergencyAvailable: boolean;
  bio: string;
  profileImage?: string;

  // Registration & Verification (CRITICAL: Registration is NOT Verification)
  registrationStatus: RegistrationStatus;
  verificationStatus: VerificationStatus;
  verificationSubmittedAt?: string | null;
  verifiedAt?: string | null;
  adminVerificationNotes?: string | null;

  // Optional V2.1 verification governance & subscription fields when bridged
  registryVerificationStatus?: RegistryVerificationStatus;
  registryRegistrationStatus?: RegistryRegistrationStatus;
  verificationAuthority?: string | null;
  authorityRegistrationNumber?: string | null;
  verifiedByAdminUid?: string | null;
  verificationExpiryDate?: FirestoreTimestampValue | null;
  verificationEvidenceStatus?: VerificationEvidenceStatus;
  platformSubscriptionStatus?: PlatformSubscriptionStatus;
  platformSubscriptionExpiresAt?: FirestoreTimestampValue | null;
  recordClassification?: LegacyRecordClassification;
  isDemoRecord?: boolean;

  // Monetization & Subscription Architecture (Legacy fields — NEVER grant verification)
  registrationFee?: number; // 5000 Tsh (internal/onboarding only; omitted on public directory projections)
  registrationPaymentStatus?: RegistrationPaymentStatus;
  subscriptionStatus?: SubscriptionStatus;
  subscriptionStart?: string | null;
  subscriptionEnd?: string | null;
  freeTrialStart?: string | null;
  freeTrialEnd?: string | null;
  nextPaymentDue?: string | null;

  createdAt: string;
  updatedAt: string;
}

export interface ProfessionalCredentials {
  uid: string;
  professionalRegistrationNumber: string; // e.g. VCT registration number
  professionalQualification: string; // e.g. Degree in Veterinary Medicine, Diploma in Animal Health
  institution: string; // e.g. SUA, LITA Tengeru
  graduationYear: string | number;
  documentUrls?: string[];
  documentNotes?: string;
  submittedAt: string;
  updatedAt: string;
}

export interface DoctorFilterOptions {
  query?: string;
  region?: string;
  district?: string;
  livestockType?: string;
  service?: string;
  emergencyOnly?: boolean;
  verifiedOnly?: boolean;
}

// ============================================================================
// PHASE 1C.1 — STEP 3.1: REGISTRY PERSISTENCE FOUNDATION TYPES
// Canonical collection names, deterministic SHA-256 unique registration keys,
// duplicate conflict structures, and server-only durable persistence contract.
// ============================================================================

export type DaktariRegistryCollectionName =
  | 'professionals'
  | 'professionalCredentials'
  | 'professionalRegistryAudits'
  | 'verificationAuthorities'
  | 'professionalUniqueRegistryKeys'
  | 'professionalAccountLinks'
  | 'professionalLinkTokens';

export type DaktariRegistryCollectionPath =
  | '/professionals'
  | '/professionalCredentials'
  | '/professionalRegistryAudits'
  | '/verificationAuthorities'
  | '/professionalUniqueRegistryKeys'
  | '/professionalAccountLinks'
  | '/professionalLinkTokens';

/**
 * Canonical input required to compute a deterministic server-side unique
 * registration key.
 *
 * Security & normalization invariants:
 * - Scoped strictly by `(verificationAuthority, professionalCategory, authorityRegistrationNumber)`.
 * - Must NEVER include professional name, phone, email, or Firebase Auth UID.
 * - Normalization is used for uniqueness comparison only; display/audit
 *   registration numbers stored on professional or credential records remain untouched.
 */
export interface CanonicalRegistrationKeyInput {
  verificationAuthority: string;
  professionalCategory: StandardProfessionalCategory;
  authorityRegistrationNumber: string;
}

export type UniqueRegistrationKeyErrorCode =
  | 'INVALID_VERIFICATION_AUTHORITY'
  | 'INVALID_PROFESSIONAL_CATEGORY'
  | 'INVALID_AUTHORITY_REGISTRATION_NUMBER'
  | 'INVALID_PROFESSIONAL_ID';

export interface UniqueRegistrationKeyGenerationSuccess {
  ok: true;
  /** Deterministic SHA-256 Firestore document ID under /professionalUniqueRegistryKeys */
  documentId: string;
  /** 64-character lowercase SHA-256 hex hash of the canonical composite key */
  keyHash: string;
  /** Canonical composite string hashed (for internal server comparison only, never used as doc ID) */
  canonicalCompositeKey: string;
  /** Normalized canonical authority code */
  verificationAuthority: string;
  /** Canonical professional category */
  professionalCategory: StandardProfessionalCategory;
  /** Canonical normalized registration number (comparison-only) */
  normalizedRegistrationNumber: string;
  collectionName: 'professionalUniqueRegistryKeys';
  documentPath: string;
}

export interface UniqueRegistrationKeyGenerationFailure {
  ok: false;
  errorCode: UniqueRegistrationKeyErrorCode;
  message: string;
}

export type UniqueRegistrationKeyGenerationResult =
  | UniqueRegistrationKeyGenerationSuccess
  | UniqueRegistrationKeyGenerationFailure;

export type ProfessionalUniqueRegistryKeyStatus = 'ACTIVE' | 'RELEASED';

/**
 * Canonical Firestore document model for `/professionalUniqueRegistryKeys/{keyId}`.
 *
 * Server-only internal uniqueness reservation record:
 * - Document ID (`keyId`) is the deterministic SHA-256 hash (`keyHash`), never the raw registration number.
 * - Stores ONLY internal reference fields required for uniqueness enforcement.
 * - Must NEVER contain personal information (name, phone, WhatsApp, email, Firebase Auth UID)
 *   or raw registration numbers.
 */
export interface ProfessionalUniqueRegistryKey {
  keyId: string;
  keyHash: string;
  professionalId: string;
  verificationAuthority: string;
  professionalCategory: StandardProfessionalCategory;
  status: ProfessionalUniqueRegistryKeyStatus;
  createdAt: FirestoreTimestampValue;
  updatedAt: FirestoreTimestampValue;
  createdByAdminUid?: string | null;
  updatedByAdminUid?: string | null;
}

/**
 * Structured conflict payload returned when a duplicate
 * `(verificationAuthority, professionalCategory, normalizedRegistrationNumber)`
 * reservation already exists for a different professional.
 */
export interface DuplicateRegistrationConflict {
  ok: false;
  httpStatus: 409;
  errorCode: 'DUPLICATE_AUTHORITY_REGISTRATION';
  uniqueKeyId: string;
  existingProfessionalId: string;
  verificationAuthority: string;
  professionalCategory: StandardProfessionalCategory;
  message: string;
}

export type RegistryPersistenceErrorCode =
  | 'PERSISTENCE_UNAVAILABLE'
  | 'DUPLICATE_AUTHORITY_REGISTRATION'
  | 'TRANSACTION_CONFLICT'
  | 'TRANSACTION_FAILED'
  | 'NOT_FOUND'
  | 'INVALID_PAYLOAD';

/**
 * Canonical private credential document stored at `/professionalCredentials/{professionalId}`.
 */
export interface PrivateProfessionalCredentialsDocument {
  professionalId: string;
  currentEvidenceId: string | null;
  evidenceStatus: VerificationEvidenceStatus;
  evidenceEntries: ProfessionalCredentialEvidenceEntry[];
  evidenceSummary?: string | null;
  internalAdminNotes?: string | null;
  updatedByAdminUid: string;
  updatedAt: string;
}

export interface RegistryAtomicCreateInput {
  professional: ProfessionalRegistryRecord;
  credentials?: PrivateProfessionalCredentialsDocument | null;
  auditEvent: ProfessionalRegistryAuditEvent;
  uniqueRegistryKey?: ProfessionalUniqueRegistryKey | null;
  publicProjectionSync?: RegistryPublicProjectionSyncInput | null;
}

export interface RegistryUniqueKeyTransition {
  /** Optional previous keyId to release atomically if authority/category/registrationNumber changed */
  releasePreviousKeyId?: string | null;
  /** Optional new unique key reservation to create/activate atomically */
  reserveNewKey?: ProfessionalUniqueRegistryKey | null;
}

export interface RegistryAtomicUpdateInput {
  professional: ProfessionalRegistryRecord;
  credentials?: PrivateProfessionalCredentialsDocument | null;
  auditEvent: ProfessionalRegistryAuditEvent;
  uniqueRegistryKeyTransition?: RegistryUniqueKeyTransition | null;
  publicProjectionSync?: RegistryPublicProjectionSyncInput | null;
  expectedPreviousUpdatedAt?: FirestoreTimestampValue | null;
}

export interface RegistryAtomicCommitSuccess {
  ok: true;
  committedAt: string;
  professionalId: string;
  auditEventId: string;
  uniqueKeyId?: string | null;
}

export interface RegistryAtomicCommitError {
  ok: false;
  httpStatus: 400 | 404 | 409 | 500 | 503;
  errorCode: RegistryPersistenceErrorCode;
  rolledBack: true;
  message: string;
}

export type RegistryAtomicCommitResult =
  | RegistryAtomicCommitSuccess
  | DuplicateRegistrationConflict
  | RegistryAtomicCommitError;

/**
 * Server-only durable registry persistence interface contract (Phase 1C.1 Step 3.1).
 *
 * Defines the atomic persistence boundaries required by future Step 3.2+ Firestore Admin
 * implementations:
 * 1. Atomic creation of professional + optional credentials + append-only audit + unique key.
 * 2. Deterministic duplicate registration conflict detection.
 * 3. Transactional updates with unique-key rotation and fail-closed rollback on failure.
 * 4. Strictly server-only execution (never invoked from browser/client code).
 */
export interface DurableDaktariRegistryPersistenceContract {
  readonly mode: 'SERVER_ONLY_DURABLE_ADAPTER';
  isReady(): boolean;
  checkUniqueRegistrationConflict(
    keyId: string,
    excludeProfessionalId?: string | null
  ): Promise<DuplicateRegistrationConflict | null>;
  createProfessionalAtomically(
    input: RegistryAtomicCreateInput
  ): Promise<RegistryAtomicCommitResult>;
  updateProfessionalAtomically(
    input: RegistryAtomicUpdateInput
  ): Promise<RegistryAtomicCommitResult>;
  getProfessionalById?(
    professionalId: string
  ): Promise<ProfessionalRegistryRecord | null>;
  getCredentialsByProfessionalId?(
    professionalId: string
  ): Promise<PrivateProfessionalCredentialsDocument | null>;
  getUniqueRegistryKeyById?(
    keyId: string
  ): Promise<ProfessionalUniqueRegistryKey | null>;
  listProfessionalsPaginated?(
    options?: RegistryPaginationOptions
  ): Promise<RegistryPaginatedResult<ProfessionalRegistryRecord>>;
  listVerificationAuthoritiesPaginated?(
    options?: RegistryPaginationOptions
  ): Promise<RegistryPaginatedResult<VerificationAuthorityConfig>>;
  seedVerificationAuthoritiesIfAbsent?(
    seeds: readonly VerificationAuthorityConfig[]
  ): Promise<AuthoritySeedingResult>;
  getPublicDirectoryProjectionById?(
    professionalId: string
  ): Promise<PublicDirectoryProfessionalDocument | null>;
  listPublicDirectoryProjectionsPaginated?(
    options?: RegistryPaginationOptions
  ): Promise<RegistryPaginatedResult<PublicDirectoryProfessionalDocument>>;
  syncPublicDirectoryProjectionAtomically?(
    professionalId: string,
    sync: RegistryPublicProjectionSyncInput
  ): Promise<PublicProjectionSyncResult>;
  issueLinkCodeAtomically?(
    input: IssueLinkCodeAtomicInput
  ): Promise<IssueLinkCodeAtomicResult>;
  revokeLinkCodeAtomically?(
    input: RevokeLinkCodeAtomicInput
  ): Promise<RevokeLinkCodeAtomicResult>;
  redeemLinkCodeAtomically?(
    input: RedeemLinkCodeAtomicInput
  ): Promise<RedeemLinkCodeAtomicResult>;
  unlinkAccountAtomically?(
    input: UnlinkAccountAtomicInput
  ): Promise<UnlinkAccountAtomicResult>;
  recordLinkCodeFailedAttemptAtomically?(
    input: RecordLinkCodeFailedAttemptAtomicInput
  ): Promise<RecordLinkCodeFailedAttemptAtomicResult>;
  getAccountLinkByUserId?(
    userId: string
  ): Promise<ProfessionalAccountLinkDocument | null>;
  getLinkTokenById?(
    tokenId: string
  ): Promise<ProfessionalLinkTokenDocument | null>;
  /** @deprecated Use getLinkTokenById(tokenId) for Step 2A selector-keyed tokens. */
  getLinkTokenByHash?(
    codeHash: string
  ): Promise<ProfessionalLinkTokenDocument | null>;
  consumeAccountLinkRateLimitAtomically?(
    input: AccountLinkRateLimitAtomicInput
  ): Promise<AccountLinkRateLimitAtomicResult>;
}

// ============================================================================
// PHASE 1C.1 — STEP 3.3: COLD-START HYDRATION, READINESS & AUTHORITY SEEDING
// ============================================================================

export type DaktariRegistryReadinessState =
  | 'INITIALIZING'
  | 'READY'
  | 'UNAVAILABLE'
  | 'HYDRATION_FAILED';

export interface DaktariRegistryReadinessStatus {
  state: DaktariRegistryReadinessState;
  ready: boolean;
  source: 'FIRESTORE_ADMIN' | 'TEST_ADAPTER' | 'NONE';
  hydratedProfessionalCount: number;
  hydratedAuthorityCount: number;
  lastHydratedAt: string | null;
  lastTransitionAt: string;
  reasonCode: string;
  message: string;
}

export interface RegistryPaginationOptions {
  pageSize?: number;
  cursor?: unknown;
}

export interface RegistryPaginatedResult<T> {
  items: T[];
  nextCursor: unknown | null;
  hasMore: boolean;
}

export type AuthoritySeedingResult =
  | {
      ok: true;
      createdAuthorityIds: string[];
      existingAuthorityIds: string[];
      totalProcessed: number;
    }
  | {
      ok: false;
      httpStatus: 400 | 409 | 500 | 503;
      errorCode: RegistryPersistenceErrorCode;
      message: string;
    };

export interface DaktariRegistryHydrationResult {
  ok: boolean;
  state: DaktariRegistryReadinessState;
  hydratedProfessionalCount: number;
  hydratedAuthorityCount: number;
  professionalPagesRead: number;
  authorityPagesRead: number;
  seededAuthorityIds: string[];
  existingAuthorityIds: string[];
  hydratedAt: string | null;
  reasonCode: string;
  message: string;
  publicProjectionRebuild?: PublicProjectionRebuildSummary | null;
}

// ============================================================================
// PHASE 1C.1 — STEP 3.4: PUBLIC/PRIVATE DATA SEPARATION & PROJECTION TYPES
// ============================================================================

export type PublicDirectoryVisibilityState = 'PUBLIC_ELIGIBLE';

export interface PublicDirectoryServiceArea {
  region: string;
  district: string;
  wardOrArea: string;
  locationDescription: string;
}

/**
 * Canonical server-managed public projection document stored in
 * `/publicDirectoryProfessionals/{professionalId}`.
 *
 * Strictly allowlisted public directory fields only. Never contains:
 * authorityRegistrationNumber, raw credentials/evidence URLs, Firebase Auth UID,
 * verifiedByAdminUid, internal notes, private unapproved contacts, subscription
 * payment metadata, audit details, or unique registration key hashes.
 */
export interface PublicDirectoryProfessionalDocument {
  professionalId: string;
  category: StandardProfessionalCategory;
  publicDisplayName: string;
  professionalTitle: string;
  serviceArea: PublicDirectoryServiceArea;
  livestockSpecialties: string[];
  services: string[];
  publicBio: string;
  profileImage: string;
  availability: string;
  emergencyAvailable: boolean;
  publicContactSharingApproved: boolean;
  publicPhone: string | null;
  publicWhatsapp: string | null;
  directoryVisibility: PublicDirectoryVisibilityState;
  verifiedBadgeEligible: true;
  publishedByServer: true;
  projectionVersion: 1;
  updatedAt: string;
}

/**
 * Safe public directory API item returned by `GET /api/daktari/professionals` and
 * `GET /api/daktari/professionals/:professionalId`.
 * Built exclusively from an allowlisted `PublicDirectoryProfessionalDocument`.
 */
export interface SafePublicDirectoryProfessional {
  uid: string; // Strictly equals professionalId (NEVER Firebase Auth UID)
  professionalId: string;
  category: StandardProfessionalCategory;
  professionalCategory: StandardProfessionalCategory;
  professionalType: string;
  publicDisplayName: string;
  fullName: string;
  professionalTitle: string;
  serviceArea: PublicDirectoryServiceArea;
  region: string;
  district: string;
  wardOrArea: string;
  locationDescription: string;
  livestockSpecialties: string[];
  animalTypesServed: string[];
  services: string[];
  specialization: string[];
  publicBio: string;
  bio: string;
  profileImage: string;
  availability: string;
  emergencyAvailable: boolean;
  publicContactSharingApproved: boolean;
  publicPhone: string | null;
  publicWhatsapp: string | null;
  phone: string;
  whatsapp: string;
  directoryVisibility: PublicDirectoryVisibilityState;
  verifiedBadgeEligible: true;
  verificationStatus: 'verified';
  registryVerificationStatus: 'VERIFIED';
  registrationStatus: 'active';
  registryRegistrationStatus: 'ACTIVE';
  updatedAt: string;
}

export type RegistryPublicProjectionSyncInput =
  | {
      action: 'UPSERT';
      projection: PublicDirectoryProfessionalDocument;
    }
  | {
      action: 'DELETE';
      reasons?: string[];
    };

export type PublicProjectionSyncResult =
  | {
      ok: true;
      professionalId: string;
      action: 'UPSERTED' | 'DELETED' | 'NOOP';
      committedAt: string;
    }
  | {
      ok: false;
      httpStatus: 400 | 409 | 500 | 503;
      errorCode: RegistryPersistenceErrorCode | 'PROJECTION_SYNC_FAILED';
      message: string;
    };

export interface PublicProjectionRebuildSummary {
  rebuiltEligibleCount: number;
  removedStaleCount: number;
  failedCount: number;
  rebuiltAt: string;
}

// ============================================================================
// PHASE 1D — STEP 2: ACCOUNT-LINKING PERSISTENCE & ATOMIC TRANSACTION TYPES
// ============================================================================

export type ProfessionalAccountLinkStatus = 'ACTIVE' | 'UNLINKED';
export type ProfessionalAccountLinkMethod = 'ONE_TIME_CODE';
export type ProfessionalRegistryAccountLinkState = 'UNLINKED' | 'LINKED';

export type ProfessionalLinkTokenStatus =
  | 'ACTIVE'
  | 'CONSUMED'
  | 'REVOKED'
  | 'EXPIRED'
  | 'LOCKED';

/**
 * Authoritative 1:1 user-to-professional link document stored at
 * `/professionalAccountLinks/{userId}` (document ID === Firebase Auth UID).
 */
export interface ProfessionalAccountLinkDocument {
  userId: string;
  professionalId: string;
  status: ProfessionalAccountLinkStatus;
  linkMethod: ProfessionalAccountLinkMethod;
  linkedAt: string;
  linkedByActorUid: string;
  unlinkedAt: string | null;
  unlinkedByActorUid: string | null;
  unlinkReason: string | null;
  updatedAt: string;
}

/**
 * Server-only hashed one-time linking token document stored at
 * `/professionalLinkTokens/{tokenId}` (document ID === opaque 26-char Crockford Base32 selector).
 * `codeHash` stores the HMAC-SHA256 hex digest of ONLY the 128-bit secret component.
 * Never stores the full code, raw secret, or server pepper.
 */
export interface ProfessionalLinkTokenDocument {
  tokenId: string;
  codeHash: string;
  professionalId: string;
  status: ProfessionalLinkTokenStatus;
  issuedByAdminUid: string;
  issuedAt: string;
  expiresAt: string;
  expiresAtMs: number;
  failedAttempts: number;
  maxAttempts: number;
  consumedByUserId: string | null;
  consumedAt: string | null;
  revokedByAdminUid: string | null;
  revokedAt: string | null;
  revokeReason: string | null;
}

export type AccountLinkTransactionErrorCode =
  | RegistryPersistenceErrorCode
  | 'INVALID_OR_EXPIRED_LINK_CODE'
  | 'PROFESSIONAL_ALREADY_LINKED'
  | 'USER_ALREADY_LINKED'
  | 'PROFESSIONAL_NOT_ELIGIBLE_FOR_LINKING'
  | 'PROFESSIONAL_NOT_LINKED'
  | 'LINK_OWNERSHIP_MISMATCH'
  | 'TOKEN_NOT_ACTIVE';

export interface AccountLinkTransactionError {
  ok: false;
  httpStatus: 400 | 403 | 404 | 409 | 500 | 503;
  errorCode: AccountLinkTransactionErrorCode;
  rolledBack: boolean;
  message: string;
}

export interface IssueLinkCodeAtomicInput {
  professionalId: string;
  actorAdminUid: string;
  tokenId: string;
  codeHash: string;
  issuedAt?: string;
  expiresAt: string;
  expiresAtMs: number;
  maxAttempts?: number;
  auditEventId: string;
  reason: string;
  nowMs?: number;
}

export type IssueLinkCodeAtomicResult =
  | {
      ok: true;
      committedAt: string;
      professionalId: string;
      tokenId: string;
      expiresAt: string;
      expiresAtMs: number;
      replacedPreviousTokenId: string | null;
      auditEventId: string;
    }
  | AccountLinkTransactionError;

export interface RevokeLinkCodeAtomicInput {
  professionalId: string;
  tokenId: string;
  actorType: 'ADMIN' | 'SYSTEM';
  actorAdminUid: string | null;
  actorUid: string;
  reason: string;
  auditEventId: string;
  nowMs?: number;
}

export type RevokeLinkCodeAtomicResult =
  | {
      ok: true;
      committedAt: string;
      professionalId: string;
      tokenId: string;
      auditEventId: string;
    }
  | AccountLinkTransactionError;

export interface RedeemLinkCodeAtomicInput {
  tokenId: string;
  submittedCodeHash: string;
  verifiedUserId: string;
  verifiedActorUid: string;
  auditEventId: string;
  reason?: string;
  nowMs?: number;
}

export type RedeemLinkCodeAtomicResult =
  | {
      ok: true;
      committedAt: string;
      professionalId: string;
      userId: string;
      tokenId: string;
      linkMethod: ProfessionalAccountLinkMethod;
      auditEventId: string;
    }
  | AccountLinkTransactionError;

export interface RecordLinkCodeFailedAttemptAtomicInput {
  tokenId: string;
  actorType: 'USER' | 'SYSTEM';
  actorUid: string;
  auditEventId: string;
  reason?: string;
  nowMs?: number;
}

export type RecordLinkCodeFailedAttemptAtomicResult =
  | {
      ok: true;
      recorded: boolean;
      locked: boolean;
      failedAttempts: number | null;
      maxAttempts: number | null;
      tokenId: string | null;
      auditEventId: string | null;
    }
  | AccountLinkTransactionError;

export interface UnlinkAccountAtomicInput {
  professionalId: string;
  expectedUserId: string;
  actorType: 'USER' | 'ADMIN';
  actorUid: string;
  actorAdminUid: string | null;
  reason: string;
  auditEventId: string;
  nowMs?: number;
}

export type UnlinkAccountAtomicResult =
  | {
      ok: true;
      committedAt: string;
      professionalId: string;
      unlinkedUserId: string;
      revokedTokenId: string | null;
      auditEventId: string;
    }
  | AccountLinkTransactionError;

// ============================================================================
// PHASE 1D — STEP 3: HTTP ENDPOINTS, SELF-VIEW & DISTRIBUTED RATE LIMITING
// ============================================================================

export type AdminUnlinkReasonCode =
  | 'COMPROMISED_ACCOUNT'
  | 'LOST_ACCOUNT_ACCESS'
  | 'WRONG_ACCOUNT_LINKED'
  | 'USER_ACCOUNT_DELETED'
  | 'USER_ACCOUNT_DISABLED'
  | 'OTHER_APPROVED_REASON';

export type AccountLinkRateLimitScope =
  | 'REDEEM_UID'
  | 'REDEEM_IP'
  | 'ADMIN_ISSUE_CODE'
  | 'ADMIN_REVOKE_CODE'
  | 'ADMIN_UNLINK_ACCOUNT'
  | 'SELF_UNLINK_UID';

export interface AccountLinkRateLimitDocument {
  bucketKey: string;
  scope: AccountLinkRateLimitScope;
  windowId: number;
  windowStartMs: number;
  windowEndsAtMs: number;
  count: number;
  limit: number;
  updatedAt: string;
  expiresAtMs: number;
}

export interface AccountLinkRateLimitAtomicInput {
  bucketKey: string;
  scope: AccountLinkRateLimitScope;
  windowId: number;
  windowStartMs: number;
  windowEndsAtMs: number;
  limit: number;
  nowMs: number;
}

export type AccountLinkRateLimitAtomicResult =
  | {
      ok: true;
      allowed: boolean;
      scope: AccountLinkRateLimitScope;
      currentCount: number;
      limit: number;
      remaining: number;
      retryAfterSeconds: number;
      windowEndsAtMs: number;
    }
  | {
      ok: false;
      httpStatus: 400 | 500 | 503;
      errorCode: 'RATE_LIMIT_UNAVAILABLE' | 'INVALID_PAYLOAD';
      message: string;
    };

/**
 * Strictly allowlisted self-view returned by `GET /api/daktari/me/professional`.
 * Never exposes authorityRegistrationNumber, private credentials/evidence,
 * admin verification notes, verifiedByAdminUid, raw tokens, codeHash,
 * activeLinkTokenId, activeLinkTokenHash, unique key hashes, or other users' data.
 */
export interface SafeSelfLinkedProfessionalView {
  professionalId: string;
  fullName: string;
  professionalTitle: string;
  professionalCategory: StandardProfessionalCategory;
  region: string;
  district: string;
  wardOrArea: string;
  locationDescription: string;
  animalTypesServed: string[];
  specialization: string[];
  emergencyAvailable: boolean;
  availability: string;
  phone: string;
  whatsapp: string;
  publicContactSharingApproved: boolean;
  bio: string;
  profileImage: string;
  verificationStatus: RegistryVerificationStatus;
  registrationStatus: RegistryRegistrationStatus;
  verificationAuthority: string | null;
  verificationExpiryDate: FirestoreTimestampValue | null;
  verificationEvidenceStatus: VerificationEvidenceStatus;
  platformSubscriptionStatus: PlatformSubscriptionStatus;
  platformSubscriptionExpiresAt: FirestoreTimestampValue | null;
  accountLinkStatus: 'LINKED';
  accountLinkedAt: FirestoreTimestampValue | null;
  accountLinkMethod: ProfessionalAccountLinkMethod | null;
  updatedAt: FirestoreTimestampValue;
}






