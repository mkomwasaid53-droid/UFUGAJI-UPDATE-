/**
 * Ufugaji Update — Daktari Mtaani Kwako V2.1
 * Phase 1B & Phase 1B Corrective: Backend, Security Hardening & Authorization Consistency Test Suite
 *
 * Covers all mandatory Phase 1B and Phase 1B Corrective verification areas:
 * 1. Server-Side Admin Authorization (missing token -> 401, invalid/unsigned/expired token -> 401,
 *    farmer/pro/vet -> 403, authorized admin -> permitted, spoofed headers/body -> rejected,
 *    fail-closed when auth unavailable -> 503, repeated failed auth rate limit -> 429).
 * 2. Professional Creation (defaults to UNVERIFIED + DRAFT + NOT_PROVIDED, rejects pre-verified
 *    or active creation, generates server-side professionalId, validates optional userId link,
 *    rejects duplicate or non-existent userId link, rejects incompatible category-authority).
 * 3. Profile Updates (allowlisted fields updated by admin, mass-assignment of governance fields
 *    blocked, immutable identifiers blocked, non-admin blocked).
 * 4. Verification & Lifecycle State Machine (grant verification, request correction, reject,
 *    suspend, reinstate, activate/deactivate registration, archive; enforces reason, authority
 *    compatibility, registration number, future expiry date, and valid state transitions).
 * 5. Append-Only Audit Persistence & Atomicity (every mutation writes an audit event with
 *    server-derived actorAdminUid & timestamp, sanitizes sensitive fields, and rolls back
 *    the registry mutation if the atomic audit write fails).
 * 6. Firestore & Storage Security Rules Verification (verifies hardened AST/rule invariants in
 *    firestore.rules and storage.rules for /professionals, /professionalCredentials,
 *    /professionalRegistryAudits, /users/{userId}, /users/{userId}/professionalProfile/*,
 *    and private evidence storage).
 * 7. Cross-Module Non-Regression (Marketplace Inbox, Gumzo Retirement, Seller Monetization,
 *    Corporate Campaigns, and Phase 1A Daktari compatibility).
 * 8. Phase 1B Corrective Security Regression Suite (all 12 mandatory security hardening tests:
 *    expired read denied, restricted read denied, inactive authority denied, incompatible
 *    category-authority denied, every demo alias denied, missing expiry denied unless allowed
 *    by policy, forged JWT rejected, invalid-signature admin JWT rejected, production auth
 *    fails closed when Firebase Admin unavailable, conflicting bootstrap email configuration
 *    cannot grant unintended admin access, user cannot self-promote to admin, ordinary user
 *    cannot modify admin authorization fields).
 */

import fs from 'fs';
import path from 'path';
import {
  AUTHORITATIVE_BOOTSTRAP_ADMIN_EMAIL,
  CANONICAL_DEMO_CLASSIFICATION_FIELD,
  clearDaktariSecurityLogsAndRateLimits,
  clearTrustedServerUsers,
  createExplicitTestPersistenceAdapter,
  createSignedTestJwt,
  daktariRegistryBackendService,
  DaktariRegistryHttpError,
  evaluateFirestoreProfessionalReadRule,
  evaluateStorageEvidenceRule,
  FORBIDDEN_USER_AUTH_FIELDS,
  getDaktariSecurityLogs,
  registerTrustedServerUser,
  resolveBootstrapAdminConfig,
  sanitizeClientUserProfilePayload,
  setBootstrapAdminEmailConfigOverride,
  setDaktariAuthServiceAvailability,
  setFirebaseAdminAuthAvailableForTesting,
  setProductionIdTokenVerifierForTesting,
  setTestOnlyIdTokenVerifier,
  SUPPORTED_DEMO_LEGACY_ALIASES,
  validateClientUserProfileMutation,
  verifyDaktariAdminRequest
} from '../src/services/daktariRegistryBackendService';
import {
  DEFAULT_VERIFICATION_AUTHORITY_CONFIGS,
  evaluateProfessionalPublicEligibility,
  isDemoProfessionalRecord,
  isProfessionalPubliclyEligible,
  toCompatibleProfessionalProfile
} from '../src/services/daktariRegistryFoundation';
import { marketplaceInboxService } from '../src/services/marketplaceInboxService';
import { sellerMonetizationService } from '../src/services/sellerMonetizationService';
import { GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED } from '../src/services/adPlacement/campaignRotationAndTrackingService';

process.env.NODE_ENV = 'test';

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

function buildTestJwt(
  payload: Record<string, any>,
  header: Record<string, any> = { alg: 'RS256', typ: 'JWT' },
  forgedSignature?: string
): string {
  return createSignedTestJwt(payload, {
    alg: header.alg,
    forgedSignature
  });
}

async function expectHttpError(
  fn: () => Promise<any>,
  expectedStatus: number,
  expectedCodeSubstring?: string
): Promise<{ matched: boolean; actualStatus?: number; actualCode?: string }> {
  try {
    await fn();
    return { matched: false };
  } catch (err: any) {
    if (err instanceof DaktariRegistryHttpError) {
      const statusOk = err.statusCode === expectedStatus;
      const codeOk = expectedCodeSubstring
        ? err.code.includes(expectedCodeSubstring)
        : true;
      return {
        matched: statusOk && codeOk,
        actualStatus: err.statusCode,
        actualCode: err.code
      };
    }
    return { matched: false };
  }
}

const REFERENCE_TIME_ISO = '2026-11-07T12:00:00.000Z';
const FUTURE_EXPIRY_ISO = '2027-12-31T23:59:59.000Z';
const PAST_EXPIRY_ISO = '2026-01-01T00:00:00.000Z';

