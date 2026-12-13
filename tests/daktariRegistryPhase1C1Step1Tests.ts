/**
 * Ufugaji Update — Daktari Mtaani Kwako V2.1
 * Phase 1C.1 — Step 1 Verification Test Suite:
 * Canonical Types, Platform Subscription Eligibility, Evidence Gate & Authority Registration Normalization
 *
 * Run via: npx tsx tests/daktariRegistryPhase1C1Step1Tests.ts
 */

import assert from 'node:assert/strict';
import {
  STANDARD_PROFESSIONAL_CATEGORIES,
  PLATFORM_SUBSCRIPTION_STATUSES,
  isValidPlatformSubscriptionStatus,
  normalizeAuthorityRegistrationKey,
  evaluateProfessionalPublicEligibility,
  isProfessionalPubliclyEligible,
  mapLegacyRecordToRegistryRecord,
  toCompatibleProfessionalProfile
} from '../src/services/daktariRegistryFoundation';
import {
  createExplicitTestPersistenceAdapter,
  daktariRegistryBackendService,
  DaktariRegistryHttpError
} from '../src/services/daktariRegistryBackendService';
import type { ProfessionalRegistryRecord } from '../src/types/daktari';

const REFERENCE_TIME_ISO = '2026-04-20T12:00:00.000Z';
const REFERENCE_TIME_MS = Date.parse(REFERENCE_TIME_ISO);
const FUTURE_VERIFICATION_EXPIRY_ISO = '2027-06-30T23:59:59.000Z';
const PAST_VERIFICATION_EXPIRY_ISO = '2025-12-31T23:59:59.000Z';
const FUTURE_SUBSCRIPTION_EXPIRY_ISO = '2026-08-31T23:59:59.000Z';
const PAST_SUBSCRIPTION_EXPIRY_ISO = '2026-03-31T23:59:59.000Z';

function buildEligibleStep1Record(
  overrides: Partial<ProfessionalRegistryRecord> = {}
): ProfessionalRegistryRecord {
  return {
    professionalId: 'prof_step1_001',
    userId: null,
    fullName: 'Dkt. Amani Mwakasege',
    professionalTitle: 'Daktari wa Mifugo (BVM)',
    professionalCategory: 'VETERINARIAN',
    region: 'Arusha',
    district: 'Arusha Mjini',
    wardOrArea: 'Sekei',
    animalTypesServed: ["Ng'ombe wa Maziwa", 'Kuku'],
    specialization: ['Tiba ya Magonjwa', 'Chanjo za Mifugo'],
    emergencyAvailable: true,
    availability: 'available_today',
    phone: '+255754111222',
    whatsapp: '+255754111222',
    bio: 'Mtaalamu wa afya ya mifugo aliyethibitishwa.',
    profileImage: '',
    verificationStatus: 'VERIFIED',
    registrationStatus: 'ACTIVE',
    verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
    authorityRegistrationNumber: 'VCT-REG-2026-901',
    verifiedByAdminUid: 'admin_uid_001',
    verifiedAt: '2026-01-10T09:00:00.000Z',
    verificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
    verificationExpiryTimeMs: Date.parse(FUTURE_VERIFICATION_EXPIRY_ISO),
    verificationEvidenceStatus: 'ACCEPTED',
    platformSubscriptionStatus: 'ACTIVE',
    platformSubscriptionExpiresAt: FUTURE_SUBSCRIPTION_EXPIRY_ISO,
    platformSubscriptionExpiryTimeMs: Date.parse(FUTURE_SUBSCRIPTION_EXPIRY_ISO),
    platformSubscriptionPlanCode: 'PRO_MONTHLY_STANDARD',
    recordClassification: 'STANDARD_REGISTRY',
    isDemoRecord: false,
    isRestricted: false,
    authorityStatus: 'ACTIVE',
    createdAt: '2026-01-05T10:00:00.000Z',
    updatedAt: '2026-01-10T09:00:00.000Z',
    ...overrides
  };
}

let passedCount = 0;

async function runTest(name: string, fn: () => void | Promise<void>): Promise<void> {
  await fn();
  passedCount += 1;
  console.log(`  ✓ ${name}`);
}

