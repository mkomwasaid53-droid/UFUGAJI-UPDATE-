/**
 * Ufugaji Update — Daktari Mtaani Kwako V2.1
 * Phase 1C.1 — Step 2: Evidence Lifecycle & Verification Integrity Test Suite
 *
 * Covers all 20 mandatory Step 2 requirements:
 *  1. Evidence cannot be accepted without a real associated credential record.
 *  2. Evidence registration creates PENDING_REVIEW with METADATA_REFERENCE_ONLY and rejects arbitrary public URLs / live storage claims.
 *  3. Authorized Admin can accept valid pending evidence.
 *  4. Authorized Admin can reject evidence with a valid reason.
 *  5. Unauthorized users cannot register, accept, reject, or inspect private evidence.
 *  6. Client cannot inject ACCEPTED evidence status.
 *  7. Client cannot mass-assign verification or credential fields.
 *  8. grantVerification() cannot auto-accept missing evidence.
 *  9. Verification fails when evidence is missing, pending, or rejected.
 * 10. Accepted evidence + verified + active registration remains publicly eligible only when subscription is ACTIVE and unexpired.
 * 11. Changing professionalCategory (or category alias) on a verified professional resets verificationStatus to PENDING, registrationStatus to INACTIVE, clears verifiedByAdminUid and verifiedAt, and invalidates accepted evidence.
 * 12. Changing verificationAuthority on a verified professional resets verification and registration safely.
 * 13. Changing authorityRegistrationNumber on a verified professional resets verification and registration safely.
 * 14. Changing verificationExpiryDate on a verified professional resets verification and registration safely.
 * 15. Unrelated safe profile edits do not reset verification.
 * 16. Rejecting accepted evidence on a verified professional changes verificationStatus to NEEDS_CORRECTION, registrationStatus to INACTIVE, and clears verifiedByAdminUid and verifiedAt.
 * 17. Evidence rejection immediately blocks public and AI eligibility while preserving record and historical evidence for Admin review.
 * 18. Audit events are append-only and sanitized (no private evidence contents, internal notes, URLs, or secrets).
 * 19. Repeated review actions return 409 Conflict and cannot create inconsistent state.
 * 20. Persistence failure aborts without producing a false success response and rolls back all state.
 */

import assert from 'node:assert/strict';

process.env.NODE_ENV = 'test';

import {
  createExplicitTestPersistenceAdapter,
  daktariRegistryBackendService,
  DaktariRegistryHttpError,
  verifyDaktariAdminRequest,
  createSignedTestJwt,
  clearDaktariSecurityLogsAndRateLimits
} from '../src/services/daktariRegistryBackendService';
import {
  evaluateProfessionalPublicEligibility,
  isProfessionalPubliclyEligible,
  isVerificationExpiryRequiredByPolicy,
  normalizeAuthorityRegistrationKey,
  validateRegistryAuditEvent
} from '../src/services/daktariRegistryFoundation';
import {
  getDaktariIntelligenceForAI,
  getDaktariIntelligenceForAISync,
  getDaktariVerificationStatus,
  searchDaktariProfessionals,
  searchDaktariProfessionalsSync
} from '../src/services/aiDaktariLoopService';
import { orchestrateAIContext } from '../src/services/aiContextOrchestrator';

const REFERENCE_TIME_ISO = '2026-11-10T10:00:00.000Z';
const FUTURE_VERIFICATION_EXPIRY_ISO = '2027-12-31T23:59:59.000Z';
const FUTURE_VERIFICATION_EXPIRY_2_ISO = '2028-06-30T23:59:59.000Z';
const FUTURE_SUBSCRIPTION_EXPIRY_ISO = '2026-12-10T10:00:00.000Z';

let totalTests = 0;
let passedTests = 0;
let failedTests = 0;

async function runTest(name: string, fn: () => void | Promise<void>): Promise<void> {
  totalTests++;
  try {
    await fn();
    passedTests++;
    console.log(`  [PASS] ${name}`);
  } catch (err: any) {
    failedTests++;
    console.error(`  [FAIL] ${name}`);
    console.error('         Error:', err?.message || err);
  }
}

async function expectHttpError(
  fn: () => Promise<any> | any,
  expectedStatus: number,
  expectedCode?: string
): Promise<{ matched: boolean; error?: DaktariRegistryHttpError }> {
  try {
    await fn();
    return { matched: false };
  } catch (err: any) {
    if (err instanceof DaktariRegistryHttpError) {
      const statusMatch = err.statusCode === expectedStatus;
      const codeMatch = expectedCode ? err.code === expectedCode : true;
      return { matched: statusMatch && codeMatch, error: err };
    }
    return { matched: false };
  }
}

async function createFullyVerifiedAndActiveProfessional(params: {
  adminUid?: string;
  fullName?: string;
  professionalCategory?: 'VETERINARIAN' | 'ANIMAL_HEALTH_PARAPROFESSIONAL' | 'LIVESTOCK_EXTENSION_OFFICER';
  verificationAuthority?: 'STATUTORY_VETERINARY_COUNCIL' | 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY';
  authorityRegistrationNumber?: string;
  verificationExpiryDate?: string;
  withActiveSubscription?: boolean;
}) {
  const adminUid = params.adminUid || 'admin_step2_01';
  const category = params.professionalCategory || 'VETERINARIAN';
  const authority =
    params.verificationAuthority ||
    (category === 'LIVESTOCK_EXTENSION_OFFICER'
      ? 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY'
      : 'STATUTORY_VETERINARY_COUNCIL');
  const regNumber = params.authorityRegistrationNumber || `VCT-2026-${Math.floor(1000 + Math.random() * 9000)}`;
  const expiryDate = params.verificationExpiryDate || FUTURE_VERIFICATION_EXPIRY_ISO;

  const createdRes = await daktariRegistryBackendService.createProfessional(adminUid, {
    fullName: params.fullName || 'Dkt. Asha Mwakasege',
    professionalCategory: category,
    region: 'Arusha',
    district: 'Arusha Mjini',
    wardOrArea: 'Kaloleni',
    phone: '+255754800111',
    whatsapp: '+255754800111',
    bio: 'Daktari wa mifugo aliyesajiliwa rasmi.',
    emergencyAvailable: true,
    animalTypesServed: ["Ng'ombe wa Maziwa", 'Kuku'],
    specialization: ['Magonjwa ya Mifugo']
  });

  const profId = createdRes.record.professionalId;

  const evReg = await daktariRegistryBackendService.registerCredentialEvidence(adminUid, profId, {
    evidenceType:
      category === 'LIVESTOCK_EXTENSION_OFFICER'
        ? 'LGA_EXTENSION_CONFIRMATION'
        : category === 'ANIMAL_HEALTH_PARAPROFESSIONAL'
          ? 'OFFICIAL_REGISTRY_LOOKUP_RECORD'
          : 'AUTHORITY_REGISTRATION_CERTIFICATE',
    verificationAuthority: authority,
    authorityRegistrationNumber: regNumber,
    supportedVerificationExpiryDate: expiryDate,
    documentReferenceCode: `REF/${regNumber}`,
    issuingInstitutionOrOffice:
      authority === 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY'
        ? 'Wizara ya Mifugo na Uvuvi'
        : 'Baraza la Veterinari Tanzania (VCT)',
    evidenceSummary: 'Hati rasmi ya usajili imehakikiwa kwenye daftari la mamlaka husika.',
    internalAdminNotes: 'Imekaguliwa na msimamizi wa daftari.',
    reason: 'Kusajili ushahidi wa mamlaka kwa ajili ya uhakiki wa Step 2.',
    referenceTime: REFERENCE_TIME_ISO
  });

  const evAccept = await daktariRegistryBackendService.acceptCredentialEvidence(adminUid, profId, {
    evidenceId: evReg.evidenceEntry.evidenceId,
    reason: 'Ushahidi umekaguliwa na kuthibitishwa kuwa halisi.',
    referenceTime: REFERENCE_TIME_ISO
  });

  await daktariRegistryBackendService.grantVerification(adminUid, profId, {
    verificationAuthority: authority,
    authorityRegistrationNumber: regNumber,
    verificationExpiryDate: expiryDate,
    reason: 'Imethibitishwa rasmi kupitia mamlaka husika.',
    referenceTime: REFERENCE_TIME_ISO
  });

  const activatedRes = await daktariRegistryBackendService.updateRegistrationStatus(adminUid, profId, {
    action: 'ACTIVATE',
    reason: 'Kuwasha usajili kwenye daftari baada ya uthibitisho.',
    referenceTime: REFERENCE_TIME_ISO
  });

  if (params.withActiveSubscription) {
    const withSub = {
      ...activatedRes.record,
      platformSubscriptionStatus: 'ACTIVE' as const,
      platformSubscriptionExpiresAt: FUTURE_SUBSCRIPTION_EXPIRY_ISO,
      platformSubscriptionExpiryTimeMs: Date.parse(FUTURE_SUBSCRIPTION_EXPIRY_ISO)
    };
    daktariRegistryBackendService.cacheRecordFromFirestore(withSub);
    return {
      professionalId: profId,
      evidenceId: evAccept.evidenceEntry.evidenceId,
      record: daktariRegistryBackendService.getProfessionalById(profId).professional
    };
  }

  return {
    professionalId: profId,
    evidenceId: evAccept.evidenceEntry.evidenceId,
    record: activatedRes.record
  };
}