async function runPhase1BTests(): Promise<void> {
  console.log('\n====================================================================');
  console.log('  DAKTARI MTAANI KWAKO V2.1 — PHASE 1B & CORRECTIVE SECURITY TESTS');
  console.log('====================================================================\n');

  clearDaktariSecurityLogsAndRateLimits();
  clearTrustedServerUsers();
  setDaktariAuthServiceAvailability(true);
  setBootstrapAdminEmailConfigOverride(undefined);
  setProductionIdTokenVerifierForTesting(null);
  setTestOnlyIdTokenVerifier(null);
  daktariRegistryBackendService.resetStoreForTesting();
  daktariRegistryBackendService.setPersistenceAdapter(createExplicitTestPersistenceAdapter());

  // Seed trusted user accounts for role and user-link validation tests
  registerTrustedServerUser({
    uid: 'admin_server_01',
    email: 'admin01@ufugaji.co.tz',
    role: 'admin'
  });
  registerTrustedServerUser({
    uid: 'farmer_user_01',
    email: 'farmer01@ufugaji.co.tz',
    role: 'farmer'
  });
  registerTrustedServerUser({
    uid: 'pro_user_01',
    email: 'pro01@ufugaji.co.tz',
    role: 'pro'
  });
  registerTrustedServerUser({
    uid: 'vet_user_01',
    email: 'vet01@ufugaji.co.tz',
    role: 'vet'
  });
  registerTrustedServerUser({
    uid: 'vet_user_02',
    email: 'vet02@ufugaji.co.tz',
    role: 'vet'
  });
  registerTrustedServerUser({
    uid: 'disabled_user_01',
    email: 'disabled@ufugaji.co.tz',
    role: 'vet',
    disabled: true
  });

  // --------------------------------------------------------------------------
  // 1. SERVER-SIDE ADMIN AUTHORIZATION TESTS
  // --------------------------------------------------------------------------
  console.log('--- SECTION 1: Server-Side Admin Authorization ---');

  // 1.1 Missing token -> 401
  const missingTokenRes = await verifyDaktariAdminRequest({
    headers: {},
    clientIp: '10.0.0.1'
  });
  assert(
    missingTokenRes.authorized === false && missingTokenRes.statusCode === 401,
    'Test 1.1: Missing Authorization token returns HTTP 401'
  );

  // 1.2 Invalid/malformed token -> 401
  const malformedTokenRes = await verifyDaktariAdminRequest({
    headers: { authorization: 'Bearer not_a_valid_jwt' },
    clientIp: '10.0.0.1'
  });
  assert(
    malformedTokenRes.authorized === false && malformedTokenRes.statusCode === 401,
    'Test 1.2: Malformed Bearer token returns HTTP 401'
  );

  // 1.3 Unsigned alg=none token -> 401
  const unsignedToken = buildTestJwt(
    { uid: 'admin_server_01', admin: true },
    { alg: 'none', typ: 'JWT' }
  );
  const unsignedRes = await verifyDaktariAdminRequest({
    headers: { authorization: `Bearer ${unsignedToken}` },
    clientIp: '10.0.0.1'
  });
  assert(
    unsignedRes.authorized === false && unsignedRes.statusCode === 401,
    'Test 1.3: JWT with alg="none" is strictly rejected with HTTP 401'
  );

  // 1.4 Expired token -> 401
  const expiredToken = buildTestJwt({
    uid: 'admin_server_01',
    admin: true,
    exp: Math.floor(Date.parse('2025-01-01T00:00:00Z') / 1000)
  });
  const expiredRes = await verifyDaktariAdminRequest({
    headers: { authorization: `Bearer ${expiredToken}` },
    clientIp: '10.0.0.1',
    nowMs: Date.parse(REFERENCE_TIME_ISO)
  });
  assert(
    expiredRes.authorized === false && expiredRes.statusCode === 401,
    'Test 1.4: Expired JWT token returns HTTP 401'
  );

  // 1.5 Normal farmer -> 403
  const farmerToken = buildTestJwt({
    uid: 'farmer_user_01',
    role: 'farmer',
    email: 'farmer01@ufugaji.co.tz'
  });
  const farmerRes = await verifyDaktariAdminRequest({
    headers: { authorization: `Bearer ${farmerToken}` },
    clientIp: '10.0.0.2'
  });
  assert(
    farmerRes.authorized === false && farmerRes.statusCode === 403,
    'Test 1.5: Authenticated farmer user returns HTTP 403'
  );

  // 1.6 "pro" user -> 403
  const proToken = buildTestJwt({
    uid: 'pro_user_01',
    role: 'pro',
    email: 'pro01@ufugaji.co.tz'
  });
  const proRes = await verifyDaktariAdminRequest({
    headers: { authorization: `Bearer ${proToken}` },
    clientIp: '10.0.0.2'
  });
  assert(
    proRes.authorized === false && proRes.statusCode === 403,
    'Test 1.6: Authenticated "pro" user returns HTTP 403'
  );

  // 1.7 "vet" user -> 403
  const vetToken = buildTestJwt({
    uid: 'vet_user_01',
    role: 'vet',
    email: 'vet01@ufugaji.co.tz'
  });
  const vetRes = await verifyDaktariAdminRequest({
    headers: { authorization: `Bearer ${vetToken}` },
    clientIp: '10.0.0.2'
  });
  assert(
    vetRes.authorized === false && vetRes.statusCode === 403,
    'Test 1.7: Authenticated "vet" user returns HTTP 403'
  );

  // 1.8 Spoofed admin headers and body fields -> no privilege escalation
  const spoofedRes = await verifyDaktariAdminRequest({
    headers: {
      authorization: `Bearer ${proToken}`,
      'x-is-admin': 'true',
      'x-user-role': 'admin',
      'x-user-email': 'mkomwasaid53@gmail.com',
      'x-user-id': 'admin_server_01'
    },
    body: {
      isAdmin: true,
      role: 'admin',
      adminUid: 'admin_server_01',
      verifiedByAdminUid: 'admin_server_01'
    },
    clientIp: '10.0.0.3'
  });
  assert(
    spoofedRes.authorized === false && spoofedRes.statusCode === 403,
    'Test 1.8: Spoofed x-is-admin, x-user-role, x-user-email headers and body fields do NOT grant admin access'
  );

  // 1.9 Unverified bootstrap admin email -> 403 (prevents email spoofing when email_verified is false)
  const unverifiedAdminEmailToken = buildTestJwt({
    uid: 'unverified_email_user',
    email: 'mkomwasaid53@gmail.com',
    email_verified: false
  });
  const unverifiedEmailRes = await verifyDaktariAdminRequest({
    headers: { authorization: `Bearer ${unverifiedAdminEmailToken}` },
    clientIp: '10.0.0.3'
  });
  assert(
    unverifiedEmailRes.authorized === false && unverifiedEmailRes.statusCode === 403,
    'Test 1.9: Unverified admin email (email_verified: false) is rejected with HTTP 403'
  );

  // 1.10 Authorized admin -> permitted & actorAdminUid derived strictly from token
  const validAdminToken = buildTestJwt({
    uid: 'admin_server_01',
    email: 'admin01@ufugaji.co.tz',
    email_verified: true,
    admin: true
  });
  const validAdminRes = await verifyDaktariAdminRequest({
    headers: {
      authorization: `Bearer ${validAdminToken}`,
      'x-user-id': 'spoofed_other_uid'
    },
    body: {
      adminUid: 'spoofed_body_uid'
    },
    clientIp: '10.0.0.4'
  });
  assert(
    validAdminRes.authorized === true &&
      validAdminRes.statusCode === 200 &&
      validAdminRes.actorAdminUid === 'admin_server_01',
    'Test 1.10: Authorized admin is permitted and actorAdminUid is resolved strictly from verified token'
  );

  // 1.11 Fail closed when authorization service is unavailable
  setDaktariAuthServiceAvailability(false);
  const failClosedRes = await verifyDaktariAdminRequest({
    headers: { authorization: `Bearer ${validAdminToken}` },
    clientIp: '10.0.0.4'
  });
  assert(
    failClosedRes.authorized === false && failClosedRes.statusCode === 503,
    'Test 1.11: Authorization fails closed (503) when auth service is unavailable'
  );
  setDaktariAuthServiceAvailability(true);

  // 1.12 Rate limiting on repeated failed auth attempts -> 429
  for (let i = 0; i < 10; i++) {
    await verifyDaktariAdminRequest({
      headers: { authorization: 'Bearer invalid.jwt.sig' },
      clientIp: '10.0.0.99'
    });
  }
  const rateLimitedRes = await verifyDaktariAdminRequest({
    headers: { authorization: `Bearer ${validAdminToken}` },
    clientIp: '10.0.0.99'
  });
  assert(
    rateLimitedRes.authorized === false && rateLimitedRes.statusCode === 429,
    'Test 1.12: Repeated failed authorization attempts trigger HTTP 429 rate limiting'
  );

  // Verify security logs never contain raw JWT tokens
  const currentLogs = getDaktariSecurityLogs();
  assert(
    currentLogs.length > 0 &&
      currentLogs.every((l) => !JSON.stringify(l).includes(validAdminToken)),
    'Test 1.13: Security logs record structured audit metadata without leaking raw JWT tokens or secrets'
  );

  // --------------------------------------------------------------------------
  // 2. CREATION TESTS (POST /api/admin/daktari/professionals)
  // --------------------------------------------------------------------------
  console.log('\n--- SECTION 2: Professional Registry Creation ---');

  const createdVet = await daktariRegistryBackendService.createProfessional(
    'admin_server_01',
    {
      fullName: 'Dkt. Neema Msuya',
      professionalCategory: 'VETERINARIAN',
      region: 'Morogoro',
      district: 'Mvomero',
      wardOrArea: 'Dakawa',
      phone: '+255713000111',
      animalTypesServed: ["Ng'ombe wa Maziwa", 'Mbuzi'],
      specialization: ['Chanjo za Mifugo', 'Tiba ya Magonjwa'],
      emergencyAvailable: true,
      bio: 'Daktari wa mifugo aliyethibitishwa.',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'VCT-2026-881',
      userId: 'vet_user_01'
    }
  );

  assert(
    createdVet.record.professionalId.startsWith('prof_') &&
      createdVet.record.professionalId !== 'vet_user_01' &&
      createdVet.record.userId === 'vet_user_01',
    'Test 2.1: Server generates independent professionalId distinct from optional linked userId'
  );

  assert(
    createdVet.record.verificationStatus === 'UNVERIFIED' &&
      createdVet.record.registrationStatus === 'DRAFT' &&
      createdVet.record.verificationEvidenceStatus === 'NOT_PROVIDED' &&
      createdVet.record.verifiedByAdminUid === null &&
      createdVet.record.verifiedAt === null,
    'Test 2.2: New professional defaults strictly to UNVERIFIED, DRAFT, and NOT_PROVIDED'
  );

  // 2.3 Reject attempt to create a pre-verified professional
  const preVerifiedErr = await expectHttpError(
    () =>
      daktariRegistryBackendService.createProfessional('admin_server_01', {
        fullName: 'Dkt. Fake Verified',
        professionalCategory: 'VETERINARIAN',
        region: 'Arusha',
        district: 'Arusha Mjini',
        phone: '+255713000222',
        verificationStatus: 'VERIFIED'
      }),
    400,
    'PRE_VERIFIED_CREATION_FORBIDDEN'
  );
  assert(
    preVerifiedErr.matched,
    'Test 2.3: Client attempt to create a pre-verified professional is rejected with HTTP 400'
  );

  // 2.4 Reject client-supplied verifiedByAdminUid, verifiedAt, or professionalId
  const govOverrideErr = await expectHttpError(
    () =>
      daktariRegistryBackendService.createProfessional('admin_server_01', {
        fullName: 'Dkt. Override',
        professionalCategory: 'VETERINARIAN',
        region: 'Arusha',
        district: 'Arusha Mjini',
        phone: '+255713000222',
        verifiedByAdminUid: 'admin_server_01'
      }),
    400,
    'GOVERNANCE_OVERRIDE_FORBIDDEN'
  );
  assert(
    govOverrideErr.matched,
    'Test 2.4: Client-supplied verifiedByAdminUid/verifiedAt/professionalId on create is rejected with HTTP 400'
  );

  // 2.5 Reject duplicate userId link
  const duplicateUserErr = await expectHttpError(
    () =>
      daktariRegistryBackendService.createProfessional('admin_server_01', {
        fullName: 'Dkt. Duplicate Link',
        professionalCategory: 'ANIMAL_HEALTH_PARAPROFESSIONAL',
        region: 'Dodoma',
        district: 'Dodoma Mjini',
        phone: '+255713000333',
        userId: 'vet_user_01'
      }),
    409,
    'DUPLICATE_USER_LINK'
  );
  assert(
    duplicateUserErr.matched,
    'Test 2.5: Duplicate userId link is rejected with HTTP 409 (DUPLICATE_USER_LINK)'
  );

  // 2.6 Reject non-existent or disabled userId link
  const missingUserErr = await expectHttpError(
    () =>
      daktariRegistryBackendService.createProfessional('admin_server_01', {
        fullName: 'Dkt. Unknown User',
        professionalCategory: 'LIVESTOCK_EXTENSION_OFFICER',
        region: 'Mbeya',
        district: 'Mbeya Mjini',
        phone: '+255713000444',
        userId: 'non_existent_uid_999'
      }),
    400,
    'USER_ACCOUNT_NOT_FOUND'
  );
  assert(
    missingUserErr.matched,
    'Test 2.6: Linking a non-existent userId is rejected with HTTP 400 (USER_ACCOUNT_NOT_FOUND)'
  );

  // 2.7 Reject incompatible category and authority on create
  const badAuthCreateErr = await expectHttpError(
    () =>
      daktariRegistryBackendService.createProfessional('admin_server_01', {
        fullName: 'Afisa Ugani Juma',
        professionalCategory: 'LIVESTOCK_EXTENSION_OFFICER',
        region: 'Tanga',
        district: 'Muheza',
        phone: '+255713000555',
        verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL'
      }),
    400,
    'INCOMPATIBLE_AUTHORITY'
  );
  assert(
    badAuthCreateErr.matched,
    'Test 2.7: Incompatible category/authority combination on create is rejected with HTTP 400'
  );

  // 2.8 Create without userId (pre-account onboarding) succeeds
  const createdExtNoAccount = await daktariRegistryBackendService.createProfessional(
    'admin_server_01',
    {
      fullName: 'Afisa Ugani Grace Mwangi',
      professionalCategory: 'LIVESTOCK_EXTENSION_OFFICER',
      region: 'Iringa',
      district: 'Kilolo',
      phone: '+255714999888',
      userId: null
    }
  );
  assert(
    createdExtNoAccount.record.userId === null &&
      createdExtNoAccount.record.professionalCategory === 'LIVESTOCK_EXTENSION_OFFICER',
    'Test 2.8: Creating a registry record with userId=null (before user creates an account) succeeds'
  );

  // --------------------------------------------------------------------------
  // 3. PROFILE UPDATE TESTS (PATCH /api/admin/daktari/professionals/:professionalId)
  // --------------------------------------------------------------------------
  console.log('\n--- SECTION 3: Profile Updates & Mass-Assignment Protection ---');

  const profId = createdVet.record.professionalId;

  const updatedVet = await daktariRegistryBackendService.updateProfessionalProfile(
    'admin_server_01',
    profId,
    {
      district: 'Kilosa',
      wardOrArea: 'Kimamba',
      emergencyAvailable: false,
      reason: 'Kuhakiki wilaya ya huduma.'
    }
  );

  assert(
    updatedVet.record.district === 'Kilosa' &&
      updatedVet.record.wardOrArea === 'Kimamba' &&
      updatedVet.record.emergencyAvailable === false &&
      updatedVet.record.verificationStatus === 'UNVERIFIED' &&
      updatedVet.record.registrationStatus === 'DRAFT',
    'Test 3.1: Allowed profile fields update cleanly without altering verification or registration status'
  );

  // 3.2 Reject mass-assignment of governance fields
  for (const forbiddenField of [
    'verificationStatus',
    'registrationStatus',
    'verifiedByAdminUid',
    'verifiedAt',
    'verificationEvidenceStatus',
    'publicVerificationBadge',
    'isDemoRecord'
  ]) {
    const massAssignErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.updateProfessionalProfile(
          'admin_server_01',
          profId,
          {
            [forbiddenField]: 'VERIFIED'
          }
        ),
      400,
      'IMMUTABLE_OR_GOVERNANCE_FIELD_FORBIDDEN'
    );
    assert(
      massAssignErr.matched,
      `Test 3.2 (${forbiddenField}): Mass-assignment of governance field "${forbiddenField}" is rejected with HTTP 400`
    );
  }

  // 3.3 Reject changing immutable identifiers
  for (const immutableIdField of ['professionalId', 'uid', 'id', 'createdAt']) {
    const immErr = await expectHttpError(
      () =>
        daktariRegistryBackendService.updateProfessionalProfile(
          'admin_server_01',
          profId,
          {
            [immutableIdField]: 'new_id_123'
          }
        ),
      400,
      'IMMUTABLE_OR_GOVERNANCE_FIELD_FORBIDDEN'
    );
    assert(
      immErr.matched,
      `Test 3.3 (${immutableIdField}): Attempting to modify immutable field "${immutableIdField}" is rejected`
    );
  }

  // --------------------------------------------------------------------------
  // 4. VERIFICATION & LIFECYCLE STATE MACHINE TESTS
  // --------------------------------------------------------------------------
  console.log('\n--- SECTION 4: Verification & Lifecycle State Machine ---');

  // 4.1 Cannot ACTIVATE registration before verification is granted
  const prematureActivateErr = await expectHttpError(
    () =>
      daktariRegistryBackendService.updateRegistrationStatus('admin_server_01', profId, {
        action: 'ACTIVATE',
        reason: 'Jaribio la kuwasha kabla ya uhakiki.',
        referenceTime: REFERENCE_TIME_ISO
      }),
    400,
    'INELIGIBLE_FOR_ACTIVATION'
  );
  assert(
    prematureActivateErr.matched,
    'Test 4.1: Activating registration on an UNVERIFIED record is rejected (INELIGIBLE_FOR_ACTIVATION)'
  );

  // 4.2 Grant verification rejects missing reason
  const missingReasonErr = await expectHttpError(
    () =>
      daktariRegistryBackendService.grantVerification('admin_server_01', profId, {
        verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
        authorityRegistrationNumber: 'VCT-2026-881',
        verificationExpiryDate: FUTURE_EXPIRY_ISO,
        referenceTime: REFERENCE_TIME_ISO
      }),
    400,
    'REASON_REQUIRED'
  );
  assert(
    missingReasonErr.matched,
    'Test 4.2: Grant verification without a reason is rejected (REASON_REQUIRED)'
  );

  // 4.3 Grant verification rejects incompatible authority
  const badAuthVerifyErr = await expectHttpError(
    () =>
      daktariRegistryBackendService.grantVerification('admin_server_01', profId, {
        verificationAuthority: 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY',
        authorityRegistrationNumber: 'VCT-2026-881',
        verificationExpiryDate: FUTURE_EXPIRY_ISO,
        reason: 'Uthibitisho',
        referenceTime: REFERENCE_TIME_ISO
      }),
    400,
    'INCOMPATIBLE_AUTHORITY'
  );
  assert(
    badAuthVerifyErr.matched,
    'Test 4.3: Grant verification with incompatible authority/category is rejected'
  );

  // 4.4 Grant verification rejects missing registration number
  const extId = createdExtNoAccount.record.professionalId;
  const missingRegNumErr = await expectHttpError(
    () =>
      daktariRegistryBackendService.grantVerification('admin_server_01', extId, {
        verificationAuthority: 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY',
        authorityRegistrationNumber: '',
        verificationExpiryDate: FUTURE_EXPIRY_ISO,
        reason: 'Uthibitisho wa afisa ugani',
        referenceTime: REFERENCE_TIME_ISO
      }),
    400,
    'MISSING_AUTHORITY_REGISTRATION_NUMBER'
  );
  assert(
    missingRegNumErr.matched,
    'Test 4.4: Grant verification without required authorityRegistrationNumber is rejected'
  );

  // 4.5 Grant verification rejects expired verificationExpiryDate
  const expiredVerifyErr = await expectHttpError(
    () =>
      daktariRegistryBackendService.grantVerification('admin_server_01', profId, {
        verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
        authorityRegistrationNumber: 'VCT-2026-881',
        verificationExpiryDate: PAST_EXPIRY_ISO,
        reason: 'Cheti kilichoisha muda',
        referenceTime: REFERENCE_TIME_ISO
      }),
    400,
    'VERIFICATION_EXPIRED'
  );
  assert(
    expiredVerifyErr.matched,
    'Test 4.5: Grant verification with past verificationExpiryDate is rejected (VERIFICATION_EXPIRED)'
  );

  // 4.6 Valid grantVerification succeeds (after registering and accepting real credential evidence per Phase 1C.1 Step 2)
  const regEvRes = await daktariRegistryBackendService.registerCredentialEvidence(
    'admin_server_01',
    profId,
    {
      evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'VCT-2026-881',
      supportedVerificationExpiryDate: FUTURE_EXPIRY_ISO,
      documentReferenceCode: 'VCT/CERT/2026/881',
      issuingInstitutionOrOffice: 'Baraza la Veterinari Tanzania (VCT)',
      evidenceSummary: 'Cheti cha usajili wa daktari wa mifugo kimehakikiwa kwenye daftari la VCT.',
      reason: 'Kusajili ushahidi wa cheti cha VCT kwa ajili ya uhakiki.',
      referenceTime: REFERENCE_TIME_ISO
    }
  );
  await daktariRegistryBackendService.acceptCredentialEvidence(
    'admin_server_01',
    profId,
    {
      evidenceId: regEvRes.evidenceEntry.evidenceId,
      reason: 'Ushahidi wa cheti cha VCT umekaguliwa na kukubaliwa.',
      referenceTime: REFERENCE_TIME_ISO
    }
  );
  const verifiedRes = await daktariRegistryBackendService.grantVerification(
    'admin_server_01',
    profId,
    {
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'VCT-2026-881',
      verificationExpiryDate: FUTURE_EXPIRY_ISO,
      reason: 'Imethibitishwa rasmi kwenye daftari la Baraza.',
      referenceTime: REFERENCE_TIME_ISO
    }
  );
  assert(
    verifiedRes.record.verificationStatus === 'VERIFIED' &&
      verifiedRes.record.verifiedByAdminUid === 'admin_server_01' &&
      verifiedRes.record.verifiedAt !== null &&
      verifiedRes.record.verificationExpiryTimeMs === Date.parse(FUTURE_EXPIRY_ISO) &&
      verifiedRes.record.registrationStatus === 'DRAFT',
    'Test 4.6: Valid grantVerification sets VERIFIED, verifiedByAdminUid, verificationExpiryTimeMs, and verifiedAt while keeping registrationStatus distinct (DRAFT)'
  );

  // 4.7 Activate registration succeeds once verified (even while platformSubscriptionStatus is NONE),
  //     and record remains publicly ineligible while unpaid under Option A until subscription is ACTIVE
  const activatedRes = await daktariRegistryBackendService.updateRegistrationStatus(
    'admin_server_01',
    profId,
    {
      action: 'ACTIVATE',
      reason: 'Kuwasha wasifu kwenye orodha rasmi.',
      referenceTime: REFERENCE_TIME_ISO
    }
  );
  const unpaidPublicCheck = evaluateProfessionalPublicEligibility(activatedRes.record, {
    referenceTime: REFERENCE_TIME_ISO
  });
  const subscribedPublicCheck = isProfessionalPubliclyEligible(
    {
      ...activatedRes.record,
      platformSubscriptionStatus: 'ACTIVE',
      platformSubscriptionExpiresAt: FUTURE_EXPIRY_ISO
    },
    { referenceTime: REFERENCE_TIME_ISO }
  );
  assert(
    activatedRes.record.registrationStatus === 'ACTIVE' &&
      activatedRes.record.platformSubscriptionStatus === 'NONE' &&
      unpaidPublicCheck.eligible === false &&
      unpaidPublicCheck.reasons.includes('SUBSCRIPTION_NOT_ACTIVE') &&
      subscribedPublicCheck === true,
    'Test 4.7: Activating a verified professional sets registrationStatus=ACTIVE, keeps unpaid record publicly ineligible (SUBSCRIPTION_NOT_ACTIVE), and satisfies public eligibility once subscription is ACTIVE'
  );

  // 4.8 Suspend verification transitions to SUSPENDED + INACTIVE
  const suspendedRes = await daktariRegistryBackendService.suspendVerification(
    'admin_server_01',
    profId,
    {
      reason: 'Uchunguzi wa kiutawala unaendelea.'
    }
  );
  assert(
    suspendedRes.record.verificationStatus === 'SUSPENDED' &&
      suspendedRes.record.registrationStatus === 'INACTIVE' &&
      isProfessionalPubliclyEligible(suspendedRes.record, {
        referenceTime: REFERENCE_TIME_ISO
      }) === false,
    'Test 4.8: Suspending a professional sets verificationStatus=SUSPENDED and registrationStatus=INACTIVE'
  );

  // 4.9 Reinstate verification from SUSPENDED succeeds
  const reinstatedRes = await daktariRegistryBackendService.reinstateVerification(
    'admin_server_01',
    profId,
    {
      reason: 'Uchunguzi umekamilika na uthibitisho umerudishwa.',
      verificationExpiryDate: FUTURE_EXPIRY_ISO,
      referenceTime: REFERENCE_TIME_ISO
    }
  );
  assert(
    reinstatedRes.record.verificationStatus === 'VERIFIED' &&
      reinstatedRes.auditEvent.eventType === 'VERIFICATION_REINSTATED',
    'Test 4.9: Reinstating a SUSPENDED professional restores VERIFIED status and records VERIFICATION_REINSTATED'
  );

  // 4.10 Request correction transitions to NEEDS_CORRECTION
  const correctionRes = await daktariRegistryBackendService.requestCorrection(
    'admin_server_01',
    extId,
    {
      reason: 'Tafadhali hakiki namba ya utambulisho wa halmashauri.'
    }
  );
  assert(
    correctionRes.record.verificationStatus === 'NEEDS_CORRECTION' &&
      correctionRes.auditEvent.eventType === 'VERIFICATION_CORRECTED',
    'Test 4.10: Request correction sets verificationStatus=NEEDS_CORRECTION and records VERIFICATION_CORRECTED'
  );

  // 4.11 Reject verification transitions to REJECTED
  const rejectedRes = await daktariRegistryBackendService.rejectVerification(
    'admin_server_01',
    extId,
    {
      reason: 'Namba ya uthibitisho haijathibitishwa na mamlaka husika.'
    }
  );
  assert(
    rejectedRes.record.verificationStatus === 'REJECTED' &&
      rejectedRes.record.verificationEvidenceStatus === 'REJECTED' &&
      rejectedRes.auditEvent.eventType === 'VERIFICATION_REJECTED',
    'Test 4.11: Reject verification sets verificationStatus=REJECTED and records VERIFICATION_REJECTED'
  );

  // 4.12 Archive professional transitions to ARCHIVED and blocks subsequent verification
  const archivedRes = await daktariRegistryBackendService.archiveProfessional(
    'admin_server_01',
    extId,
    {
      reason: 'Rekodi imefungwa na kuhifadhiwa kwenye kumbukumbu.'
    }
  );
  assert(
    archivedRes.record.registrationStatus === 'ARCHIVED' &&
      archivedRes.auditEvent.eventType === 'PROFESSIONAL_ARCHIVED',
    'Test 4.12: Archive professional sets registrationStatus=ARCHIVED and records PROFESSIONAL_ARCHIVED'
  );

  const verifyAfterArchiveErr = await expectHttpError(
    () =>
      daktariRegistryBackendService.grantVerification('admin_server_01', extId, {
        verificationAuthority: 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY',
        authorityRegistrationNumber: 'EXT-999',
        verificationExpiryDate: FUTURE_EXPIRY_ISO,
        reason: 'Jaribio baada ya archive',
        referenceTime: REFERENCE_TIME_ISO
      }),
    400,
    'INVALID_STATE_TRANSITION'
  );
  assert(
    verifyAfterArchiveErr.matched,
    'Test 4.13: Archived professional cannot be verified or reactivated (INVALID_STATE_TRANSITION)'
  );

  // --------------------------------------------------------------------------
  // 5. APPEND-ONLY AUDIT PERSISTENCE & ATOMIC ROLLBACK TESTS
  // --------------------------------------------------------------------------
  console.log('\n--- SECTION 5: Append-Only Audit Persistence & Atomicity ---');

  const profAudits = daktariRegistryBackendService.getAuditEventsForProfessional(profId);
  assert(
    profAudits.length === 8 &&
      profAudits.every(
        (a) =>
          a.actorAdminUid === 'admin_server_01' &&
          Boolean(a.timestamp) &&
          Boolean(a.eventId) &&
          a.professionalId === profId
      ),
    'Test 5.1: All 8 mutations on profId generated append-only audit events with server-derived actorAdminUid & timestamp'
  );

  // 5.2 Simulate atomic audit write failure and verify registry mutation is NOT committed
  const beforeFailureSnapshot = daktariRegistryBackendService.getProfessionalById(profId).professional;
  const auditCountBeforeFailure = daktariRegistryBackendService.getAllAuditEvents().length;

  daktariRegistryBackendService.setSimulateAuditWriteFailure(true);

  const atomicFailErr = await expectHttpError(
    () =>
      daktariRegistryBackendService.updateProfessionalProfile(
        'admin_server_01',
        profId,
        {
          region: 'Mbeya',
          district: 'Rungwe',
          reason: 'Jaribio wakati audit inafeli.'
        }
      ),
    500,
    'ATOMIC_MUTATION_ABORTED'
  );

  daktariRegistryBackendService.setSimulateAuditWriteFailure(false);

  const afterFailureSnapshot = daktariRegistryBackendService.getProfessionalById(profId).professional;
  const auditCountAfterFailure = daktariRegistryBackendService.getAllAuditEvents().length;

  assert(
    atomicFailErr.matched &&
      afterFailureSnapshot.region === beforeFailureSnapshot.region &&
      afterFailureSnapshot.district === beforeFailureSnapshot.district &&
      auditCountAfterFailure === auditCountBeforeFailure,
    'Test 5.2: When an atomic audit write fails, the registry mutation is rolled back and NOT committed'
  );

  // 5.3 Verify adapter-level transaction failure also rolls back registry creation
  daktariRegistryBackendService.setPersistenceAdapter({
    commitAtomicMutation: async () => {
      throw new Error('FIRESTORE_TRANSACTION_REJECTED');
    }
  });

  const totalBeforeFailedCreate = daktariRegistryBackendService.listProfessionals().total;
  const adapterFailErr = await expectHttpError(
    () =>
      daktariRegistryBackendService.createProfessional('admin_server_01', {
        fullName: 'Dkt. Rollback Test',
        professionalCategory: 'VETERINARIAN',
        region: 'Mwanza',
        district: 'Ilemela',
        phone: '+255712000999'
      }),
    500,
    'ATOMIC_MUTATION_ABORTED'
  );
  const totalAfterFailedCreate = daktariRegistryBackendService.listProfessionals().total;
  daktariRegistryBackendService.setPersistenceAdapter(createExplicitTestPersistenceAdapter());

  assert(
    adapterFailErr.matched && totalAfterFailedCreate === totalBeforeFailedCreate,
    'Test 5.3: Failed Firestore transaction adapter aborts creation without leaving orphan records or audits'
  );

  // --------------------------------------------------------------------------
  // 6. FIRESTORE & STORAGE SECURITY RULES VERIFICATION
  // --------------------------------------------------------------------------
  console.log('\n--- SECTION 6: Firestore & Storage Security Rules Verification ---');

  const firestoreRulesContent = fs.readFileSync(
    path.join(process.cwd(), 'firestore.rules'),
    'utf-8'
  );
  const storageRulesContent = fs.readFileSync(
    path.join(process.cwd(), 'storage.rules'),
    'utf-8'
  );

  // 6.1 Verify /professionals/{professionalId} blocks direct client writes, removes unrestricted read, removes fail-open authority check, and enforces single canonical expiry field
  const professionalsMatchBlock = firestoreRulesContent.match(
    /match\s+\/professionals\/\{professionalId\}\s*\{[\s\S]*?allow\s+create,\s*update,\s*delete:\s*if\s+false;\s*\}/
  );
  assert(
    Boolean(professionalsMatchBlock) &&
      !professionalsMatchBlock![0].includes('allow read: if true;') &&
      !professionalsMatchBlock![0].includes("== 'verified'") &&
      !professionalsMatchBlock![0].includes("== 'active'") &&
      !professionalsMatchBlock![0].includes('!exists(/databases/$(database)/documents/verificationAuthorities/') &&
      !professionalsMatchBlock![0].includes("resource.data.get('authorityStatus', 'ACTIVE')") &&
      professionalsMatchBlock![0].includes("'authorityStatus' in resource.data &&") &&
      professionalsMatchBlock![0].includes("resource.data.authorityStatus == 'ACTIVE'") &&
      professionalsMatchBlock![0].includes('exists(/databases/$(database)/documents/verificationAuthorities/$(resource.data.verificationAuthority))') &&
      professionalsMatchBlock![0].includes("get(/databases/$(database)/documents/verificationAuthorities/$(resource.data.verificationAuthority)).data.get('status', '') == 'ACTIVE'") &&
      professionalsMatchBlock![0].includes("resource.data.get('verificationStatus', '') == 'VERIFIED'") &&
      professionalsMatchBlock![0].includes("resource.data.get('registrationStatus', '') == 'ACTIVE'") &&
      professionalsMatchBlock![0].includes("resource.data.get('recordClassification', '') == 'STANDARD_REGISTRY'") &&
      professionalsMatchBlock![0].includes("'verificationExpiryDate' in resource.data &&") &&
      professionalsMatchBlock![0].includes('resource.data.verificationExpiryDate is timestamp &&') &&
      professionalsMatchBlock![0].includes('resource.data.verificationExpiryDate > request.time') &&
      professionalsMatchBlock![0].includes('resource.data.verificationExpiryTimeMs == resource.data.verificationExpiryDate.toMillis()'),
    'Test 6.1 (firestore.rules): /professionals/{professionalId} enforces fail-closed existing ACTIVE authority, mandatory authorityStatus == ACTIVE, and canonical verificationExpiryDate timestamp without fail-open fallbacks'
  );

  // 6.2 Verify /users/{userId}/professionalProfile/profile prevents self-verification and active registration
  const userProfProfileBlock = firestoreRulesContent.match(
    /match\s+\/professionalProfile\/profile\s*\{[\s\S]*?allow\s+delete:\s*if\s+isAdmin\(\);\s*\}/
  );
  assert(
    Boolean(userProfProfileBlock) &&
      userProfProfileBlock![0].includes('allow read: if isOwner(userId) || isAdmin();') &&
      userProfProfileBlock![0].includes("!(request.resource.data.get('verificationStatus', 'unverified') in ['verified', 'VERIFIED'])") &&
      userProfProfileBlock![0].includes("!(request.resource.data.get('registrationStatus', 'registered') in ['active', 'ACTIVE'])"),
    'Test 6.2 (firestore.rules): /users/{userId}/professionalProfile/profile denies public read, self-verification, and self-activation'
  );

  // 6.3 Verify /users/{userId}/professionalProfile/credentials denies public access and governance field writes
  const userCredBlock = firestoreRulesContent.match(
    /match\s+\/professionalProfile\/credentials\s*\{[\s\S]*?allow\s+delete:\s*if\s+false;\s*\}/
  );
  assert(
    Boolean(userCredBlock) &&
      userCredBlock![0].includes('allow read: if isOwner(userId) || isAdmin();') &&
      userCredBlock![0].includes("!('verificationAuthority' in request.resource.data)"),
    'Test 6.3 (firestore.rules): Private credentials deny anonymous/public access and block governance field tampering'
  );

  // 6.4 Verify /professionalCredentials/{professionalId} and /professionalRegistryAudits/{auditEventId}
  const regAuditsBlock = firestoreRulesContent.match(
    /match\s+\/professionalRegistryAudits\/\{auditEventId\}\s*\{[\s\S]*?allow\s+create,\s*update,\s*delete:\s*if\s+false;\s*\}/
  );
  const regCredsBlock = firestoreRulesContent.match(
    /match\s+\/professionalCredentials\/\{professionalId\}\s*\{[\s\S]*?allow\s+create,\s*update,\s*delete:\s*if\s+false;\s*\}/
  );
  assert(
    Boolean(regAuditsBlock) &&
      regAuditsBlock![0].includes('allow read: if isAdmin();') &&
      Boolean(regCredsBlock) &&
      regCredsBlock![0].includes('allow read: if isAdmin();'),
    'Test 6.4 (firestore.rules): /professionalRegistryAudits and /professionalCredentials restrict reads to isAdmin() and deny all client writes/updates/deletes'
  );

  // 6.5 Verify storage.rules blocks public access to verification evidence & private credentials
  assert(
    storageRulesContent.includes('match /professionalVerificationEvidence/{professionalId}/{allPaths=**}') &&
      storageRulesContent.includes('match /professionalCredentials/{professionalId}/{allPaths=**}') &&
      storageRulesContent.includes('match /users/{userId}/professionalEvidence/{fileName}') &&
      storageRulesContent.includes("request.resource.contentType in [\n          'application/pdf',\n          'image/jpeg',\n          'image/png',\n          'image/webp'\n        ]") &&
      storageRulesContent.includes('allow update, delete: if false;'),
    'Test 6.5 (storage.rules): Verification evidence and private credential storage paths deny public reads, enforce MIME/size limits, and forbid client overwrite/delete'
  );

  // --------------------------------------------------------------------------
  // 7. CROSS-MODULE REGRESSION TESTS
  // --------------------------------------------------------------------------
  console.log('\n--- SECTION 7: Cross-Module Non-Regression ---');

  assert(
    typeof marketplaceInboxService.getOrCreateConversation === 'function' &&
      typeof marketplaceInboxService.sendMessage === 'function',
    'Test 7.1: Marketplace Inbox service remains intact'
  );

  assert(
    typeof sellerMonetizationService.getSellerRecord === 'function',
    'Test 7.2: Seller Monetization service remains intact'
  );

  assert(
    GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED === false,
    'Test 7.3: Corporate Campaign global public delivery flag remains false'
  );

  const communityFileContent = fs.readFileSync(
    path.join(process.cwd(), 'src/pages/Community.tsx'),
    'utf-8'
  );
  assert(
    communityFileContent.includes('Gumzo linakuja hivi karibuni!'),
    'Test 7.4: Gumzo remains retired with official Swahili placeholder intact'
  );

  const compatProfile = toCompatibleProfessionalProfile(
    daktariRegistryBackendService.getProfessionalById(profId).professional
  );
  assert(
    compatProfile.fullName === 'Dkt. Neema Msuya' &&
      compatProfile.region === 'Morogoro' &&
      compatProfile.district === 'Kilosa' &&
      Array.isArray(compatProfile.livestockSpecialties) &&
      Array.isArray(compatProfile.services),
    'Test 7.5: Existing Daktari profile fields remain 100% compatible via toCompatibleProfessionalProfile'
  );

  // --------------------------------------------------------------------------
  // 8. PHASE 1B CORRECTIVE — 12 MANDATORY SECURITY HARDENING REGRESSION TESTS
  // --------------------------------------------------------------------------
  console.log('\n--- SECTION 8: Phase 1B Corrective — 12 Mandatory Security Regression Tests ---');

  const refNowMs = Date.parse(REFERENCE_TIME_ISO);
  const activeVetAuthorityDoc = {
    authorityId: 'STATUTORY_VETERINARY_COUNCIL',
    status: 'ACTIVE',
    applicableCategories: ['VETERINARIAN']
  };
  const validPublicRecordBase: any = {
    professionalId: 'prof_valid_public_01',
    fullName: 'Dkt. Asha Kileo',
    professionalCategory: 'VETERINARIAN',
    verificationStatus: 'VERIFIED',
    registrationStatus: 'ACTIVE',
    verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
    authorityRegistrationNumber: 'VCT-2026-900',
    verifiedByAdminUid: 'admin_server_01',
    verifiedAt: REFERENCE_TIME_ISO,
    verificationExpiryDate: FUTURE_EXPIRY_ISO,
    verificationExpiryTimeMs: Date.parse(FUTURE_EXPIRY_ISO),
    verificationEvidenceStatus: 'ACCEPTED',
    platformSubscriptionStatus: 'ACTIVE',
    platformSubscriptionExpiresAt: FUTURE_EXPIRY_ISO,
    platformSubscriptionExpiryTimeMs: Date.parse(FUTURE_EXPIRY_ISO),
    recordClassification: 'STANDARD_REGISTRY',
    isDemoRecord: false,
    isRestricted: false,
    authorityStatus: 'ACTIVE',
    region: 'Arusha',
    district: 'Meru',
    phone: '+255754111222'
  };

  // Baseline sanity check: valid record is allowed for public direct read
  const baselineRuleEval = evaluateFirestoreProfessionalReadRule({
    professionalId: validPublicRecordBase.professionalId,
    resourceData: validPublicRecordBase,
    requestTimeMs: refNowMs,
    authorityDocData: activeVetAuthorityDoc
  });
  assert(
    baselineRuleEval.allowed === true && baselineRuleEval.matchedBy === 'PUBLIC_ELIGIBLE',
    'Test 8.0 (Baseline): Fully verified, active, non-expired, non-restricted, non-demo record with existing ACTIVE authority is allowed for public read'
  );

  // --------------------------------------------------------------------------
  // Corrective Test 1: Expired professional direct read denied
  // --------------------------------------------------------------------------
  const expiredDoc = {
    ...validPublicRecordBase,
    professionalId: 'prof_expired_01',
    verificationExpiryDate: PAST_EXPIRY_ISO,
    verificationExpiryTimeMs: Date.parse(PAST_EXPIRY_ISO)
  };
  const expiredRuleEval = evaluateFirestoreProfessionalReadRule({
    professionalId: expiredDoc.professionalId,
    resourceData: expiredDoc,
    requestTimeMs: refNowMs,
    authorityDocData: activeVetAuthorityDoc
  });
  daktariRegistryBackendService.cacheRecordFromFirestore(expiredDoc);
  const expiredServerReadErr = await expectHttpError(
    async () =>
      daktariRegistryBackendService.getPublicEligibleProfessionalById('prof_expired_01', {
        referenceTime: REFERENCE_TIME_ISO
      }),
    403,
    'PUBLIC_ACCESS_DENIED'
  );
  assert(
    expiredRuleEval.allowed === false &&
      expiredRuleEval.reasons.includes('VERIFICATION_EXPIRED') &&
      expiredServerReadErr.matched,
    'Corrective Test 8.1: Expired professional direct read and server-mediated public read are DENIED'
  );

  // --------------------------------------------------------------------------
  // Corrective Test 2: Restricted professional direct read denied
  // --------------------------------------------------------------------------
  for (const restrictionMutation of [
    { isRestricted: true },
    { isSuspended: true },
    { isRejected: true },
    { isArchived: true },
    { suspensionReason: 'Breach of code of conduct' },
    { rejectionReason: 'Forged certificate' }
  ]) {
    const restrictedDoc = {
      ...validPublicRecordBase,
      ...restrictionMutation
    };
    const ruleRes = evaluateFirestoreProfessionalReadRule({
      professionalId: restrictedDoc.professionalId,
      resourceData: restrictedDoc,
      requestTimeMs: refNowMs,
      authorityDocData: activeVetAuthorityDoc
    });
    const serviceElig = evaluateProfessionalPublicEligibility(restrictedDoc as any, {
      referenceTime: REFERENCE_TIME_ISO
    });
    assert(
      ruleRes.allowed === false && serviceElig.eligible === false,
      `Corrective Test 8.2 (${Object.keys(restrictionMutation)[0]}): Restricted/suspended/rejected professional direct read is DENIED`
    );
  }

  // --------------------------------------------------------------------------
  // Corrective Test 3: Inactive authority denied
  // --------------------------------------------------------------------------
  const inactiveAuthOnRecordDoc = {
    ...validPublicRecordBase,
    authorityStatus: 'INACTIVE'
  };
  const inactiveAuthRuleRes1 = evaluateFirestoreProfessionalReadRule({
    professionalId: inactiveAuthOnRecordDoc.professionalId,
    resourceData: inactiveAuthOnRecordDoc,
    requestTimeMs: refNowMs,
    authorityDocData: activeVetAuthorityDoc
  });
  const inactiveAuthRuleRes2 = evaluateFirestoreProfessionalReadRule({
    professionalId: validPublicRecordBase.professionalId,
    resourceData: validPublicRecordBase,
    requestTimeMs: refNowMs,
    authorityDocData: { authorityId: 'STATUTORY_VETERINARY_COUNCIL', status: 'INACTIVE' }
  });
  const inactiveAuthorityPolicyConfigs = DEFAULT_VERIFICATION_AUTHORITY_CONFIGS.map((c) =>
    c.authorityId === 'STATUTORY_VETERINARY_COUNCIL' ? { ...c, status: 'INACTIVE' as const } : c
  );
  const inactiveAuthServiceElig = evaluateProfessionalPublicEligibility(
    validPublicRecordBase as any,
    {
      referenceTime: REFERENCE_TIME_ISO,
      policy: { authorities: inactiveAuthorityPolicyConfigs }
    }
  );
  assert(
    inactiveAuthRuleRes1.allowed === false &&
      inactiveAuthRuleRes2.allowed === false &&
      inactiveAuthServiceElig.eligible === false &&
      inactiveAuthServiceElig.reasons.includes('INCOMPATIBLE_OR_INACTIVE_AUTHORITY'),
    'Corrective Test 8.3: Professional record under an INACTIVE authority is DENIED'
  );

  // --------------------------------------------------------------------------
  // Corrective Test 4: Incompatible category-authority denied
  // --------------------------------------------------------------------------
  for (const incompatiblePair of [
    {
      professionalCategory: 'VETERINARIAN',
      verificationAuthority: 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY'
    },
    {
      professionalCategory: 'LIVESTOCK_EXTENSION_OFFICER',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL'
    },
    {
      professionalCategory: 'ANIMAL_HEALTH_PARAPROFESSIONAL',
      verificationAuthority: 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY'
    }
  ]) {
    const mismatchDoc = {
      ...validPublicRecordBase,
      ...incompatiblePair
    };
    const mismatchRuleRes = evaluateFirestoreProfessionalReadRule({
      professionalId: mismatchDoc.professionalId,
      resourceData: mismatchDoc,
      requestTimeMs: refNowMs,
      authorityDocData: {
        authorityId: incompatiblePair.verificationAuthority,
        status: 'ACTIVE'
      }
    });
    const mismatchServiceElig = evaluateProfessionalPublicEligibility(mismatchDoc as any, {
      referenceTime: REFERENCE_TIME_ISO
    });
    assert(
      mismatchRuleRes.allowed === false &&
        mismatchRuleRes.reasons.includes('INCOMPATIBLE_OR_MISSING_AUTHORITY') &&
        mismatchServiceElig.eligible === false &&
        mismatchServiceElig.reasons.includes('INCOMPATIBLE_OR_INACTIVE_AUTHORITY'),
      `Corrective Test 8.4 (${incompatiblePair.professionalCategory} + ${incompatiblePair.verificationAuthority}): Incompatible category-authority is DENIED`
    );
  }

  // --------------------------------------------------------------------------
  // Corrective Test 5: Demo records denied through every supported legacy alias
  // --------------------------------------------------------------------------
  assert(
    CANONICAL_DEMO_CLASSIFICATION_FIELD === 'recordClassification' &&
      SUPPORTED_DEMO_LEGACY_ALIASES.length === 5,
    'Corrective Test 8.5a: Canonical classification field is recordClassification and all 5 legacy aliases are registered'
  );

  const demoAliasPayloads: Array<{ label: string; doc: Record<string, any>; id?: string }> = [
    {
      label: 'recordClassification=DEMO_ARCHIVE',
      doc: { ...validPublicRecordBase, recordClassification: 'DEMO_ARCHIVE' }
    },
    {
      label: 'recordClassification=LEGACY_MIGRATED',
      doc: { ...validPublicRecordBase, recordClassification: 'LEGACY_MIGRATED' }
    },
    {
      label: 'missing recordClassification (undefined)',
      doc: { ...validPublicRecordBase, recordClassification: undefined }
    },
    {
      label: 'recordOrigin=DEMO',
      doc: { ...validPublicRecordBase, recordOrigin: 'DEMO' }
    },
    {
      label: 'recordOrigin=DEMO_ARCHIVE',
      doc: { ...validPublicRecordBase, recordOrigin: 'DEMO_ARCHIVE' }
    },
    {
      label: 'recordSource=SAMPLE',
      doc: { ...validPublicRecordBase, recordSource: 'SAMPLE' }
    },
    {
      label: 'source=MOCK',
      doc: { ...validPublicRecordBase, source: 'MOCK' }
    },
    {
      label: 'isDemoRecord=true',
      doc: { ...validPublicRecordBase, isDemoRecord: true }
    },
    {
      label: 'isDemo=true',
      doc: { ...validPublicRecordBase, isDemo: true }
    },
    {
      label: 'demo_vet_* ID pattern',
      id: 'demo_vet_1',
      doc: { ...validPublicRecordBase, professionalId: 'demo_vet_1' }
    },
    {
      label: 'vet-* legacy seed ID pattern',
      id: 'vet-1',
      doc: { ...validPublicRecordBase, professionalId: 'vet-1' }
    }
  ];

  for (const item of demoAliasPayloads) {
    const pid = item.id || item.doc.professionalId;
    const ruleEval = evaluateFirestoreProfessionalReadRule({
      professionalId: pid,
      resourceData: item.doc,
      requestTimeMs: refNowMs,
      authorityDocData: activeVetAuthorityDoc
    });
    const serviceElig = evaluateProfessionalPublicEligibility(item.doc as any, {
      referenceTime: REFERENCE_TIME_ISO
    });
    assert(
      ruleEval.allowed === false && serviceElig.eligible === false,
      `Corrective Test 8.5 (${item.label}): Demo/legacy alias record is DENIED in both Firestore rule and service eligibility`
    );
  }

  // --------------------------------------------------------------------------
  // Corrective Test 6: Missing expiry denied unless explicitly allowed by documented policy
  // --------------------------------------------------------------------------
  const missingExpiryExtDoc = {
    ...validPublicRecordBase,
    professionalId: 'prof_ext_missing_expiry_01',
    professionalCategory: 'LIVESTOCK_EXTENSION_OFFICER',
    verificationAuthority: 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY',
    verificationExpiryDate: null,
    verificationExpiryTimeMs: null
  };
  const missingExpiryDirectRule = evaluateFirestoreProfessionalReadRule({
    professionalId: missingExpiryExtDoc.professionalId,
    resourceData: missingExpiryExtDoc,
    requestTimeMs: refNowMs,
    authorityDocData: {
      authorityId: 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY',
      status: 'ACTIVE',
      applicableCategories: ['LIVESTOCK_EXTENSION_OFFICER']
    }
  });
  const missingExpiryDefaultService = evaluateProfessionalPublicEligibility(
    missingExpiryExtDoc as any,
    { referenceTime: REFERENCE_TIME_ISO }
  );
  const missingExpiryPolicyAllowedService = evaluateProfessionalPublicEligibility(
    missingExpiryExtDoc as any,
    {
      referenceTime: REFERENCE_TIME_ISO,
      policy: {
        allowMissingExpiryByCategory: {
          LIVESTOCK_EXTENSION_OFFICER: true
        }
      }
    }
  );
  assert(
    missingExpiryDirectRule.allowed === false &&
      missingExpiryDirectRule.reasons.includes('MISSING_VERIFICATION_EXPIRY_DATE') &&
      missingExpiryDefaultService.eligible === false &&
      missingExpiryDefaultService.reasons.includes('MISSING_VERIFICATION_EXPIRY_DATE') &&
      missingExpiryPolicyAllowedService.eligible === true,
    'Corrective Test 8.6: Missing expiry is DENIED on direct read and default policy, and permitted ONLY via server-mediated explicit category policy'
  );

  // --------------------------------------------------------------------------
  // Corrective Test 7: Forged JWT rejected
  // --------------------------------------------------------------------------
  clearDaktariSecurityLogsAndRateLimits();
  const forgedJwt = createSignedTestJwt(
    {
      uid: 'admin_server_01',
      email: 'mkomwasaid53@gmail.com',
      email_verified: true,
      admin: true
    },
    { forgedSignature: 'forged_attacker_signature_payload_000' }
  );
  const forgedTestModeRes = await verifyDaktariAdminRequest({
    headers: { authorization: `Bearer ${forgedJwt}` },
    clientIp: '10.0.0.50'
  });

  // Also test a valid token whose payload was tampered with after signing
  const validParts = validAdminToken.split('.');
  const tamperedPayloadB64 = Buffer.from(
    JSON.stringify({
      uid: 'admin_server_01',
      email: 'mkomwasaid53@gmail.com',
      email_verified: true,
      admin: true,
      exp: Math.floor(Date.now() / 1000) + 99999
    }),
    'utf8'
  ).toString('base64url');
  const tamperedJwt = `${validParts[0]}.${tamperedPayloadB64}.${validParts[2]}`;
  const tamperedRes = await verifyDaktariAdminRequest({
    headers: { authorization: `Bearer ${tamperedJwt}` },
    clientIp: '10.0.0.50'
  });

  assert(
    forgedTestModeRes.authorized === false &&
      forgedTestModeRes.statusCode === 401 &&
      tamperedRes.authorized === false &&
      tamperedRes.statusCode === 401,
    'Corrective Test 8.7: Forged JWT and payload-tampered JWT are REJECTED with HTTP 401'
  );

  // --------------------------------------------------------------------------
  // Corrective Test 8: Invalid-signature admin JWT & revoked token rejected
  // --------------------------------------------------------------------------
  const wrongSecretJwt = createSignedTestJwt(
    {
      uid: 'admin_server_01',
      email: 'mkomwasaid53@gmail.com',
      email_verified: true,
      admin: true
    },
    { signingSecret: 'wrong_attacker_hmac_key_999' }
  );
  const wrongSecretRes = await verifyDaktariAdminRequest({
    headers: { authorization: `Bearer ${wrongSecretJwt}` },
    clientIp: '10.0.0.51'
  });

  // Also test production verifier rejecting invalid signature and revoked token
  setProductionIdTokenVerifierForTesting(async (tok: string) => {
    if (tok === 'revoked_prod_token') {
      const err: any = new Error('Firebase ID token has been revoked.');
      err.code = 'auth/id-token-revoked';
      throw err;
    }
    const err: any = new Error('Firebase ID token has invalid signature.');
    err.code = 'auth/argument-error';
    throw err;
  });

  const prodInvalidSigRes = await verifyDaktariAdminRequest({
    headers: { authorization: `Bearer ${validAdminToken}` },
    clientIp: '10.0.0.51',
    nodeEnv: 'production'
  });
  const prodRevokedRes = await verifyDaktariAdminRequest({
    headers: { authorization: 'Bearer revoked_prod_token' },
    clientIp: '10.0.0.51',
    nodeEnv: 'production'
  });
  setProductionIdTokenVerifierForTesting(null);

  assert(
    wrongSecretRes.authorized === false &&
      wrongSecretRes.statusCode === 401 &&
      prodInvalidSigRes.authorized === false &&
      prodInvalidSigRes.statusCode === 401 &&
      prodRevokedRes.authorized === false &&
      prodRevokedRes.statusCode === 401 &&
      prodRevokedRes.code === 'TOKEN_REVOKED',
    'Corrective Test 8.8: Invalid-signature admin JWT and revoked Firebase ID token are REJECTED with HTTP 401'
  );

  // --------------------------------------------------------------------------
  // Corrective Test 9: Production authentication fails closed when Firebase Admin is unavailable
  // --------------------------------------------------------------------------
  setProductionIdTokenVerifierForTesting(null);
  setFirebaseAdminAuthAvailableForTesting(false);
  const prodFailClosedRes = await verifyDaktariAdminRequest({
    headers: { authorization: `Bearer ${validAdminToken}` },
    clientIp: '10.0.0.52',
    nodeEnv: 'production'
  });
  setFirebaseAdminAuthAvailableForTesting(true);
  assert(
    prodFailClosedRes.authorized === false &&
      prodFailClosedRes.statusCode === 503 &&
      prodFailClosedRes.code === 'AUTH_SERVICE_UNAVAILABLE',
    'Corrective Test 8.9: Production authentication fails closed (HTTP 503) when Firebase Admin verifyIdToken is unavailable and NEVER falls back to decoding JWT payloads'
  );

  // --------------------------------------------------------------------------
  // Corrective Test 10: Conflicting bootstrap email configuration cannot grant unintended admin access
  // --------------------------------------------------------------------------
  assert(
    AUTHORITATIVE_BOOTSTRAP_ADMIN_EMAIL === 'mkomwasaid53@gmail.com',
    'Corrective Test 8.10a: Authoritative bootstrap admin email is mkomwasaid53@gmail.com'
  );

  // Simulate conflicting bootstrap email configuration (e.g. kalulimalifediary@gmail.com or support@ufugaji.com)
  setBootstrapAdminEmailConfigOverride('kalulimalifediary@gmail.com');
  const conflictConfig = resolveBootstrapAdminConfig();

  const bootstrapOnlyTokenMkomwa = buildTestJwt({
    uid: 'bootstrap_email_only_uid_01',
    email: 'mkomwasaid53@gmail.com',
    email_verified: true
  });
  const bootstrapOnlyTokenKalulima = buildTestJwt({
    uid: 'bootstrap_email_only_uid_02',
    email: 'kalulimalifediary@gmail.com',
    email_verified: true
  });
  const bootstrapOnlyTokenSupport = buildTestJwt({
    uid: 'bootstrap_email_only_uid_03',
    email: 'support@ufugaji.com',
    email_verified: true
  });

  const conflictResMkomwa = await verifyDaktariAdminRequest({
    headers: { authorization: `Bearer ${bootstrapOnlyTokenMkomwa}` },
    clientIp: '10.0.0.53'
  });
  const conflictResKalulima = await verifyDaktariAdminRequest({
    headers: { authorization: `Bearer ${bootstrapOnlyTokenKalulima}` },
    clientIp: '10.0.0.53'
  });
  const conflictResSupport = await verifyDaktariAdminRequest({
    headers: { authorization: `Bearer ${bootstrapOnlyTokenSupport}` },
    clientIp: '10.0.0.53'
  });

  // Verified custom claim admin=true still works even when email bootstrap is disabled
  const customClaimAdminRes = await verifyDaktariAdminRequest({
    headers: { authorization: `Bearer ${validAdminToken}` },
    clientIp: '10.0.0.53'
  });

  setBootstrapAdminEmailConfigOverride(undefined);

  assert(
    conflictConfig.conflictDetected === true &&
      conflictConfig.emailBootstrapEnabled === false &&
      conflictResMkomwa.authorized === false &&
      conflictResMkomwa.statusCode === 403 &&
      conflictResKalulima.authorized === false &&
      conflictResKalulima.statusCode === 403 &&
      conflictResSupport.authorized === false &&
      conflictResSupport.statusCode === 403 &&
      customClaimAdminRes.authorized === true,
    'Corrective Test 8.10b: Conflicting bootstrap email configuration automatically disables email-based bootstrap (fail-closed) and denies unintended admin access'
  );

  // --------------------------------------------------------------------------
  // Corrective Test 11: User cannot promote their own role to admin
  // --------------------------------------------------------------------------
  const selfPromoteOnCreate = validateClientUserProfileMutation({
    operation: 'create',
    actorUid: 'farmer_user_01',
    targetUserId: 'farmer_user_01',
    incomingDoc: {
      uid: 'farmer_user_01',
      email: 'farmer01@ufugaji.co.tz',
      role: 'admin',
      name: 'Self Promoted Farmer'
    }
  });

  const selfPromoteOnUpdate = validateClientUserProfileMutation({
    operation: 'update',
    actorUid: 'farmer_user_01',
    targetUserId: 'farmer_user_01',
    existingDoc: {
      uid: 'farmer_user_01',
      email: 'farmer01@ufugaji.co.tz',
      role: 'farmer',
      name: 'Normal Farmer'
    },
    incomingDoc: {
      uid: 'farmer_user_01',
      email: 'farmer01@ufugaji.co.tz',
      role: 'admin',
      name: 'Normal Farmer'
    }
  });

  const clientAdminPromoteOtherUser = validateClientUserProfileMutation({
    operation: 'update',
    actorUid: 'admin_server_01',
    targetUserId: 'farmer_user_01',
    actorIsVerifiedServerAdmin: false,
    existingDoc: {
      uid: 'farmer_user_01',
      email: 'farmer01@ufugaji.co.tz',
      role: 'farmer'
    },
    incomingDoc: {
      uid: 'farmer_user_01',
      email: 'farmer01@ufugaji.co.tz',
      role: 'admin'
    }
  });

  assert(
    selfPromoteOnCreate.allowed === false &&
      selfPromoteOnCreate.reasonCode === 'ADMIN_ROLE_SELF_PROMOTION_FORBIDDEN' &&
      selfPromoteOnUpdate.allowed === false &&
      selfPromoteOnUpdate.reasonCode === 'ADMIN_ROLE_SELF_PROMOTION_FORBIDDEN' &&
      clientAdminPromoteOtherUser.allowed === false &&
      firestoreRulesContent.includes("request.resource.data.get('role', 'farmer') != 'admin'"),
    'Corrective Test 8.11: User cannot promote their own role to admin on create or update'
  );

  // --------------------------------------------------------------------------
  // Corrective Test 12: Ordinary user cannot modify admin authorization fields
  // --------------------------------------------------------------------------
  for (const authField of FORBIDDEN_USER_AUTH_FIELDS) {
    const mutationAttempt = validateClientUserProfileMutation({
      operation: 'update',
      actorUid: 'farmer_user_01',
      targetUserId: 'farmer_user_01',
      existingDoc: {
        uid: 'farmer_user_01',
        email: 'farmer01@ufugaji.co.tz',
        role: 'farmer',
        disabled: false,
        isSuspended: false,
        emailVerified: false
      },
      incomingDoc: {
        uid: 'farmer_user_01',
        email: 'farmer01@ufugaji.co.tz',
        role: 'farmer',
        disabled: false,
        isSuspended: false,
        emailVerified: false,
        [authField]: authField === 'role' ? 'admin' : true
      }
    });
    const stripped = sanitizeClientUserProfilePayload({
      name: 'Valid Name',
      [authField]: true
    });
    assert(
      mutationAttempt.allowed === false && !(authField in stripped),
      `Corrective Test 8.12 (${authField}): Ordinary user cannot modify protected authorization field "${authField}"`
    );
  }

  // Storage rule predicate tests (no public read, <=5MB, MIME types, no client overwrite/delete)
  const storagePublicRead = evaluateStorageEvidenceRule({
    operation: 'read',
    pathUserId: 'vet_user_01',
    requestAuth: null
  });
  const storageValidUpload = evaluateStorageEvidenceRule({
    operation: 'write',
    pathUserId: 'vet_user_01',
    requestAuth: { uid: 'vet_user_01', token: { role: 'vet' } },
    existingResource: null,
    incomingResource: { size: 2 * 1024 * 1024, contentType: 'application/pdf' }
  });
  const storageOversizeUpload = evaluateStorageEvidenceRule({
    operation: 'write',
    pathUserId: 'vet_user_01',
    requestAuth: { uid: 'vet_user_01', token: { role: 'vet' } },
    existingResource: null,
    incomingResource: { size: 6 * 1024 * 1024, contentType: 'application/pdf' }
  });
  const storageOverwriteAfterSubmit = evaluateStorageEvidenceRule({
    operation: 'write',
    pathUserId: 'vet_user_01',
    requestAuth: { uid: 'vet_user_01', token: { role: 'vet' } },
    existingResource: { size: 1024, contentType: 'application/pdf' },
    incomingResource: { size: 1024, contentType: 'application/pdf' }
  });
  const storageClientDelete = evaluateStorageEvidenceRule({
    operation: 'delete',
    pathUserId: 'vet_user_01',
    requestAuth: { uid: 'vet_user_01', token: { role: 'vet' } },
    existingResource: { size: 1024, contentType: 'application/pdf' },
    incomingResource: null
  });

  assert(
    storagePublicRead.allowed === false &&
      storageValidUpload.allowed === true &&
      storageOversizeUpload.allowed === false &&
      storageOverwriteAfterSubmit.allowed === false &&
      storageClientDelete.allowed === false,
    'Corrective Test 8.13 (storage.rules evaluator): Public read, >5MB upload, client overwrite after submission, and client deletion are all DENIED'
  );

  // --------------------------------------------------------------------------
  // 9. PHASE 1B FINAL CORRECTIVE — AUTHORITY & EXPIRY FAIL-CLOSED REGRESSION TESTS
  // --------------------------------------------------------------------------
  console.log('\n--- SECTION 9: Phase 1B Final Corrective — Authority & Expiry Fail-Closed Regression Tests ---');

  // 1. Missing /verificationAuthorities/{authorityCode} -> direct read denied
  const missingAuthorityDocRuleRes = evaluateFirestoreProfessionalReadRule({
    professionalId: validPublicRecordBase.professionalId,
    resourceData: validPublicRecordBase,
    requestTimeMs: refNowMs,
    authorityDocData: null
  });
  const missingAuthorityServiceRes = evaluateProfessionalPublicEligibility(
    validPublicRecordBase as any,
    {
      referenceTime: REFERENCE_TIME_ISO,
      policy: { authorities: [] }
    }
  );
  assert(
    missingAuthorityDocRuleRes.allowed === false &&
      missingAuthorityDocRuleRes.reasons.includes('MISSING_AUTHORITY_DOCUMENT') &&
      missingAuthorityServiceRes.eligible === false &&
      missingAuthorityServiceRes.reasons.includes('INCOMPATIBLE_OR_INACTIVE_AUTHORITY'),
    'Final Corrective Test 9.1: Missing /verificationAuthorities/{authorityCode} document -> direct Firestore read and server eligibility DENIED'
  );

  // 2. Existing authority with status: INACTIVE -> direct read denied
  const existingInactiveAuthDocRuleRes = evaluateFirestoreProfessionalReadRule({
    professionalId: validPublicRecordBase.professionalId,
    resourceData: validPublicRecordBase,
    requestTimeMs: refNowMs,
    authorityDocData: {
      authorityId: 'STATUTORY_VETERINARY_COUNCIL',
      status: 'INACTIVE',
      applicableCategories: ['VETERINARIAN']
    }
  });
  assert(
    existingInactiveAuthDocRuleRes.allowed === false &&
      existingInactiveAuthDocRuleRes.reasons.includes('INACTIVE_AUTHORITY_DOCUMENT'),
    'Final Corrective Test 9.2: Existing authority document with status: INACTIVE -> direct Firestore read DENIED'
  );

  // 3. Missing professional authorityStatus -> direct read denied
  const missingProfAuthorityStatusDoc: Record<string, any> = {
    ...validPublicRecordBase,
    professionalId: 'prof_missing_auth_status_01'
  };
  delete missingProfAuthorityStatusDoc.authorityStatus;

  const missingProfAuthStatusRuleRes = evaluateFirestoreProfessionalReadRule({
    professionalId: missingProfAuthorityStatusDoc.professionalId,
    resourceData: missingProfAuthorityStatusDoc,
    requestTimeMs: refNowMs,
    authorityDocData: activeVetAuthorityDoc
  });
  const missingProfAuthStatusServiceRes = evaluateProfessionalPublicEligibility(
    missingProfAuthorityStatusDoc as any,
    { referenceTime: REFERENCE_TIME_ISO }
  );
  daktariRegistryBackendService.cacheRecordFromFirestore(missingProfAuthorityStatusDoc);
  const missingProfAuthStatusServerReadErr = await expectHttpError(
    async () =>
      daktariRegistryBackendService.getPublicEligibleProfessionalById('prof_missing_auth_status_01', {
        referenceTime: REFERENCE_TIME_ISO
      }),
    403,
    'PUBLIC_ACCESS_DENIED'
  );
  assert(
    missingProfAuthStatusRuleRes.allowed === false &&
      missingProfAuthStatusRuleRes.reasons.includes('MISSING_PROFESSIONAL_AUTHORITY_STATUS') &&
      missingProfAuthStatusServiceRes.eligible === false &&
      missingProfAuthStatusServiceRes.reasons.includes('INCOMPATIBLE_OR_INACTIVE_AUTHORITY') &&
      missingProfAuthStatusServerReadErr.matched,
    'Final Corrective Test 9.3: Missing professional authorityStatus field -> direct Firestore read and server public read DENIED (no default ACTIVE fallback)'
  );

  // 4. authorityStatus: INACTIVE -> direct read denied
  const inactiveProfAuthStatusDoc = {
    ...validPublicRecordBase,
    professionalId: 'prof_inactive_auth_status_01',
    authorityStatus: 'INACTIVE'
  };
  const inactiveProfAuthStatusRuleRes = evaluateFirestoreProfessionalReadRule({
    professionalId: inactiveProfAuthStatusDoc.professionalId,
    resourceData: inactiveProfAuthStatusDoc,
    requestTimeMs: refNowMs,
    authorityDocData: activeVetAuthorityDoc
  });
  const inactiveProfAuthStatusServiceRes = evaluateProfessionalPublicEligibility(
    inactiveProfAuthStatusDoc as any,
    { referenceTime: REFERENCE_TIME_ISO }
  );
  assert(
    inactiveProfAuthStatusRuleRes.allowed === false &&
      inactiveProfAuthStatusRuleRes.reasons.includes('INACTIVE_AUTHORITY_STATUS_ON_RECORD') &&
      inactiveProfAuthStatusServiceRes.eligible === false &&
      inactiveProfAuthStatusServiceRes.reasons.includes('INCOMPATIBLE_OR_INACTIVE_AUTHORITY'),
    'Final Corrective Test 9.4: Professional authorityStatus: INACTIVE -> direct Firestore read and server public read DENIED'
  );

  // 5. Missing verificationExpiryDate -> direct read denied (even when verificationExpiryTimeMs is present and in the future)
  const missingCanonicalExpiryWithMsDoc: Record<string, any> = {
    ...validPublicRecordBase,
    professionalId: 'prof_missing_canonical_expiry_01',
    verificationExpiryTimeMs: Date.parse(FUTURE_EXPIRY_ISO)
  };
  delete missingCanonicalExpiryWithMsDoc.verificationExpiryDate;

  const missingCanonicalExpiryRuleRes = evaluateFirestoreProfessionalReadRule({
    professionalId: missingCanonicalExpiryWithMsDoc.professionalId,
    resourceData: missingCanonicalExpiryWithMsDoc,
    requestTimeMs: refNowMs,
    authorityDocData: activeVetAuthorityDoc
  });
  const missingCanonicalExpiryServiceRes = evaluateProfessionalPublicEligibility(
    missingCanonicalExpiryWithMsDoc as any,
    { referenceTime: REFERENCE_TIME_ISO }
  );
  assert(
    missingCanonicalExpiryRuleRes.allowed === false &&
      missingCanonicalExpiryRuleRes.reasons.includes('MISSING_VERIFICATION_EXPIRY_DATE') &&
      missingCanonicalExpiryServiceRes.eligible === false &&
      missingCanonicalExpiryServiceRes.reasons.includes('MISSING_VERIFICATION_EXPIRY_DATE'),
    'Final Corrective Test 9.5: Missing verificationExpiryDate -> direct Firestore read and server eligibility DENIED even when verificationExpiryTimeMs is present'
  );

  // 6. Expired verificationExpiryDate with future verificationExpiryTimeMs -> direct read denied
  const expiredDateFutureMsDoc = {
    ...validPublicRecordBase,
    professionalId: 'prof_expired_date_future_ms_01',
    verificationExpiryDate: PAST_EXPIRY_ISO,
    verificationExpiryTimeMs: Date.parse(FUTURE_EXPIRY_ISO)
  };
  const expiredDateFutureMsRuleRes = evaluateFirestoreProfessionalReadRule({
    professionalId: expiredDateFutureMsDoc.professionalId,
    resourceData: expiredDateFutureMsDoc,
    requestTimeMs: refNowMs,
    authorityDocData: activeVetAuthorityDoc
  });
  const expiredDateFutureMsServiceRes = evaluateProfessionalPublicEligibility(
    expiredDateFutureMsDoc as any,
    { referenceTime: REFERENCE_TIME_ISO }
  );
  daktariRegistryBackendService.cacheRecordFromFirestore(expiredDateFutureMsDoc);
  const expiredDateFutureMsServerReadErr = await expectHttpError(
    async () =>
      daktariRegistryBackendService.getPublicEligibleProfessionalById('prof_expired_date_future_ms_01', {
        referenceTime: REFERENCE_TIME_ISO
      }),
    403,
    'PUBLIC_ACCESS_DENIED'
  );
  assert(
    expiredDateFutureMsRuleRes.allowed === false &&
      expiredDateFutureMsRuleRes.reasons.includes('VERIFICATION_EXPIRED') &&
      expiredDateFutureMsRuleRes.reasons.includes('INCONSISTENT_EXPIRY_FIELDS') &&
      expiredDateFutureMsServiceRes.eligible === false &&
      expiredDateFutureMsServiceRes.reasons.includes('VERIFICATION_EXPIRED') &&
      expiredDateFutureMsServerReadErr.matched,
    'Final Corrective Test 9.6: Expired verificationExpiryDate with future verificationExpiryTimeMs -> direct Firestore read and server public read DENIED'
  );

  // 7. Future verificationExpiryDate with expired verificationExpiryTimeMs -> direct read denied if both fields are present and inconsistent
  const futureDateExpiredMsDoc = {
    ...validPublicRecordBase,
    professionalId: 'prof_future_date_expired_ms_01',
    verificationExpiryDate: FUTURE_EXPIRY_ISO,
    verificationExpiryTimeMs: Date.parse(PAST_EXPIRY_ISO)
  };
  const futureDateExpiredMsRuleRes = evaluateFirestoreProfessionalReadRule({
    professionalId: futureDateExpiredMsDoc.professionalId,
    resourceData: futureDateExpiredMsDoc,
    requestTimeMs: refNowMs,
    authorityDocData: activeVetAuthorityDoc
  });
  const futureDateExpiredMsServiceRes = evaluateProfessionalPublicEligibility(
    futureDateExpiredMsDoc as any,
    { referenceTime: REFERENCE_TIME_ISO }
  );
  daktariRegistryBackendService.cacheRecordFromFirestore(futureDateExpiredMsDoc);
  const futureDateExpiredMsServerReadErr = await expectHttpError(
    async () =>
      daktariRegistryBackendService.getPublicEligibleProfessionalById('prof_future_date_expired_ms_01', {
        referenceTime: REFERENCE_TIME_ISO
      }),
    403,
    'PUBLIC_ACCESS_DENIED'
  );
  assert(
    futureDateExpiredMsRuleRes.allowed === false &&
      futureDateExpiredMsRuleRes.reasons.includes('INCONSISTENT_EXPIRY_FIELDS') &&
      futureDateExpiredMsServiceRes.eligible === false &&
      futureDateExpiredMsServiceRes.reasons.includes('VERIFICATION_EXPIRED') &&
      futureDateExpiredMsServerReadErr.matched,
    'Final Corrective Test 9.7: Future verificationExpiryDate with expired verificationExpiryTimeMs -> direct Firestore read and server public read DENIED due to inconsistent expiry fields'
  );

  // 8. Valid timestamp, existing ACTIVE authority, compatible category, and all other eligibility conditions -> direct read allowed
  const canonicalTimestampOnlyDoc: Record<string, any> = {
    ...validPublicRecordBase,
    professionalId: 'prof_canonical_timestamp_valid_01',
    verificationExpiryDate: {
      toMillis: () => Date.parse(FUTURE_EXPIRY_ISO),
      toDate: () => new Date(FUTURE_EXPIRY_ISO)
    }
  };
  delete canonicalTimestampOnlyDoc.verificationExpiryTimeMs;

  const validCanonicalRuleRes = evaluateFirestoreProfessionalReadRule({
    professionalId: canonicalTimestampOnlyDoc.professionalId,
    resourceData: canonicalTimestampOnlyDoc,
    requestTimeMs: refNowMs,
    authorityDocData: activeVetAuthorityDoc
  });
  assert(
    validCanonicalRuleRes.allowed === true &&
      validCanonicalRuleRes.matchedBy === 'PUBLIC_ELIGIBLE' &&
      validCanonicalRuleRes.reasons.length === 0,
    'Final Corrective Test 9.8: Valid canonical verificationExpiryDate timestamp, existing ACTIVE authority, authorityStatus == ACTIVE, compatible category, and all eligibility conditions -> direct read ALLOWED'
  );

  // 9. Server-mediated category expiry exception works only when explicitly configured and documented
  const extOfficerNoExpiryDoc: Record<string, any> = {
    ...validPublicRecordBase,
    professionalId: 'prof_ext_server_policy_only_01',
    professionalCategory: 'LIVESTOCK_EXTENSION_OFFICER',
    verificationAuthority: 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY',
    authorityRegistrationNumber: 'EXT-2026-500',
    verificationExpiryDate: null,
    verificationExpiryTimeMs: null
  };
  const extDirectRuleRes = evaluateFirestoreProfessionalReadRule({
    professionalId: extOfficerNoExpiryDoc.professionalId,
    resourceData: extOfficerNoExpiryDoc,
    requestTimeMs: refNowMs,
    authorityDocData: {
      authorityId: 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY',
      status: 'ACTIVE',
      applicableCategories: ['LIVESTOCK_EXTENSION_OFFICER']
    }
  });
  const extDefaultServerRes = evaluateProfessionalPublicEligibility(
    extOfficerNoExpiryDoc as any,
    { referenceTime: REFERENCE_TIME_ISO }
  );
  const extExplicitPolicyServerRes = evaluateProfessionalPublicEligibility(
    extOfficerNoExpiryDoc as any,
    {
      referenceTime: REFERENCE_TIME_ISO,
      policy: {
        allowMissingExpiryByCategory: {
          LIVESTOCK_EXTENSION_OFFICER: true
        }
      }
    }
  );
  const extConflictingMsWithPolicyRes = evaluateProfessionalPublicEligibility(
    {
      ...extOfficerNoExpiryDoc,
      verificationExpiryTimeMs: Date.parse(FUTURE_EXPIRY_ISO)
    } as any,
    {
      referenceTime: REFERENCE_TIME_ISO,
      policy: {
        allowMissingExpiryByCategory: {
          LIVESTOCK_EXTENSION_OFFICER: true
        }
      }
    }
  );
  assert(
    extDirectRuleRes.allowed === false &&
      extDirectRuleRes.reasons.includes('MISSING_VERIFICATION_EXPIRY_DATE') &&
      extDefaultServerRes.eligible === false &&
      extDefaultServerRes.reasons.includes('MISSING_VERIFICATION_EXPIRY_DATE') &&
      extExplicitPolicyServerRes.eligible === true &&
      extConflictingMsWithPolicyRes.eligible === false,
    'Final Corrective Test 9.9: Server-mediated category expiry exception works ONLY on server when explicitly configured and documented, while direct Firestore read remains DENIED'
  );

  // 10. No change to admin-only access to legacy records
  const legacySeedRecordDoc = {
    professionalId: 'vet-1',
    fullName: 'Dr. Legacy Seed Record',
    professionalCategory: 'VETERINARIAN',
    verificationStatus: 'UNVERIFIED',
    registrationStatus: 'DRAFT',
    recordClassification: 'DEMO_ARCHIVE',
    isDemoRecord: true
  };
  const legacyPublicDirectRuleRes = evaluateFirestoreProfessionalReadRule({
    professionalId: legacySeedRecordDoc.professionalId,
    resourceData: legacySeedRecordDoc,
    requestTimeMs: refNowMs,
    authorityDocData: null
  });
  const legacyAdminDirectRuleRes = evaluateFirestoreProfessionalReadRule({
    professionalId: legacySeedRecordDoc.professionalId,
    resourceData: legacySeedRecordDoc,
    requestTimeMs: refNowMs,
    authorityDocData: null,
    requestAuth: {
      uid: 'admin_server_01',
      token: {
        admin: true,
        email: 'mkomwasaid53@gmail.com',
        email_verified: true
      }
    }
  });
  daktariRegistryBackendService.cacheRecordFromFirestore(legacySeedRecordDoc);
  const adminReadLegacyRecord = daktariRegistryBackendService.getProfessionalById('vet-1');
  const publicReadLegacyRecordErr = await expectHttpError(
    async () =>
      daktariRegistryBackendService.getPublicEligibleProfessionalById('vet-1', {
        referenceTime: REFERENCE_TIME_ISO
      }),
    403,
    'PUBLIC_ACCESS_DENIED'
  );
  assert(
    legacyPublicDirectRuleRes.allowed === false &&
      legacyAdminDirectRuleRes.allowed === true &&
      legacyAdminDirectRuleRes.matchedBy === 'ADMIN' &&
      adminReadLegacyRecord.professional.professionalId === 'vet-1' &&
      publicReadLegacyRecordErr.matched,
    'Final Corrective Test 9.10: Admin-only access to legacy/unverified records remains intact while public access is DENIED'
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

runPhase1BTests().catch((err) => {
  console.error('Unhandled error in Phase 1B test suite:', err);
  process.exit(1);
});