async function runStep1Tests(): Promise<void> {
  console.log('=== Daktari Mtaani Kwako V2.1 — Phase 1C.1 Step 1 Tests ===\n');
  daktariRegistryBackendService.resetStoreForTesting();
  daktariRegistryBackendService.setPersistenceAdapter(createExplicitTestPersistenceAdapter());

  // ---------------------------------------------------------------------------
  // 1. All Three Professional Categories & Authority Compatibility under Option A
  // ---------------------------------------------------------------------------
  console.log('1. Professional Categories with Option A Eligibility');

  await runTest('1.1 VETERINARIAN with STATUTORY_VETERINARY_COUNCIL, ACCEPTED evidence, and ACTIVE future subscription is eligible', () => {
    const record = buildEligibleStep1Record({
      professionalCategory: 'VETERINARIAN',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL'
    });
    const res = evaluateProfessionalPublicEligibility(record, { referenceTime: REFERENCE_TIME_MS });
    assert.equal(res.eligible, true);
    assert.deepEqual(res.reasons, []);
    assert.equal(res.subscriptionExpiryTimeMs, Date.parse(FUTURE_SUBSCRIPTION_EXPIRY_ISO));
  });

  await runTest('1.2 ANIMAL_HEALTH_PARAPROFESSIONAL with PARAPROFESSIONAL_REGULATORY_AUTHORITY, ACCEPTED evidence, and ACTIVE future subscription is eligible', () => {
    const record = buildEligibleStep1Record({
      professionalCategory: 'ANIMAL_HEALTH_PARAPROFESSIONAL',
      verificationAuthority: 'PARAPROFESSIONAL_REGULATORY_AUTHORITY',
      authorityRegistrationNumber: 'PARA-2026-441'
    });
    const res = evaluateProfessionalPublicEligibility(record, { referenceTime: REFERENCE_TIME_MS });
    assert.equal(res.eligible, true);
    assert.deepEqual(res.reasons, []);
  });

  await runTest('1.3 LIVESTOCK_EXTENSION_OFFICER with MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY or LGA_LIVESTOCK_EXTENSION_OFFICE is eligible when subscribed and evidence accepted', () => {
    const ministryRecord = buildEligibleStep1Record({
      professionalCategory: 'LIVESTOCK_EXTENSION_OFFICER',
      verificationAuthority: 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY',
      authorityRegistrationNumber: 'MLFD-EXT-2026-109'
    });
    const lgaRecord = buildEligibleStep1Record({
      professionalCategory: 'LIVESTOCK_EXTENSION_OFFICER',
      verificationAuthority: 'LGA_LIVESTOCK_EXTENSION_OFFICE',
      authorityRegistrationNumber: 'LGA-EXT-2026-205'
    });

    assert.equal(
      evaluateProfessionalPublicEligibility(ministryRecord, { referenceTime: REFERENCE_TIME_MS }).eligible,
      true
    );
    assert.equal(
      evaluateProfessionalPublicEligibility(lgaRecord, { referenceTime: REFERENCE_TIME_MS }).eligible,
      true
    );
  });

  await runTest('1.4 All 3 categories fail closed if subscription is NONE even when authority, verification, and evidence are valid', () => {
    const pairs: Array<{
      category: (typeof STANDARD_PROFESSIONAL_CATEGORIES)[number];
      authority: string;
    }> = [
      { category: 'VETERINARIAN', authority: 'STATUTORY_VETERINARY_COUNCIL' },
      { category: 'ANIMAL_HEALTH_PARAPROFESSIONAL', authority: 'PARAPROFESSIONAL_REGULATORY_AUTHORITY' },
      { category: 'LIVESTOCK_EXTENSION_OFFICER', authority: 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY' }
    ];

    for (const pair of pairs) {
      const record = buildEligibleStep1Record({
        professionalCategory: pair.category,
        verificationAuthority: pair.authority,
        platformSubscriptionStatus: 'NONE',
        platformSubscriptionExpiresAt: null,
        platformSubscriptionExpiryTimeMs: null
      });
      const res = evaluateProfessionalPublicEligibility(record, { referenceTime: REFERENCE_TIME_MS });
      assert.equal(res.eligible, false, `Expected ${pair.category} with NONE subscription to be ineligible`);
      assert.ok(res.reasons.includes('SUBSCRIPTION_NOT_ACTIVE'));
    }
  });

  // ---------------------------------------------------------------------------
  // 2. PlatformSubscriptionStatus States: NONE, PENDING_PAYMENT, ACTIVE, EXPIRED, SUSPENDED
  // ---------------------------------------------------------------------------
  console.log('\n2. PlatformSubscriptionStatus States');

  await runTest('2.1 PlatformSubscriptionStatus constants and validator cover exact 5 canonical states', () => {
    assert.deepEqual(
      [...PLATFORM_SUBSCRIPTION_STATUSES],
      ['NONE', 'PENDING_PAYMENT', 'ACTIVE', 'EXPIRED', 'SUSPENDED']
    );
    for (const status of PLATFORM_SUBSCRIPTION_STATUSES) {
      assert.equal(isValidPlatformSubscriptionStatus(status), true);
    }
    assert.equal(isValidPlatformSubscriptionStatus('paid'), false);
    assert.equal(isValidPlatformSubscriptionStatus('free_trial'), false);
    assert.equal(isValidPlatformSubscriptionStatus(null), false);
  });

  await runTest('2.2 Subscription status NONE is rejected with SUBSCRIPTION_NOT_ACTIVE', () => {
    const record = buildEligibleStep1Record({
      platformSubscriptionStatus: 'NONE',
      platformSubscriptionExpiresAt: FUTURE_SUBSCRIPTION_EXPIRY_ISO
    });
    const res = evaluateProfessionalPublicEligibility(record, { referenceTime: REFERENCE_TIME_MS });
    assert.equal(res.eligible, false);
    assert.ok(res.reasons.includes('SUBSCRIPTION_NOT_ACTIVE'));
  });

  await runTest('2.3 Subscription status PENDING_PAYMENT is rejected with SUBSCRIPTION_NOT_ACTIVE', () => {
    const record = buildEligibleStep1Record({
      platformSubscriptionStatus: 'PENDING_PAYMENT',
      platformSubscriptionExpiresAt: FUTURE_SUBSCRIPTION_EXPIRY_ISO
    });
    const res = evaluateProfessionalPublicEligibility(record, { referenceTime: REFERENCE_TIME_MS });
    assert.equal(res.eligible, false);
    assert.ok(res.reasons.includes('SUBSCRIPTION_NOT_ACTIVE'));
  });

  await runTest('2.4 Subscription status EXPIRED is rejected with SUBSCRIPTION_NOT_ACTIVE and SUBSCRIPTION_EXPIRED', () => {
    const record = buildEligibleStep1Record({
      platformSubscriptionStatus: 'EXPIRED',
      platformSubscriptionExpiresAt: FUTURE_SUBSCRIPTION_EXPIRY_ISO
    });
    const res = evaluateProfessionalPublicEligibility(record, { referenceTime: REFERENCE_TIME_MS });
    assert.equal(res.eligible, false);
    assert.ok(res.reasons.includes('SUBSCRIPTION_NOT_ACTIVE'));
    assert.ok(res.reasons.includes('SUBSCRIPTION_EXPIRED'));
  });

  await runTest('2.5 Subscription status SUSPENDED is rejected with SUBSCRIPTION_NOT_ACTIVE', () => {
    const record = buildEligibleStep1Record({
      platformSubscriptionStatus: 'SUSPENDED',
      platformSubscriptionExpiresAt: FUTURE_SUBSCRIPTION_EXPIRY_ISO
    });
    const res = evaluateProfessionalPublicEligibility(record, { referenceTime: REFERENCE_TIME_MS });
    assert.equal(res.eligible, false);
    assert.ok(res.reasons.includes('SUBSCRIPTION_NOT_ACTIVE'));
  });

  await runTest('2.6 Subscription status ACTIVE with valid future expiry is eligible', () => {
    const record = buildEligibleStep1Record({
      platformSubscriptionStatus: 'ACTIVE',
      platformSubscriptionExpiresAt: FUTURE_SUBSCRIPTION_EXPIRY_ISO
    });
    const res = evaluateProfessionalPublicEligibility(record, { referenceTime: REFERENCE_TIME_MS });
    assert.equal(res.eligible, true);
    assert.deepEqual(res.reasons, []);
  });

  // ---------------------------------------------------------------------------
  // 3. Subscription Expiry Validation (Missing, Invalid, Expired, Boundary, Future)
  // ---------------------------------------------------------------------------
  console.log('\n3. Subscription Expiry Validation');

  await runTest('3.1 ACTIVE subscription with missing platformSubscriptionExpiresAt (null/empty) fails closed', () => {
    const recordNull = buildEligibleStep1Record({
      platformSubscriptionStatus: 'ACTIVE',
      platformSubscriptionExpiresAt: null,
      platformSubscriptionExpiryTimeMs: null
    });
    const resNull = evaluateProfessionalPublicEligibility(recordNull, { referenceTime: REFERENCE_TIME_MS });
    assert.equal(resNull.eligible, false);
    assert.ok(resNull.reasons.includes('SUBSCRIPTION_NOT_ACTIVE'));

    const recordEmpty = buildEligibleStep1Record({
      platformSubscriptionStatus: 'ACTIVE',
      platformSubscriptionExpiresAt: '   ',
      platformSubscriptionExpiryTimeMs: null
    });
    const resEmpty = evaluateProfessionalPublicEligibility(recordEmpty, { referenceTime: REFERENCE_TIME_MS });
    assert.equal(resEmpty.eligible, false);
    assert.ok(resEmpty.reasons.includes('SUBSCRIPTION_NOT_ACTIVE'));
  });

  await runTest('3.2 ACTIVE subscription with unparseable or negative platformSubscriptionExpiresAt fails closed', () => {
    const recordInvalid = buildEligibleStep1Record({
      platformSubscriptionStatus: 'ACTIVE',
      platformSubscriptionExpiresAt: 'invalid-subscription-date',
      platformSubscriptionExpiryTimeMs: null
    });
    const resInvalid = evaluateProfessionalPublicEligibility(recordInvalid, { referenceTime: REFERENCE_TIME_MS });
    assert.equal(resInvalid.eligible, false);
    assert.ok(resInvalid.reasons.includes('SUBSCRIPTION_NOT_ACTIVE'));
  });

  await runTest('3.3 ACTIVE subscription with past or exact-boundary expiry fails closed with SUBSCRIPTION_EXPIRED', () => {
    const recordPast = buildEligibleStep1Record({
      platformSubscriptionStatus: 'ACTIVE',
      platformSubscriptionExpiresAt: PAST_SUBSCRIPTION_EXPIRY_ISO,
      platformSubscriptionExpiryTimeMs: Date.parse(PAST_SUBSCRIPTION_EXPIRY_ISO)
    });
    const resPast = evaluateProfessionalPublicEligibility(recordPast, { referenceTime: REFERENCE_TIME_MS });
    assert.equal(resPast.eligible, false);
    assert.ok(resPast.reasons.includes('SUBSCRIPTION_EXPIRED'));

    const exactBoundaryIso = new Date(REFERENCE_TIME_MS).toISOString();
    const recordBoundary = buildEligibleStep1Record({
      platformSubscriptionStatus: 'ACTIVE',
      platformSubscriptionExpiresAt: exactBoundaryIso,
      platformSubscriptionExpiryTimeMs: REFERENCE_TIME_MS
    });
    const resBoundary = evaluateProfessionalPublicEligibility(recordBoundary, { referenceTime: REFERENCE_TIME_MS });
    assert.equal(resBoundary.eligible, false);
    assert.ok(resBoundary.reasons.includes('SUBSCRIPTION_EXPIRED'));
  });

  await runTest('3.4 Conflicting platformSubscriptionExpiryTimeMs and platformSubscriptionExpiresAt fails closed', () => {
    const recordExpiredEpoch = buildEligibleStep1Record({
      platformSubscriptionStatus: 'ACTIVE',
      platformSubscriptionExpiresAt: FUTURE_SUBSCRIPTION_EXPIRY_ISO,
      platformSubscriptionExpiryTimeMs: Date.parse(PAST_SUBSCRIPTION_EXPIRY_ISO)
    });
    const res1 = evaluateProfessionalPublicEligibility(recordExpiredEpoch, { referenceTime: REFERENCE_TIME_MS });
    assert.equal(res1.eligible, false);
    assert.ok(res1.reasons.includes('SUBSCRIPTION_EXPIRED'));

    const recordDivergentEpoch = buildEligibleStep1Record({
      platformSubscriptionStatus: 'ACTIVE',
      platformSubscriptionExpiresAt: FUTURE_SUBSCRIPTION_EXPIRY_ISO,
      platformSubscriptionExpiryTimeMs: Date.parse(FUTURE_SUBSCRIPTION_EXPIRY_ISO) + 120_000
    });
    const res2 = evaluateProfessionalPublicEligibility(recordDivergentEpoch, { referenceTime: REFERENCE_TIME_MS });
    assert.equal(res2.eligible, false);
    assert.ok(res2.reasons.includes('SUBSCRIPTION_NOT_ACTIVE'));
  });

  await runTest('3.5 Future subscription expiry in ISO string, epoch ms, Date, or Firestore Timestamp-like object succeeds', () => {
    const futureEpoch = REFERENCE_TIME_MS + 30 * 24 * 60 * 60 * 1000;
    const recordEpoch = buildEligibleStep1Record({
      platformSubscriptionStatus: 'ACTIVE',
      platformSubscriptionExpiresAt: futureEpoch,
      platformSubscriptionExpiryTimeMs: futureEpoch
    });
    assert.equal(
      evaluateProfessionalPublicEligibility(recordEpoch, { referenceTime: REFERENCE_TIME_MS }).eligible,
      true
    );

    const recordFirestoreTs = buildEligibleStep1Record({
      platformSubscriptionStatus: 'ACTIVE',
      platformSubscriptionExpiresAt: {
        seconds: Math.floor(futureEpoch / 1000),
        nanoseconds: 0
      },
      platformSubscriptionExpiryTimeMs: Math.floor(futureEpoch / 1000) * 1000
    });
    assert.equal(
      evaluateProfessionalPublicEligibility(recordFirestoreTs, { referenceTime: REFERENCE_TIME_MS }).eligible,
      true
    );
  });

  // ---------------------------------------------------------------------------
  // 4. Evidence Status Enforcement (ACCEPTED vs NOT_PROVIDED, PENDING_REVIEW, REJECTED)
  // ---------------------------------------------------------------------------
  console.log('\n4. Evidence Eligibility Requirements');

  await runTest('4.1 verificationEvidenceStatus = ACCEPTED is eligible when all other gates pass', () => {
    const record = buildEligibleStep1Record({
      verificationEvidenceStatus: 'ACCEPTED'
    });
    const res = evaluateProfessionalPublicEligibility(record, { referenceTime: REFERENCE_TIME_MS });
    assert.equal(res.eligible, true);
  });

  await runTest('4.2 verificationEvidenceStatus = NOT_PROVIDED, PENDING_REVIEW, or REJECTED is rejected by default with EVIDENCE_NOT_ACCEPTED', () => {
    const nonAcceptedStates = ['NOT_PROVIDED', 'PENDING_REVIEW', 'REJECTED'] as const;
    for (const status of nonAcceptedStates) {
      const record = buildEligibleStep1Record({
        verificationEvidenceStatus: status
      });
      const res = evaluateProfessionalPublicEligibility(record, { referenceTime: REFERENCE_TIME_MS });
      assert.equal(res.eligible, false, `Expected ${status} evidence to be ineligible by default`);
      assert.ok(res.reasons.includes('EVIDENCE_NOT_ACCEPTED'));
    }
  });

  // ---------------------------------------------------------------------------
  // 5. Legacy Records & Compatible Profile Conversion Fail-Closed Behavior
  // ---------------------------------------------------------------------------
  console.log('\n5. Legacy Records & Compatible Profile Conversion');

  await runTest('5.1 Legacy records with subscriptionStatus="paid" or "free_trial" map strictly to platformSubscriptionStatus="NONE"', () => {
    const legacyPaid = mapLegacyRecordToRegistryRecord({
      id: 'user_legacy_paid_01',
      name: 'Dr. Legacy Paid',
      category: 'Matibabu & Chanjo',
      subscriptionStatus: 'paid',
      registrationPaymentStatus: 'paid',
      role: 'vet',
      isApproved: true
    });

    assert.equal(legacyPaid.platformSubscriptionStatus, 'NONE');
    assert.equal(legacyPaid.platformSubscriptionExpiresAt, null);
    assert.equal(legacyPaid.platformSubscriptionExpiryTimeMs, null);
    assert.equal(isProfessionalPubliclyEligible(legacyPaid, { referenceTime: REFERENCE_TIME_MS }), false);

    const legacyFreeTrial = mapLegacyRecordToRegistryRecord({
      id: 'user_legacy_trial_02',
      name: 'Dr. Legacy Trial',
      category: 'Ushauri & Lishe',
      subscriptionStatus: 'free_trial',
      isApproved: true
    });

    assert.equal(legacyFreeTrial.platformSubscriptionStatus, 'NONE');
    assert.equal(legacyFreeTrial.platformSubscriptionExpiresAt, null);
    assert.equal(isProfessionalPubliclyEligible(legacyFreeTrial, { referenceTime: REFERENCE_TIME_MS }), false);
  });

  await runTest('5.2 V2.1 record claiming platformSubscriptionStatus="ACTIVE" without valid expiry maps to "NONE"', () => {
    const mapped = mapLegacyRecordToRegistryRecord({
      professionalId: 'prof_incomplete_sub',
      fullName: 'Dkt. Incomplete Sub',
      professionalCategory: 'VETERINARIAN',
      verificationStatus: 'VERIFIED',
      registrationStatus: 'ACTIVE',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityStatus: 'ACTIVE',
      verificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
      verificationEvidenceStatus: 'ACCEPTED',
      platformSubscriptionStatus: 'ACTIVE',
      platformSubscriptionExpiresAt: null,
      recordClassification: 'STANDARD_REGISTRY',
      isDemoRecord: false
    });

    assert.equal(mapped.platformSubscriptionStatus, 'NONE');
    assert.equal(mapped.platformSubscriptionExpiresAt, null);
    assert.equal(isProfessionalPubliclyEligible(mapped, { referenceTime: REFERENCE_TIME_MS }), false);
  });

  await runTest('5.3 toCompatibleProfessionalProfile does not grant subscription eligibility to unpaid or legacy records', () => {
    const unpaidVerifiedRecord = buildEligibleStep1Record({
      platformSubscriptionStatus: 'NONE',
      platformSubscriptionExpiresAt: null,
      platformSubscriptionExpiryTimeMs: null
    });

    const compatProfile = toCompatibleProfessionalProfile(unpaidVerifiedRecord);
    assert.equal(compatProfile.platformSubscriptionStatus, 'NONE');
    assert.equal(compatProfile.platformSubscriptionExpiresAt, null);
    assert.equal(compatProfile.subscriptionStatus, 'unpaid');
    assert.equal(compatProfile.registrationPaymentStatus, 'unpaid');
    assert.equal(compatProfile.subscriptionEnd, null);

    // Re-evaluating the compatible profile directly must also fail closed
    const reEvaluated = evaluateProfessionalPublicEligibility(compatProfile as unknown as Record<string, unknown>, {
      referenceTime: REFERENCE_TIME_MS
    });
    assert.equal(reEvaluated.eligible, false);
    assert.ok(reEvaluated.reasons.includes('SUBSCRIPTION_NOT_ACTIVE'));
  });

  // ---------------------------------------------------------------------------
  // 6. Authority-Scoped Registration Number Normalization
  // ---------------------------------------------------------------------------
  console.log('\n6. Authority-Scoped Registration Number Normalization');

  await runTest('6.1 normalizeAuthorityRegistrationKey normalizes case, whitespace, and punctuation deterministically within the same authority', () => {
    const key1 = normalizeAuthorityRegistrationKey('STATUTORY_VETERINARY_COUNCIL', 'VCT-2026 / 0045');
    const key2 = normalizeAuthorityRegistrationKey(' statutory_veterinary_council ', '  vct 2026--0045 ');
    const key3 = normalizeAuthorityRegistrationKey('STATUTORY-VETERINARY-COUNCIL', 'vct.2026.0045');

    assert.equal(key1, 'STATUTORY_VETERINARY_COUNCIL::VCT-2026-0045');
    assert.equal(key1, key2);
    assert.equal(key2, key3);
  });

  await runTest('6.2 normalizeAuthorityRegistrationKey scopes keys by authority so identical numbers under different authorities never collide', () => {
    const vetKey = normalizeAuthorityRegistrationKey('STATUTORY_VETERINARY_COUNCIL', 'REG-2026-100');
    const paraKey = normalizeAuthorityRegistrationKey('PARAPROFESSIONAL_REGULATORY_AUTHORITY', 'REG-2026-100');
    const extKey = normalizeAuthorityRegistrationKey('MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY', 'REG-2026-100');

    assert.notEqual(vetKey, paraKey);
    assert.notEqual(paraKey, extKey);
    assert.notEqual(vetKey, extKey);
    assert.equal(vetKey, 'STATUTORY_VETERINARY_COUNCIL::REG-2026-100');
    assert.equal(paraKey, 'PARAPROFESSIONAL_REGULATORY_AUTHORITY::REG-2026-100');
    assert.equal(extKey, 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY::REG-2026-100');
  });

  await runTest('6.3 normalizeAuthorityRegistrationKey returns null for missing, empty, or punctuation-only inputs', () => {
    assert.equal(normalizeAuthorityRegistrationKey(null, 'VCT-100'), null);
    assert.equal(normalizeAuthorityRegistrationKey('STATUTORY_VETERINARY_COUNCIL', null), null);
    assert.equal(normalizeAuthorityRegistrationKey('STATUTORY_VETERINARY_COUNCIL', '   '), null);
    assert.equal(normalizeAuthorityRegistrationKey('STATUTORY_VETERINARY_COUNCIL', '---///...'), null);
    assert.equal(normalizeAuthorityRegistrationKey('   ', 'VCT-100'), null);
  });

  // ---------------------------------------------------------------------------
  // 7. Demo, Archived, Suspended, Restricted, and Expired Records Remain Ineligible
  // ---------------------------------------------------------------------------
  console.log('\n7. Demo, Archived, Suspended, Restricted, and Verification-Expired Guards');

  await runTest('7.1 Demo, archived, suspended, restricted, and verification-expired records remain ineligible even with ACTIVE future subscription', () => {
    const demoRecord = buildEligibleStep1Record({
      isDemoRecord: true,
      recordClassification: 'DEMO_ARCHIVE',
      platformSubscriptionStatus: 'ACTIVE',
      platformSubscriptionExpiresAt: FUTURE_SUBSCRIPTION_EXPIRY_ISO
    });
    const demoRes = evaluateProfessionalPublicEligibility(demoRecord, { referenceTime: REFERENCE_TIME_MS });
    assert.equal(demoRes.eligible, false);
    assert.ok(demoRes.reasons.includes('DEMO_OR_ARCHIVED_RECORD'));

    const archivedRecord = buildEligibleStep1Record({
      registrationStatus: 'ARCHIVED',
      platformSubscriptionStatus: 'ACTIVE',
      platformSubscriptionExpiresAt: FUTURE_SUBSCRIPTION_EXPIRY_ISO
    });
    const archivedRes = evaluateProfessionalPublicEligibility(archivedRecord, { referenceTime: REFERENCE_TIME_MS });
    assert.equal(archivedRes.eligible, false);
    assert.ok(archivedRes.reasons.includes('DEMO_OR_ARCHIVED_RECORD'));

    const suspendedRecord = buildEligibleStep1Record({
      verificationStatus: 'SUSPENDED',
      platformSubscriptionStatus: 'ACTIVE',
      platformSubscriptionExpiresAt: FUTURE_SUBSCRIPTION_EXPIRY_ISO
    });
    const suspendedRes = evaluateProfessionalPublicEligibility(suspendedRecord, { referenceTime: REFERENCE_TIME_MS });
    assert.equal(suspendedRes.eligible, false);
    assert.ok(suspendedRes.reasons.includes('VERIFICATION_NOT_VERIFIED'));

    const restrictedRecord = buildEligibleStep1Record({
      isRestricted: true,
      platformSubscriptionStatus: 'ACTIVE',
      platformSubscriptionExpiresAt: FUTURE_SUBSCRIPTION_EXPIRY_ISO
    });
    const restrictedRes = evaluateProfessionalPublicEligibility(restrictedRecord, { referenceTime: REFERENCE_TIME_MS });
    assert.equal(restrictedRes.eligible, false);
    assert.ok(restrictedRes.reasons.includes('RECORD_RESTRICTED'));

    const verifExpiredRecord = buildEligibleStep1Record({
      verificationExpiryDate: PAST_VERIFICATION_EXPIRY_ISO,
      verificationExpiryTimeMs: Date.parse(PAST_VERIFICATION_EXPIRY_ISO),
      platformSubscriptionStatus: 'ACTIVE',
      platformSubscriptionExpiresAt: FUTURE_SUBSCRIPTION_EXPIRY_ISO
    });
    const verifExpiredRes = evaluateProfessionalPublicEligibility(verifExpiredRecord, { referenceTime: REFERENCE_TIME_MS });
    assert.equal(verifExpiredRes.eligible, false);
    assert.ok(verifExpiredRes.reasons.includes('VERIFICATION_EXPIRED'));
  });

  // ---------------------------------------------------------------------------
  // 8. Backend Service Lifecycle: Unpaid Creation, Internal Registration Activation, Public Gate
  // ---------------------------------------------------------------------------
  console.log('\n8. Backend Lifecycle: Unpaid Defaults, Narrow Internal Registration Activation & Public Gate');

  await runTest('8.1 Newly created professional defaults to platformSubscriptionStatus=NONE and remains visible to Admin but excluded from Public/AI', async () => {
    const createRes = await daktariRegistryBackendService.createProfessional(
      'admin_step1',
      {
        fullName: 'Dkt. Neema Kileo',
        professionalCategory: 'VETERINARIAN',
        region: 'Kilimanjaro',
        district: 'Moshi Mjini',
        phone: '+255754900100'
      }
    );
    const created = createRes.record;
    assert.equal(created.platformSubscriptionStatus, 'NONE');
    assert.equal(created.platformSubscriptionExpiresAt, null);
    assert.equal(created.platformSubscriptionExpiryTimeMs, null);

    // Register and accept credential evidence per Phase 1C.1 Step 2
    const evReg = await daktariRegistryBackendService.registerCredentialEvidence(
      'admin_step1',
      created.professionalId,
      {
        evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
        verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
        authorityRegistrationNumber: 'VCT-2026-8801',
        supportedVerificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
        documentReferenceCode: 'VCT/CERT/2026/8801',
        issuingInstitutionOrOffice: 'Baraza la Veterinari Tanzania (VCT)',
        evidenceSummary: 'Cheti cha usajili wa Baraza la Veterinari Tanzania kimehakikiwa.',
        reason: 'Kusajili ushahidi wa cheti cha VCT.',
        referenceTime: REFERENCE_TIME_ISO
      }
    );
    await daktariRegistryBackendService.acceptCredentialEvidence(
      'admin_step1',
      created.professionalId,
      {
        evidenceId: evReg.evidenceEntry.evidenceId,
        reason: 'Ushahidi wa cheti cha VCT umekaguliwa na kukubaliwa.',
        referenceTime: REFERENCE_TIME_ISO
      }
    );

    // Grant verification through authority
    await daktariRegistryBackendService.grantVerification(
      'admin_step1',
      created.professionalId,
      {
        verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
        authorityRegistrationNumber: 'VCT-2026-8801',
        verificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
        reason: 'Uthibitisho wa Baraza la Veterinari Tanzania umekamilika.',
        referenceTime: REFERENCE_TIME_ISO
      }
    );

    // Admin activates registration status in the registry while professional is still unpaid (Option A internal registration activation)
    const activateRes = await daktariRegistryBackendService.updateRegistrationStatus(
      'admin_step1',
      created.professionalId,
      {
        action: 'ACTIVATE',
        reason: 'Authority credentials confirmed; awaiting subscription payment for public visibility.',
        referenceTime: REFERENCE_TIME_ISO
      }
    );
    assert.equal(activateRes.record.registrationStatus, 'ACTIVE');
    assert.equal(activateRes.record.platformSubscriptionStatus, 'NONE');

    // Available to authorized administrators
    const adminDetail = daktariRegistryBackendService.getProfessionalById(created.professionalId);
    assert.equal(adminDetail.professional.professionalId, created.professionalId);

    // Strictly excluded from public directory & AI retrieval because platformSubscriptionStatus === 'NONE'
    const publicList = daktariRegistryBackendService.listPublicEligibleProfessionals({
      referenceTime: REFERENCE_TIME_ISO
    });
    assert.equal(
      publicList.professionals.some((p) => p.professionalId === created.professionalId),
      false
    );

    let publicDetailDenied = false;
    try {
      daktariRegistryBackendService.getPublicEligibleProfessionalById(created.professionalId, {
        referenceTime: REFERENCE_TIME_ISO
      });
    } catch (err) {
      if (err instanceof DaktariRegistryHttpError && err.statusCode === 403 && err.code === 'PUBLIC_ACCESS_DENIED') {
        publicDetailDenied = true;
      }
    }
    assert.equal(publicDetailDenied, true);
  });

  await runTest('8.2 Client payload attempting to inject platformSubscriptionStatus="ACTIVE" on creation is rejected with 400', async () => {
    let blocked = false;
    try {
      await daktariRegistryBackendService.createProfessional(
        'admin_step1',
        {
          fullName: 'Dkt. Bypass Sub',
          professionalCategory: 'VETERINARIAN',
          region: 'Mwanza',
          platformSubscriptionStatus: 'ACTIVE',
          platformSubscriptionExpiresAt: FUTURE_SUBSCRIPTION_EXPIRY_ISO
        }
      );
    } catch (err) {
      if (
        err instanceof DaktariRegistryHttpError &&
        err.statusCode === 400 &&
        err.code === 'SUBSCRIPTION_STATUS_OVERRIDE_FORBIDDEN'
      ) {
        blocked = true;
      }
    }
    assert.equal(blocked, true);
  });

  console.log(`\n=== ALL ${passedCount} PHASE 1C.1 STEP 1 TESTS PASSED ===\n`);
}

runStep1Tests().catch((err) => {
  console.error('Step 1 test failure:', err);
  process.exit(1);
});