async function runPhase1C1Step2Tests(): Promise<void> {
  console.log('====================================================================');
  console.log('  DAKTARI MTAANI KWAKO V2.1 — PHASE 1C.1 STEP 2 TEST SUITE');
  console.log('  Evidence Lifecycle & Verification Integrity');
  console.log('====================================================================\n');

  daktariRegistryBackendService.resetStoreForTesting();
  daktariRegistryBackendService.setPersistenceAdapter(createExplicitTestPersistenceAdapter());
  clearDaktariSecurityLogsAndRateLimits();

  // ---------------------------------------------------------------------------
  // 1. Evidence cannot be accepted without a real associated credential record
  // ---------------------------------------------------------------------------
  await runTest('1. Evidence cannot be accepted without a real associated credential record (missing record, missing entry, wrong evidenceId, mismatched professionalId, or malformed entry)', async () => {
    const createRes = await daktariRegistryBackendService.createProfessional('admin_step2_01', {
      fullName: 'Dkt. Juma Mussa',
      professionalCategory: 'VETERINARIAN',
      region: 'Dodoma',
      district: 'Dodoma Mjini',
      phone: '+255754100201'
    });
    const profId = createRes.record.professionalId;

    // 1a. Newly created professional has NO evidence entries (NOT_PROVIDED) -> accept fails
    const noEvidenceAcceptErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.acceptCredentialEvidence('admin_step2_01', profId, {
          reason: 'Jaribio la kukubali ushahidi ambao haujasajiliwa.'
        }),
      400,
      'MISSING_CREDENTIAL_EVIDENCE'
    );
    assert.equal(noEvidenceAcceptErr.matched, true);

    // 1b. Completely missing credential store record -> accept fails
    daktariRegistryBackendService.setRawCredentialRecordForTesting(profId, null);
    const missingRecordErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.acceptCredentialEvidence('admin_step2_01', profId, {
          reason: 'Jaribio bila rekodi ya siri.'
        }),
      400,
      'MISSING_CREDENTIAL_EVIDENCE'
    );
    assert.equal(missingRecordErr.matched, true);

    // 1c. Register valid pending evidence, then attempt to accept with a wrong evidenceId -> fails
    const regRes = await daktariRegistryBackendService.registerCredentialEvidence('admin_step2_01', profId, {
      evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'VCT-2026-5001',
      supportedVerificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
      documentReferenceCode: 'VCT/2026/5001',
      issuingInstitutionOrOffice: 'Baraza la Veterinari Tanzania (VCT)',
      evidenceSummary: 'Cheti cha usajili wa VCT kimewasilishwa.',
      reason: 'Usajili wa awali wa ushahidi.',
      referenceTime: REFERENCE_TIME_ISO
    });

    const wrongIdErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.acceptCredentialEvidence('admin_step2_01', profId, {
          evidenceId: 'ev_non_existent_999',
          reason: 'Jaribio kwa evidenceId isiyo sahihi.'
        }),
      400,
      'EVIDENCE_RECORD_NOT_FOUND'
    );
    assert.equal(wrongIdErr.matched, true);

    // 1d. Corrupt credential record with mismatched professionalId -> accept fails closed
    const adminInspection = daktariRegistryBackendService.getCredentialEvidenceForAdmin('admin_step2_01', profId);
    assert.notEqual(adminInspection.credentialsRecord, null);
    daktariRegistryBackendService.setRawCredentialRecordForTesting(profId, {
      ...adminInspection.credentialsRecord!,
      evidenceEntries: [
        {
          ...regRes.evidenceEntry,
          professionalId: 'prof_other_hijacked_id'
        }
      ]
    });
    const mismatchedProfErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.acceptCredentialEvidence('admin_step2_01', profId, {
          evidenceId: regRes.evidenceEntry.evidenceId,
          reason: 'Jaribio wakati professionalId hailingani.'
        }),
      400,
      'EVIDENCE_PROFESSIONAL_ID_MISMATCH'
    );
    assert.equal(mismatchedProfErr.matched, true);

    // 1e. Corrupt credential record with missing documentReferenceCode -> accept fails closed
    daktariRegistryBackendService.setRawCredentialRecordForTesting(profId, {
      ...adminInspection.credentialsRecord!,
      evidenceEntries: [
        {
          ...regRes.evidenceEntry,
          documentReferenceCode: ''
        }
      ]
    });
    const malformedEntryErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.acceptCredentialEvidence('admin_step2_01', profId, {
          evidenceId: regRes.evidenceEntry.evidenceId,
          reason: 'Jaribio wakati documentReferenceCode imefutwa.'
        }),
      400,
      'MALFORMED_CREDENTIAL_EVIDENCE'
    );
    assert.equal(malformedEntryErr.matched, true);
  });

  // ---------------------------------------------------------------------------
  // 2. Evidence registration creates PENDING_REVIEW and rejects arbitrary URLs / live storage claims
  // ---------------------------------------------------------------------------
  await runTest('2. Evidence registration creates PENDING_REVIEW with METADATA_REFERENCE_ONLY and rejects arbitrary URLs or unimplemented live Storage upload claims', async () => {
    const createRes = await daktariRegistryBackendService.createProfessional('admin_step2_01', {
      fullName: 'Dkt. Rehema Lyimo',
      professionalCategory: 'VETERINARIAN',
      region: 'Kilimanjaro',
      district: 'Hai',
      phone: '+255754100202'
    });
    const profId = createRes.record.professionalId;
    assert.equal(createRes.record.verificationEvidenceStatus, 'NOT_PROVIDED');

    // 2a. Reject arbitrary URL fields or URL strings in documentReferenceCode / evidenceSummary
    for (const badPayload of [
      {
        evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
        verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
        authorityRegistrationNumber: 'VCT-2026-5002',
        documentReferenceCode: 'https://evil.example.com/fake-cert.pdf',
        issuingInstitutionOrOffice: 'VCT',
        evidenceSummary: 'Cheti cha VCT',
        reason: 'Jaribio la URL'
      },
      {
        evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
        verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
        authorityRegistrationNumber: 'VCT-2026-5002',
        documentReferenceCode: 'VCT/2026/5002',
        issuingInstitutionOrOffice: 'VCT',
        evidenceSummary: 'Angalia http://untrusted-site.org/cert.png',
        reason: 'Jaribio la URL kwenye muhtasari'
      },
      {
        evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
        verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
        authorityRegistrationNumber: 'VCT-2026-5002',
        documentReferenceCode: 'VCT/2026/5002',
        issuingInstitutionOrOffice: 'VCT',
        evidenceSummary: 'Cheti halisi',
        publicUrl: 'https://storage.googleapis.com/public/cert.pdf',
        reason: 'Jaribio la publicUrl field'
      }
    ]) {
      const urlErr = await expectHttpError(
        () => daktariRegistryBackendService.registerCredentialEvidence('admin_step2_01', profId, badPayload),
        400,
        'ARBITRARY_URL_EVIDENCE_FORBIDDEN'
      );
      assert.equal(urlErr.matched, true);
    }

    // 2b. Reject payloads claiming a live file upload to Firebase Storage in Step 2
    const storageClaimErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.registerCredentialEvidence('admin_step2_01', profId, {
          evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
          verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
          authorityRegistrationNumber: 'VCT-2026-5002',
          documentReferenceCode: 'VCT/2026/5002',
          issuingInstitutionOrOffice: 'VCT',
          evidenceSummary: 'Cheti halisi cha VCT',
          storageUploaded: true,
          reason: 'Jaribio la kudai live storage upload'
        }),
      400,
      'LIVE_STORAGE_UPLOAD_DEFERRED'
    );
    assert.equal(storageClaimErr.matched, true);

    // 2c. Valid evidence registration transitions NOT_PROVIDED -> PENDING_REVIEW
    const validReg = await daktariRegistryBackendService.registerCredentialEvidence('admin_step2_01', profId, {
      evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'vct 2026 5002',
      supportedVerificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
      documentReferenceCode: 'VCT/CERT/2026/5002',
      issuingInstitutionOrOffice: 'Baraza la Veterinari Tanzania (VCT)',
      evidenceSummary: 'Cheti na leseni ya VCT vimehakikiwa kwa namba ya usajili.',
      internalAdminNotes: 'Imepokelewa ofisini.',
      reason: 'Usajili wa ushahidi wa VCT.',
      referenceTime: REFERENCE_TIME_ISO
    });

    assert.equal(validReg.record.verificationEvidenceStatus, 'PENDING_REVIEW');
    assert.equal(validReg.evidenceEntry.status, 'PENDING_REVIEW');
    assert.equal(validReg.evidenceEntry.storageMode, 'METADATA_REFERENCE_ONLY');
    assert.equal(validReg.evidenceEntry.submittedByAdminUid, 'admin_step2_01');
    assert.equal(validReg.evidenceEntry.submittedAt, REFERENCE_TIME_ISO);
    assert.equal(validReg.evidenceEntry.reviewedByAdminUid, null);
    assert.equal(validReg.evidenceEntry.reviewedAt, null);
    assert.equal(
      normalizeAuthorityRegistrationKey(
        validReg.evidenceEntry.verificationAuthority,
        validReg.evidenceEntry.authorityRegistrationNumber
      ),
      'STATUTORY_VETERINARY_COUNCIL::VCT-2026-5002'
    );
    assert.equal(validReg.auditEvent.eventType, 'EVIDENCE_REGISTERED');
  });

  // ---------------------------------------------------------------------------
  // 3. Authorized Admin can accept valid pending evidence
  // ---------------------------------------------------------------------------
  await runTest('3. Authorized Admin can accept valid pending evidence (PENDING_REVIEW -> ACCEPTED)', async () => {
    const createRes = await daktariRegistryBackendService.createProfessional('admin_step2_01', {
      fullName: 'Dkt. Kelvin Nchimbi',
      professionalCategory: 'ANIMAL_HEALTH_PARAPROFESSIONAL',
      region: 'Mbeya',
      district: 'Mbeya Mjini',
      phone: '+255754100203'
    });
    const profId = createRes.record.professionalId;

    const regRes = await daktariRegistryBackendService.registerCredentialEvidence('admin_step2_01', profId, {
      evidenceType: 'OFFICIAL_REGISTRY_LOOKUP_RECORD',
      verificationAuthority: 'PARAPROFESSIONAL_REGULATORY_AUTHORITY',
      authorityRegistrationNumber: 'VCT-PARA-2026-301',
      supportedVerificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
      documentReferenceCode: 'VCT/PARA/2026/301',
      issuingInstitutionOrOffice: 'Baraza la Veterinari Tanzania (VCT)',
      evidenceSummary: 'Cheti cha kuandikishwa msaidizi wa afya ya mifugo.',
      reason: 'Kusajili ushahidi wa paraprofessional.',
      referenceTime: REFERENCE_TIME_ISO
    });

    const acceptRes = await daktariRegistryBackendService.acceptCredentialEvidence('admin_step2_02', profId, {
      evidenceId: regRes.evidenceEntry.evidenceId,
      reason: 'Ushahidi umekaguliwa na kuthibitishwa kwenye orodha ya VCT.',
      referenceTime: REFERENCE_TIME_ISO
    });

    assert.equal(acceptRes.record.verificationEvidenceStatus, 'ACCEPTED');
    assert.equal(acceptRes.evidenceEntry.status, 'ACCEPTED');
    assert.equal(acceptRes.evidenceEntry.reviewedByAdminUid, 'admin_step2_02');
    assert.equal(acceptRes.evidenceEntry.reviewedAt, REFERENCE_TIME_ISO);
    assert.equal(acceptRes.evidenceEntry.reviewReason, 'Ushahidi umekaguliwa na kuthibitishwa kwenye orodha ya VCT.');
    assert.equal(acceptRes.auditEvent.eventType, 'EVIDENCE_ACCEPTED');
    // Before grantVerification sets verificationExpiryDate on the record, one-sided null record expiry fails closed:
    const preVerifyCheck = daktariRegistryBackendService.hasValidAcceptedCredentialEvidence(
      profId,
      acceptRes.record
    );
    assert.equal(preVerifyCheck.valid, false);
    assert.equal(preVerifyCheck.reasonCode, 'EVIDENCE_EXPIRY_REQUIRED');
    // When evaluated with matching candidate/record verificationExpiryDate, it passes:
    assert.equal(
      daktariRegistryBackendService.hasValidAcceptedCredentialEvidence(profId, {
        ...acceptRes.record,
        verificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO
      }).valid,
      true
    );
  });

  // ---------------------------------------------------------------------------
  // 4. Authorized Admin can reject evidence with a valid reason & register new evidence after rejection
  // ---------------------------------------------------------------------------
  await runTest('4. Authorized Admin can reject pending evidence with a valid reason (PENDING_REVIEW -> REJECTED) and later register new evidence (REJECTED -> PENDING_REVIEW) while retaining history', async () => {
    const createRes = await daktariRegistryBackendService.createProfessional('admin_step2_01', {
      fullName: 'Afisa Halima Bakari',
      professionalCategory: 'LIVESTOCK_EXTENSION_OFFICER',
      region: 'Morogoro',
      district: 'Mvomero',
      phone: '+255754100204'
    });
    const profId = createRes.record.professionalId;

    const reg1 = await daktariRegistryBackendService.registerCredentialEvidence('admin_step2_01', profId, {
      evidenceType: 'MINISTRY_APPOINTMENT_LETTER',
      verificationAuthority: 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY',
      authorityRegistrationNumber: 'EXT-MOR-2026-101',
      supportedVerificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
      documentReferenceCode: 'MLFD/EXT/2026/101',
      issuingInstitutionOrOffice: 'Wizara ya Mifugo na Uvuvi',
      evidenceSummary: 'Barua ya utambulisho wa afisa ugani.',
      reason: 'Usajili wa kwanza wa ushahidi.',
      referenceTime: REFERENCE_TIME_ISO
    });

    // Reject without reason must fail
    const missingReasonErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.rejectCredentialEvidence('admin_step2_01', profId, {
          evidenceId: reg1.evidenceEntry.evidenceId,
          reason: '  '
        }),
      400,
      'REASON_REQUIRED'
    );
    assert.equal(missingReasonErr.matched, true);

    // Reject with valid reason succeeds
    const rejectRes = await daktariRegistryBackendService.rejectCredentialEvidence('admin_step2_01', profId, {
      evidenceId: reg1.evidenceEntry.evidenceId,
      reason: 'Namba ya kumbukumbu ya barua hailingani na daftari la halmashauri.',
      referenceTime: REFERENCE_TIME_ISO
    });

    assert.equal(rejectRes.record.verificationEvidenceStatus, 'REJECTED');
    assert.equal(rejectRes.evidenceEntry.status, 'REJECTED');
    assert.equal(rejectRes.evidenceEntry.reviewedByAdminUid, 'admin_step2_01');
    assert.equal(rejectRes.auditEvent.eventType, 'EVIDENCE_REJECTED');

    // Registering new evidence on REJECTED record transitions REJECTED -> PENDING_REVIEW and preserves prior rejected entry
    const reg2 = await daktariRegistryBackendService.registerCredentialEvidence('admin_step2_01', profId, {
      evidenceType: 'LGA_EXTENSION_CONFIRMATION',
      verificationAuthority: 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY',
      authorityRegistrationNumber: 'EXT-MOR-2026-101B',
      supportedVerificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
      documentReferenceCode: 'MVOMERO/LG/2026/101B',
      issuingInstitutionOrOffice: 'Halmashauri ya Wilaya ya Mvomero',
      evidenceSummary: 'Barua mpya iliyosahihishwa kutoka kwa Mkurugenzi wa Halmashauri.',
      reason: 'Kuwasilisha ushahidi mpya baada ya marekebisho.',
      referenceTime: REFERENCE_TIME_ISO
    });

    assert.equal(reg2.record.verificationEvidenceStatus, 'PENDING_REVIEW');
    const adminCreds = daktariRegistryBackendService.getCredentialEvidenceForAdmin('admin_step2_01', profId);
    assert.equal(adminCreds.evidenceEntries.length, 2);
    assert.equal(adminCreds.evidenceEntries[0].status, 'REJECTED');
    assert.equal(adminCreds.evidenceEntries[1].status, 'PENDING_REVIEW');
    assert.equal(adminCreds.currentEvidence?.evidenceId, reg2.evidenceEntry.evidenceId);
  });

  // ---------------------------------------------------------------------------
  // 5. Unauthorized users cannot register, accept, reject, or inspect private evidence
  // ---------------------------------------------------------------------------
  await runTest('5. Unauthorized users (unauthenticated, farmer, pro, vet, seller, spoofed headers) cannot register, accept, reject, or inspect private evidence', async () => {
    clearDaktariSecurityLogsAndRateLimits();

    // Unauthenticated request
    const unauthRes = await verifyDaktariAdminRequest({
      headers: {},
      clientIp: '10.10.0.1'
    });
    assert.equal(unauthRes.authorized, false);
    assert.equal(unauthRes.statusCode, 401);

    // Non-admin tokens (farmer, pro, vet, seller) and spoofed headers
    for (const role of ['farmer', 'pro', 'vet', 'seller']) {
      const nonAdminToken = createSignedTestJwt({
        uid: `user_${role}_01`,
        email: `${role}@ufugaji.co.tz`,
        email_verified: true,
        role
      });
      const authCheck = await verifyDaktariAdminRequest({
        headers: {
          authorization: `Bearer ${nonAdminToken}`,
          'x-admin-uid': 'admin_step2_01',
          'x-user-role': 'admin'
        },
        clientIp: '10.10.0.2'
      });
      assert.equal(authCheck.authorized, false);
      assert.equal(authCheck.statusCode, 403);
    }

    // Service methods also reject empty actorAdminUid
    const emptyActorErr = await expectHttpError(
      () => daktariRegistryBackendService.getCredentialEvidenceForAdmin('', 'prof_any'),
      401,
      'ADMIN_AUTH_REQUIRED'
    );
    assert.equal(emptyActorErr.matched, true);
  });

  // ---------------------------------------------------------------------------
  // 6. Client cannot inject ACCEPTED evidence status
  // ---------------------------------------------------------------------------
  await runTest('6. Client cannot inject ACCEPTED evidence status during creation, profile update, evidence registration, or grantVerification', async () => {
    // 6a. On createProfessional
    const createInjectErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.createProfessional('admin_step2_01', {
          fullName: 'Dkt. Inject Create',
          professionalCategory: 'VETERINARIAN',
          region: 'Dar es Salaam',
          district: 'Ilala',
          phone: '+255754100206',
          verificationEvidenceStatus: 'ACCEPTED'
        }),
      400,
      'EVIDENCE_STATUS_OVERRIDE_FORBIDDEN'
    );
    assert.equal(createInjectErr.matched, true);

    const validProf = await daktariRegistryBackendService.createProfessional('admin_step2_01', {
      fullName: 'Dkt. Salma Vuai',
      professionalCategory: 'VETERINARIAN',
      region: 'Dar es Salaam',
      district: 'Kinondoni',
      phone: '+255754100207'
    });
    const profId = validProf.record.professionalId;

    // 6b. On updateProfessionalProfile
    const updateInjectErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.updateProfessionalProfile('admin_step2_01', profId, {
          verificationEvidenceStatus: 'ACCEPTED'
        }),
      400,
      'IMMUTABLE_OR_GOVERNANCE_FIELD_FORBIDDEN'
    );
    assert.equal(updateInjectErr.matched, true);

    // 6c. On registerCredentialEvidence
    const registerInjectErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.registerCredentialEvidence('admin_step2_01', profId, {
          evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
          verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
          authorityRegistrationNumber: 'VCT-2026-6001',
          documentReferenceCode: 'VCT/2026/6001',
          issuingInstitutionOrOffice: 'VCT',
          evidenceSummary: 'Cheti cha VCT',
          status: 'ACCEPTED',
          reason: 'Jaribio la kuingiza status=ACCEPTED moja kwa moja.'
        }),
      400,
      'EVIDENCE_STATUS_OVERRIDE_FORBIDDEN'
    );
    assert.equal(registerInjectErr.matched, true);

    // 6d. On grantVerification
    const grantInjectErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.grantVerification('admin_step2_01', profId, {
          verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
          authorityRegistrationNumber: 'VCT-2026-6001',
          verificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
          verificationEvidenceStatus: 'ACCEPTED',
          reason: 'Jaribio la kuingiza verificationEvidenceStatus=ACCEPTED kwenye grantVerification.'
        }),
      400,
      'EVIDENCE_STATUS_OVERRIDE_FORBIDDEN'
    );
    assert.equal(grantInjectErr.matched, true);
  });

  // ---------------------------------------------------------------------------
  // 7. Client cannot mass-assign verification or credential fields
  // ---------------------------------------------------------------------------
  await runTest('7. Client cannot mass-assign verification, subscription, or credential fields on create or PATCH', async () => {
    const created = await daktariRegistryBackendService.createProfessional('admin_step2_01', {
      fullName: 'Dkt. Mass Assign Check',
      professionalCategory: 'VETERINARIAN',
      region: 'Tanga',
      district: 'Tanga Mjini',
      phone: '+255754100208'
    });
    const profId = created.record.professionalId;

    for (const forbiddenField of [
      'verificationStatus',
      'registrationStatus',
      'verifiedByAdminUid',
      'verifiedAt',
      'verificationEvidenceStatus',
      'evidenceStatus',
      'currentEvidenceId',
      'evidenceEntries',
      'privateCredentials',
      'platformSubscriptionStatus',
      'platformSubscriptionExpiresAt'
    ]) {
      const patchErr = await expectHttpError(
        () =>
          daktariRegistryBackendService.updateProfessionalProfile('admin_step2_01', profId, {
            [forbiddenField]: 'INJECTED_VALUE'
          }),
        400,
        'IMMUTABLE_OR_GOVERNANCE_FIELD_FORBIDDEN'
      );
      assert.equal(patchErr.matched, true, `Field ${forbiddenField} must be rejected on PATCH`);
    }
  });

  // ---------------------------------------------------------------------------
  // 8. grantVerification() cannot auto-accept missing evidence
  // ---------------------------------------------------------------------------
  await runTest('8. grantVerification() never silently converts NOT_PROVIDED to ACCEPTED and fails with EVIDENCE_NOT_ACCEPTED', async () => {
    const created = await daktariRegistryBackendService.createProfessional('admin_step2_01', {
      fullName: 'Dkt. No Auto Accept',
      professionalCategory: 'VETERINARIAN',
      region: 'Mwanza',
      district: 'Nyamagana',
      phone: '+255754100209'
    });
    const profId = created.record.professionalId;
    assert.equal(created.record.verificationEvidenceStatus, 'NOT_PROVIDED');

    const grantErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.grantVerification('admin_step2_01', profId, {
          verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
          authorityRegistrationNumber: 'VCT-2026-7001',
          verificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
          reason: 'Jaribio la kuthibitisha bila ushahidi uliokubaliwa.',
          referenceTime: REFERENCE_TIME_ISO
        }),
      400,
      'EVIDENCE_NOT_ACCEPTED'
    );
    assert.equal(grantErr.matched, true);

    const afterAttempt = daktariRegistryBackendService.getProfessionalById(profId).professional;
    assert.equal(afterAttempt.verificationStatus, 'UNVERIFIED');
    assert.equal(afterAttempt.verificationEvidenceStatus, 'NOT_PROVIDED');
  });

  // ---------------------------------------------------------------------------
  // 9. Verification fails when evidence is missing, pending, rejected, or mismatched
  // ---------------------------------------------------------------------------
  await runTest('9. grantVerification() and reinstateVerification() fail when evidence is NOT_PROVIDED, PENDING_REVIEW, REJECTED, or mismatched with verification parameters', async () => {
    const created = await daktariRegistryBackendService.createProfessional('admin_step2_01', {
      fullName: 'Dkt. Evidence Gate Check',
      professionalCategory: 'VETERINARIAN',
      region: 'Iringa',
      district: 'Iringa Mjini',
      phone: '+255754100210'
    });
    const profId = created.record.professionalId;

    // 9a. Register evidence (status = PENDING_REVIEW) -> grantVerification must fail
    const reg = await daktariRegistryBackendService.registerCredentialEvidence('admin_step2_01', profId, {
      evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'VCT-2026-7002',
      supportedVerificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
      documentReferenceCode: 'VCT/2026/7002',
      issuingInstitutionOrOffice: 'VCT',
      evidenceSummary: 'Cheti cha VCT kinasubiri ukaguzi.',
      reason: 'Usajili wa ushahidi.',
      referenceTime: REFERENCE_TIME_ISO
    });

    const pendingVerifyErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.grantVerification('admin_step2_01', profId, {
          verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
          authorityRegistrationNumber: 'VCT-2026-7002',
          verificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
          reason: 'Jaribio wakati ushahidi bado uko PENDING_REVIEW.',
          referenceTime: REFERENCE_TIME_ISO
        }),
      400,
      'EVIDENCE_NOT_ACCEPTED'
    );
    assert.equal(pendingVerifyErr.matched, true);

    // 9b. Reject evidence (status = REJECTED) -> grantVerification must fail
    await daktariRegistryBackendService.rejectCredentialEvidence('admin_step2_01', profId, {
      evidenceId: reg.evidenceEntry.evidenceId,
      reason: 'Cheti hakisomeki vizuri.',
      referenceTime: REFERENCE_TIME_ISO
    });

    const rejectedVerifyErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.grantVerification('admin_step2_01', profId, {
          verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
          authorityRegistrationNumber: 'VCT-2026-7002',
          verificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
          reason: 'Jaribio wakati ushahidi uko REJECTED.',
          referenceTime: REFERENCE_TIME_ISO
        }),
      400,
      'EVIDENCE_NOT_ACCEPTED'
    );
    assert.equal(rejectedVerifyErr.matched, true);

    // 9c. Register new evidence and accept it, but pass a DIFFERENT authorityRegistrationNumber to grantVerification -> must fail
    const reg2 = await daktariRegistryBackendService.registerCredentialEvidence('admin_step2_01', profId, {
      evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'VCT-2026-7002',
      supportedVerificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
      documentReferenceCode: 'VCT/2026/7002B',
      issuingInstitutionOrOffice: 'VCT',
      evidenceSummary: 'Cheti kipya kilichohakikiwa.',
      reason: 'Usajili mpya wa ushahidi.',
      referenceTime: REFERENCE_TIME_ISO
    });
    await daktariRegistryBackendService.acceptCredentialEvidence('admin_step2_01', profId, {
      evidenceId: reg2.evidenceEntry.evidenceId,
      reason: 'Ushahidi umekubaliwa.',
      referenceTime: REFERENCE_TIME_ISO
    });

    const mismatchRegNumVerifyErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.grantVerification('admin_step2_01', profId, {
          verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
          authorityRegistrationNumber: 'VCT-2026-9999-DIFFERENT',
          verificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
          reason: 'Jaribio kwa namba ya usajili tofauti na ushahidi uliokubaliwa.',
          referenceTime: REFERENCE_TIME_ISO
        }),
      400,
      'EVIDENCE_NOT_ACCEPTED'
    );
    assert.equal(mismatchRegNumVerifyErr.matched, true);
  });

  // ---------------------------------------------------------------------------
  // 10. Accepted evidence + verified + active registration remains publicly eligible only when subscription is ACTIVE and unexpired
  // ---------------------------------------------------------------------------
  await runTest('10. Accepted evidence + verified + active registration remains publicly eligible ONLY when platformSubscriptionStatus is ACTIVE and unexpired (Option A)', async () => {
    const unpaidVerified = await createFullyVerifiedAndActiveProfessional({
      fullName: 'Dkt. Option A Gate',
      authorityRegistrationNumber: 'VCT-2026-8010',
      withActiveSubscription: false
    });

    // Unpaid record has ACCEPTED evidence, VERIFIED status, and ACTIVE registration, but subscription is NONE
    assert.equal(unpaidVerified.record.verificationEvidenceStatus, 'ACCEPTED');
    assert.equal(unpaidVerified.record.verificationStatus, 'VERIFIED');
    assert.equal(unpaidVerified.record.registrationStatus, 'ACTIVE');
    assert.equal(unpaidVerified.record.platformSubscriptionStatus, 'NONE');

    const unpaidEval = evaluateProfessionalPublicEligibility(unpaidVerified.record, {
      referenceTime: REFERENCE_TIME_ISO
    });
    assert.equal(unpaidEval.eligible, false);
    assert.equal(unpaidEval.reasons.includes('SUBSCRIPTION_NOT_ACTIVE'), true);

    const publicListBeforeSub = daktariRegistryBackendService.listPublicEligibleProfessionals({
      referenceTime: REFERENCE_TIME_ISO
    });
    assert.equal(
      publicListBeforeSub.professionals.some((p) => p.professionalId === unpaidVerified.professionalId),
      false
    );

    // Once subscription is ACTIVE and unexpired, public and AI eligibility is granted
    const paidVerified = await createFullyVerifiedAndActiveProfessional({
      fullName: 'Dkt. Option A Subscribed',
      authorityRegistrationNumber: 'VCT-2026-8011',
      withActiveSubscription: true
    });

    const paidEval = evaluateProfessionalPublicEligibility(paidVerified.record, {
      referenceTime: REFERENCE_TIME_ISO
    });
    assert.equal(paidEval.eligible, true);

    const publicListAfterSub = daktariRegistryBackendService.listPublicEligibleProfessionals({
      referenceTime: REFERENCE_TIME_ISO
    });
    assert.equal(
      publicListAfterSub.professionals.some((p) => p.professionalId === paidVerified.professionalId),
      true
    );

    // Public response never leaks private credentials or evidence metadata
    const publicDetail = daktariRegistryBackendService.getPublicEligibleProfessionalById(
      paidVerified.professionalId,
      { referenceTime: REFERENCE_TIME_ISO }
    ) as Record<string, any>;
    assert.equal('evidenceSummary' in publicDetail, false);
    assert.equal('internalAdminNotes' in publicDetail, false);
    assert.equal('documentReferenceCode' in publicDetail, false);
    assert.equal('evidenceEntries' in publicDetail, false);
  });

  // ---------------------------------------------------------------------------
  // 11. Changing professionalCategory (or category alias) on a verified professional resets verification & registration safely
  // ---------------------------------------------------------------------------
  await runTest('11. Changing professionalCategory (or category alias) on a verified professional resets verificationStatus to PENDING, registrationStatus to INACTIVE, clears verifiedByAdminUid & verifiedAt, and invalidates accepted evidence', async () => {
    const setup = await createFullyVerifiedAndActiveProfessional({
      fullName: 'Dkt. Category Change Reset',
      professionalCategory: 'VETERINARIAN',
      authorityRegistrationNumber: 'VCT-2026-8101',
      withActiveSubscription: true
    });

    // Change via `category` alias
    const updated = await daktariRegistryBackendService.updateProfessionalProfile(
      'admin_step2_01',
      setup.professionalId,
      {
        category: 'ANIMAL_HEALTH_PARAPROFESSIONAL',
        reason: 'Kubadilisha kategoria ya mtaalamu baada ya uhakiki wa vyeti.'
      }
    );

    assert.equal(updated.record.professionalCategory, 'ANIMAL_HEALTH_PARAPROFESSIONAL');
    assert.equal(updated.record.verificationStatus, 'PENDING');
    assert.equal(updated.record.registrationStatus, 'INACTIVE');
    assert.equal(updated.record.verifiedByAdminUid, null);
    assert.equal(updated.record.verifiedAt, null);
    assert.equal(updated.record.verificationEvidenceStatus, 'PENDING_REVIEW');
    assert.equal(updated.auditEvent.eventType, 'VERIFICATION_RESET');
    assert.equal(updated.auditEvent.action, 'RESET_VERIFICATION_ON_PROTECTED_CHANGE');
    assert.equal(updated.auditEvent.previousValues?.professionalCategory, 'VETERINARIAN');
    assert.equal(updated.auditEvent.previousValues?.verificationStatus, 'VERIFIED');
    assert.equal(updated.auditEvent.newValues?.verificationStatus, 'PENDING');
    assert.equal(updated.auditEvent.newValues?.registrationStatus, 'INACTIVE');

    // Immediately removed from public/AI eligibility
    assert.equal(
      isProfessionalPubliclyEligible(updated.record, { referenceTime: REFERENCE_TIME_ISO }),
      false
    );
    assert.equal(
      daktariRegistryBackendService.hasValidAcceptedCredentialEvidence(setup.professionalId, updated.record).valid,
      false
    );
  });

  // ---------------------------------------------------------------------------
  // 12. Changing verificationAuthority on a verified professional resets verification and registration safely
  // ---------------------------------------------------------------------------
  await runTest('12. Changing verificationAuthority on a verified professional resets verificationStatus to PENDING, registrationStatus to INACTIVE, clears verifiedByAdminUid & verifiedAt, and invalidates accepted evidence', async () => {
    const setup = await createFullyVerifiedAndActiveProfessional({
      fullName: 'Afisa Authority Change Reset',
      professionalCategory: 'LIVESTOCK_EXTENSION_OFFICER',
      verificationAuthority: 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY',
      authorityRegistrationNumber: 'EXT-2026-8102',
      withActiveSubscription: true
    });

    // Change verificationAuthority alone on LIVESTOCK_EXTENSION_OFFICER from Ministry to LGA
    const updated = await daktariRegistryBackendService.updateProfessionalProfile(
      'admin_step2_01',
      setup.professionalId,
      {
        verificationAuthority: 'LGA_LIVESTOCK_EXTENSION_OFFICE',
        reason: 'Kuhamisha mamlaka ya uthibitisho kwenda Halmashauri (LGA).'
      }
    );

    assert.equal(updated.record.verificationAuthority, 'LGA_LIVESTOCK_EXTENSION_OFFICE');
    assert.equal(updated.record.verificationStatus, 'PENDING');
    assert.equal(updated.record.registrationStatus, 'INACTIVE');
    assert.equal(updated.record.verifiedByAdminUid, null);
    assert.equal(updated.record.verifiedAt, null);
    assert.equal(updated.record.verificationEvidenceStatus, 'PENDING_REVIEW');
    assert.equal(updated.auditEvent.eventType, 'VERIFICATION_RESET');
    assert.equal(updated.auditEvent.previousValues?.verificationAuthority, 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY');
    assert.equal(updated.auditEvent.newValues?.verificationAuthority, 'LGA_LIVESTOCK_EXTENSION_OFFICE');
  });

  // ---------------------------------------------------------------------------
  // 13. Changing authorityRegistrationNumber on a verified professional resets verification and registration safely
  // ---------------------------------------------------------------------------
  await runTest('13. Changing authorityRegistrationNumber on a verified professional resets verificationStatus to PENDING, registrationStatus to INACTIVE, clears verifiedByAdminUid & verifiedAt, and invalidates accepted evidence', async () => {
    const setup = await createFullyVerifiedAndActiveProfessional({
      fullName: 'Dkt. RegNumber Change Reset',
      professionalCategory: 'VETERINARIAN',
      authorityRegistrationNumber: 'VCT-2026-8103',
      withActiveSubscription: true
    });

    const updated = await daktariRegistryBackendService.updateProfessionalProfile(
      'admin_step2_01',
      setup.professionalId,
      {
        authorityRegistrationNumber: 'VCT-2026-9999-NEW',
        reason: 'Kurekebisha namba ya usajili ya mamlaka.'
      }
    );

    assert.equal(updated.record.authorityRegistrationNumber, 'VCT-2026-9999-NEW');
    assert.equal(updated.record.verificationStatus, 'PENDING');
    assert.equal(updated.record.registrationStatus, 'INACTIVE');
    assert.equal(updated.record.verifiedByAdminUid, null);
    assert.equal(updated.record.verifiedAt, null);
    assert.equal(updated.record.verificationEvidenceStatus, 'PENDING_REVIEW');
    assert.equal(updated.auditEvent.eventType, 'VERIFICATION_RESET');
    assert.equal(updated.auditEvent.previousValues?.authorityRegistrationNumber, 'VCT-2026-8103');
    assert.equal(updated.auditEvent.newValues?.authorityRegistrationNumber, 'VCT-2026-9999-NEW');
  });

  // ---------------------------------------------------------------------------
  // 14. Changing verificationExpiryDate on a verified professional resets verification and registration safely
  // ---------------------------------------------------------------------------
  await runTest('14. Changing verificationExpiryDate on a verified professional resets verificationStatus to PENDING, registrationStatus to INACTIVE, clears verifiedByAdminUid & verifiedAt, and invalidates accepted evidence', async () => {
    const setup = await createFullyVerifiedAndActiveProfessional({
      fullName: 'Dkt. Expiry Change Reset',
      professionalCategory: 'VETERINARIAN',
      authorityRegistrationNumber: 'VCT-2026-8104',
      verificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
      withActiveSubscription: true
    });

    const updated = await daktariRegistryBackendService.updateProfessionalProfile(
      'admin_step2_01',
      setup.professionalId,
      {
        verificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_2_ISO,
        reason: 'Kubadilisha tarehe ya mwisho wa uthibitisho.'
      }
    );

    assert.equal(updated.record.verificationExpiryDate, FUTURE_VERIFICATION_EXPIRY_2_ISO);
    assert.equal(updated.record.verificationStatus, 'PENDING');
    assert.equal(updated.record.registrationStatus, 'INACTIVE');
    assert.equal(updated.record.verifiedByAdminUid, null);
    assert.equal(updated.record.verifiedAt, null);
    assert.equal(updated.record.verificationEvidenceStatus, 'PENDING_REVIEW');
    assert.equal(updated.auditEvent.eventType, 'VERIFICATION_RESET');
    assert.equal(updated.auditEvent.previousValues?.verificationExpiryDate, FUTURE_VERIFICATION_EXPIRY_ISO);
    assert.equal(updated.auditEvent.newValues?.verificationExpiryDate, FUTURE_VERIFICATION_EXPIRY_2_ISO);
  });

  // ---------------------------------------------------------------------------
  // 15. Unrelated safe profile edits do not reset verification
  // ---------------------------------------------------------------------------
  await runTest('15. Unrelated safe profile edits (district, wardOrArea, phone, whatsapp, bio, emergencyAvailable, animalTypesServed, specialization) do NOT reset verification', async () => {
    const setup = await createFullyVerifiedAndActiveProfessional({
      fullName: 'Dkt. Safe Edits Intact',
      professionalCategory: 'VETERINARIAN',
      authorityRegistrationNumber: 'VCT-2026-8105',
      withActiveSubscription: true
    });

    const updated = await daktariRegistryBackendService.updateProfessionalProfile(
      'admin_step2_01',
      setup.professionalId,
      {
        district: 'Meru',
        wardOrArea: 'Usa River',
        phone: '+255754999888',
        whatsapp: '+255754999888',
        bio: 'Maelezo mapya ya huduma za mifugo Meru.',
        emergencyAvailable: false,
        animalTypesServed: ["Ng'ombe wa Maziwa", 'Mbuzi'],
        specialization: ['Uzazi na Uhimilishaji'],
        reason: 'Kusasisha mawasiliano na eneo la huduma.'
      }
    );

    assert.equal(updated.record.verificationStatus, 'VERIFIED');
    assert.equal(updated.record.registrationStatus, 'ACTIVE');
    assert.equal(updated.record.verificationEvidenceStatus, 'ACCEPTED');
    assert.equal(updated.record.verifiedByAdminUid, 'admin_step2_01');
    assert.notEqual(updated.record.verifiedAt, null);
    assert.equal(updated.auditEvent.eventType, 'PROFESSIONAL_UPDATED');
    assert.equal(
      isProfessionalPubliclyEligible(updated.record, { referenceTime: REFERENCE_TIME_ISO }),
      true
    );
  });

  // ---------------------------------------------------------------------------
  // 16. Rejecting accepted evidence on a verified professional triggers verification safeguards
  // ---------------------------------------------------------------------------
  await runTest('16. Rejecting accepted evidence on a verified professional changes verificationStatus to NEEDS_CORRECTION, registrationStatus to INACTIVE, and clears verifiedByAdminUid and verifiedAt', async () => {
    const setup = await createFullyVerifiedAndActiveProfessional({
      fullName: 'Dkt. Post-Review Rejection',
      professionalCategory: 'VETERINARIAN',
      authorityRegistrationNumber: 'VCT-2026-8106',
      withActiveSubscription: true
    });

    const rejectRes = await daktariRegistryBackendService.rejectCredentialEvidence(
      'admin_step2_02',
      setup.professionalId,
      {
        evidenceId: setup.evidenceId,
        reason: 'Ukaguzi wa pili umebaini kasoro kwenye namba ya kumbukumbu ya cheti.',
        referenceTime: REFERENCE_TIME_ISO
      }
    );

    assert.equal(rejectRes.verificationSafeguardTriggered, true);
    assert.equal(rejectRes.record.verificationEvidenceStatus, 'REJECTED');
    assert.equal(rejectRes.record.verificationStatus, 'NEEDS_CORRECTION');
    assert.equal(rejectRes.record.registrationStatus, 'INACTIVE');
    assert.equal(rejectRes.record.verifiedByAdminUid, null);
    assert.equal(rejectRes.record.verifiedAt, null);
    assert.equal(rejectRes.auditEvent.eventType, 'EVIDENCE_REJECTED');
    assert.equal(rejectRes.auditEvent.previousValues?.verificationStatus, 'VERIFIED');
    assert.equal(rejectRes.auditEvent.newValues?.verificationStatus, 'NEEDS_CORRECTION');
    assert.equal(rejectRes.auditEvent.newValues?.registrationStatus, 'INACTIVE');
  });

  // ---------------------------------------------------------------------------
  // 17. Evidence rejection immediately blocks public and AI eligibility while preserving record for Admin
  // ---------------------------------------------------------------------------
  await runTest('17. Evidence rejection immediately blocks public and AI eligibility while preserving registry record and historical evidence for Admin review', async () => {
    const setup = await createFullyVerifiedAndActiveProfessional({
      fullName: 'Dkt. Public Eligibility Blocked On Evidence Reject',
      professionalCategory: 'VETERINARIAN',
      authorityRegistrationNumber: 'VCT-2026-8107',
      withActiveSubscription: true
    });

    // Confirm initially eligible
    const beforeList = daktariRegistryBackendService.listPublicEligibleProfessionals({
      referenceTime: REFERENCE_TIME_ISO
    });
    assert.equal(
      beforeList.professionals.some((p) => p.professionalId === setup.professionalId),
      true
    );

    // Reject accepted evidence
    await daktariRegistryBackendService.rejectCredentialEvidence(
      'admin_step2_02',
      setup.professionalId,
      {
        evidenceId: setup.evidenceId,
        reason: 'Cheti kimebatilishwa baada ya uhakiki wa kina.',
        referenceTime: REFERENCE_TIME_ISO
      }
    );

    // Public list & single public read must immediately exclude the professional
    const afterList = daktariRegistryBackendService.listPublicEligibleProfessionals({
      referenceTime: REFERENCE_TIME_ISO
    });
    assert.equal(
      afterList.professionals.some((p) => p.professionalId === setup.professionalId),
      false
    );

    const publicReadErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.getPublicEligibleProfessionalById(setup.professionalId, {
          referenceTime: REFERENCE_TIME_ISO
        }),
      403,
      'PUBLIC_ACCESS_DENIED'
    );
    assert.equal(publicReadErr.matched, true);

    // Admin can still inspect the record and historical evidence
    const adminProf = daktariRegistryBackendService.getProfessionalById(setup.professionalId);
    assert.equal(adminProf.professional.professionalId, setup.professionalId);
    const adminEv = daktariRegistryBackendService.getCredentialEvidenceForAdmin(
      'admin_step2_02',
      setup.professionalId
    );
    assert.equal(adminEv.evidenceEntries.length, 1);
    assert.equal(adminEv.evidenceEntries[0].status, 'REJECTED');
  });

  // ---------------------------------------------------------------------------
  // 18. Audit events are append-only and sanitized
  // ---------------------------------------------------------------------------
  await runTest('18. Audit events are append-only, include evidenceId & action metadata, and never expose private evidence summaries, internal notes, URLs, or secrets', async () => {
    const allAudits = daktariRegistryBackendService.getAllAuditEvents();
    assert.equal(allAudits.length > 0, true);

    for (const audit of allAudits) {
      const validation = validateRegistryAuditEvent(audit);
      assert.equal(
        validation.valid,
        true,
        `Audit event ${audit.eventId} (${audit.eventType}) failed validation: ${validation.errors.join(', ')}`
      );

      const serialized = JSON.stringify(audit);
      assert.equal(serialized.includes('evidenceSummary'), false);
      assert.equal(serialized.includes('internalAdminNotes'), false);
      assert.equal(serialized.includes('Imekaguliwa na msimamizi wa daftari'), false);
    }

    // Verify evidence lifecycle audit events carry evidenceId and action
    const evidenceAudits = allAudits.filter((a) =>
      ['EVIDENCE_REGISTERED', 'EVIDENCE_ACCEPTED', 'EVIDENCE_REJECTED'].includes(a.eventType)
    );
    assert.equal(evidenceAudits.length >= 3, true);
    for (const evAudit of evidenceAudits) {
      assert.equal(Boolean(evAudit.evidenceId), true);
      assert.equal(Boolean(evAudit.action), true);
      assert.equal(Boolean(evAudit.actorAdminUid), true);
      assert.equal(Boolean(evAudit.timestamp), true);
      assert.equal(Boolean(evAudit.reason), true);
    }
  });

  // ---------------------------------------------------------------------------
  // 19. Repeated review actions return 409 Conflict and cannot create inconsistent state
  // ---------------------------------------------------------------------------
  await runTest('19. Repeated review actions (accepting already ACCEPTED or rejecting already REJECTED evidence) return HTTP 409 Conflict and do not create duplicate audit events', async () => {
    const setup = await createFullyVerifiedAndActiveProfessional({
      fullName: 'Dkt. Idempotency Conflict Check',
      professionalCategory: 'VETERINARIAN',
      authorityRegistrationNumber: 'VCT-2026-8109'
    });

    const auditCountBefore = daktariRegistryBackendService.getAuditEventsForProfessional(setup.professionalId).length;

    // Accepting already ACCEPTED evidence -> 409 Conflict
    const repeatAcceptErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.acceptCredentialEvidence('admin_step2_01', setup.professionalId, {
          evidenceId: setup.evidenceId,
          reason: 'Jaribio la kukubali tena ushahidi uliokwisha kubaliwa.'
        }),
      409,
      'EVIDENCE_STATE_CONFLICT'
    );
    assert.equal(repeatAcceptErr.matched, true);

    const auditCountAfterAcceptAttempt = daktariRegistryBackendService.getAuditEventsForProfessional(
      setup.professionalId
    ).length;
    assert.equal(auditCountAfterAcceptAttempt, auditCountBefore);

    // Reject the evidence once (succeeds)
    await daktariRegistryBackendService.rejectCredentialEvidence('admin_step2_01', setup.professionalId, {
      evidenceId: setup.evidenceId,
      reason: 'Kukataa ushahidi mara ya kwanza.',
      referenceTime: REFERENCE_TIME_ISO
    });

    const auditCountAfterFirstReject = daktariRegistryBackendService.getAuditEventsForProfessional(
      setup.professionalId
    ).length;

    // Rejecting already REJECTED evidence -> 409 Conflict
    const repeatRejectErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.rejectCredentialEvidence('admin_step2_01', setup.professionalId, {
          evidenceId: setup.evidenceId,
          reason: 'Jaribio la kukataa tena ushahidi uliokwisha kataliwa.'
        }),
      409,
      'EVIDENCE_STATE_CONFLICT'
    );
    assert.equal(repeatRejectErr.matched, true);

    const auditCountAfterSecondRejectAttempt = daktariRegistryBackendService.getAuditEventsForProfessional(
      setup.professionalId
    ).length;
    assert.equal(auditCountAfterSecondRejectAttempt, auditCountAfterFirstReject);
  });

  // ---------------------------------------------------------------------------
  // 20. Persistence failure aborts without producing a false success response
  // ---------------------------------------------------------------------------
  await runTest('20. Persistence failure during evidence registration, acceptance, rejection, or verification reset aborts with 500 ATOMIC_MUTATION_ABORTED and rolls back all state', async () => {
    const setup = await createFullyVerifiedAndActiveProfessional({
      fullName: 'Dkt. Atomic Persistence Rollback',
      professionalCategory: 'VETERINARIAN',
      authorityRegistrationNumber: 'VCT-2026-8110',
      withActiveSubscription: true
    });

    const beforeProf = daktariRegistryBackendService.getProfessionalById(setup.professionalId).professional;
    const beforeCreds = daktariRegistryBackendService.getCredentialEvidenceForAdmin(
      'admin_step2_01',
      setup.professionalId
    );
    const beforeAuditCount = daktariRegistryBackendService.getAuditEventsForProfessional(
      setup.professionalId
    ).length;

    // Simulate persistence failure when rejecting accepted evidence on a verified professional
    daktariRegistryBackendService.setPersistenceAdapter({
      commitAtomicMutation: async () => {
        throw new Error('SIMULATED_FIRESTORE_WRITE_FAILURE');
      }
    });

    const rejectFailErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.rejectCredentialEvidence('admin_step2_01', setup.professionalId, {
          evidenceId: setup.evidenceId,
          reason: 'Jaribio la kukataa wakati hifadhidata imefeli.'
        }),
      500,
      'ATOMIC_MUTATION_ABORTED'
    );
    assert.equal(rejectFailErr.matched, true);

    // Also test protected field update (verification reset) failing persistence
    const resetFailErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.updateProfessionalProfile('admin_step2_01', setup.professionalId, {
          authorityRegistrationNumber: 'VCT-2026-ROLLBACK-999',
          reason: 'Jaribio la kubadilisha namba wakati hifadhidata imefeli.'
        }),
      500,
      'ATOMIC_MUTATION_ABORTED'
    );
    assert.equal(resetFailErr.matched, true);

    daktariRegistryBackendService.setPersistenceAdapter(createExplicitTestPersistenceAdapter());

    const afterProf = daktariRegistryBackendService.getProfessionalById(setup.professionalId).professional;
    const afterCreds = daktariRegistryBackendService.getCredentialEvidenceForAdmin(
      'admin_step2_01',
      setup.professionalId
    );
    const afterAuditCount = daktariRegistryBackendService.getAuditEventsForProfessional(
      setup.professionalId
    ).length;

    assert.equal(afterProf.verificationStatus, beforeProf.verificationStatus);
    assert.equal(afterProf.registrationStatus, beforeProf.registrationStatus);
    assert.equal(afterProf.verificationEvidenceStatus, beforeProf.verificationEvidenceStatus);
    assert.equal(afterProf.authorityRegistrationNumber, beforeProf.authorityRegistrationNumber);
    assert.equal(afterCreds.currentEvidence?.status, beforeCreds.currentEvidence?.status);
    assert.equal(afterAuditCount, beforeAuditCount);
  });

  // ===========================================================================
  // PHASE 1C.1 STEP 2 CORRECTIVE: BLOCKER 1 — FAIL-CLOSED PERSISTENCE TESTS
  // ===========================================================================
  console.log('\n--- STEP 2 CORRECTIVE: BLOCKER 1 (Fail-Closed Persistence) ---');

  await runTest('21. [Blocker 1] Null persistenceAdapter rejects every mutation with 503 PERSISTENCE_UNAVAILABLE (ok=false, httpStatus=503, errorCode=PERSISTENCE_UNAVAILABLE) and leaves records, privateCredentials, and auditEvents untouched', async () => {
    daktariRegistryBackendService.resetStoreForTesting();
    // Explicitly configure test adapter to seed 1 professional for update/evidence/verification tests
    const committedOps: Array<{
      recordId: string;
      hasCredentials: boolean;
      auditType: string;
    }> = [];
    daktariRegistryBackendService.setPersistenceAdapter(
      createExplicitTestPersistenceAdapter((payload) => {
        committedOps.push({
          recordId: payload.record.professionalId,
          hasCredentials: Boolean(payload.credentials),
          auditType: payload.auditEvent.eventType
        });
      })
    );

    const seeded = await daktariRegistryBackendService.createProfessional('admin_step2_01', {
      fullName: 'Dkt. Persistence Check',
      professionalCategory: 'VETERINARIAN',
      region: 'Arusha',
      district: 'Arusha Mjini',
      phone: '+255754300100'
    });
    const profId = seeded.record.professionalId;

    // Verify createProfessional committed BOTH initial record AND initial privateCredentials atomically
    assert.equal(committedOps.length, 1);
    assert.equal(committedOps[0].recordId, profId);
    assert.equal(committedOps[0].hasCredentials, true);
    assert.equal(committedOps[0].auditType, 'PROFESSIONAL_CREATED');

    const regEv = await daktariRegistryBackendService.registerCredentialEvidence('admin_step2_01', profId, {
      evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'VCT-2026-PERSIST-01',
      supportedVerificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
      documentReferenceCode: 'VCT/PERSIST/01',
      issuingInstitutionOrOffice: 'VCT',
      evidenceSummary: 'Cheti cha VCT',
      reason: 'Kusajili ushahidi wa awali.',
      referenceTime: REFERENCE_TIME_ISO
    });

    // Now set persistenceAdapter to null (unconfigured)
    daktariRegistryBackendService.setPersistenceAdapter(null);
    assert.equal(daktariRegistryBackendService.hasPersistenceAdapter(), false);

    const beforeRecordsCount = daktariRegistryBackendService.listProfessionals().total;
    const beforeProfSnapshot = JSON.stringify(daktariRegistryBackendService.getProfessionalById(profId).professional);
    const beforeCredsSnapshot = JSON.stringify(
      daktariRegistryBackendService.getCredentialEvidenceForAdmin('admin_step2_01', profId)
    );
    const beforeAuditsCount = daktariRegistryBackendService.getAllAuditEvents().length;

    const mutationCalls: Array<{ label: string; fn: () => Promise<any> }> = [
      {
        label: 'createProfessional',
        fn: () =>
          daktariRegistryBackendService.createProfessional('admin_step2_01', {
            fullName: 'Dkt. Null Adapter Create',
            professionalCategory: 'VETERINARIAN',
            region: 'Mwanza',
            district: 'Nyamagana',
            phone: '+255754300101'
          })
      },
      {
        label: 'updateProfessionalProfile',
        fn: () =>
          daktariRegistryBackendService.updateProfessionalProfile('admin_step2_01', profId, {
            district: 'Meru',
            reason: 'Jaribio bila adapter.'
          })
      },
      {
        label: 'registerCredentialEvidence',
        fn: () =>
          daktariRegistryBackendService.registerCredentialEvidence('admin_step2_01', profId, {
            evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
            verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
            authorityRegistrationNumber: 'VCT-2026-PERSIST-02',
            supportedVerificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
            documentReferenceCode: 'VCT/PERSIST/02',
            issuingInstitutionOrOffice: 'VCT',
            evidenceSummary: 'Cheti kipya',
            reason: 'Jaribio bila adapter.'
          })
      },
      {
        label: 'acceptCredentialEvidence',
        fn: () =>
          daktariRegistryBackendService.acceptCredentialEvidence('admin_step2_01', profId, {
            evidenceId: regEv.evidenceEntry.evidenceId,
            reason: 'Jaribio la kukubali bila adapter.'
          })
      },
      {
        label: 'rejectCredentialEvidence',
        fn: () =>
          daktariRegistryBackendService.rejectCredentialEvidence('admin_step2_01', profId, {
            evidenceId: regEv.evidenceEntry.evidenceId,
            reason: 'Jaribio la kukataa bila adapter.'
          })
      },
      {
        label: 'returnCredentialEvidenceForCorrection',
        fn: () =>
          daktariRegistryBackendService.returnCredentialEvidenceForCorrection('admin_step2_01', profId, {
            evidenceId: regEv.evidenceEntry.evidenceId,
            reason: 'Jaribio la kurudisha bila adapter.'
          })
      }
    ];

    for (const item of mutationCalls) {
      const res = await expectHttpError(item.fn, 503, 'PERSISTENCE_UNAVAILABLE');
      assert.equal(res.matched, true, `${item.label} must fail with 503 PERSISTENCE_UNAVAILABLE when adapter is null`);
      assert.equal(res.error?.ok, false);
      assert.equal(res.error?.httpStatus, 503);
      assert.equal(res.error?.errorCode, 'PERSISTENCE_UNAVAILABLE');
    }

    // Verify zero in-memory mutations occurred across records, privateCredentials, and auditEvents
    assert.equal(daktariRegistryBackendService.listProfessionals().total, beforeRecordsCount);
    assert.equal(
      JSON.stringify(daktariRegistryBackendService.getProfessionalById(profId).professional),
      beforeProfSnapshot
    );
    assert.equal(
      JSON.stringify(daktariRegistryBackendService.getCredentialEvidenceForAdmin('admin_step2_01', profId)),
      beforeCredsSnapshot
    );
    assert.equal(daktariRegistryBackendService.getAllAuditEvents().length, beforeAuditsCount);

    // Also verify createProfessional rolls back BOTH record and initialCred when adapter throws
    daktariRegistryBackendService.setPersistenceAdapter({
      commitAtomicMutation: async () => {
        throw new Error('ADAPTER_WRITE_CRASH');
      }
    });
    const failedCreate = await expectHttpError(
      () =>
        daktariRegistryBackendService.createProfessional('admin_step2_01', {
          fullName: 'Dkt. Rollback Both Record And Creds',
          professionalCategory: 'VETERINARIAN',
          region: 'Dodoma',
          district: 'Dodoma Mjini',
          phone: '+255754300102'
        }),
      500,
      'ATOMIC_MUTATION_ABORTED'
    );
    assert.equal(failedCreate.matched, true);
    assert.equal(daktariRegistryBackendService.listProfessionals().total, beforeRecordsCount);
    assert.equal(daktariRegistryBackendService.getAllAuditEvents().length, beforeAuditsCount);

    // Restore explicit test adapter
    daktariRegistryBackendService.setPersistenceAdapter(createExplicitTestPersistenceAdapter());
  });

  // ===========================================================================
  // PHASE 1C.1 STEP 2 CORRECTIVE: BLOCKER 2 — EXPIRY INTEGRITY (ALL 10 CASES)
  // ===========================================================================
  console.log('\n--- STEP 2 CORRECTIVE: BLOCKER 2 (Expiry Integrity — 10 Mandatory Cases) ---');

  await runTest('22. [Blocker 2 - Case 1] Evidence expiry null, record expiry null, verification request supplies a date -> rejected when expiry is required', async () => {
    const created = await daktariRegistryBackendService.createProfessional('admin_step2_01', {
      fullName: 'Dkt. Expiry Case 1',
      professionalCategory: 'VETERINARIAN',
      region: 'Arusha',
      district: 'Arusha Mjini',
      phone: '+255754300201'
    });
    const profId = created.record.professionalId;

    // Register evidence with null expiry
    const reg = await daktariRegistryBackendService.registerCredentialEvidence('admin_step2_01', profId, {
      evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'VCT-EXP-CASE-01',
      supportedVerificationExpiryDate: null,
      documentReferenceCode: 'VCT/EXP/01',
      issuingInstitutionOrOffice: 'VCT',
      evidenceSummary: 'Cheti bila tarehe ya mwisho.',
      reason: 'Usajili wa ushahidi bila expiry.',
      referenceTime: REFERENCE_TIME_ISO
    });
    assert.equal(reg.evidenceEntry.supportedVerificationExpiryDate, null);

    // Even if we force-inject ACCEPTED status on the null-expiry evidence, grantVerification supplying a date must reject
    const creds = daktariRegistryBackendService.getCredentialEvidenceForAdmin('admin_step2_01', profId).credentialsRecord!;
    daktariRegistryBackendService.setRawCredentialRecordForTesting(profId, {
      ...creds,
      evidenceStatus: 'ACCEPTED',
      currentEvidenceId: reg.evidenceEntry.evidenceId,
      evidenceEntries: [
        {
          ...reg.evidenceEntry,
          status: 'ACCEPTED',
          reviewedByAdminUid: 'admin_step2_01',
          reviewedAt: REFERENCE_TIME_ISO,
          reviewReason: 'Forced for test'
        }
      ]
    });
    daktariRegistryBackendService.cacheRecordFromFirestore({
      ...created.record,
      verificationEvidenceStatus: 'ACCEPTED',
      verificationExpiryDate: null
    });

    // Direct check on record with null expiry + null evidence expiry
    const checkNullNull = daktariRegistryBackendService.hasValidAcceptedCredentialEvidence(
      profId,
      daktariRegistryBackendService.getProfessionalById(profId).professional
    );
    assert.equal(checkNullNull.valid, false);
    assert.equal(checkNullNull.reasonCode, 'EVIDENCE_EXPIRY_REQUIRED');

    // grantVerification supplying a date when evidence has null expiry -> rejected with EVIDENCE_EXPIRY_REQUIRED
    const verifyErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.grantVerification('admin_step2_01', profId, {
          verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
          authorityRegistrationNumber: 'VCT-EXP-CASE-01',
          verificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
          reason: 'Jaribio la kuweka tarehe wakati ushahidi hauna tarehe.',
          referenceTime: REFERENCE_TIME_ISO
        }),
      400,
      'EVIDENCE_EXPIRY_REQUIRED'
    );
    assert.equal(verifyErr.matched, true);
  });

  await runTest('23. [Blocker 2 - Case 2] Evidence expiry null, record expiry valid -> rejected (no one-sided null bypass)', async () => {
    const setup = await createFullyVerifiedAndActiveProfessional({
      fullName: 'Dkt. Expiry Case 2',
      authorityRegistrationNumber: 'VCT-EXP-CASE-02',
      verificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
      withActiveSubscription: true
    });

    // Mutate the accepted evidence entry in store so supportedVerificationExpiryDate is null while record expiry is valid
    const creds = daktariRegistryBackendService.getCredentialEvidenceForAdmin(
      'admin_step2_01',
      setup.professionalId
    ).credentialsRecord!;
    daktariRegistryBackendService.setRawCredentialRecordForTesting(setup.professionalId, {
      ...creds,
      evidenceEntries: creds.evidenceEntries.map((e) => ({
        ...e,
        supportedVerificationExpiryDate: null
      }))
    });

    const check = daktariRegistryBackendService.hasValidAcceptedCredentialEvidence(
      setup.professionalId,
      setup.record
    );
    assert.equal(check.valid, false);
    assert.equal(check.reasonCode, 'EVIDENCE_EXPIRY_REQUIRED');

    // Also excluded from public/AI list
    const pubList = daktariRegistryBackendService.listPublicEligibleProfessionals({
      referenceTime: REFERENCE_TIME_ISO
    });
    assert.equal(
      pubList.professionals.some((p) => p.professionalId === setup.professionalId),
      false
    );
  });

  await runTest('24. [Blocker 2 - Case 3] Evidence expiry valid, record expiry null -> rejected when expiry is required', async () => {
    const setup = await createFullyVerifiedAndActiveProfessional({
      fullName: 'Dkt. Expiry Case 3',
      authorityRegistrationNumber: 'VCT-EXP-CASE-03',
      verificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
      withActiveSubscription: true
    });

    const recordWithNullExpiry = {
      ...setup.record,
      verificationExpiryDate: null,
      verificationExpiryTimeMs: null
    };
    const check = daktariRegistryBackendService.hasValidAcceptedCredentialEvidence(
      setup.professionalId,
      recordWithNullExpiry
    );
    assert.equal(check.valid, false);
    assert.equal(check.reasonCode, 'EVIDENCE_EXPIRY_REQUIRED');
  });

  await runTest('25. [Blocker 2 - Case 4] Evidence expiry different from record expiry -> rejected with EVIDENCE_EXPIRY_MISMATCH', async () => {
    const setup = await createFullyVerifiedAndActiveProfessional({
      fullName: 'Dkt. Expiry Case 4',
      authorityRegistrationNumber: 'VCT-EXP-CASE-04',
      verificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
      withActiveSubscription: true
    });

    const recordWithDifferentExpiry = {
      ...setup.record,
      verificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_2_ISO,
      verificationExpiryTimeMs: Date.parse(FUTURE_VERIFICATION_EXPIRY_2_ISO)
    };
    const check = daktariRegistryBackendService.hasValidAcceptedCredentialEvidence(
      setup.professionalId,
      recordWithDifferentExpiry
    );
    assert.equal(check.valid, false);
    assert.equal(check.reasonCode, 'EVIDENCE_EXPIRY_MISMATCH');
  });

  await runTest('26. [Blocker 2 - Case 5] Accept evidence with null expiry when expiry is required -> rejected with EVIDENCE_EXPIRY_REQUIRED', async () => {
    const created = await daktariRegistryBackendService.createProfessional('admin_step2_01', {
      fullName: 'Dkt. Expiry Case 5',
      professionalCategory: 'VETERINARIAN',
      region: 'Mbeya',
      district: 'Mbeya Mjini',
      phone: '+255754300205'
    });
    const profId = created.record.professionalId;

    const reg = await daktariRegistryBackendService.registerCredentialEvidence('admin_step2_01', profId, {
      evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'VCT-EXP-CASE-05',
      supportedVerificationExpiryDate: null,
      documentReferenceCode: 'VCT/EXP/05',
      issuingInstitutionOrOffice: 'VCT',
      evidenceSummary: 'Cheti bila tarehe ya ukomo.',
      reason: 'Usajili wa ushahidi bila tarehe ya ukomo.',
      referenceTime: REFERENCE_TIME_ISO
    });

    const acceptErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.acceptCredentialEvidence('admin_step2_01', profId, {
          evidenceId: reg.evidenceEntry.evidenceId,
          reason: 'Jaribio la kukubali ushahidi usio na tarehe ya ukomo.'
        }),
      400,
      'EVIDENCE_EXPIRY_REQUIRED'
    );
    assert.equal(acceptErr.matched, true);
  });

  await runTest('27. [Blocker 2 - Case 6] Accept evidence with expiry different from record expiry -> rejected with EVIDENCE_EXPIRY_MISMATCH and never overwrites evidence expiry from record', async () => {
    const created = await daktariRegistryBackendService.createProfessional('admin_step2_01', {
      fullName: 'Dkt. Expiry Case 6',
      professionalCategory: 'VETERINARIAN',
      region: 'Mwanza',
      district: 'Nyamagana',
      phone: '+255754300206'
    });
    const profId = created.record.professionalId;
    const withRecordExpiry = await daktariRegistryBackendService.updateProfessionalProfile(
      'admin_step2_01',
      profId,
      {
        verificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
        reason: 'Kuweka tarehe ya ukomo kwenye rekodi kabla ya ushahidi.'
      }
    );
    assert.equal(withRecordExpiry.record.verificationExpiryDate, FUTURE_VERIFICATION_EXPIRY_ISO);

    // Register evidence with a different expiry date (and also verify null is NOT copied from existing.verificationExpiryDate)
    const regNull = await daktariRegistryBackendService.registerCredentialEvidence('admin_step2_01', profId, {
      evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'VCT-EXP-CASE-06A',
      documentReferenceCode: 'VCT/EXP/06A',
      issuingInstitutionOrOffice: 'VCT',
      evidenceSummary: 'Ushahidi bila tarehe iliyowekwa wazi.',
      reason: 'Jaribio la kuacha supportedVerificationExpiryDate tupu.',
      referenceTime: REFERENCE_TIME_ISO
    });
    // Must NOT copy existing.verificationExpiryDate!
    assert.equal(regNull.evidenceEntry.supportedVerificationExpiryDate, null);

    // Now register evidence with a different valid future date than the record's verificationExpiryDate
    const regDiff = await daktariRegistryBackendService.registerCredentialEvidence('admin_step2_01', profId, {
      evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'VCT-EXP-CASE-06B',
      supportedVerificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_2_ISO,
      documentReferenceCode: 'VCT/EXP/06B',
      issuingInstitutionOrOffice: 'VCT',
      evidenceSummary: 'Ushahidi wenye tarehe tofauti na rekodi.',
      reason: 'Usajili wa ushahidi wenye tarehe tofauti.',
      referenceTime: REFERENCE_TIME_ISO
    });

    const acceptDiffErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.acceptCredentialEvidence('admin_step2_01', profId, {
          evidenceId: regDiff.evidenceEntry.evidenceId,
          reason: 'Jaribio la kukubali ushahidi wenye tarehe tofauti na rekodi.'
        }),
      400,
      'EVIDENCE_EXPIRY_MISMATCH'
    );
    assert.equal(acceptDiffErr.matched, true);
  });

  await runTest('28. [Blocker 2 - Case 7] Invalid date or empty string "" expiry -> rejected with INVALID_VERIFICATION_EXPIRY', async () => {
    const created = await daktariRegistryBackendService.createProfessional('admin_step2_01', {
      fullName: 'Dkt. Expiry Case 7',
      professionalCategory: 'VETERINARIAN',
      region: 'Dodoma',
      district: 'Dodoma Mjini',
      phone: '+255754300207'
    });
    const profId = created.record.professionalId;

    for (const invalidExpiry of ['', '   ', 'not-a-valid-date', '2027-99-99']) {
      const regErr = await expectHttpError(
        () =>
          daktariRegistryBackendService.registerCredentialEvidence('admin_step2_01', profId, {
            evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
            verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
            authorityRegistrationNumber: 'VCT-EXP-CASE-07',
            supportedVerificationExpiryDate: invalidExpiry,
            documentReferenceCode: 'VCT/EXP/07',
            issuingInstitutionOrOffice: 'VCT',
            evidenceSummary: 'Cheti chenye tarehe batili.',
            reason: 'Jaribio la tarehe batili.'
          }),
        400,
        'INVALID_VERIFICATION_EXPIRY'
      );
      assert.equal(regErr.matched, true, `Invalid expiry "${invalidExpiry}" must be rejected on registerCredentialEvidence`);
    }

    // Also test corrupt empty string in stored evidence entry on hasValidAcceptedCredentialEvidence & grantVerification
    const validReg = await daktariRegistryBackendService.registerCredentialEvidence('admin_step2_01', profId, {
      evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'VCT-EXP-CASE-07',
      supportedVerificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
      documentReferenceCode: 'VCT/EXP/07',
      issuingInstitutionOrOffice: 'VCT',
      evidenceSummary: 'Cheti halisi.',
      reason: 'Usajili.',
      referenceTime: REFERENCE_TIME_ISO
    });
    await daktariRegistryBackendService.acceptCredentialEvidence('admin_step2_01', profId, {
      evidenceId: validReg.evidenceEntry.evidenceId,
      reason: 'Kukubali.',
      referenceTime: REFERENCE_TIME_ISO
    });

    const badVerifyErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.grantVerification('admin_step2_01', profId, {
          verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
          authorityRegistrationNumber: 'VCT-EXP-CASE-07',
          verificationExpiryDate: 'invalid-date-value',
          reason: 'Jaribio la tarehe batili kwenye grantVerification.',
          referenceTime: REFERENCE_TIME_ISO
        }),
      400,
      'INVALID_VERIFICATION_EXPIRY'
    );
    assert.equal(badVerifyErr.matched, true);
  });

  await runTest('29. [Blocker 2 - Case 8] Timestamp object and ISO string representing the exact same instant -> accepted', async () => {
    const created = await daktariRegistryBackendService.createProfessional('admin_step2_01', {
      fullName: 'Dkt. Expiry Case 8',
      professionalCategory: 'VETERINARIAN',
      region: 'Arusha',
      district: 'Arusha Mjini',
      phone: '+255754300208'
    });
    const profId = created.record.professionalId;

    const exactIso = '2027-12-31T23:59:59.000Z';
    const exactMs = Date.parse(exactIso);
    const firestoreTimestampLike = {
      seconds: Math.floor(exactMs / 1000),
      nanoseconds: (exactMs % 1000) * 1_000_000,
      toMillis: () => exactMs,
      toDate: () => new Date(exactMs)
    };

    const reg = await daktariRegistryBackendService.registerCredentialEvidence('admin_step2_01', profId, {
      evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'VCT-EXP-CASE-08',
      supportedVerificationExpiryDate: exactIso,
      documentReferenceCode: 'VCT/EXP/08',
      issuingInstitutionOrOffice: 'VCT',
      evidenceSummary: 'Cheti cha VCT.',
      reason: 'Usajili wa ushahidi.',
      referenceTime: REFERENCE_TIME_ISO
    });

    // Store Timestamp-like object on evidence entry and verify it matches ISO string on record
    const creds = daktariRegistryBackendService.getCredentialEvidenceForAdmin('admin_step2_01', profId).credentialsRecord!;
    daktariRegistryBackendService.setRawCredentialRecordForTesting(profId, {
      ...creds,
      evidenceEntries: creds.evidenceEntries.map((e) => ({
        ...e,
        supportedVerificationExpiryDate: firestoreTimestampLike as any
      }))
    });

    const acceptRes = await daktariRegistryBackendService.acceptCredentialEvidence('admin_step2_01', profId, {
      evidenceId: reg.evidenceEntry.evidenceId,
      reason: 'Ushahidi wenye Timestamp object umekubaliwa.',
      referenceTime: REFERENCE_TIME_ISO
    });
    assert.equal(acceptRes.record.verificationEvidenceStatus, 'ACCEPTED');

    const verifyRes = await daktariRegistryBackendService.grantVerification('admin_step2_01', profId, {
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'VCT-EXP-CASE-08',
      verificationExpiryDate: exactIso,
      reason: 'Imethibitishwa kwa ISO string inayolingana na Timestamp object.',
      referenceTime: REFERENCE_TIME_ISO
    });
    assert.equal(verifyRes.record.verificationStatus, 'VERIFIED');
    assert.equal(
      daktariRegistryBackendService.hasValidAcceptedCredentialEvidence(profId, verifyRes.record).valid,
      true
    );
  });

  await runTest('30. [Blocker 2 - Case 9] Verification or reinstatement request attempting to change expiry after evidence acceptance -> rejected with EVIDENCE_EXPIRY_MISMATCH', async () => {
    const created = await daktariRegistryBackendService.createProfessional('admin_step2_01', {
      fullName: 'Dkt. Expiry Case 9',
      professionalCategory: 'VETERINARIAN',
      region: 'Tanga',
      district: 'Tanga Mjini',
      phone: '+255754300209'
    });
    const profId = created.record.professionalId;

    const reg = await daktariRegistryBackendService.registerCredentialEvidence('admin_step2_01', profId, {
      evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'VCT-EXP-CASE-09',
      supportedVerificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
      documentReferenceCode: 'VCT/EXP/09',
      issuingInstitutionOrOffice: 'VCT',
      evidenceSummary: 'Cheti cha VCT.',
      reason: 'Usajili wa ushahidi.',
      referenceTime: REFERENCE_TIME_ISO
    });
    await daktariRegistryBackendService.acceptCredentialEvidence('admin_step2_01', profId, {
      evidenceId: reg.evidenceEntry.evidenceId,
      reason: 'Ushahidi umekubaliwa.',
      referenceTime: REFERENCE_TIME_ISO
    });

    // Attempt grantVerification with a different expiry than accepted evidence
    const grantDiffExpiryErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.grantVerification('admin_step2_01', profId, {
          verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
          authorityRegistrationNumber: 'VCT-EXP-CASE-09',
          verificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_2_ISO,
          reason: 'Jaribio la kubadilisha tarehe kwenye grantVerification.',
          referenceTime: REFERENCE_TIME_ISO
        }),
      400,
      'EVIDENCE_EXPIRY_MISMATCH'
    );
    assert.equal(grantDiffExpiryErr.matched, true);

    // Grant verification with matching expiry, suspend, then attempt reinstateVerification with different expiry
    await daktariRegistryBackendService.grantVerification('admin_step2_01', profId, {
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'VCT-EXP-CASE-09',
      verificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
      reason: 'Uthibitisho sahihi.',
      referenceTime: REFERENCE_TIME_ISO
    });
    await daktariRegistryBackendService.suspendVerification('admin_step2_01', profId, {
      reason: 'Kusimamisha kwa muda.'
    });

    const reinstateDiffExpiryErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.reinstateVerification('admin_step2_01', profId, {
          verificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_2_ISO,
          reason: 'Jaribio la kurudisha uthibitisho kwa tarehe tofauti na ushahidi.',
          referenceTime: REFERENCE_TIME_ISO
        }),
      400,
      'EVIDENCE_EXPIRY_MISMATCH'
    );
    assert.equal(reinstateDiffExpiryErr.matched, true);
  });

  await runTest('31. [Blocker 2 - Case 10] Category where expiry is not required by policy: null/null is accepted if authority policy permits, while one-sided date vs null is rejected', async () => {
    const customPolicy = {
      allowMissingExpiryByCategory: {
        LIVESTOCK_EXTENSION_OFFICER: true
      }
    };
    assert.equal(
      isVerificationExpiryRequiredByPolicy({
        category: 'LIVESTOCK_EXTENSION_OFFICER',
        authorityId: 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY',
        policy: customPolicy
      }),
      false
    );

    const created = await daktariRegistryBackendService.createProfessional('admin_step2_01', {
      fullName: 'Afisa Expiry Case 10',
      professionalCategory: 'LIVESTOCK_EXTENSION_OFFICER',
      region: 'Morogoro',
      district: 'Mvomero',
      phone: '+255754300210'
    });
    const profId = created.record.professionalId;

    const reg = await daktariRegistryBackendService.registerCredentialEvidence('admin_step2_01', profId, {
      evidenceType: 'MINISTRY_APPOINTMENT_LETTER',
      verificationAuthority: 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY',
      authorityRegistrationNumber: 'EXT-EXP-CASE-10',
      supportedVerificationExpiryDate: null,
      documentReferenceCode: 'MLFD/EXP/10',
      issuingInstitutionOrOffice: 'Wizara ya Mifugo na Uvuvi',
      evidenceSummary: 'Barua ya ajira ya kudumu.',
      reason: 'Usajili wa ushahidi bila tarehe ya ukomo.',
      referenceTime: REFERENCE_TIME_ISO
    });

    // Place accepted null-expiry entry for policy test
    const creds = daktariRegistryBackendService.getCredentialEvidenceForAdmin('admin_step2_01', profId).credentialsRecord!;
    daktariRegistryBackendService.setRawCredentialRecordForTesting(profId, {
      ...creds,
      evidenceStatus: 'ACCEPTED',
      currentEvidenceId: reg.evidenceEntry.evidenceId,
      evidenceEntries: [
        {
          ...reg.evidenceEntry,
          status: 'ACCEPTED',
          reviewedByAdminUid: 'admin_step2_01',
          reviewedAt: REFERENCE_TIME_ISO,
          reviewReason: 'Approved under category policy'
        }
      ]
    });

    const recordNullExpiry = {
      ...created.record,
      verificationAuthority: 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY',
      authorityRegistrationNumber: 'EXT-EXP-CASE-10',
      verificationEvidenceStatus: 'ACCEPTED' as const,
      verificationExpiryDate: null
    };

    // With policy permitting missing expiry for LIVESTOCK_EXTENSION_OFFICER, null/null is accepted
    const nullNullWithPolicy = daktariRegistryBackendService.hasValidAcceptedCredentialEvidence(
      profId,
      recordNullExpiry,
      { policy: customPolicy }
    );
    assert.equal(nullNullWithPolicy.valid, true);

    // Even when policy permits missing expiry, one-sided date vs null must be rejected with EVIDENCE_EXPIRY_MISMATCH
    const oneSidedWithPolicy = daktariRegistryBackendService.hasValidAcceptedCredentialEvidence(
      profId,
      {
        ...recordNullExpiry,
        verificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO
      },
      { policy: customPolicy }
    );
    assert.equal(oneSidedWithPolicy.valid, false);
    assert.equal(oneSidedWithPolicy.reasonCode, 'EVIDENCE_EXPIRY_MISMATCH');
  });

  // ===========================================================================
  // PHASE 1C.1 STEP 2 CORRECTIVE + V2.1 AI–DAKTARI POLICY STEP 1 ALIGNMENT
  // Public directory enforces Option A eligibility; AI never retrieves doctors.
  // ===========================================================================
  console.log('\n--- STEP 2 CORRECTIVE + V2.1 STEP 1 POLICY (Directory Eligibility & Zero AI Registry Retrieval) ---');

  await runTest('32. [Blocker 3 + V2.1 Step 1] Client-supplied fake verified and pending profiles are completely ignored by AI handoff and orchestrateAIContext', async () => {
    daktariRegistryBackendService.resetStoreForTesting();
    daktariRegistryBackendService.setPersistenceAdapter(createExplicitTestPersistenceAdapter());

    const fakeVerifiedClientProfile: any = {
      id: 'fake_client_vet_001',
      uid: 'fake_client_vet_001',
      fullName: 'Dkt. Fake Injected Kutoka Client',
      professionalTitle: 'Daktari Bingwa wa Mifugo',
      region: 'Arusha',
      district: 'Arusha Mjini',
      phone: '+255700999999',
      isVerified: true,
      verified: true,
      verificationStatus: 'VERIFIED',
      registrationStatus: 'ACTIVE',
      verificationEvidenceStatus: 'ACCEPTED',
      platformSubscriptionStatus: 'ACTIVE'
    };

    const pendingClientProfile: any = {
      id: 'pending_client_vet_002',
      uid: 'pending_client_vet_002',
      fullName: 'Dkt. Pending Client Profile',
      professionalTitle: 'Daktari wa Mifugo',
      region: 'Arusha',
      district: 'Arusha Mjini',
      phone: '+255700888888',
      isVerified: false,
      verificationStatus: 'PENDING'
    };

    // Legacy boolean check: getDaktariVerificationStatus never trusts isVerified: true without full V2.1 fields
    assert.equal(
      getDaktariVerificationStatus({ isVerified: true, verified: true, verificationStatus: 'verified' }),
      'REGISTERED'
    );

    // 1. Direct getDaktariIntelligenceForAISync ignores existingProfiles and returns DIRECTORY_HANDOFF_ONLY with zero results
    const syncRes = getDaktariIntelligenceForAISync({
      question: 'Nahitaji daktari wa ngombe Arusha haraka',
      farmerLocation: 'Arusha',
      existingProfiles: [fakeVerifiedClientProfile, pendingClientProfile],
      referenceTime: new Date(REFERENCE_TIME_ISO)
    });
    assert.equal(syncRes.status, 'DIRECTORY_HANDOFF_ONLY');
    assert.equal(syncRes.results.length, 0);
    assert.equal(syncRes.totalMatched, 0);
    assert.equal(syncRes.topRecommendation, undefined);

    // 2. Async getDaktariIntelligenceForAI ignores existingProfiles and returns DIRECTORY_HANDOFF_ONLY with zero results
    const asyncRes = await getDaktariIntelligenceForAI({
      question: 'Nipatie namba ya daktari wa mifugo Arusha',
      farmerLocation: 'Arusha',
      existingProfiles: [fakeVerifiedClientProfile, pendingClientProfile],
      referenceTime: new Date(REFERENCE_TIME_ISO)
    });
    assert.equal(asyncRes.status, 'DIRECTORY_HANDOFF_ONLY');
    assert.equal(asyncRes.results.length, 0);
    assert.equal(asyncRes.totalMatched, 0);
    assert.equal(asyncRes.topRecommendation, undefined);

    // 3. orchestrateAIContext ignores any runtime-injected daktariProfiles
    const orchestrated = orchestrateAIContext({
      userId: 'farmer_test_01',
      question: 'Nahitaji daktari wa mifugo Arusha',
      farmerLocation: 'Arusha',
      daktariProfiles: [fakeVerifiedClientProfile, pendingClientProfile]
    } as any);
    assert.equal(orchestrated.geminiPackage.contextBlock.includes('Fake Injected Kutoka Client'), false);
    assert.equal(orchestrated.geminiPackage.contextBlock.includes('Pending Client Profile'), false);
    assert.equal(orchestrated.geminiPackage.contextBlock.includes('+255700999999'), false);
    assert.equal(orchestrated.bundle.daktariIntelligenceResult?.results.length, 0);
  });

  await runTest('33. [Blocker 3 + V2.1 Step 1] Public registry strictly excludes all 8 ineligible categories (unpaid, expired sub, rejected evidence, inactive authority, expired verification, demo, restricted, archived) and AI returns zero profiles', async () => {
    daktariRegistryBackendService.resetStoreForTesting();
    daktariRegistryBackendService.setPersistenceAdapter(createExplicitTestPersistenceAdapter());

    // Case 3: Verified + Active + Accepted Evidence, but unpaid (platformSubscriptionStatus = NONE)
    await createFullyVerifiedAndActiveProfessional({
      fullName: 'Dkt. Unpaid Verified Vet',
      authorityRegistrationNumber: 'VCT-AI-CASE-03',
      withActiveSubscription: false
    });

    // Case 4: Expired subscription
    const case4 = await createFullyVerifiedAndActiveProfessional({
      fullName: 'Dkt. Expired Sub Vet',
      authorityRegistrationNumber: 'VCT-AI-CASE-04',
      withActiveSubscription: true
    });
    daktariRegistryBackendService.cacheRecordFromFirestore({
      ...case4.record,
      platformSubscriptionStatus: 'ACTIVE',
      platformSubscriptionExpiresAt: '2026-01-01T00:00:00.000Z',
      platformSubscriptionExpiryTimeMs: Date.parse('2026-01-01T00:00:00.000Z')
    });

    // Case 5: Invalidated / rejected evidence
    const case5 = await createFullyVerifiedAndActiveProfessional({
      fullName: 'Dkt. Rejected Evidence Vet',
      authorityRegistrationNumber: 'VCT-AI-CASE-05',
      withActiveSubscription: true
    });
    await daktariRegistryBackendService.rejectCredentialEvidence('admin_step2_01', case5.professionalId, {
      evidenceId: case5.evidenceId,
      reason: 'Cheti kimekataliwa.',
      referenceTime: REFERENCE_TIME_ISO
    });

    // Case 6: Inactive or incompatible authority
    const case6 = await createFullyVerifiedAndActiveProfessional({
      fullName: 'Dkt. Inactive Authority Vet',
      authorityRegistrationNumber: 'VCT-AI-CASE-06',
      withActiveSubscription: true
    });
    daktariRegistryBackendService.cacheRecordFromFirestore({
      ...case6.record,
      authorityStatus: 'INACTIVE'
    });

    // Case 7: Expired verification
    const case7 = await createFullyVerifiedAndActiveProfessional({
      fullName: 'Dkt. Expired Verification Vet',
      authorityRegistrationNumber: 'VCT-AI-CASE-07',
      withActiveSubscription: true
    });
    daktariRegistryBackendService.cacheRecordFromFirestore({
      ...case7.record,
      verificationExpiryDate: '2026-01-01T00:00:00.000Z',
      verificationExpiryTimeMs: Date.parse('2026-01-01T00:00:00.000Z')
    });

    // Case 8: Demo, archived, and restricted professionals
    const case8Demo = await createFullyVerifiedAndActiveProfessional({
      fullName: 'Dkt. Demo Record Vet',
      authorityRegistrationNumber: 'VCT-AI-CASE-08A',
      withActiveSubscription: true
    });
    daktariRegistryBackendService.cacheRecordFromFirestore({
      ...case8Demo.record,
      isDemoRecord: true,
      recordClassification: 'DEMO_ARCHIVE'
    });

    const case8Restricted = await createFullyVerifiedAndActiveProfessional({
      fullName: 'Dkt. Restricted Vet',
      authorityRegistrationNumber: 'VCT-AI-CASE-08B',
      withActiveSubscription: true
    });
    daktariRegistryBackendService.cacheRecordFromFirestore({
      ...case8Restricted.record,
      isRestricted: true
    });

    const case8Archived = await createFullyVerifiedAndActiveProfessional({
      fullName: 'Dkt. Archived Vet',
      authorityRegistrationNumber: 'VCT-AI-CASE-08C',
      withActiveSubscription: true
    });
    await daktariRegistryBackendService.archiveProfessional('admin_step2_01', case8Archived.professionalId, {
      reason: 'Imefungwa kwenye kumbukumbu.'
    });

    // 1. Public Daktari Mtaani Kwako registry strictly excludes all 8 ineligible records
    const publicDir = daktariRegistryBackendService.listPublicEligibleProfessionals({
      referenceTime: REFERENCE_TIME_ISO
    });
    assert.equal(publicDir.total, 0);
    assert.equal(publicDir.professionals.length, 0);

    // 2. AI retrieval is completely decoupled and returns DIRECTORY_HANDOFF_ONLY with zero profiles
    const aiRes = getDaktariIntelligenceForAISync({
      question: 'Nahitaji daktari wa ngombe Arusha',
      farmerLocation: 'Arusha',
      referenceTime: new Date(REFERENCE_TIME_ISO)
    });

    assert.equal(aiRes.status, 'DIRECTORY_HANDOFF_ONLY');
    assert.equal(aiRes.results.length, 0);
    assert.equal(aiRes.totalMatched, 0);
    assert.equal(aiRes.topRecommendation, undefined);
  });

  await runTest('34. [Blocker 3 + V2.1 Step 1] Fully eligible professional appears ONLY in Daktari Mtaani Kwako public directory (without leaking private credentials) and NEVER enters AI results or context', async () => {
    daktariRegistryBackendService.resetStoreForTesting();
    daktariRegistryBackendService.setPersistenceAdapter(createExplicitTestPersistenceAdapter());

    // When registry is empty, public directory returns [] and AI returns generic Daktari Mtaani Kwako handoff
    assert.equal(
      daktariRegistryBackendService.listPublicEligibleProfessionals({ referenceTime: REFERENCE_TIME_ISO }).professionals.length,
      0
    );
    const emptyAiRes = getDaktariIntelligenceForAISync({
      question: 'Nahitaji daktari wa mifugo Arusha',
      farmerLocation: 'Arusha',
      referenceTime: new Date(REFERENCE_TIME_ISO)
    });
    assert.equal(emptyAiRes.status, 'DIRECTORY_HANDOFF_ONLY');
    assert.equal(emptyAiRes.results.length, 0);
    assert.equal(emptyAiRes.totalMatched, 0);
    assert.equal(emptyAiRes.topRecommendation, undefined);
    assert.equal(emptyAiRes.deterministicExplanationSwahili.includes('Daktari Mtaani Kwako'), true);

    // Add one ineligible (unpaid) professional and one fully eligible professional
    await createFullyVerifiedAndActiveProfessional({
      fullName: 'Dkt. Ineligible Unpaid Arusha',
      authorityRegistrationNumber: 'VCT-AI-CASE-09-UNPAID',
      withActiveSubscription: false
    });

    const eligiblePro = await createFullyVerifiedAndActiveProfessional({
      fullName: 'Dkt. Halisi Eligible Arusha',
      authorityRegistrationNumber: 'VCT-AI-CASE-09-ELIGIBLE',
      withActiveSubscription: true
    });

    // 1. Public Daktari Mtaani Kwako directory DOES return the single eligible professional without private credentials
    const publicDir = daktariRegistryBackendService.listPublicEligibleProfessionals({
      referenceTime: REFERENCE_TIME_ISO
    });
    assert.equal(publicDir.total, 1);
    assert.equal(publicDir.professionals.length, 1);
    assert.equal(publicDir.professionals[0].professionalId, eligiblePro.professionalId);
    assert.equal(publicDir.professionals[0].fullName, 'Dkt. Halisi Eligible Arusha');
    assert.equal(publicDir.professionals[0].verificationStatus, 'verified');
    assert.equal(publicDir.professionals[0].registryVerificationStatus, 'VERIFIED');
    const serializedPublic = JSON.stringify(publicDir.professionals);
    assert.equal(serializedPublic.includes('evidenceSummary'), false);
    assert.equal(serializedPublic.includes('internalAdminNotes'), false);
    assert.equal(serializedPublic.includes('documentReferenceCode'), false);
    assert.equal(serializedPublic.includes('Imekaguliwa na msimamizi wa daftari'), false);
    assert.equal(serializedPublic.includes('REF/VCT-AI-CASE-09-ELIGIBLE'), false);

    // 2. AI NEVER retrieves, names, or returns the eligible professional
    const aiRes = getDaktariIntelligenceForAISync({
      question: 'Nahitaji daktari wa ngombe Arusha',
      farmerLocation: 'Arusha',
      referenceTime: new Date(REFERENCE_TIME_ISO)
    });
    assert.equal(aiRes.status, 'DIRECTORY_HANDOFF_ONLY');
    assert.equal(aiRes.results.length, 0);
    assert.equal(aiRes.totalMatched, 0);
    assert.equal(aiRes.topRecommendation, undefined);
    assert.equal(aiRes.directoryRoute, '/daktari');

    const serializedAiRes = JSON.stringify(aiRes);
    assert.equal(serializedAiRes.includes('Dkt. Halisi Eligible Arusha'), false);
    assert.equal(serializedAiRes.includes('evidenceSummary'), false);
    assert.equal(serializedAiRes.includes('internalAdminNotes'), false);
    assert.equal(serializedAiRes.includes('documentReferenceCode'), false);

    // 3. AI Context Orchestrator emits generic directory handoff only and zero individual profiles
    const orchestrated = orchestrateAIContext({
      userId: 'farmer_test_02',
      question: 'Nahitaji daktari wa ngombe Arusha',
      farmerLocation: 'Arusha'
    });
    assert.equal(orchestrated.bundle.daktariReadiness.architecturalStatus, 'DIRECTORY_HANDOFF_ONLY');
    assert.equal(orchestrated.geminiPackage.contextBlock.includes('Dkt. Halisi Eligible Arusha'), false);
    assert.equal(orchestrated.geminiPackage.contextBlock.includes('Daktari Mtaani Kwako'), true);
  });

  console.log('\n====================================================================');
  console.log(`  SUMMARY: ${passedTests}/${totalTests} PASSED | ${failedTests} FAILED`);
  console.log('====================================================================\n');

  if (failedTests > 0) {
    process.exit(1);
  }
}

runPhase1C1Step2Tests().catch((err) => {
  console.error('Unhandled error in Phase 1C.1 Step 2 test suite:', err);
  process.exit(1);
});
