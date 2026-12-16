/**
 * Ufugaji Update — Daktari Mtaani Kwako V2.1
 * Phase 1A: Professional Registry Data Foundation Unit Test Suite
 *
 * Covers all 13 mandatory Phase 1A test requirements:
 * 1. All three standardized professional categories & Swahili labels
 * 2. Category-to-authority compatibility & active/inactive config enforcement
 * 3. Verified + Active + Valid future expiry eligibility (deterministic reference time)
 * 4. Unverified record rejection
 * 5. Pending & Needs Correction record rejection
 * 6. Rejected and Suspended record rejection
 * 7. Expired record rejection (status EXPIRED and past/equal expiry timestamp)
 * 8. Draft, Inactive, and Archived registration record rejection
 * 9. Ambiguous or unconfirmed legacy status mapping conservatively to UNVERIFIED
 * 10. User.role ('pro', 'vet'), subscription, payment, and badge fields never granting verification
 * 11. Demo records ('demo_vet_*', 'vet-*', isDemoRecord) classified as DEMO_ARCHIVE and never becoming eligible
 * 12. Independent professionalId and optional/nullable userId
 * 13. Append-only audit event type validation and forbidden sensitive field rejection
 */

import {
  DEFAULT_VERIFICATION_AUTHORITY_CONFIGS,
  evaluateProfessionalPublicEligibility,
  generateProfessionalRegistryId,
  getActiveAuthoritiesForCategory,
  getProfessionalCategoryDefinition,
  getProfessionalCategoryLabelEn,
  getProfessionalCategoryLabelSw,
  isAuthorityCompatibleWithCategory,
  isDemoProfessionalRecord,
  isProfessionalPubliclyEligible,
  isStandardProfessionalCategory,
  isValidRegistryAuditEventType,
  mapLegacyRecordToRegistryRecord,
  mapLegacyRegistrationStatus,
  mapLegacyVerificationStatus,
  normalizeProfessionalCategory,
  parseFirestoreTimestampToMs,
  PROFESSIONAL_CATEGORY_DEFINITIONS,
  REGISTRY_AUDIT_EVENT_TYPES,
  REGISTRY_REGISTRATION_STATUSES,
  REGISTRY_VERIFICATION_STATUSES,
  resolveRegistryIdentity,
  sanitizeAuditValueMap,
  STANDARD_PROFESSIONAL_CATEGORIES,
  toCompatibleProfessionalProfile,
  validateRegistryAuditEvent,
  VERIFICATION_EVIDENCE_STATUSES
} from '../src/services/daktariRegistryFoundation';
import type {
  ProfessionalRegistryAuditEvent,
  ProfessionalRegistryRecord,
  VerificationAuthorityConfig
} from '../src/types/daktari';

let totalTests = 0;
let passedTests = 0;
let failedTests = 0;

function assert(condition: boolean, testName: string, detail?: string): void {
  totalTests++;
  if (condition) {
    passedTests++;
    console.log(`  ✅ [PASS] ${testName}`);
  } else {
    failedTests++;
    console.error(`  ❌ [FAIL] ${testName}${detail ? ` — ${detail}` : ''}`);
  }
}

const REFERENCE_TIME_ISO = '2026-11-07T10:00:00.000Z';
const FUTURE_EXPIRY_ISO = '2027-11-07T10:00:00.000Z';
const PAST_EXPIRY_ISO = '2026-05-01T00:00:00.000Z';

