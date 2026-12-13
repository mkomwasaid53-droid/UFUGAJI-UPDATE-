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

export type AuthorityConfigurationStatus = 'ACTIVE' | 'INACTIVE';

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
  | 'PROFESSIONAL_ARCHIVED';

export type SafeAuditPrimitive = string | number | boolean | null;
export type SafeAuditValue = SafeAuditPrimitive | SafeAuditPrimitive[];

export interface ProfessionalRegistryAuditEvent {
  eventId: string;
  professionalId: string;
  evidenceId?: string | null;
  action?: string | null;
  actorAdminUid: string;
  eventType: ProfessionalRegistryAuditEventType;
  timestamp: FirestoreTimestampValue;
  reason: string;
  changedFields: string[];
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
  registrationFee: number; // 5000 Tsh
  registrationPaymentStatus: RegistrationPaymentStatus;
  subscriptionStatus: SubscriptionStatus;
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

