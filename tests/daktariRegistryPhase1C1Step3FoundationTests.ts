/**
 * Ufugaji Update — Daktari Mtaani Kwako V2.1
 * Phase 1C.1 — Step 3.1: Registry Persistence Foundation Verification Tests
 *
 * Verifies:
 * 1. Centralized canonical Firestore collection constants & document path helpers.
 * 2. Case-insensitive registration number normalization.
 * 3. Leading/trailing whitespace trimming without bypassing duplicate detection.
 * 4. Canonical separator & internal whitespace normalization.
 * 5. Distinct unique keys across all 3 standard professional categories.
 * 6. Distinct unique keys across different verification authorities.
 * 7. Distinct unique keys across different registration numbers.
 * 8. Deterministic SHA-256 hash generation independent of name, phone, email, or Firebase Auth UID.
 * 9. Rejection of empty/invalid verification authority codes.
 * 10. Rejection of invalid professional categories.
 * 11. Rejection of empty/whitespace/symbol-only/malformed registration numbers.
 * 12. Raw registration number never appears in generated document ID & zero PII in unique key records.
 * 13. Preservation of display/audit registration numbers, existing Step 1/2 helpers, and Option A public eligibility.
 * 14. Server-only durable persistence interface contract & strict Step 3.1 scope boundary (no Firestore Admin/transactions/hydration).
 *
 * Run with: npx tsx tests/daktariRegistryPhase1C1Step3FoundationTests.ts
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DAKTARI_PROFESSIONALS_COLLECTION,
  DAKTARI_PRIVATE_CREDENTIALS_COLLECTION,
  DAKTARI_REGISTRY_AUDITS_COLLECTION,
  DAKTARI_VERIFICATION_AUTHORITIES_COLLECTION,
  DAKTARI_UNIQUE_REGISTRY_KEYS_COLLECTION,
  DAKTARI_REGISTRY_COLLECTIONS,
  DAKTARI_REGISTRY_COLLECTION_PATHS,
  FORBIDDEN_UNIQUE_KEY_PII_FIELDS,
  buildProfessionalDocumentPath,
  buildProfessionalCredentialsDocumentPath,
  buildProfessionalRegistryAuditDocumentPath,
  buildVerificationAuthorityDocumentPath,
  buildProfessionalUniqueRegistryKeyDocumentPath,
  normalizeCanonicalAuthorityCode,
  normalizeCanonicalRegistrationNumber,
  generateProfessionalUniqueRegistryKey,
  findForbiddenUniqueKeyFields,
  buildProfessionalUniqueRegistryKeyRecord,
  buildDuplicateRegistrationConflict
} from '../src/services/daktariRegistryPersistenceFoundation';
import {
  DAKTARI_PROFESSIONALS_COLLECTION as BACKEND_PROFESSIONALS_COLLECTION,
  DAKTARI_PRIVATE_CREDENTIALS_COLLECTION as BACKEND_CREDENTIALS_COLLECTION,
  DAKTARI_REGISTRY_AUDITS_COLLECTION as BACKEND_AUDITS_COLLECTION,
  DAKTARI_VERIFICATION_AUTHORITIES_COLLECTION as BACKEND_AUTHORITIES_COLLECTION,
  DAKTARI_UNIQUE_REGISTRY_KEYS_COLLECTION as BACKEND_UNIQUE_KEYS_COLLECTION,
  DAKTARI_REGISTRY_COLLECTIONS as BACKEND_REGISTRY_COLLECTIONS,
  DAKTARI_REGISTRY_COLLECTION_PATHS as BACKEND_REGISTRY_COLLECTION_PATHS,
  DaktariRegistryBackendService
} from '../src/services/daktariRegistryBackendService';
import {
  evaluateProfessionalPublicEligibility,
  normalizeAuthorityRegistrationKey
} from '../src/services/daktariRegistryFoundation';
import type {
  DurableDaktariRegistryPersistenceContract,
  ProfessionalRegistryRecord,
  ProfessionalUniqueRegistryKey,
  RegistryAtomicCommitResult,
  RegistryAtomicCreateInput,
  RegistryAtomicUpdateInput
} from '../src/types/daktari';

let passed = 0;
let failed = 0;

async function runTest(name: string, fn: () => void | Promise<void>): Promise<void> {
  try {
    await fn();
    passed += 1;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed += 1;
    console.error(`  FAIL  ${name}`);
    console.error('       ', err instanceof Error ? err.stack || err.message : err);
  }
}

async function main(): Promise<void> {
  console.log('\n====================================================================');
  console.log('UFUGAJI UPDATE V2.1 — PHASE 1C.1 STEP 3.1 PERSISTENCE FOUNDATION TESTS');
  console.log('====================================================================\n');

  // 1. Canonical Firestore collection constants
  await runTest(
    '1. Canonical Firestore collection constants and paths are exact, frozen, and centrally re-exported',
    () => {
      assert.equal(DAKTARI_PROFESSIONALS_COLLECTION, 'professionals');
      assert.equal(DAKTARI_PRIVATE_CREDENTIALS_COLLECTION, 'professionalCredentials');
      assert.equal(DAKTARI_REGISTRY_AUDITS_COLLECTION, 'professionalRegistryAudits');
      assert.equal(DAKTARI_VERIFICATION_AUTHORITIES_COLLECTION, 'verificationAuthorities');
      assert.equal(DAKTARI_UNIQUE_REGISTRY_KEYS_COLLECTION, 'professionalUniqueRegistryKeys');

      assert.deepEqual(DAKTARI_REGISTRY_COLLECTIONS, {
        PROFESSIONALS: 'professionals',
        PROFESSIONAL_CREDENTIALS: 'professionalCredentials',
        PROFESSIONAL_REGISTRY_AUDITS: 'professionalRegistryAudits',
        VERIFICATION_AUTHORITIES: 'verificationAuthorities',
        PROFESSIONAL_UNIQUE_REGISTRY_KEYS: 'professionalUniqueRegistryKeys',
        PROFESSIONAL_ACCOUNT_LINKS: 'professionalAccountLinks',
        PROFESSIONAL_LINK_TOKENS: 'professionalLinkTokens'
      });

      assert.deepEqual(DAKTARI_REGISTRY_COLLECTION_PATHS, {
        PROFESSIONALS: '/professionals',
        PROFESSIONAL_CREDENTIALS: '/professionalCredentials',
        PROFESSIONAL_REGISTRY_AUDITS: '/professionalRegistryAudits',
        VERIFICATION_AUTHORITIES: '/verificationAuthorities',
        PROFESSIONAL_UNIQUE_REGISTRY_KEYS: '/professionalUniqueRegistryKeys',
        PROFESSIONAL_ACCOUNT_LINKS: '/professionalAccountLinks',
        PROFESSIONAL_LINK_TOKENS: '/professionalLinkTokens'
      });

      assert.equal(Object.isFrozen(DAKTARI_REGISTRY_COLLECTIONS), true);
      assert.equal(Object.isFrozen(DAKTARI_REGISTRY_COLLECTION_PATHS), true);

      // Re-exports in daktariRegistryBackendService match exact centralized references
      assert.equal(BACKEND_PROFESSIONALS_COLLECTION, DAKTARI_PROFESSIONALS_COLLECTION);
      assert.equal(BACKEND_CREDENTIALS_COLLECTION, DAKTARI_PRIVATE_CREDENTIALS_COLLECTION);
      assert.equal(BACKEND_AUDITS_COLLECTION, DAKTARI_REGISTRY_AUDITS_COLLECTION);
      assert.equal(BACKEND_AUTHORITIES_COLLECTION, DAKTARI_VERIFICATION_AUTHORITIES_COLLECTION);
      assert.equal(BACKEND_UNIQUE_KEYS_COLLECTION, DAKTARI_UNIQUE_REGISTRY_KEYS_COLLECTION);
      assert.equal(BACKEND_REGISTRY_COLLECTIONS, DAKTARI_REGISTRY_COLLECTIONS);
      assert.equal(BACKEND_REGISTRY_COLLECTION_PATHS, DAKTARI_REGISTRY_COLLECTION_PATHS);

      // Document path builders
      assert.equal(buildProfessionalDocumentPath('prof_001'), '/professionals/prof_001');
      assert.equal(
        buildProfessionalCredentialsDocumentPath('prof_001'),
        '/professionalCredentials/prof_001'
      );
      assert.equal(
        buildProfessionalRegistryAuditDocumentPath('aud_001'),
        '/professionalRegistryAudits/aud_001'
      );
      assert.equal(
        buildVerificationAuthorityDocumentPath('STATUTORY_VETERINARY_COUNCIL'),
        '/verificationAuthorities/STATUTORY_VETERINARY_COUNCIL'
      );
      assert.equal(
        buildProfessionalUniqueRegistryKeyDocumentPath('abc123'),
        '/professionalUniqueRegistryKeys/abc123'
      );
    }
  );

  // 2. Casing normalization
  await runTest(
    '2. Registration numbers and authorities with different casing produce identical unique keys',
    () => {
      const lower = generateProfessionalUniqueRegistryKey({
        verificationAuthority: 'statutory_veterinary_council',
        professionalCategory: 'VETERINARIAN',
        authorityRegistrationNumber: 'vct-2026-1042'
      });
      const upper = generateProfessionalUniqueRegistryKey({
        verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
        professionalCategory: 'VETERINARIAN',
        authorityRegistrationNumber: 'VCT-2026-1042'
      });
      const mixed = generateProfessionalUniqueRegistryKey({
        verificationAuthority: 'Statutory_Veterinary_Council',
        professionalCategory: 'VETERINARIAN',
        authorityRegistrationNumber: 'VcT-2026-1042'
      });

      assert.equal(lower.ok, true);
      assert.equal(upper.ok, true);
      assert.equal(mixed.ok, true);
      if (lower.ok && upper.ok && mixed.ok) {
        assert.equal(lower.documentId, upper.documentId);
        assert.equal(upper.documentId, mixed.documentId);
        assert.equal(lower.keyHash, upper.keyHash);
        assert.equal(lower.normalizedRegistrationNumber, 'VCT-2026-1042');
      }
    }
  );

  // 3. Leading/trailing whitespace trimming
  await runTest(
    '3. Leading and trailing whitespace does not bypass duplicate detection',
    () => {
      const clean = generateProfessionalUniqueRegistryKey({
        verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
        professionalCategory: 'VETERINARIAN',
        authorityRegistrationNumber: 'VCT-2026-8841'
      });
      const padded = generateProfessionalUniqueRegistryKey({
        verificationAuthority: '   STATUTORY_VETERINARY_COUNCIL   ',
        professionalCategory: 'VETERINARIAN',
        authorityRegistrationNumber: '   VCT-2026-8841\t  '
      });

      assert.equal(clean.ok, true);
      assert.equal(padded.ok, true);
      if (clean.ok && padded.ok) {
        assert.equal(padded.documentId, clean.documentId);
        assert.equal(padded.keyHash, clean.keyHash);
        assert.equal(padded.canonicalCompositeKey, clean.canonicalCompositeKey);
      }
    }
  );

  // 4. Separators & internal whitespace normalization
  await runTest(
    '4. Separators (slash, backslash, underscore, dot, hyphen) and internal whitespace normalize consistently',
    () => {
      const variants = [
        'VCT-2026-0045',
        'VCT/2026/0045',
        'VCT 2026 0045',
        'VCT_2026_0045',
        'VCT.2026.0045',
        'VCT\\2026\\0045',
        '  vct  /  2026 --- 0045  '
      ];

      const results = variants.map((regNo) =>
        generateProfessionalUniqueRegistryKey({
          verificationAuthority: 'STATUTORY-VETERINARY-COUNCIL',
          professionalCategory: 'VETERINARIAN',
          authorityRegistrationNumber: regNo
        })
      );

      for (const res of results) {
        assert.equal(res.ok, true);
        if (res.ok) {
          assert.equal(res.normalizedRegistrationNumber, 'VCT-2026-0045');
          assert.equal(res.verificationAuthority, 'STATUTORY_VETERINARY_COUNCIL');
        }
      }

      const uniqueIds = new Set(results.map((r) => (r.ok ? r.documentId : 'ERR')));
      assert.equal(uniqueIds.size, 1, 'All formatting variants must map to the exact same unique key');
    }
  );

  // 5. Different categories produce distinct keys
  await runTest(
    '5. All three standard professional categories produce distinct unique keys for the same authority and number',
    () => {
      const vet = generateProfessionalUniqueRegistryKey({
        verificationAuthority: 'LGA_LIVESTOCK_EXTENSION_OFFICE',
        professionalCategory: 'VETERINARIAN',
        authorityRegistrationNumber: 'REG-2026-777'
      });
      const para = generateProfessionalUniqueRegistryKey({
        verificationAuthority: 'LGA_LIVESTOCK_EXTENSION_OFFICE',
        professionalCategory: 'ANIMAL_HEALTH_PARAPROFESSIONAL',
        authorityRegistrationNumber: 'REG-2026-777'
      });
      const ext = generateProfessionalUniqueRegistryKey({
        verificationAuthority: 'LGA_LIVESTOCK_EXTENSION_OFFICE',
        professionalCategory: 'LIVESTOCK_EXTENSION_OFFICER',
        authorityRegistrationNumber: 'REG-2026-777'
      });

      assert.equal(vet.ok, true);
      assert.equal(para.ok, true);
      assert.equal(ext.ok, true);
      if (vet.ok && para.ok && ext.ok) {
        assert.notEqual(vet.documentId, para.documentId);
        assert.notEqual(para.documentId, ext.documentId);
        assert.notEqual(vet.documentId, ext.documentId);
      }
    }
  );

  // 6. Different authorities produce distinct keys
  await runTest(
    '6. Different verification authorities produce distinct unique keys for the same category and number',
    () => {
      const ministry = generateProfessionalUniqueRegistryKey({
        verificationAuthority: 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY',
        professionalCategory: 'LIVESTOCK_EXTENSION_OFFICER',
        authorityRegistrationNumber: 'EXT-2026-305'
      });
      const lga = generateProfessionalUniqueRegistryKey({
        verificationAuthority: 'LGA_LIVESTOCK_EXTENSION_OFFICE',
        professionalCategory: 'LIVESTOCK_EXTENSION_OFFICER',
        authorityRegistrationNumber: 'EXT-2026-305'
      });

      assert.equal(ministry.ok, true);
      assert.equal(lga.ok, true);
      if (ministry.ok && lga.ok) {
        assert.notEqual(ministry.documentId, lga.documentId);
        assert.notEqual(ministry.keyHash, lga.keyHash);
      }
    }
  );

  // 7. Different registration numbers produce distinct keys
  await runTest(
    '7. Different registration numbers under the same authority and category produce distinct unique keys',
    () => {
      const a = generateProfessionalUniqueRegistryKey({
        verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
        professionalCategory: 'VETERINARIAN',
        authorityRegistrationNumber: 'VCT-2026-0001'
      });
      const b = generateProfessionalUniqueRegistryKey({
        verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
        professionalCategory: 'VETERINARIAN',
        authorityRegistrationNumber: 'VCT-2026-0002'
      });

      assert.equal(a.ok, true);
      assert.equal(b.ok, true);
      if (a.ok && b.ok) {
        assert.notEqual(a.documentId, b.documentId);
        assert.notEqual(a.keyHash, b.keyHash);
      }
    }
  );

  // 8. Deterministic SHA-256 hash independent of PII (name, phone, email, Firebase Auth UID)
  await runTest(
    '8. SHA-256 generation is deterministic, matches Node SHA-256 digest, and ignores name/phone/email/UID',
    () => {
      const inputA = {
        verificationAuthority: 'PARAPROFESSIONAL_REGULATORY_AUTHORITY',
        professionalCategory: 'ANIMAL_HEALTH_PARAPROFESSIONAL' as const,
        authorityRegistrationNumber: 'AHP/2026/901',
        // Extra PII properties must be completely ignored
        fullName: 'Dkt. Amina Hassan',
        phone: '+255712000111',
        email: 'amina@example.com',
        userId: 'firebase_uid_alpha_111'
      };
      const inputB = {
        verificationAuthority: 'PARAPROFESSIONAL_REGULATORY_AUTHORITY',
        professionalCategory: 'ANIMAL_HEALTH_PARAPROFESSIONAL' as const,
        authorityRegistrationNumber: 'ahp 2026 901',
        fullName: 'Bwana Juma Mkuu',
        phone: '+255788999222',
        email: 'juma@example.org',
        userId: 'firebase_uid_beta_999'
      };

      const resA = generateProfessionalUniqueRegistryKey(inputA);
      const resB = generateProfessionalUniqueRegistryKey(inputB);

      assert.equal(resA.ok, true);
      assert.equal(resB.ok, true);
      if (resA.ok && resB.ok) {
        const expectedSha256 = crypto
          .createHash('sha256')
          .update('PARAPROFESSIONAL_REGULATORY_AUTHORITY::ANIMAL_HEALTH_PARAPROFESSIONAL::AHP-2026-901', 'utf8')
          .digest('hex');

        assert.equal(resA.keyHash, expectedSha256);
        assert.equal(resA.documentId, expectedSha256);
        assert.match(resA.documentId, /^[a-f0-9]{64}$/);
        assert.equal(resA.documentId, resB.documentId);
        assert.equal(resA.documentPath, `/professionalUniqueRegistryKeys/${expectedSha256}`);
      }
    }
  );

  // 9. Reject invalid/empty verification authority codes
  await runTest(
    '9. Empty, whitespace, URL, symbol-only, or malformed authority codes are rejected cleanly',
    () => {
      const invalidAuthorities: unknown[] = [
        '',
        '   ',
        null,
        undefined,
        12345,
        '---___',
        '123456',
        'A',
        'https://evil.example/vct',
        'VCT/COUNCIL',
        'VCT@TZ'
      ];

      for (const badAuth of invalidAuthorities) {
        assert.equal(normalizeCanonicalAuthorityCode(badAuth), null);
        const res = generateProfessionalUniqueRegistryKey({
          verificationAuthority: badAuth as string,
          professionalCategory: 'VETERINARIAN',
          authorityRegistrationNumber: 'VCT-2026-100'
        });
        assert.equal(res.ok, false);
        if (!res.ok) {
          assert.equal(res.errorCode, 'INVALID_VERIFICATION_AUTHORITY');
        }
      }
    }
  );

  // 10. Reject invalid professional category
  await runTest(
    '10. Invalid, legacy, or empty professional categories are rejected cleanly',
    () => {
      const invalidCategories: unknown[] = [
        '',
        '   ',
        'vet',
        'veterinarian',
        'paravet',
        'extension_officer',
        'ADMIN',
        'UNKNOWN_CATEGORY',
        null,
        undefined
      ];

      for (const badCat of invalidCategories) {
        const res = generateProfessionalUniqueRegistryKey({
          verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
          professionalCategory: badCat as never,
          authorityRegistrationNumber: 'VCT-2026-100'
        });
        assert.equal(res.ok, false);
        if (!res.ok) {
          assert.equal(res.errorCode, 'INVALID_PROFESSIONAL_CATEGORY');
        }
      }
    }
  );

  // 11. Reject empty/invalid registration numbers
  await runTest(
    '11. Empty, whitespace-only, symbol-only, URL, or unsupported registration numbers are rejected cleanly',
    () => {
      const invalidRegNumbers: unknown[] = [
        '',
        '   ',
        '\t\n',
        null,
        undefined,
        '---///...___',
        'https://example.com/cert/123',
        'gs://bucket/cert.pdf',
        'VCT-2026#INVALID!',
        'A'.repeat(129)
      ];

      for (const badReg of invalidRegNumbers) {
        assert.equal(normalizeCanonicalRegistrationNumber(badReg), null);
        const res = generateProfessionalUniqueRegistryKey({
          verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
          professionalCategory: 'VETERINARIAN',
          authorityRegistrationNumber: badReg as string
        });
        assert.equal(res.ok, false);
        if (!res.ok) {
          assert.equal(res.errorCode, 'INVALID_AUTHORITY_REGISTRATION_NUMBER');
        }
      }
    }
  );

  // 12. Raw registration number never appears in document ID & zero PII in ProfessionalUniqueRegistryKey record
  await runTest(
    '12. Raw registration number never appears in documentId and ProfessionalUniqueRegistryKey record stores zero PII',
    () => {
      const rawRegNumber = 'VCT-TZ-2026-99418';
      const built = buildProfessionalUniqueRegistryKeyRecord({
        keyInput: {
          verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
          professionalCategory: 'VETERINARIAN',
          authorityRegistrationNumber: rawRegNumber
        },
        professionalId: 'prof_vet_99418',
        timestamp: '2026-06-15T10:00:00.000Z',
        actorAdminUid: 'admin_uid_01'
      });

      assert.equal(built.ok, true);
      if (built.ok) {
        const { record, keyResult } = built;
        // Raw registration number (and its alphanumeric fragments) must NEVER appear in documentId or record JSON
        assert.equal(keyResult.documentId.includes('VCT'), false);
        assert.equal(keyResult.documentId.includes('99418'), false);
        assert.equal(keyResult.documentId.toUpperCase().includes(rawRegNumber), false);

        const serializedRecord = JSON.stringify(record);
        assert.equal(serializedRecord.includes(rawRegNumber), false);
        assert.equal(serializedRecord.includes('VCT-TZ-2026-99418'), false);

        // Zero forbidden PII fields in generated unique key record
        assert.deepEqual(
          findForbiddenUniqueKeyFields(record as unknown as Record<string, unknown>),
          []
        );
        for (const forbiddenKey of FORBIDDEN_UNIQUE_KEY_PII_FIELDS) {
          assert.equal(forbiddenKey in record, false, `Unexpected forbidden field ${forbiddenKey}`);
        }

        // Guard detects accidental PII if someone attempts to inject it
        const leaked = findForbiddenUniqueKeyFields({
          ...record,
          fullName: 'Dkt. Leak',
          phone: '+255700000000',
          userId: 'uid_secret'
        });
        assert.deepEqual(leaked.sort(), ['fullName', 'phone', 'userId']);
      }
    }
  );

  // 13. Display/audit registration number preservation & unchanged Option A public eligibility
  await runTest(
    '13. Display/audit registration number is never mutated and existing Option A eligibility & Step 1 helpers remain intact',
    () => {
      const originalRecord = {
        professionalId: 'prof_display_01',
        fullName: 'Dkt. Neema Charles',
        professionalCategory: 'VETERINARIAN' as const,
        verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
        authorityRegistrationNumber: 'Vct / 2026 / 0412',
        verificationStatus: 'VERIFIED' as const,
        registrationStatus: 'ACTIVE' as const,
        verificationEvidenceStatus: 'ACCEPTED' as const,
        verifiedByAdminUid: 'admin_verifier_01',
        verifiedAt: '2026-06-01T00:00:00.000Z',
        verificationExpiryDate: '2027-06-01T00:00:00.000Z',
        platformSubscriptionStatus: 'ACTIVE' as const,
        platformSubscriptionExpiresAt: '2027-06-01T00:00:00.000Z',
        recordClassification: 'STANDARD_REGISTRY' as const,
        authorityStatus: 'ACTIVE' as const,
        isDemoRecord: false
      };

      const keyResult = generateProfessionalUniqueRegistryKey({
        verificationAuthority: originalRecord.verificationAuthority,
        professionalCategory: originalRecord.professionalCategory,
        authorityRegistrationNumber: originalRecord.authorityRegistrationNumber
      });

      assert.equal(keyResult.ok, true);
      // Original display/audit string remains completely untouched
      assert.equal(originalRecord.authorityRegistrationNumber, 'Vct / 2026 / 0412');

      // Existing Step 1 normalizeAuthorityRegistrationKey remains backward-compatible
      assert.equal(
        normalizeAuthorityRegistrationKey(
          originalRecord.verificationAuthority,
          originalRecord.authorityRegistrationNumber
        ),
        'STATUTORY_VETERINARY_COUNCIL::VCT-2026-0412'
      );

      // Option A public eligibility logic remains strictly intact:
      // Requires VERIFIED + ACTIVE + ACCEPTED evidence + ACTIVE subscription + non-expired
      const referenceTime = '2026-07-01T00:00:00.000Z';
      const eligible = evaluateProfessionalPublicEligibility(originalRecord, { referenceTime });
      assert.equal(eligible.eligible, true);

      // Missing accepted evidence still fails closed
      const unacceptedEvidence = evaluateProfessionalPublicEligibility(
        { ...originalRecord, verificationEvidenceStatus: 'PENDING_REVIEW' },
        { referenceTime }
      );
      assert.equal(unacceptedEvidence.eligible, false);

      // Expired subscription still fails closed (Option A)
      const expiredSub = evaluateProfessionalPublicEligibility(
        { ...originalRecord, platformSubscriptionStatus: 'EXPIRED' },
        { referenceTime }
      );
      assert.equal(expiredSub.eligible, false);

      // Backend service still fails closed when no persistence adapter is configured (Step 2 Corrective)
      const freshService = new DaktariRegistryBackendService();
      assert.equal(freshService.hasPersistenceAdapter(), false);
    }
  );

  // 14. Persistence interface contract & Step 3.1 scope boundary
  await runTest(
    '14. Server-only durable persistence contract supports atomic create/conflict/update/rollback without implementing Firestore Admin in Step 3.1',
    async () => {
      // Contract verification using an in-memory test double (no Firestore Admin / no real DB)
      const store = new Map<string, ProfessionalRegistryRecord>();
      const uniqueKeys = new Map<string, ProfessionalUniqueRegistryKey>();

      const mockDurableContract: DurableDaktariRegistryPersistenceContract = {
        mode: 'SERVER_ONLY_DURABLE_ADAPTER',
        isReady: () => true,
        checkUniqueRegistrationConflict: async (keyId, excludeProfessionalId) => {
          const existing = uniqueKeys.get(keyId);
          if (
            existing &&
            existing.status === 'ACTIVE' &&
            existing.professionalId !== excludeProfessionalId
          ) {
            return buildDuplicateRegistrationConflict({ existingKey: existing });
          }
          return null;
        },
        createProfessionalAtomically: async (
          input: RegistryAtomicCreateInput
        ): Promise<RegistryAtomicCommitResult> => {
          if (input.uniqueRegistryKey) {
            const existing = uniqueKeys.get(input.uniqueRegistryKey.keyId);
            if (existing && existing.status === 'ACTIVE') {
              return buildDuplicateRegistrationConflict({ existingKey: existing });
            }
            uniqueKeys.set(input.uniqueRegistryKey.keyId, input.uniqueRegistryKey);
          }
          store.set(input.professional.professionalId, input.professional);
          return {
            ok: true,
            committedAt: '2026-06-15T10:00:00.000Z',
            professionalId: input.professional.professionalId,
            auditEventId: input.auditEvent.eventId,
            uniqueKeyId: input.uniqueRegistryKey?.keyId ?? null
          };
        },
        updateProfessionalAtomically: async (
          input: RegistryAtomicUpdateInput
        ): Promise<RegistryAtomicCommitResult> => {
          if (!store.has(input.professional.professionalId)) {
            return {
              ok: false,
              httpStatus: 404,
              errorCode: 'NOT_FOUND',
              rolledBack: true,
              message: 'Rekodi haijapatikana.'
            };
          }
          return {
            ok: true,
            committedAt: '2026-06-15T10:05:00.000Z',
            professionalId: input.professional.professionalId,
            auditEventId: input.auditEvent.eventId,
            uniqueKeyId: input.uniqueRegistryKeyTransition?.reserveNewKey?.keyId ?? null
          };
        }
      };

      assert.equal(mockDurableContract.mode, 'SERVER_ONLY_DURABLE_ADAPTER');
      assert.equal(mockDurableContract.isReady(), true);

      const keyBuilt = buildProfessionalUniqueRegistryKeyRecord({
        keyInput: {
          verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
          professionalCategory: 'VETERINARIAN',
          authorityRegistrationNumber: 'VCT-2026-5555'
        },
        professionalId: 'prof_contract_01',
        timestamp: '2026-06-15T10:00:00.000Z',
        actorAdminUid: 'admin_01'
      });
      assert.equal(keyBuilt.ok, true);
      if (keyBuilt.ok) {
        const fakeProf = {
          professionalId: 'prof_contract_01'
        } as ProfessionalRegistryRecord;
        const fakeAudit = {
          eventId: 'aud_01',
          professionalId: 'prof_contract_01',
          actorAdminUid: 'admin_01',
          eventType: 'PROFESSIONAL_CREATED' as const,
          timestamp: '2026-06-15T10:00:00.000Z',
          reason: 'Contract test',
          changedFields: ['professionalId']
        };

        const createRes = await mockDurableContract.createProfessionalAtomically({
          professional: fakeProf,
          auditEvent: fakeAudit,
          uniqueRegistryKey: keyBuilt.record
        });
        assert.equal(createRes.ok, true);

        const conflict = await mockDurableContract.checkUniqueRegistrationConflict(
          keyBuilt.record.keyId,
          'prof_contract_02'
        );
        assert.ok(conflict);
        assert.equal(conflict.ok, false);
        assert.equal(conflict.httpStatus, 409);
        assert.equal(conflict.errorCode, 'DUPLICATE_AUTHORITY_REGISTRATION');
        assert.equal(conflict.existingProfessionalId, 'prof_contract_01');
      }

      // Static scope boundary check: Step 3.1 foundation module MUST NOT import firebase-admin,
      // firebase/firestore, getFirestore, runTransaction, or hydration logic.
      const foundationPath = path.resolve(
        process.cwd(),
        'src/services/daktariRegistryPersistenceFoundation.ts'
      );
      const foundationSource = fs.readFileSync(foundationPath, 'utf8');
      const codeWithoutComments = foundationSource
        .replace(/\/\*[\s\S]*?\*\//g, '')
        .replace(/\/\/.*$/gm, '');
      assert.equal(codeWithoutComments.includes('firebase-admin'), false);
      assert.equal(codeWithoutComments.includes('firebase/firestore'), false);
      assert.equal(codeWithoutComments.includes('getFirestore'), false);
      assert.equal(codeWithoutComments.includes('runTransaction'), false);
    }
  );

  console.log('\n====================================================================');
  console.log(`PHASE 1C.1 STEP 3.1 FOUNDATION TESTS COMPLETE: ${passed} passed, ${failed} failed`);
  console.log('====================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Unhandled test runner error:', err);
  process.exit(1);
});