function buildValidVerifiedRecord(
  overrides?: Partial<ProfessionalRegistryRecord>
): ProfessionalRegistryRecord {
  return {
    professionalId: 'prof_reg_001',
    userId: null,
    fullName: 'Dkt. Asha Mwakasege',
    professionalTitle: 'Daktari wa Mifugo',
    professionalCategory: 'VETERINARIAN',
    region: 'Morogoro',
    district: 'Morogoro Mjini',
    wardOrArea: 'Mazimbu',
    animalTypesServed: ["Ng'ombe wa Maziwa", 'Kuku'],
    specialization: ['Tiba ya Magonjwa', 'Chanjo za Mifugo'],
    emergencyAvailable: true,
    availability: 'available_today',
    phone: '+255712345678',
    whatsapp: '+255712345678',
    bio: 'Daktari mwenye uzoefu wa miaka 9 katika afya ya mifugo.',
    profileImage: '',
    verificationStatus: 'VERIFIED',
    registrationStatus: 'ACTIVE',
    verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
    authorityRegistrationNumber: 'REG-VET-2026-0091',
    verifiedByAdminUid: 'admin_uid_01',
    verifiedAt: '2026-01-15T08:00:00.000Z',
    verificationExpiryDate: FUTURE_EXPIRY_ISO,
    verificationEvidenceStatus: 'ACCEPTED',
    platformSubscriptionStatus: 'ACTIVE',
    platformSubscriptionExpiresAt: FUTURE_EXPIRY_ISO,
    recordClassification: 'STANDARD_REGISTRY',
    isDemoRecord: false,
    isRestricted: false,
    authorityStatus: 'ACTIVE',
    createdAt: '2026-01-10T08:00:00.000Z',
    updatedAt: '2026-01-15T08:00:00.000Z',
    ...overrides
  };
}

async function runPhase1ATests(): Promise<void> {
  console.log('\n====================================================================');
  console.log('  DAKTARI MTAANI KWAKO V2.1 — PHASE 1A DATA FOUNDATION TEST SUITE');
  console.log('====================================================================\n');

  // --------------------------------------------------------------------------
  // TEST 1: All Three Standardized Professional Categories
  // --------------------------------------------------------------------------
  console.log('--- TEST 1: Standardized Professional Categories ---');

  assert(
    STANDARD_PROFESSIONAL_CATEGORIES.length === 3 &&
      STANDARD_PROFESSIONAL_CATEGORIES[0] === 'VETERINARIAN' &&
      STANDARD_PROFESSIONAL_CATEGORIES[1] === 'ANIMAL_HEALTH_PARAPROFESSIONAL' &&
      STANDARD_PROFESSIONAL_CATEGORIES[2] === 'LIVESTOCK_EXTENSION_OFFICER',
    'Test 1.1: Exactly 3 standardized categories exist (VETERINARIAN, ANIMAL_HEALTH_PARAPROFESSIONAL, LIVESTOCK_EXTENSION_OFFICER)'
  );

  for (const cat of STANDARD_PROFESSIONAL_CATEGORIES) {
    const def = getProfessionalCategoryDefinition(cat);
    assert(
      Boolean(def && def.labelEn && def.labelSw && def.shortLabelSw && def.descriptionSw),
      `Test 1.2 (${cat}): Category definition includes English & Swahili display labels`
    );
    assert(
      isStandardProfessionalCategory(cat) === true,
      `Test 1.3 (${cat}): isStandardProfessionalCategory returns true`
    );
  }

  assert(
    getProfessionalCategoryLabelEn('VETERINARIAN') === 'Veterinarian' &&
      getProfessionalCategoryLabelEn('ANIMAL_HEALTH_PARAPROFESSIONAL') ===
        'Animal Health Paraprofessional' &&
      getProfessionalCategoryLabelEn('LIVESTOCK_EXTENSION_OFFICER') ===
        'Livestock Extension Officer',
    'Test 1.4: English category labels match exact specification'
  );

  assert(
    getProfessionalCategoryLabelSw('VETERINARIAN').includes('Daktari wa Mifugo') &&
      getProfessionalCategoryLabelSw('ANIMAL_HEALTH_PARAPROFESSIONAL').includes(
        'Mtaalamu Msaidizi wa Afya ya Mifugo'
      ) &&
      getProfessionalCategoryLabelSw('LIVESTOCK_EXTENSION_OFFICER').includes(
        'Afisa Ugani wa Mifugo'
      ),
    'Test 1.5: Swahili category display labels are provided for all 3 categories'
  );

  assert(
    normalizeProfessionalCategory('Veterinarian') === 'VETERINARIAN' &&
      normalizeProfessionalCategory('Animal Health Professional') ===
        'ANIMAL_HEALTH_PARAPROFESSIONAL' &&
      normalizeProfessionalCategory('Livestock Extension Professional') ===
        'LIVESTOCK_EXTENSION_OFFICER' &&
      normalizeProfessionalCategory('UNKNOWN_CATEGORY') === null,
    'Test 1.6: Legacy category aliases normalize cleanly while unknown values return null'
  );

  // --------------------------------------------------------------------------
  // TEST 2: Category-to-Authority Compatibility
  // --------------------------------------------------------------------------
  console.log('\n--- TEST 2: Category-to-Authority Compatibility ---');

  assert(
    isAuthorityCompatibleWithCategory('STATUTORY_VETERINARY_COUNCIL', 'VETERINARIAN') === true,
    'Test 2.1: STATUTORY_VETERINARY_COUNCIL is compatible with VETERINARIAN'
  );

  assert(
    isAuthorityCompatibleWithCategory(
      'STATUTORY_VETERINARY_COUNCIL',
      'LIVESTOCK_EXTENSION_OFFICER'
    ) === false,
    'Test 2.2: Does not assume veterinary council verifies LIVESTOCK_EXTENSION_OFFICER'
  );

  assert(
    isAuthorityCompatibleWithCategory(
      'PARAPROFESSIONAL_REGULATORY_AUTHORITY',
      'ANIMAL_HEALTH_PARAPROFESSIONAL'
    ) === true &&
      isAuthorityCompatibleWithCategory(
        'PARAPROFESSIONAL_REGULATORY_AUTHORITY',
        'VETERINARIAN'
      ) === false,
    'Test 2.3: Paraprofessional authority verifies ANIMAL_HEALTH_PARAPROFESSIONAL but not VETERINARIAN'
  );

  assert(
    isAuthorityCompatibleWithCategory(
      'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY',
      'LIVESTOCK_EXTENSION_OFFICER'
    ) === true &&
      isAuthorityCompatibleWithCategory(
        'LGA_LIVESTOCK_EXTENSION_OFFICE',
        'LIVESTOCK_EXTENSION_OFFICER'
      ) === true,
    'Test 2.4: Extension authorities verify LIVESTOCK_EXTENSION_OFFICER'
  );

  const customAuthorities: VerificationAuthorityConfig[] = [
    {
      authorityId: 'INACTIVE_AUTH',
      displayName: 'Inactive Authority',
      displayNameSw: 'Mamlaka Isiyo Hai',
      authorityType: 'STATUTORY_COUNCIL',
      applicableCategories: ['VETERINARIAN'],
      requiresRegistrationNumber: true,
      requiresExpiryDate: true,
      officialReferenceUrl: null,
      status: 'INACTIVE'
    }
  ];

  assert(
    isAuthorityCompatibleWithCategory('INACTIVE_AUTH', 'VETERINARIAN', customAuthorities) ===
      false &&
      getActiveAuthoritiesForCategory('VETERINARIAN', customAuthorities).length === 0,
    'Test 2.5: Inactive verification authority is rejected even if category matches'
  );

  assert(
    DEFAULT_VERIFICATION_AUTHORITY_CONFIGS.every((a) => a.officialReferenceUrl === null),
    'Test 2.6: Authority model does not invent official URLs or government partnership links'
  );

  // --------------------------------------------------------------------------
  // TEST 3: Verified + Active + Valid Expiry Eligibility
  // --------------------------------------------------------------------------
  console.log('\n--- TEST 3: Verified + Active + Valid Expiry Eligibility ---');

  const vetEligible = evaluateProfessionalPublicEligibility(buildValidVerifiedRecord(), {
    referenceTime: REFERENCE_TIME_ISO
  });
  assert(
    vetEligible.eligible === true && vetEligible.reasons.length === 0,
    'Test 3.1: VETERINARIAN with VERIFIED + ACTIVE + valid future expiry is eligible'
  );

  const paraRecord = buildValidVerifiedRecord({
    professionalId: 'prof_reg_002',
    professionalCategory: 'ANIMAL_HEALTH_PARAPROFESSIONAL',
    verificationAuthority: 'PARAPROFESSIONAL_REGULATORY_AUTHORITY',
    authorityRegistrationNumber: 'PARA-2026-102'
  });
  assert(
    isProfessionalPubliclyEligible(paraRecord, { referenceTime: REFERENCE_TIME_ISO }) === true,
    'Test 3.2: ANIMAL_HEALTH_PARAPROFESSIONAL with compatible authority + valid expiry is eligible'
  );

  const extRecord = buildValidVerifiedRecord({
    professionalId: 'prof_reg_003',
    professionalCategory: 'LIVESTOCK_EXTENSION_OFFICER',
    verificationAuthority: 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY',
    authorityRegistrationNumber: 'EXT-2026-550'
  });
  assert(
    isProfessionalPubliclyEligible(extRecord, { referenceTime: REFERENCE_TIME_ISO }) === true,
    'Test 3.3: LIVESTOCK_EXTENSION_OFFICER with compatible authority + valid expiry is eligible'
  );

  // Test Firestore Timestamp-like object compatibility
  const firestoreTimestampExpiry = {
    seconds: Math.floor(Date.parse(FUTURE_EXPIRY_ISO) / 1000),
    nanoseconds: 0
  };
  const tsRecord = buildValidVerifiedRecord({
    verificationExpiryDate: firestoreTimestampExpiry
  });
  assert(
    isProfessionalPubliclyEligible(tsRecord, { referenceTime: REFERENCE_TIME_ISO }) === true &&
      parseFirestoreTimestampToMs(firestoreTimestampExpiry) === Date.parse(FUTURE_EXPIRY_ISO),
    'Test 3.4: Firestore Timestamp-like object ({ seconds, nanoseconds }) is supported for expiry & referenceTime'
  );

  // Test missing expiry rejected by default, allowed only when explicit category policy permits
  const noExpiryRecord = buildValidVerifiedRecord({
    professionalCategory: 'LIVESTOCK_EXTENSION_OFFICER',
    verificationAuthority: 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY',
    verificationExpiryDate: null
  });
  const defaultNoExpiryResult = evaluateProfessionalPublicEligibility(noExpiryRecord, {
    referenceTime: REFERENCE_TIME_ISO
  });
  assert(
    defaultNoExpiryResult.eligible === false &&
      defaultNoExpiryResult.reasons.includes('MISSING_VERIFICATION_EXPIRY_DATE'),
    'Test 3.5: Missing verificationExpiryDate is rejected by default'
  );

  const policyAllowedNoExpiryResult = evaluateProfessionalPublicEligibility(noExpiryRecord, {
    referenceTime: REFERENCE_TIME_ISO,
    policy: {
      allowMissingExpiryByCategory: {
        LIVESTOCK_EXTENSION_OFFICER: true
      }
    }
  });
  assert(
    policyAllowedNoExpiryResult.eligible === true,
    'Test 3.6: Missing verificationExpiryDate is accepted ONLY when approved category policy explicitly allows it'
  );

  // --------------------------------------------------------------------------
  // TEST 4: Unverified Record Rejection
  // --------------------------------------------------------------------------
  console.log('\n--- TEST 4: Unverified Record Rejection ---');

  const unverifiedButActive = buildValidVerifiedRecord({
    verificationStatus: 'UNVERIFIED',
    registrationStatus: 'ACTIVE'
  });
  const unverifiedRes = evaluateProfessionalPublicEligibility(unverifiedButActive, {
    referenceTime: REFERENCE_TIME_ISO
  });
  assert(
    unverifiedRes.eligible === false &&
      unverifiedRes.reasons.includes('VERIFICATION_NOT_VERIFIED'),
    'Test 4.1: UNVERIFIED record is rejected even when registrationStatus is ACTIVE'
  );

  // --------------------------------------------------------------------------
  // TEST 5: Pending & Needs Correction Record Rejection
  // --------------------------------------------------------------------------
  console.log('\n--- TEST 5: Pending & Needs Correction Record Rejection ---');

  const pendingRecord = buildValidVerifiedRecord({
    verificationStatus: 'PENDING',
    registrationStatus: 'ACTIVE'
  });
  const pendingRes = evaluateProfessionalPublicEligibility(pendingRecord, {
    referenceTime: REFERENCE_TIME_ISO
  });
  assert(
    pendingRes.eligible === false &&
      pendingRes.reasons.includes('VERIFICATION_NOT_VERIFIED'),
    'Test 5.1: PENDING record is rejected even when registrationStatus is ACTIVE'
  );

  const needsCorrectionRecord = buildValidVerifiedRecord({
    verificationStatus: 'NEEDS_CORRECTION',
    registrationStatus: 'ACTIVE'
  });
  assert(
    isProfessionalPubliclyEligible(needsCorrectionRecord, {
      referenceTime: REFERENCE_TIME_ISO
    }) === false,
    'Test 5.2: NEEDS_CORRECTION record is rejected'
  );

  // --------------------------------------------------------------------------
  // TEST 6: Rejected and Suspended Record Rejection
  // --------------------------------------------------------------------------
  console.log('\n--- TEST 6: Rejected and Suspended Record Rejection ---');

  const rejectedRecord = buildValidVerifiedRecord({
    verificationStatus: 'REJECTED',
    registrationStatus: 'ACTIVE'
  });
  const rejectedRes = evaluateProfessionalPublicEligibility(rejectedRecord, {
    referenceTime: REFERENCE_TIME_ISO
  });
  assert(
    rejectedRes.eligible === false &&
      rejectedRes.reasons.includes('VERIFICATION_NOT_VERIFIED'),
    'Test 6.1: REJECTED record is rejected'
  );

  const suspendedRecord = buildValidVerifiedRecord({
    verificationStatus: 'SUSPENDED',
    registrationStatus: 'ACTIVE'
  });
  const suspendedRes = evaluateProfessionalPublicEligibility(suspendedRecord, {
    referenceTime: REFERENCE_TIME_ISO
  });
  assert(
    suspendedRes.eligible === false &&
      suspendedRes.reasons.includes('VERIFICATION_NOT_VERIFIED'),
    'Test 6.2: SUSPENDED record is rejected'
  );

  const restrictedRecord = buildValidVerifiedRecord({
    isRestricted: true
  });
  const restrictedRes = evaluateProfessionalPublicEligibility(restrictedRecord, {
    referenceTime: REFERENCE_TIME_ISO
  });
  assert(
    restrictedRes.eligible === false &&
      restrictedRes.reasons.includes('RECORD_RESTRICTED'),
    'Test 6.3: Record with isRestricted=true is rejected'
  );

  // --------------------------------------------------------------------------
  // TEST 7: Expired Record Rejection
  // --------------------------------------------------------------------------
  console.log('\n--- TEST 7: Expired Record Rejection ---');

  const statusExpiredRecord = buildValidVerifiedRecord({
    verificationStatus: 'EXPIRED',
    registrationStatus: 'ACTIVE',
    verificationExpiryDate: FUTURE_EXPIRY_ISO
  });
  const statusExpiredRes = evaluateProfessionalPublicEligibility(statusExpiredRecord, {
    referenceTime: REFERENCE_TIME_ISO
  });
  assert(
    statusExpiredRes.eligible === false &&
      statusExpiredRes.reasons.includes('VERIFICATION_NOT_VERIFIED'),
    'Test 7.1: Record with verificationStatus === EXPIRED is rejected'
  );

  const dateExpiredRecord = buildValidVerifiedRecord({
    verificationStatus: 'VERIFIED',
    registrationStatus: 'ACTIVE',
    verificationExpiryDate: PAST_EXPIRY_ISO
  });
  const dateExpiredRes = evaluateProfessionalPublicEligibility(dateExpiredRecord, {
    referenceTime: REFERENCE_TIME_ISO
  });
  assert(
    dateExpiredRes.eligible === false &&
      dateExpiredRes.reasons.includes('VERIFICATION_EXPIRED'),
    'Test 7.2: Record with past verificationExpiryDate is deterministically rejected as VERIFICATION_EXPIRED'
  );

  const exactBoundaryRecord = buildValidVerifiedRecord({
    verificationStatus: 'VERIFIED',
    registrationStatus: 'ACTIVE',
    verificationExpiryDate: REFERENCE_TIME_ISO
  });
  const exactBoundaryRes = evaluateProfessionalPublicEligibility(exactBoundaryRecord, {
    referenceTime: REFERENCE_TIME_ISO
  });
  assert(
    exactBoundaryRes.eligible === false &&
      exactBoundaryRes.reasons.includes('VERIFICATION_EXPIRED'),
    'Test 7.3: Record expiring at the exact referenceTime boundary is rejected'
  );

  // --------------------------------------------------------------------------
  // TEST 8: Inactive, Draft, and Archived Registration Record Rejection
  // --------------------------------------------------------------------------
  console.log('\n--- TEST 8: Draft, Inactive, and Archived Record Rejection ---');

  for (const nonActiveState of ['DRAFT', 'INACTIVE', 'ARCHIVED'] as const) {
    const rec = buildValidVerifiedRecord({
      verificationStatus: 'VERIFIED',
      registrationStatus: nonActiveState
    });
    const res = evaluateProfessionalPublicEligibility(rec, {
      referenceTime: REFERENCE_TIME_ISO
    });
    assert(
      res.eligible === false && res.reasons.includes('REGISTRATION_NOT_ACTIVE'),
      `Test 8.1 (${nonActiveState}): Record with registrationStatus === ${nonActiveState} is rejected even when VERIFIED`
    );
  }

  // --------------------------------------------------------------------------
  // TEST 9: Ambiguous Legacy Status Mapping to UNVERIFIED
  // --------------------------------------------------------------------------
  console.log('\n--- TEST 9: Ambiguous Legacy Status Mapping to UNVERIFIED ---');

  for (const ambiguous of [
    undefined,
    null,
    '',
    'unknown_state',
    'registered',
    'submitted',
    'active',
    'approved',
    'true',
    123
  ]) {
    const mapped = mapLegacyVerificationStatus(ambiguous);
    assert(
      mapped === 'UNVERIFIED',
      `Test 9.1 (${String(ambiguous)}): Ambiguous legacy status maps conservatively to UNVERIFIED`
    );
  }

  assert(
    mapLegacyVerificationStatus('verified', { hasAuthoritativeV21Confirmation: false }) ===
      'UNVERIFIED',
    'Test 9.2: Legacy lowercase "verified" without V2.1 authority confirmation maps conservatively to UNVERIFIED'
  );

  assert(
    mapLegacyRegistrationStatus('unknown_reg_state') === 'DRAFT' &&
      mapLegacyRegistrationStatus('registered') === 'DRAFT' &&
      mapLegacyRegistrationStatus('submitted') === 'DRAFT' &&
      mapLegacyRegistrationStatus('suspended') === 'INACTIVE',
    'Test 9.3: Legacy registration states map safely without granting ACTIVE status to drafts/submissions'
  );

  // --------------------------------------------------------------------------
  // TEST 10: Role / Subscription / Payment / Badge Never Granting Verification
  // --------------------------------------------------------------------------
  console.log('\n--- TEST 10: Role / Subscription / Payment Never Granting Verification ---');

  const legacySelfRegisteredPaidPro = {
    uid: 'user_self_reg_99',
    fullName: 'Juma K.',
    professionalType: 'Veterinarian',
    role: 'pro',
    userRole: 'vet',
    registrationStatus: 'active',
    verificationStatus: 'verified', // Legacy self/old flag WITHOUT V2.1 authority metadata
    publicVerificationBadge: true,
    registrationFeePaid: true,
    registrationPaymentStatus: 'paid',
    subscriptionStatus: 'paid',
    region: 'Arusha',
    district: 'Arusha Mjini',
    livestockSpecialties: ['Ng\'ombe wa Maziwa'],
    services: ['Chanjo'],
    emergencyAvailable: true,
    phone: '0755000111',
    bio: 'Mtaalamu'
  };

  const mappedLegacy = mapLegacyRecordToRegistryRecord(legacySelfRegisteredPaidPro);
  assert(
    mappedLegacy.verificationStatus === 'UNVERIFIED',
    'Test 10.1: Legacy record with role="pro"/"vet", paid subscription, publicVerificationBadge, and legacy "verified" is NOT upgraded to V2.1 VERIFIED without authority confirmation'
  );

  assert(
    isProfessionalPubliclyEligible(mappedLegacy, { referenceTime: REFERENCE_TIME_ISO }) === false,
    'Test 10.2: Mapped legacy record without V2.1 authority confirmation & expiry is rejected by public eligibility check'
  );

  assert(
    mappedLegacy.region === 'Arusha' &&
      mappedLegacy.district === 'Arusha Mjini' &&
      mappedLegacy.animalTypesServed[0] === "Ng'ombe wa Maziwa" &&
      mappedLegacy.specialization[0] === 'Chanjo' &&
      mappedLegacy.emergencyAvailable === true,
    'Test 10.3: Legacy compatibility mapper preserves region, district, animalTypesServed, specialization, and emergencyAvailable'
  );

  const backToCompatible = toCompatibleProfessionalProfile(mappedLegacy);
  assert(
    backToCompatible.region === 'Arusha' &&
      backToCompatible.livestockSpecialties[0] === "Ng'ombe wa Maziwa" &&
      backToCompatible.services[0] === 'Chanjo' &&
      backToCompatible.verificationStatus === 'unverified',
    'Test 10.4: toCompatibleProfessionalProfile preserves backward-compatible fields for existing consumers'
  );

  // --------------------------------------------------------------------------
  // TEST 11: Demo Records Never Becoming Eligible
  // --------------------------------------------------------------------------
  console.log('\n--- TEST 11: Demo Records Classified as DEMO_ARCHIVE and Never Eligible ---');

  const demoIds = ['demo_vet_1', 'demo_vet_5', 'vet-1', 'vet-11', 'demo_custom_99'];
  for (const demoId of demoIds) {
    assert(
      isDemoProfessionalRecord({ uid: demoId }) === true,
      `Test 11.1 (${demoId}): Identified as demo record`
    );

    const mappedDemo = mapLegacyRecordToRegistryRecord({
      uid: demoId,
      fullName: 'Dkt. Demo',
      professionalCategory: 'VETERINARIAN',
      verificationStatus: 'VERIFIED',
      registrationStatus: 'ACTIVE',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'VCT-9999',
      verifiedByAdminUid: 'admin_1',
      verifiedAt: '2026-01-01T00:00:00.000Z',
      verificationExpiryDate: FUTURE_EXPIRY_ISO
    });

    assert(
      mappedDemo.recordClassification === 'DEMO_ARCHIVE' &&
        mappedDemo.isDemoRecord === true &&
        mappedDemo.verificationStatus === 'UNVERIFIED' &&
        mappedDemo.registrationStatus === 'ARCHIVED' &&
        mappedDemo.userId === null,
      `Test 11.2 (${demoId}): Mapped demo record is forced to DEMO_ARCHIVE, UNVERIFIED, ARCHIVED, and userId=null`
    );

    // Even if someone manually constructs a record with VERIFIED + ACTIVE on a demo ID:
    const forcedDemoRecord = buildValidVerifiedRecord({
      professionalId: demoId,
      isDemoRecord: false
    });
    const demoEligibility = evaluateProfessionalPublicEligibility(forcedDemoRecord, {
      referenceTime: REFERENCE_TIME_ISO
    });
    assert(
      demoEligibility.eligible === false &&
        demoEligibility.reasons.includes('DEMO_OR_ARCHIVED_RECORD'),
      `Test 11.3 (${demoId}): Demo record never becomes eligible even if VERIFIED + ACTIVE fields are set`
    );
  }

  // --------------------------------------------------------------------------
  // TEST 12: Independent professionalId and Optional/Nullable userId
  // --------------------------------------------------------------------------
  console.log('\n--- TEST 12: Independent professionalId and Optional userId ---');

  const generatedId = generateProfessionalRegistryId('morogoro01');
  assert(
    generatedId.startsWith('prof_') && generatedId.includes('morogoro01'),
    'Test 12.1: generateProfessionalRegistryId produces stable registry identifier independent of Firebase Auth UID'
  );

  const preAccountIdentity = resolveRegistryIdentity({
    professionalId: 'prof_authority_2026_001',
    userId: null
  });
  assert(
    preAccountIdentity.professionalId === 'prof_authority_2026_001' &&
      preAccountIdentity.userId === null,
    'Test 12.2: Authority-confirmed professional can exist in registry with userId === null before creating a platform account'
  );

  const linkedAccountIdentity = resolveRegistryIdentity({
    professionalId: 'prof_authority_2026_001',
    userId: 'firebase_auth_uid_abc123'
  });
  assert(
    linkedAccountIdentity.professionalId === 'prof_authority_2026_001' &&
      linkedAccountIdentity.userId === 'firebase_auth_uid_abc123' &&
      String(linkedAccountIdentity.professionalId) !== String(linkedAccountIdentity.userId),
    'Test 12.3: Registry supports distinct professionalId and linked Firebase Auth userId'
  );

  const preAccountEligibleRecord = buildValidVerifiedRecord({
    professionalId: 'prof_authority_2026_001',
    userId: null
  });
  assert(
    isProfessionalPubliclyEligible(preAccountEligibleRecord, {
      referenceTime: REFERENCE_TIME_ISO
    }) === true,
    'Test 12.4: Verified professional with null userId is eligible in public registry'
  );

  // --------------------------------------------------------------------------
  // TEST 13: Audit Event Type Validation & Sensitive Data Protection
  // --------------------------------------------------------------------------
  console.log('\n--- TEST 13: Append-Only Audit Event Validation ---');

  const expectedEventTypes = [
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
    'PROFESSIONAL_ARCHIVED'
  ];

  for (const evtType of expectedEventTypes) {
    assert(
      isValidRegistryAuditEventType(evtType) === true,
      `Test 13.1 (${evtType}): Supported audit event type is recognized`
    );
  }

  assert(
    isValidRegistryAuditEventType('INVALID_EVENT_TYPE') === false,
    'Test 13.2: Unknown audit event type is rejected'
  );

  const validAuditEvent: ProfessionalRegistryAuditEvent = {
    eventId: 'audit_2026_001',
    professionalId: 'prof_reg_001',
    actorAdminUid: 'admin_uid_01',
    eventType: 'VERIFICATION_GRANTED',
    timestamp: REFERENCE_TIME_ISO,
    reason: 'Imethibitishwa kupitia orodha rasmi ya mamlaka husika.',
    changedFields: ['verificationStatus', 'registrationStatus', 'verificationExpiryDate'],
    previousValues: {
      verificationStatus: 'PENDING',
      registrationStatus: 'DRAFT'
    },
    newValues: {
      verificationStatus: 'VERIFIED',
      registrationStatus: 'ACTIVE',
      verificationExpiryDate: FUTURE_EXPIRY_ISO
    }
  };

  const validAuditCheck = validateRegistryAuditEvent(validAuditEvent);
  assert(
    validAuditCheck.valid === true && validAuditCheck.errors.length === 0,
    'Test 13.3: Valid ProfessionalRegistryAuditEvent passes contract validation'
  );

  const unsafeAuditEvent: ProfessionalRegistryAuditEvent = {
    ...validAuditEvent,
    changedFields: ['verificationStatus', 'accessToken', 'evidenceFileBuffer'],
    newValues: {
      verificationStatus: 'VERIFIED',
      passwordHash: 'secret',
      nationalIdNumber: '19900101-00000-00000-00',
      documentUrls: ['gs://private-bucket/doc.pdf']
    }
  };

  const unsafeAuditCheck = validateRegistryAuditEvent(unsafeAuditEvent);
  assert(
    unsafeAuditCheck.valid === false && unsafeAuditCheck.errors.length >= 4,
    'Test 13.4: Audit validator rejects events containing private evidence files, passwords, tokens, or national ID fields'
  );

  const sanitizedValues = sanitizeAuditValueMap({
    verificationStatus: 'VERIFIED',
    registrationStatus: 'ACTIVE',
    password: '123',
    accessToken: 'abc',
    evidenceFile: 'binary',
    documentUrls: ['secret.pdf'],
    nationalIdNumber: '123456'
  });
  assert(
    Boolean(
      sanitizedValues &&
        sanitizedValues.verificationStatus === 'VERIFIED' &&
        sanitizedValues.registrationStatus === 'ACTIVE' &&
        !('password' in sanitizedValues) &&
        !('accessToken' in sanitizedValues) &&
        !('evidenceFile' in sanitizedValues) &&
        !('documentUrls' in sanitizedValues) &&
        !('nationalIdNumber' in sanitizedValues)
    ),
    'Test 13.5: sanitizeAuditValueMap strips sensitive/private keys and preserves safe primitive values'
  );

  assert(
    REGISTRY_VERIFICATION_STATUSES.length === 7 &&
      REGISTRY_REGISTRATION_STATUSES.length === 4 &&
      VERIFICATION_EVIDENCE_STATUSES.length === 4 &&
      REGISTRY_AUDIT_EVENT_TYPES.length === 22,
    'Test 13.6: All status and audit event constant arrays match exact V2.1 Phase 1A + Phase 1C.1 + Phase 1D Step 2 counts'
  );

  console.log('\n====================================================================');
  console.log(
    `  SUMMARY: ${passedTests}/${totalTests} PASSED | ${failedTests} FAILED`
  );
  console.log('====================================================================\n');

  if (failedTests > 0) {
    process.exit(1);
  }
}

runPhase1ATests().catch((err) => {
  console.error('Unhandled error in Phase 1A test suite:', err);
  process.exit(1);
});
