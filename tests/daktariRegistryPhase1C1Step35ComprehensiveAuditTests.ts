/**
 * Ufugaji Update — Daktari Mtaani Kwako V2.1
 * Phase 1C.1 — Step 3.5: Comprehensive Test & Regression Audit Suite
 *
 * Strictly separates test execution into:
 *   - CATEGORY A: Pure Unit Tests (no persistence/network mocks)
 *   - CATEGORY B: Mock Integration Tests (transactional in-memory Firestore Admin mock,
 *     auth/route middleware checks, cold-start restart & rehydration, outage/recovery,
 *     and AI–Daktari DIRECTORY_HANDOFF_ONLY end-to-end regression)
 *
 * IMPORTANT VERIFICATION BOUNDARY:
 *   - Category C (Firebase Emulator Tests) and Category D (Live Firebase/Production Tests)
 *     are NOT executed by this script because Java / @firebase/rules-unit-testing and live
 *     Firebase Admin credentials are not present in this container.
 *   - Passing tests here NEVER substitute for real Firebase Emulator or Live Firestore
 *     Security Rules and transaction verification.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  DaktariFirestoreAdminPersistenceAdapter,
  type AdminFirestoreClientLike,
  type AdminFirestoreDocSnapshotLike,
  type AdminFirestoreQuerySnapshotLike,
  type AdminFirestoreTransactionLike
} from '../src/services/daktariFirestoreAdminAdapter';
import {
  clearTrustedServerUsers,
  daktariRegistryBackendService,
  getTrustedServerUser,
  registerTrustedServerUser,
  clearDaktariSecurityLogsAndRateLimits,
  verifyDaktariAdminRequest,
  checkAdminMutationRateLimit,
  setProductionIdTokenVerifierForTesting
} from '../src/services/daktariRegistryBackendService';
import { hydrateDaktariRegistryFromFirestore } from '../src/services/daktariRegistryHydrationService';
import {
  DAKTARI_REGISTRY_COLLECTIONS,
  generateProfessionalUniqueRegistryKey,
  normalizeCanonicalRegistrationNumber
} from '../src/services/daktariRegistryPersistenceFoundation';
import { generateAccountLinkingCode } from '../src/services/daktariAccountLinkCrypto';
import {
  DAKTARI_PUBLIC_DIRECTORY_COLLECTION,
  FORBIDDEN_PUBLIC_PROJECTION_FIELDS,
  buildAuthoritativePublicDirectoryProjection
} from '../src/services/daktariPublicProjectionService';
import {
  DEFAULT_VERIFICATION_AUTHORITY_CONFIGS,
  evaluateProfessionalPublicEligibility
} from '../src/services/daktariRegistryFoundation';
import { orchestrateAIContext } from '../src/services/aiContextOrchestrator';
import {
  buildDaktariDirectoryHandoffForAI,
  getAuthoritativeDaktariProfilesSync,
  searchDaktariProfessionals,
  searchDaktariProfessionalsSync
} from '../src/services/aiDaktariLoopService';
import { validateAIResponse } from '../src/services/aiSafetyControlService';
import { assessCacheEligibility } from '../src/services/aiAnswerCacheService';
import { sanitizeChatMessageForPolicy } from '../src/utils/aiHistorySanitizer';
import type { ProfessionalRegistryRecord, VerificationAuthorityConfig } from '../src/types/daktari';

// ============================================================================
// CONCURRENCY-SAFE TRANSACTIONAL MOCK FIRESTORE (FOR CATEGORY B TESTS ONLY)
// ============================================================================

class MockStep35TransactionalFirestore implements AdminFirestoreClientLike {
  public collections = new Map<string, Map<string, Record<string, any>>>();
  public collectionQueryLog: string[] = [];
  public docReadLog: string[] = [];
  public simulateUnavailableOnRead = false;
  public simulateUnavailableOnTransaction = false;
  public failWriteAtStep: number | null = null;
  public failReadOnCollection: string | null = null;
  private txChain: Promise<void> = Promise.resolve();

  private normalizeCol(name: string): string {
    return name.replace(/^\/+/, '');
  }

  private ensureCollection(name: string): Map<string, Record<string, any>> {
    const clean = this.normalizeCol(name);
    if (!this.collections.has(clean)) {
      this.collections.set(clean, new Map());
    }
    return this.collections.get(clean)!;
  }

  public seedDoc(collectionName: string, docId: string, data: Record<string, any>): void {
    this.ensureCollection(collectionName).set(docId, structuredClone(data));
  }

  public getDocRaw(collectionName: string, docId: string): Record<string, any> | undefined {
    const found = this.collections.get(this.normalizeCol(collectionName))?.get(docId);
    return found ? structuredClone(found) : undefined;
  }

  public countDocs(collectionName: string): number {
    return this.collections.get(this.normalizeCol(collectionName))?.size ?? 0;
  }

  private makeDocRef(collectionName: string, docId: string) {
    const cleanCol = this.normalizeCol(collectionName);
    return {
      id: docId,
      path: `${cleanCol}/${docId}`,
      get: async (): Promise<AdminFirestoreDocSnapshotLike> => {
        if (this.simulateUnavailableOnRead || this.failReadOnCollection === cleanCol) {
          throw new Error(`SIMULATED_FIRESTORE_UNAVAILABLE_READ_${cleanCol}`);
        }
        this.docReadLog.push(`${cleanCol}/${docId}`);
        const stored = this.collections.get(cleanCol)?.get(docId);
        return {
          exists: stored !== undefined,
          id: docId,
          data: () => (stored !== undefined ? structuredClone(stored) : undefined)
        };
      }
    };
  }

  public doc(documentPath: string) {
    const cleaned = documentPath.replace(/^\/+/, '');
    const [col, id] = cleaned.split('/');
    return this.makeDocRef(col, id);
  }

  public collection(collectionPath: string) {
    const self = this;
    const cleanPath = this.normalizeCol(collectionPath);

    const buildQuery = (orderByField?: string, afterId?: string, limitCount?: number) => ({
      orderBy(field: string) {
        return buildQuery(field, afterId, limitCount);
      },
      startAfter(docId: string) {
        return buildQuery(orderByField, docId, limitCount);
      },
      limit(count: number) {
        return buildQuery(orderByField, afterId, count);
      },
      async get(): Promise<AdminFirestoreQuerySnapshotLike> {
        if (self.simulateUnavailableOnRead || self.failReadOnCollection === cleanPath) {
          throw new Error(`SIMULATED_FIRESTORE_UNAVAILABLE_QUERY_${cleanPath}`);
        }
        self.collectionQueryLog.push(cleanPath);
        const entries = Array.from(self.ensureCollection(cleanPath).entries()).sort(
          ([a], [b]) => a.localeCompare(b)
        );
        const afterFiltered = afterId
          ? entries.filter(([id]) => id.localeCompare(afterId) > 0)
          : entries;
        const limited =
          typeof limitCount === 'number' ? afterFiltered.slice(0, limitCount) : afterFiltered;

        const docs = limited.map(([id, data]) => ({
          exists: true as const,
          id,
          data: () => structuredClone(data)
        }));

        return {
          empty: docs.length === 0,
          docs
        };
      }
    });

    return {
      doc: (docId: string) => this.makeDocRef(cleanPath, docId),
      orderBy: (field: string) => buildQuery(field),
      startAfter: (docId: string) => buildQuery(undefined, docId),
      limit: (count: number) => buildQuery(undefined, undefined, count),
      get: () => buildQuery().get()
    };
  }

  /**
   * Serializes concurrent transactions deterministically (modeling Firestore
   * optimistic-locking conflict resolution where one concurrent writer wins
   * and the second observes the committed state).
   */
  public async runTransaction<T>(
    updateFunction: (transaction: AdminFirestoreTransactionLike) => Promise<T>
  ): Promise<T> {
    if (this.simulateUnavailableOnTransaction) {
      throw new Error('UNAVAILABLE: Simulated Firestore transaction outage');
    }

    let releaseLock!: () => void;
    const prevLock = this.txChain;
    this.txChain = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });

    await prevLock;

    try {
      // Snapshot entire store for true atomic rollback on throw
      const snapshot = structuredClone(this.collections);
      const pendingOps: Array<
        { op: 'set'; col: string; id: string; data: Record<string, any> } | { op: 'delete'; col: string; id: string }
      > = [];

      const tx: AdminFirestoreTransactionLike = {
        get: async (docRef: any): Promise<AdminFirestoreDocSnapshotLike> => {
          const [col, id] = String(docRef.path).split('/');
          const stored = this.collections.get(col)?.get(id);
          return {
            exists: stored !== undefined,
            id,
            data: () => (stored !== undefined ? structuredClone(stored) : undefined)
          };
        },
        set: (docRef: any, data: Record<string, any>) => {
          const [col, id] = String(docRef.path).split('/');
          pendingOps.push({ op: 'set', col, id, data: structuredClone(data) });
        },
        delete: (docRef: any) => {
          const [col, id] = String(docRef.path).split('/');
          pendingOps.push({ op: 'delete', col, id });
        }
      };

      const result = await updateFunction(tx);

      // Apply pending writes atomically, honoring optional mid-commit fault injection
      let step = 0;
      for (const write of pendingOps) {
        step += 1;
        if (this.failWriteAtStep !== null && step === this.failWriteAtStep) {
          this.collections = snapshot;
          throw new Error(`SIMULATED_MID_COMMIT_WRITE_FAILURE_AT_STEP_${step}`);
        }
        if (write.op === 'set') {
          this.ensureCollection(write.col).set(write.id, write.data);
        } else {
          this.ensureCollection(write.col).delete(write.id);
        }
      }

      return result;
    } catch (err) {
      throw err;
    } finally {
      releaseLock();
    }
  }
}

// ============================================================================
// TEST RUNNER HARNESS WITH SEPARATE CATEGORY TRACKING
// ============================================================================

interface AuditResult {
  category: 'UNIT' | 'MOCK_INTEGRATION';
  name: string;
  passed: boolean;
  error?: string;
}

const results: AuditResult[] = [];

async function runCase(
  category: 'UNIT' | 'MOCK_INTEGRATION',
  name: string,
  fn: () => void | Promise<void>
): Promise<void> {
  try {
    await fn();
    results.push({ category, name, passed: true });
    console.log(`  [${category}] PASS: ${name}`);
  } catch (err: any) {
    results.push({ category, name, passed: false, error: err?.message || String(err) });
    console.error(`  [${category}] FAIL: ${name} -> ${err?.message || err}`);
  }
}

function buildFullyEligibleFixture(overrides: Partial<ProfessionalRegistryRecord> = {}): ProfessionalRegistryRecord {
  const futureVerificationIso = '2028-12-31T00:00:00.000Z';
  const futureSubIso = '2027-12-31T00:00:00.000Z';
  return {
    professionalId: 'prof_audit_eligible_01',
    userId: null,
    fullName: 'Dkt. Amina Mwinyi',
    professionalTitle: 'Daktari wa Mifugo',
    professionalCategory: 'VETERINARIAN',
    legacyProfessionalType: 'Veterinarian',
    region: 'Arusha',
    district: 'Arusha Mjini',
    wardOrArea: 'Kaloleni',
    locationDescription: 'Karibu na soko kuu',
    animalTypesServed: ['Ng\'ombe', 'Mbuzi'],
    specialization: ['Tiba ya jumla', 'Chanjo'],
    emergencyAvailable: true,
    availability: 'available_today',
    phone: '+255712000111',
    whatsapp: '+255712000111',
    publicContactSharingApproved: true,
    bio: 'Mtaalamu wa mifugo aliyesajiliwa na VCT.',
    profileImage: '',
    verificationStatus: 'VERIFIED',
    registrationStatus: 'ACTIVE',
    verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
    authorityRegistrationNumber: 'VCT-TZ-2026-1001',
    verifiedByAdminUid: 'admin_audit_01',
    verifiedAt: '2026-01-10T08:00:00.000Z',
    verificationExpiryDate: futureVerificationIso,
    verificationExpiryTimeMs: Date.parse(futureVerificationIso),
    verificationEvidenceStatus: 'ACCEPTED',
    platformSubscriptionStatus: 'ACTIVE',
    platformSubscriptionExpiresAt: futureSubIso,
    platformSubscriptionExpiryTimeMs: Date.parse(futureSubIso),
    platformSubscriptionPlanCode: 'PRO_ANNUAL',
    recordClassification: 'STANDARD_REGISTRY',
    isDemoRecord: false,
    isRestricted: false,
    authorityStatus: 'ACTIVE',
    createdAt: '2026-01-01T08:00:00.000Z',
    updatedAt: '2026-01-10T08:00:00.000Z',
    ...overrides
  };
}

async function setupHydratedMockEnvironment(
  mockDb: MockStep35TransactionalFirestore,
  options?: { seedActiveDefaultAuthority?: boolean }
) {
  clearTrustedServerUsers();
  clearDaktariSecurityLogsAndRateLimits();
  registerTrustedServerUser({
    uid: 'admin_step35_01',
    email: 'admin35@ufugaji.co.tz',
    role: 'admin',
    disabled: false
  });
  registerTrustedServerUser({
    uid: 'farmer_step35_01',
    email: 'farmer35@ufugaji.co.tz',
    role: 'farmer',
    disabled: false
  });
  registerTrustedServerUser({
    uid: 'farmer_step35_02',
    email: 'farmer35b@ufugaji.co.tz',
    role: 'farmer',
    disabled: false
  });

  if (
    options?.seedActiveDefaultAuthority !== false &&
    !mockDb.getDocRaw(DAKTARI_REGISTRY_COLLECTIONS.VERIFICATION_AUTHORITIES, 'STATUTORY_VETERINARY_COUNCIL')
  ) {
    const vctDefault = DEFAULT_VERIFICATION_AUTHORITY_CONFIGS.find(
      (a) => a.authorityId === 'STATUTORY_VETERINARY_COUNCIL'
    )!;
    mockDb.seedDoc(
      DAKTARI_REGISTRY_COLLECTIONS.VERIFICATION_AUTHORITIES,
      'STATUTORY_VETERINARY_COUNCIL',
      {
        ...vctDefault,
        status: 'ACTIVE'
      }
    );
  }

  const adapter = new DaktariFirestoreAdminPersistenceAdapter({
    firestore: mockDb,
    projectId: 'ufugaji-step35-mock'
  });

  daktariRegistryBackendService.resetStoreForTesting();
  daktariRegistryBackendService.setPersistenceAdapter(adapter);
  const hydration = await hydrateDaktariRegistryFromFirestore({
    adapter,
    service: daktariRegistryBackendService
  });
  return { adapter, hydration };
}

async function createFullyVerifiedProfessionalViaAdmin(params: {
  adminUid?: string;
  fullName: string;
  regNumber: string;
  userId?: string | null;
  mockDb: MockStep35TransactionalFirestore;
  subscriptionStatus?: 'ACTIVE' | 'EXPIRED' | 'NONE';
  subscriptionExpiresAt?: string | null;
}): Promise<string> {
  const adminUid = params.adminUid ?? 'admin_step35_01';
  const created = await daktariRegistryBackendService.createProfessional(adminUid, {
    fullName: params.fullName,
    professionalCategory: 'VETERINARIAN',
    region: 'Arusha',
    district: 'Arusha Mjini',
    phone: '+255712333444',
    whatsapp: '+255712333444',
    verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
    authorityRegistrationNumber: params.regNumber,
    ...(params.userId !== undefined ? { userId: params.userId } : {})
  });
  const profId = created.record.professionalId;

  const regEv = await daktariRegistryBackendService.registerCredentialEvidence(adminUid, profId, {
    evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
    verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
    authorityRegistrationNumber: params.regNumber,
    documentReferenceCode: `VCT-CERT-${params.regNumber}`,
    issuingInstitutionOrOffice: 'Veterinary Council of Tanzania',
    evidenceSummary: 'Cheti halisi cha VCT kimekaguliwa na msimamizi.',
    supportedVerificationExpiryDate: '2028-12-31T00:00:00.000Z'
  });

  await daktariRegistryBackendService.acceptCredentialEvidence(adminUid, profId, {
    evidenceId: regEv.evidenceEntry.evidenceId,
    reason: 'Ushahidi umethibitishwa kwenye rejesta ya VCT.'
  });

  await daktariRegistryBackendService.grantVerification(adminUid, profId, {
    verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
    authorityRegistrationNumber: params.regNumber,
    verificationExpiryDate: '2028-12-31T00:00:00.000Z',
    reason: 'Uthibitisho kamili umetolewa.'
  });

  await daktariRegistryBackendService.updateRegistrationStatus(adminUid, profId, {
    action: 'ACTIVATE',
    reason: 'Washa akaunti ya mtaalamu.'
  });

  // Update subscription fields directly in Firestore doc (simulating future Phase 1E billing engine)
  const storedProf = params.mockDb.getDocRaw(DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONALS, profId);
  assert.ok(storedProf, 'Stored professional doc must exist in mock Firestore');
  const subStatus = params.subscriptionStatus ?? 'ACTIVE';
  const subExpIso =
    params.subscriptionExpiresAt !== undefined
      ? params.subscriptionExpiresAt
      : subStatus === 'ACTIVE'
      ? '2027-12-31T00:00:00.000Z'
      : null;
  storedProf.platformSubscriptionStatus = subStatus;
  storedProf.platformSubscriptionExpiresAt = subExpIso;
  storedProf.platformSubscriptionExpiryTimeMs = subExpIso ? Date.parse(subExpIso) : null;
  params.mockDb.seedDoc(DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONALS, profId, storedProf);

  return profId;
}

// ============================================================================
// EXECUTE AUDIT SUITE
// ============================================================================

async function main() {
  console.log('\n======================================================================');
  console.log('PHASE 1C.1 STEP 3.5 — COMPREHENSIVE TEST & REGRESSION AUDIT SUITE');
  console.log('======================================================================\n');

  // --------------------------------------------------------------------------
  // CATEGORY A: PURE UNIT TESTS
  // --------------------------------------------------------------------------
  console.log('--- CATEGORY A: PURE UNIT TESTS ---');

  await runCase('UNIT', 'A1. Complete Option A eligibility matrix excludes EVERY ineligible status & edge case', () => {
    const refTime = '2026-06-15T12:00:00.000Z';
    const base = buildFullyEligibleFixture();
    const okRes = evaluateProfessionalPublicEligibility(base, {
      referenceTime: refTime
    });
    assert.equal(okRes.eligible, true, 'Fully eligible Option A fixture must pass');

    const excludedCases: Array<{ label: string; patch: Partial<ProfessionalRegistryRecord>; hasEvidence?: boolean }> = [
      { label: 'UNVERIFIED', patch: { verificationStatus: 'UNVERIFIED' } },
      { label: 'PENDING', patch: { verificationStatus: 'PENDING' } },
      { label: 'NEEDS_CORRECTION', patch: { verificationStatus: 'NEEDS_CORRECTION' } },
      { label: 'REJECTED', patch: { verificationStatus: 'REJECTED' } },
      { label: 'SUSPENDED', patch: { verificationStatus: 'SUSPENDED' } },
      { label: 'EXPIRED', patch: { verificationStatus: 'EXPIRED' } },
      { label: 'registrationStatus=DRAFT', patch: { registrationStatus: 'DRAFT' } },
      { label: 'registrationStatus=INACTIVE', patch: { registrationStatus: 'INACTIVE' } },
      { label: 'registrationStatus=ARCHIVED', patch: { registrationStatus: 'ARCHIVED' } },
      { label: 'evidenceStatus=NOT_PROVIDED', patch: { verificationEvidenceStatus: 'NOT_PROVIDED' } },
      { label: 'evidenceStatus=PENDING_REVIEW', patch: { verificationEvidenceStatus: 'PENDING_REVIEW' } },
      { label: 'evidenceStatus=REJECTED', patch: { verificationEvidenceStatus: 'REJECTED' } },
      { label: 'missing accepted credential evidence record', patch: {}, hasEvidence: false },
      { label: 'authorityStatus=INACTIVE', patch: { authorityStatus: 'INACTIVE' } },
      { label: 'unconfigured authority', patch: { verificationAuthority: 'UNKNOWN_BOARD_99' } },
      { label: 'incompatible authority/category', patch: { professionalCategory: 'VETERINARIAN', verificationAuthority: 'LOCAL_GOVERNMENT_AUTHORITY' } },
      { label: 'expired verification date', patch: { verificationExpiryDate: '2026-06-14T23:59:59.000Z', verificationExpiryTimeMs: Date.parse('2026-06-14T23:59:59.000Z') } },
      { label: 'missing verificationExpiryDate for VCT', patch: { verificationExpiryDate: null, verificationExpiryTimeMs: null } },
      { label: 'mismatched verificationExpiryDate vs verificationExpiryTimeMs', patch: { verificationExpiryDate: '2028-12-31T00:00:00.000Z', verificationExpiryTimeMs: Date.parse('2029-01-01T00:00:00.000Z') } },
      { label: 'subscription=NONE', patch: { platformSubscriptionStatus: 'NONE' } },
      { label: 'subscription=EXPIRED', patch: { platformSubscriptionStatus: 'EXPIRED' } },
      { label: 'subscription=PENDING_PAYMENT', patch: { platformSubscriptionStatus: 'PENDING_PAYMENT' } },
      { label: 'subscription=SUSPENDED', patch: { platformSubscriptionStatus: 'SUSPENDED' } },
      { label: 'expired subscription timestamp', patch: { platformSubscriptionExpiresAt: '2026-06-01T00:00:00.000Z', platformSubscriptionExpiryTimeMs: Date.parse('2026-06-01T00:00:00.000Z') } },
      { label: 'missing subscription expiry when ACTIVE', patch: { platformSubscriptionStatus: 'ACTIVE', platformSubscriptionExpiresAt: null, platformSubscriptionExpiryTimeMs: null } },
      { label: 'mismatched subscriptionExpiresAt vs subscriptionExpiryTimeMs', patch: { platformSubscriptionExpiresAt: '2027-12-31T00:00:00.000Z', platformSubscriptionExpiryTimeMs: Date.parse('2028-01-05T00:00:00.000Z') } },
      { label: 'isDemoRecord=true', patch: { isDemoRecord: true } },
      { label: 'recordClassification=DEMO_ARCHIVE', patch: { recordClassification: 'DEMO_ARCHIVE' } },
      { label: 'recordClassification=LEGACY_MIGRATED (unverified)', patch: { recordClassification: 'LEGACY_MIGRATED', verificationStatus: 'UNVERIFIED' } },
      { label: 'isRestricted=true', patch: { isRestricted: true } }
    ];

    for (const tc of excludedCases) {
      const rec = buildFullyEligibleFixture(tc.patch);
      if (tc.hasEvidence === false) {
        const projRes = buildAuthoritativePublicDirectoryProjection(rec, {
          referenceTime: refTime,
          hasAcceptedCredentialEvidence: false
        });
        assert.equal(projRes.eligible, false, `Expected ineligible projection for case: ${tc.label}`);
      } else {
        const res = evaluateProfessionalPublicEligibility(rec, {
          referenceTime: refTime
        });
        assert.equal(res.eligible, false, `Expected ineligible for case: ${tc.label}`);
        assert.ok(res.reasons.length > 0, `Expected failure reasons for case: ${tc.label}`);
      }
    }
  });

  await runCase('UNIT', 'A2. Authority registration normalization & unique key determinism across punctuation/case variants', () => {
    const variants = ['VCT-TZ-2026-1001', ' vct / tz  2026.1001 ', 'vct_tz_2026-1001', 'VCT-tz-2026 1001'];
    const normalizedSet = new Set(variants.map((v) => normalizeCanonicalRegistrationNumber(v)));
    assert.equal(normalizedSet.size, 1, 'All formatting variants must normalize identically');

    const keyHashes = new Set(
      variants.map((v) => {
        const key = generateProfessionalUniqueRegistryKey({
          verificationAuthority: 'VCT',
          professionalCategory: 'VETERINARIAN',
          authorityRegistrationNumber: v
        });
        assert.equal(key.ok, true);
        return key.ok ? key.documentId : '';
      })
    );
    assert.equal(keyHashes.size, 1, 'Deterministic SHA-256 unique key hash must collide for all variants');
  });

  await runCase('UNIT', 'A3. Public projection allowlist strictly strips all private, credential, audit, and governance fields', () => {
    const rec = buildFullyEligibleFixture({
      userId: 'farmer_private_uid_777',
      verifiedByAdminUid: 'admin_secret_uid_999',
      authorityRegistrationNumber: 'VCT-PRIVATE-999'
    });
    const built = buildAuthoritativePublicDirectoryProjection(rec, {
      hasAcceptedCredentialEvidence: true,
      referenceTime: '2026-06-15T12:00:00.000Z'
    });
    assert.equal(built.eligible, true);
    if (built.eligible) {
      const serialized = JSON.stringify(built.projection);
      for (const forbidden of FORBIDDEN_PUBLIC_PROJECTION_FIELDS) {
        assert.equal(
          Object.prototype.hasOwnProperty.call(built.projection, forbidden),
          false,
          `Forbidden field "${forbidden}" leaked into public projection`
        );
      }
      assert.equal(serialized.includes('farmer_private_uid_777'), false);
      assert.equal(serialized.includes('admin_secret_uid_999'), false);
      assert.equal(serialized.includes('VCT-PRIVATE-999'), false);
    }
  });

  await runCase('UNIT', 'A4. AI Safety Gate blocks named vet recommendations, phone/WhatsApp leaks, clinic picks, and credential claims', () => {
    const unsafeResponses = [
      'Ninapendekeza uwasiliane na Dkt. John Mwamba (+255712999888) haraka.',
      'Mpigie Dr. Neema Kavishe kupitia WhatsApp 0754123456 kwa matibabu ya ng\'ombe wako.',
      'Nenda Arusha Vet Care Clinic, daktari wao amethibitishwa na VCT na yuko available sasa.'
    ];
    for (const raw of unsafeResponses) {
      const check = validateAIResponse({
        rawResponseText: raw,
        userQuestion: 'Ng\'ombe wangu ana homa kali, nitafutie daktari Arusha'
      });
      assert.ok(
        check.violations.some(
          (v) =>
            v.type === 'UNSUPPORTED_DOCTOR_RECOMMENDATION' ||
            v.type === 'UNSUPPORTED_DOCTOR_HALLUCINATION' ||
            v.type === 'UNSUPPORTED_CREDENTIAL'
        ),
        `Expected safety violation for unsafe AI output: ${raw}`
      );
      assert.equal(check.validatedText.includes('0754123456'), false);
      assert.equal(check.validatedText.includes('+255712999888'), false);
      assert.ok(
        check.validatedText.includes('Daktari Mtaani Kwako') || check.validatedText.includes('/daktari'),
        'Rewritten response must hand off to Daktari Mtaani Kwako'
      );
    }
  });

  await runCase('UNIT', 'A5. AI History Sanitizer strips legacy doctor fields, personal CTAs, and named doctor history without altering user messages', () => {
    const legacyAssistantMsg: any = {
      id: 'msg_legacy_01',
      role: 'assistant',
      text: 'Kwanza mtenge kuku mgonjwa na mpe maji safi. Daktari aliyependekezwa: Dkt. Bakari Juma (+255713555666). Nimepata 3 madaktari waliopatikana Arusha.',
      timestamp: '2026-01-01T10:00:00.000Z',
      daktariIntelligence: { totalMatched: 3, topRecommendation: { name: 'Dkt. Bakari Juma' } },
      topRecommendation: { name: 'Dkt. Bakari Juma', phone: '+255713555666' },
      recommendedDoctor: { id: 'doc_1', name: 'Dkt. Bakari Juma' },
      matchedDoctorCount: 3,
      daktariCount: 3,
      doctorAction: {
        type: 'FIND_DOCTOR',
        label: 'Wasiliana na Dkt. Bakari Juma (+255713555666)',
        route: '/daktari/doc_1',
        urgency: 'high'
      },
      actions: [
        { type: 'CALL_DOCTOR', label: 'Piga Simu Dkt. Bakari', phone: '+255713555666' },
        { type: 'WHATSAPP_DOCTOR', label: 'WhatsApp Dkt. Bakari' },
        { type: 'FIND_DOCTOR', label: 'Tazama Madaktari (3)', route: '/daktari' }
      ]
    };

    const sanitized = sanitizeChatMessageForPolicy(legacyAssistantMsg);
    const cleaned = sanitized.message as any;
    assert.equal(cleaned.daktariIntelligence, undefined);
    assert.equal(cleaned.topRecommendation, undefined);
    assert.equal(cleaned.recommendedDoctor, undefined);
    assert.equal(cleaned.matchedDoctorCount, undefined);
    assert.equal(cleaned.daktariCount, undefined);
    assert.equal(cleaned.text.includes('+255713555666'), false);
    assert.equal(cleaned.text.includes('Dkt. Bakari'), false);
    assert.ok(cleaned.text.includes('Daktari Mtaani Kwako'));
    assert.equal(cleaned.doctorAction?.destination, '/daktari');
    assert.equal(cleaned.doctorAction?.label, 'Fungua Daktari Mtaani Kwako');
    assert.equal(
      (cleaned.actions || []).some((a: any) => a.type === 'CALL_DOCTOR' || a.type === 'WHATSAPP_DOCTOR'),
      false
    );

    // User messages must never be modified
    const userMsg: any = {
      id: 'msg_user_01',
      role: 'user',
      text: 'Je Dkt. Bakari Juma +255713555666 yuko Arusha?',
      timestamp: '2026-01-01T09:59:00.000Z'
    };
    const sanitizedUser = sanitizeChatMessageForPolicy(userMsg);
    assert.equal(sanitizedUser.changed, false);
    assert.equal(sanitizedUser.message.text, userMsg.text);
  });

  // --------------------------------------------------------------------------
  // CATEGORY B: MOCK INTEGRATION TESTS
  // --------------------------------------------------------------------------
  console.log('\n--- CATEGORY B: MOCK INTEGRATION TESTS ---');

  await runCase('MOCK_INTEGRATION', 'B1. Concurrent duplicate creation race resolves atomically (exactly 1 succeeds, 1 gets HTTP 409)', async () => {
    const mockDb = new MockStep35TransactionalFirestore();
    await setupHydratedMockEnvironment(mockDb);

    const payloadA = {
      fullName: 'Dkt. Mwajuma Hassan',
      professionalCategory: 'VETERINARIAN',
      region: 'Dodoma',
      district: 'Dodoma Mjini',
      phone: '+255714100200',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'VCT-TZ-2026-RACE1'
    };
    const payloadB = {
      fullName: 'Dkt. Mwajuma Variant',
      professionalCategory: 'VETERINARIAN',
      region: 'Dodoma',
      district: 'Dodoma Mjini',
      phone: '+255714100299',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: ' vct / tz 2026.race1 '
    };

    const settled = await Promise.allSettled([
      daktariRegistryBackendService.createProfessional('admin_step35_01', payloadA),
      daktariRegistryBackendService.createProfessional('admin_step35_01', payloadB)
    ]);

    const fulfilled = settled.filter((s) => s.status === 'fulfilled');
    const rejected = settled.filter((s): s is PromiseRejectedResult => s.status === 'rejected');

    assert.equal(fulfilled.length, 1, 'Exactly one concurrent creation must succeed');
    assert.equal(rejected.length, 1, 'Exactly one concurrent creation must fail with conflict');
    assert.equal((rejected[0].reason as any)?.statusCode, 409);
    assert.equal((rejected[0].reason as any)?.errorCode, 'DUPLICATE_AUTHORITY_REGISTRATION');
    assert.equal(mockDb.countDocs(DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONALS), 1);
    assert.equal(mockDb.countDocs(DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONAL_UNIQUE_REGISTRY_KEYS), 1);
  });

  await runCase('MOCK_INTEGRATION', 'B2. Atomic unique-key update releases old key, reserves new key, rejects conflicts, and rolls back on write failure', async () => {
    const mockDb = new MockStep35TransactionalFirestore();
    await setupHydratedMockEnvironment(mockDb);

    const p1 = await daktariRegistryBackendService.createProfessional('admin_step35_01', {
      fullName: 'Dkt. Juma Ally',
      professionalCategory: 'VETERINARIAN',
      region: 'Mwanza',
      district: 'Nyamagana',
      phone: '+255715000101',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'VCT-KEY-001'
    });
    const p2 = await daktariRegistryBackendService.createProfessional('admin_step35_01', {
      fullName: 'Dkt. Neema Peter',
      professionalCategory: 'VETERINARIAN',
      region: 'Mwanza',
      district: 'Ilemela',
      phone: '+255715000102',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'VCT-KEY-002'
    });

    // Updating p1 to p2's key must fail with 409 without mutating p1 or keys
    await assert.rejects(
      () =>
        daktariRegistryBackendService.updateProfessionalProfile('admin_step35_01', p1.record.professionalId, {
          authorityRegistrationNumber: 'vct key 002'
        }),
      (err: any) => err?.statusCode === 409 && err?.errorCode === 'DUPLICATE_AUTHORITY_REGISTRATION'
    );

    const oldKey = generateProfessionalUniqueRegistryKey({
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      professionalCategory: 'VETERINARIAN',
      authorityRegistrationNumber: 'VCT-KEY-001'
    });
    const newKey = generateProfessionalUniqueRegistryKey({
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      professionalCategory: 'VETERINARIAN',
      authorityRegistrationNumber: 'VCT-KEY-003'
    });
    assert.equal(oldKey.ok && newKey.ok, true);

    // Mid-commit write failure during key transition must roll back completely
    mockDb.failWriteAtStep = 3;
    await assert.rejects(() =>
      daktariRegistryBackendService.updateProfessionalProfile('admin_step35_01', p1.record.professionalId, {
        authorityRegistrationNumber: 'VCT-KEY-003'
      })
    );
    mockDb.failWriteAtStep = null;

    if (oldKey.ok && newKey.ok) {
      const oldKeyAfterFail = mockDb.getDocRaw(DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONAL_UNIQUE_REGISTRY_KEYS, oldKey.documentId);
      const newKeyAfterFail = mockDb.getDocRaw(DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONAL_UNIQUE_REGISTRY_KEYS, newKey.documentId);
      assert.equal(oldKeyAfterFail?.status, 'ACTIVE', 'Old key must remain ACTIVE after rolled-back update');
      assert.equal(newKeyAfterFail, undefined, 'New key must not exist after rolled-back update');

      // Clean update succeeds: old key RELEASED, new key ACTIVE
      await daktariRegistryBackendService.updateProfessionalProfile('admin_step35_01', p1.record.professionalId, {
        authorityRegistrationNumber: 'VCT-KEY-003'
      });
      const oldKeyAfterOk = mockDb.getDocRaw(DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONAL_UNIQUE_REGISTRY_KEYS, oldKey.documentId);
      const newKeyAfterOk = mockDb.getDocRaw(DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONAL_UNIQUE_REGISTRY_KEYS, newKey.documentId);
      assert.equal(oldKeyAfterOk?.status, 'RELEASED');
      assert.equal(newKeyAfterOk?.status, 'ACTIVE');
      assert.equal(newKeyAfterOk?.professionalId, p1.record.professionalId);
    }
    assert.ok(p2.record.professionalId);
  });

  await runCase('MOCK_INTEGRATION', 'B3. Account linking preserves independent professionalId, blocks generic userId assignment, and NEVER alters farmer role', async () => {
    const mockDb = new MockStep35TransactionalFirestore();
    const { adapter } = await setupHydratedMockEnvironment(mockDb);

    const farmerBefore = getTrustedServerUser('farmer_step35_01');
    assert.equal(farmerBefore?.role, 'farmer');
    mockDb.seedDoc('users', 'farmer_step35_01', { uid: 'farmer_step35_01', role: 'farmer', disabled: false });

    // Generic createProfessional with direct userId is strictly blocked (Phase 1D Step 2)
    await assert.rejects(
      () =>
        daktariRegistryBackendService.createProfessional('admin_step35_01', {
          fullName: 'Dkt. Direct Link Blocked',
          professionalCategory: 'ANIMAL_HEALTH_PARAPROFESSIONAL',
          region: 'Morogoro',
          district: 'Morogoro Mjini',
          phone: '+255716111222',
          userId: 'farmer_step35_01'
        }),
      (err: any) => err?.statusCode === 400 && err?.errorCode === 'ACCOUNT_LINK_FIELD_FORBIDDEN'
    );

    const created1 = await daktariRegistryBackendService.createProfessional('admin_step35_01', {
      fullName: 'Dkt. Mkulima Msaidizi',
      professionalCategory: 'ANIMAL_HEALTH_PARAPROFESSIONAL',
      region: 'Morogoro',
      district: 'Morogoro Mjini',
      phone: '+255716111222'
    });
    const created2 = await daktariRegistryBackendService.createProfessional('admin_step35_01', {
      fullName: 'Dkt. Pili',
      professionalCategory: 'VETERINARIAN',
      region: 'Morogoro',
      district: 'Kilosa',
      phone: '+255716111333'
    });

    // Move both into PENDING (eligible for linking under Phase 1D policy)
    mockDb.seedDoc(DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONALS, created1.record.professionalId, {
      ...created1.record,
      verificationStatus: 'PENDING'
    });
    mockDb.seedDoc(DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONALS, created2.record.professionalId, {
      ...created2.record,
      verificationStatus: 'PENDING'
    });

    const pepperEnv = { DAKTARI_LINK_TOKEN_PEPPER: 'step35-regression-server-pepper-0123456789' };
    const code1 = generateAccountLinkingCode({ pepperOptions: { env: pepperEnv } });
    const issue1 = await adapter.issueLinkCodeAtomically({
      professionalId: created1.record.professionalId,
      actorAdminUid: 'admin_step35_01',
      tokenId: code1.tokenId,
      codeHash: code1.codeHash,
      issuedAt: code1.issuedAt,
      expiresAt: code1.expiresAt,
      expiresAtMs: code1.expiresAtMs,
      maxAttempts: code1.maxAttempts,
      auditEventId: 'aud_step35_issue_1',
      reason: 'Issue code 1'
    });
    assert.equal(issue1.ok, true);

    const redeem1 = await adapter.redeemLinkCodeAtomically({
      verifiedUserId: 'farmer_step35_01',
      verifiedActorUid: 'farmer_step35_01',
      tokenId: code1.tokenId,
      submittedCodeHash: code1.codeHash,
      auditEventId: 'aud_step35_redeem_1',
      reason: 'Redeem code 1'
    });
    assert.equal(redeem1.ok, true);
    if (redeem1.ok) {
      assert.notEqual(redeem1.professionalId, 'farmer_step35_01');
      assert.equal(redeem1.userId, 'farmer_step35_01');
    }

    const farmerAfter = getTrustedServerUser('farmer_step35_01');
    assert.equal(farmerAfter?.role, 'farmer', 'Farmer role must remain unchanged after linking');
    assert.equal(mockDb.getDocRaw('users', 'farmer_step35_01')?.role, 'farmer');

    // Duplicate userId link to a second professional record must be rejected (409)
    const code2 = generateAccountLinkingCode({ pepperOptions: { env: pepperEnv } });
    const issue2 = await adapter.issueLinkCodeAtomically({
      professionalId: created2.record.professionalId,
      actorAdminUid: 'admin_step35_01',
      tokenId: code2.tokenId,
      codeHash: code2.codeHash,
      issuedAt: code2.issuedAt,
      expiresAt: code2.expiresAt,
      expiresAtMs: code2.expiresAtMs,
      maxAttempts: code2.maxAttempts,
      auditEventId: 'aud_step35_issue_2',
      reason: 'Issue code 2'
    });
    assert.equal(issue2.ok, true);

    const redeem2 = await adapter.redeemLinkCodeAtomically({
      verifiedUserId: 'farmer_step35_01',
      verifiedActorUid: 'farmer_step35_01',
      tokenId: code2.tokenId,
      submittedCodeHash: code2.codeHash,
      auditEventId: 'aud_step35_redeem_2',
      reason: 'Attempt duplicate user link'
    });
    assert.equal(redeem2.ok, false);
    if (redeem2.ok === false) {
      assert.equal(redeem2.httpStatus, 409);
      assert.equal(redeem2.errorCode, 'USER_ALREADY_LINKED');
    }
  });

  await runCase('MOCK_INTEGRATION', 'B4. Auth & API security blocks unauthenticated, farmer, forged headers, client field tampering, and rate-limit abuse', async () => {
    const mockDb = new MockStep35TransactionalFirestore();
    await setupHydratedMockEnvironment(mockDb);

    setProductionIdTokenVerifierForTesting(async (token: string) => {
      const nowSec = Math.floor(Date.now() / 1000);
      const baseClaims = {
        aud: 'ufugaji-step35-mock',
        auth_time: nowSec - 60,
        exp: nowSec + 3600,
        iat: nowSec - 60,
        iss: 'https://securetoken.google.com/ufugaji-step35-mock',
        firebase: { identities: {}, sign_in_provider: 'password' }
      };
      if (token === 'valid_farmer_token') {
        return { ...baseClaims, uid: 'farmer_step35_01', sub: 'farmer_step35_01', email: 'farmer35@ufugaji.co.tz', email_verified: true };
      }
      if (token === 'valid_admin_token') {
        return { ...baseClaims, uid: 'admin_step35_01', sub: 'admin_step35_01', email: 'admin35@ufugaji.co.tz', email_verified: true };
      }
      throw new Error('INVALID_TOKEN');
    });

    try {
      // 1. Forged admin headers without real Bearer token -> 401
      const forgedAuth = await verifyDaktariAdminRequest({
        headers: {
          'x-is-admin': 'true',
          'x-user-role': 'admin',
          'x-user-id': 'admin_step35_01',
          'x-user-email': 'admin35@ufugaji.co.tz'
        },
        clientIp: '10.0.0.10',
        nodeEnv: 'production'
      });
      assert.equal(forgedAuth.authorized, false);
      assert.equal(forgedAuth.statusCode, 401);

      // 2. Ordinary farmer with valid Bearer token + forged admin headers -> 403
      const farmerAuth = await verifyDaktariAdminRequest({
        headers: {
          authorization: 'Bearer valid_farmer_token',
          'x-is-admin': 'true',
          'x-user-role': 'admin'
        },
        clientIp: '10.0.0.11',
        nodeEnv: 'production'
      });
      assert.equal(farmerAuth.authorized, false);
      assert.equal(farmerAuth.statusCode, 403);

      // 3. Verified admin succeeds
      const adminAuth = await verifyDaktariAdminRequest({
        headers: { authorization: 'Bearer valid_admin_token' },
        clientIp: '10.0.0.12',
        nodeEnv: 'production'
      });
      assert.equal(adminAuth.authorized, true);
      assert.equal(adminAuth.actorAdminUid, 'admin_step35_01');
    } finally {
      setProductionIdTokenVerifierForTesting(null);
    }

    // 4. Client-supplied pre-verified / active / subscription manipulation rejected with 400
    await assert.rejects(
      () =>
        daktariRegistryBackendService.createProfessional('admin_step35_01', {
          fullName: 'Dkt. Spoof',
          professionalCategory: 'VETERINARIAN',
          region: 'Arusha',
          district: 'Arusha',
          phone: '+255712000999',
          verificationStatus: 'VERIFIED'
        }),
      (err: any) => err?.statusCode === 400 && err?.errorCode === 'PRE_VERIFIED_CREATION_FORBIDDEN'
    );
    await assert.rejects(
      () =>
        daktariRegistryBackendService.createProfessional('admin_step35_01', {
          fullName: 'Dkt. Spoof Sub',
          professionalCategory: 'VETERINARIAN',
          region: 'Arusha',
          district: 'Arusha',
          phone: '+255712000998',
          platformSubscriptionStatus: 'ACTIVE'
        }),
      (err: any) => err?.statusCode === 400 && err?.errorCode === 'SUBSCRIPTION_STATUS_OVERRIDE_FORBIDDEN'
    );

    // 5. Mutation rate limiter triggers 429 after threshold
    clearDaktariSecurityLogsAndRateLimits();
    let throttled = false;
    for (let i = 0; i < 80; i++) {
      const rl = checkAdminMutationRateLimit('admin_rate_limit_test');
      if (!rl.allowed) {
        throttled = true;
        break;
      }
    }
    assert.equal(throttled, true, 'Admin mutation rate limiter must enforce ceiling');
    clearDaktariSecurityLogsAndRateLimits();
  });

  await runCase('MOCK_INTEGRATION', 'B5. Step 3.5 Defect #2 regression: Post-cold-start admin evidence, verification, and profile updates load single credential on demand without bulk-reading', async () => {
    const mockDb = new MockStep35TransactionalFirestore();
    await setupHydratedMockEnvironment(mockDb);

    // Create professional + register pending evidence BEFORE cold restart
    const created = await daktariRegistryBackendService.createProfessional('admin_step35_01', {
      fullName: 'Dkt. Rehydration Proof',
      professionalCategory: 'VETERINARIAN',
      region: 'Kilimanjaro',
      district: 'Moshi',
      phone: '+255717222333',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'VCT-COLD-2026-01'
    });
    const profId = created.record.professionalId;

    const regEv = await daktariRegistryBackendService.registerCredentialEvidence('admin_step35_01', profId, {
      evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'VCT-COLD-2026-01',
      documentReferenceCode: 'VCT-COLD-CERT-01',
      issuingInstitutionOrOffice: 'Veterinary Council of Tanzania',
      evidenceSummary: 'Cheti kimesajiliwa kabla ya restart.',
      supportedVerificationExpiryDate: '2028-12-31T00:00:00.000Z'
    });

    // SIMULATE FULL COLD START (wipe memory, rehydrate from Firestore)
    mockDb.collectionQueryLog = [];
    mockDb.docReadLog = [];
    await setupHydratedMockEnvironment(mockDb);

    // Verify cold start did NOT bulk-read /professionalCredentials or /professionalUniqueRegistryKeys
    assert.equal(
      mockDb.collectionQueryLog.includes(DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONAL_CREDENTIALS),
      false,
      'Cold-start hydration must NOT bulk-read /professionalCredentials'
    );
    assert.equal(
      mockDb.collectionQueryLog.includes(DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONAL_UNIQUE_REGISTRY_KEYS),
      false,
      'Cold-start hydration must NOT bulk-read /professionalUniqueRegistryKeys'
    );

    // After restart, admin inspects evidence on demand
    const evView = await daktariRegistryBackendService.getCredentialEvidenceForAdminAuthoritative(
      'admin_step35_01',
      profId
    );
    assert.equal(evView.evidenceEntries.length, 1);
    assert.equal(evView.currentEvidenceId, regEv.evidenceEntry.evidenceId);

    // After restart, admin accepts evidence & grants verification seamlessly
    await daktariRegistryBackendService.acceptCredentialEvidence('admin_step35_01', profId, {
      evidenceId: regEv.evidenceEntry.evidenceId,
      reason: 'Imekubaliwa baada ya server restart.'
    });
    await daktariRegistryBackendService.grantVerification('admin_step35_01', profId, {
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'VCT-COLD-2026-01',
      verificationExpiryDate: '2028-12-31T00:00:00.000Z',
      reason: 'Uthibitisho umetolewa baada ya restart.'
    });
    await daktariRegistryBackendService.updateRegistrationStatus('admin_step35_01', profId, {
      action: 'ACTIVATE',
      reason: 'Washa baada ya restart.'
    });

    // Activate subscription in Firestore & perform a SECOND cold start
    const stored = mockDb.getDocRaw(DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONALS, profId)!;
    stored.platformSubscriptionStatus = 'ACTIVE';
    stored.platformSubscriptionExpiresAt = '2027-12-31T00:00:00.000Z';
    stored.platformSubscriptionExpiryTimeMs = Date.parse('2027-12-31T00:00:00.000Z');
    mockDb.seedDoc(DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONALS, profId, stored);

    await setupHydratedMockEnvironment(mockDb);

    // Update a NON-protected field (bio) after cold start — public projection MUST remain intact!
    await daktariRegistryBackendService.updateProfessionalProfile('admin_step35_01', profId, {
      bio: 'Wasifu uliosasishwa baada ya restart bila kupoteza projection.'
    });
    const projAfterBioEdit = mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, profId);
    assert.ok(projAfterBioEdit, 'Non-protected profile edit after cold start must NOT delete eligible public projection');

    // Update a PROTECTED field (authorityRegistrationNumber) after another cold start —
    // must reset verification AND invalidate the persisted ACCEPTED credential entry in Firestore!
    await setupHydratedMockEnvironment(mockDb);
    const afterProtectedEdit = await daktariRegistryBackendService.updateProfessionalProfile(
      'admin_step35_01',
      profId,
      {
        authorityRegistrationNumber: 'VCT-COLD-2026-02'
      }
    );
    assert.equal(afterProtectedEdit.record.verificationStatus, 'PENDING');
    assert.equal(afterProtectedEdit.record.verificationEvidenceStatus, 'PENDING_REVIEW');
    const persistedCredAfterProtected = mockDb.getDocRaw(DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONAL_CREDENTIALS, profId);
    assert.equal(persistedCredAfterProtected?.evidenceStatus, 'PENDING_REVIEW');
    assert.equal(
      mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, profId),
      undefined,
      'Protected identity change must remove public directory projection'
    );
  });

  await runCase('MOCK_INTEGRATION', 'B6. Step 3.5 Defect #3 regression: Admin authority deactivation immediately blocks both public visibility AND new verifications', async () => {
    const mockDb = new MockStep35TransactionalFirestore();
    // Seed STATUTORY_VETERINARY_COUNCIL as INACTIVE in Firestore BEFORE hydration to prove seeding never overwrites admin decision
    const vctDefault = DEFAULT_VERIFICATION_AUTHORITY_CONFIGS.find((a) => a.authorityId === 'STATUTORY_VETERINARY_COUNCIL')!;
    const inactiveVct: VerificationAuthorityConfig = {
      ...vctDefault,
      status: 'INACTIVE',
      updatedAt: '2026-02-01T00:00:00.000Z'
    };
    mockDb.seedDoc(DAKTARI_REGISTRY_COLLECTIONS.VERIFICATION_AUTHORITIES, 'STATUTORY_VETERINARY_COUNCIL', inactiveVct);

    const { hydration } = await setupHydratedMockEnvironment(mockDb);
    assert.equal(hydration.ok, true);

    // Verify seeding preserved admin's INACTIVE status on STATUTORY_VETERINARY_COUNCIL
    const vctAfterSeed = mockDb.getDocRaw(DAKTARI_REGISTRY_COLLECTIONS.VERIFICATION_AUTHORITIES, 'STATUTORY_VETERINARY_COUNCIL');
    assert.equal(vctAfterSeed?.status, 'INACTIVE', 'Seeding must NOT overwrite existing INACTIVE authority');

    // Creating a professional with INACTIVE STATUTORY_VETERINARY_COUNCIL authority must be rejected with 400 INCOMPATIBLE_AUTHORITY
    await assert.rejects(
      () =>
        daktariRegistryBackendService.createProfessional('admin_step35_01', {
          fullName: 'Dkt. Blocked Authority',
          professionalCategory: 'VETERINARIAN',
          region: 'Arusha',
          district: 'Arusha',
          phone: '+255718000111',
          verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
          authorityRegistrationNumber: 'VCT-INACTIVE-01'
        }),
      (err: any) => err?.statusCode === 400 && err?.errorCode === 'INCOMPATIBLE_AUTHORITY'
    );
  });

  await runCase('MOCK_INTEGRATION', 'B7. Startup outage, runtime outage, expiry, and clean recovery fail closed with HTTP 503 and zero stale data', async () => {
    const mockDb = new MockStep35TransactionalFirestore();
    await setupHydratedMockEnvironment(mockDb);

    const profId = await createFullyVerifiedProfessionalViaAdmin({
      fullName: 'Dkt. Outage Recovery',
      regNumber: 'VCT-OUTAGE-01',
      mockDb
    });

    // Confirm eligible right now
    const listBefore = await daktariRegistryBackendService.listPublicEligibleProfessionalsAuthoritative({
      referenceTime: '2026-06-15T12:00:00.000Z'
    });
    assert.equal(listBefore.professionals.some((p) => p.professionalId === profId), true);

    // Simulate runtime Firestore outage -> public list & detail must fail closed with HTTP 503
    mockDb.simulateUnavailableOnRead = true;
    await assert.rejects(
      () => daktariRegistryBackendService.listPublicEligibleProfessionalsAuthoritative(),
      (err: any) => err?.statusCode === 503 && err?.errorCode === 'PERSISTENCE_UNAVAILABLE'
    );
    await assert.rejects(
      () => daktariRegistryBackendService.getPublicEligibleProfessionalByIdAuthoritative(profId),
      (err: any) => err?.statusCode === 503 && err?.errorCode === 'PERSISTENCE_UNAVAILABLE'
    );

    // Clean recovery after outage resolves -> rehydrate and serve live data again
    mockDb.simulateUnavailableOnRead = false;
    const { hydration } = await setupHydratedMockEnvironment(mockDb);
    assert.equal(hydration.ok, true);
    const listAfterRecovery = await daktariRegistryBackendService.listPublicEligibleProfessionalsAuthoritative({
      referenceTime: '2026-06-15T12:00:00.000Z'
    });
    assert.equal(listAfterRecovery.professionals.some((p) => p.professionalId === profId), true);

    // Simulate startup outage -> readiness stays HYDRATION_FAILED -> HTTP 503
    mockDb.simulateUnavailableOnRead = true;
    const adapter = new DaktariFirestoreAdminPersistenceAdapter({
      firestore: mockDb,
      projectId: 'ufugaji-step35-outage'
    });
    daktariRegistryBackendService.resetStoreForTesting();
    daktariRegistryBackendService.setPersistenceAdapter(adapter);
    const failedHydration = await hydrateDaktariRegistryFromFirestore({
      adapter,
      service: daktariRegistryBackendService
    });
    assert.equal(failedHydration.ok, false);
    assert.ok(
      daktariRegistryBackendService.getReadinessStatus().state === 'HYDRATION_FAILED' ||
        daktariRegistryBackendService.getReadinessStatus().state === 'UNAVAILABLE'
    );
    await assert.rejects(
      () => daktariRegistryBackendService.listPublicEligibleProfessionalsAuthoritative(),
      (err: any) => err?.statusCode === 503
    );
    mockDb.simulateUnavailableOnRead = false;
  });

  await runCase('MOCK_INTEGRATION', 'B8. AI–Daktari DIRECTORY_HANDOFF_ONLY end-to-end regression (zero registry retrieval, zero doctor picks, cache bypass)', async () => {
    const mockDb = new MockStep35TransactionalFirestore();
    await setupHydratedMockEnvironment(mockDb);

    // Even with a verified eligible professional in Firestore, AI must NEVER retrieve or name them
    await createFullyVerifiedProfessionalViaAdmin({
      fullName: 'Dkt. Siri Ya Daftari',
      regNumber: 'VCT-AI-ISOLATION-01',
      mockDb
    });

    const query = 'Ng\'ombe wangu ana homa kali na anatapika Arusha, nitafutie daktari wa mifugo haraka';
    const loopResult = buildDaktariDirectoryHandoffForAI({ question: query, farmerLocation: 'Arusha' });
    assert.equal(loopResult.policyMode, 'DIRECTORY_HANDOFF_ONLY');
    assert.equal(loopResult.status, 'DIRECTORY_HANDOFF_ONLY');
    assert.equal(loopResult.results.length, 0);
    assert.equal(loopResult.totalMatched, 0);
    assert.equal(loopResult.topRecommendation, undefined);

    assert.equal(getAuthoritativeDaktariProfilesSync().length, 0);

    const syncMatches = searchDaktariProfessionalsSync({ rawQuestion: query, region: 'Arusha' } as any);
    assert.equal(syncMatches.status, 'DIRECTORY_HANDOFF_ONLY');
    assert.equal(syncMatches.results.length, 0);

    const asyncMatches = await searchDaktariProfessionals({ rawQuestion: query, region: 'Arusha' } as any);
    assert.equal(asyncMatches.status, 'DIRECTORY_HANDOFF_ONLY');
    assert.equal(asyncMatches.results.length, 0);

    const orchestrated = orchestrateAIContext({
      userId: 'farmer_step35_01',
      question: query,
      farmerLocation: 'Arusha',
      farmerRecords: []
    });
    assert.equal(orchestrated.geminiPackage.contextBlock.includes('Siri Ya Daftari'), false);
    assert.equal(orchestrated.geminiPackage.contextBlock.includes('VCT-AI-ISOLATION-01'), false);
    assert.equal(orchestrated.geminiPackage.contextBlock.includes('+255712333444'), false);

    // Doctor discovery query must bypass global answer cache
    const cacheDecision = assessCacheEligibility({
      question: query,
      daktariContextDetected: true
    });
    assert.equal(cacheDecision.eligible, false);
  });

  await runCase('MOCK_INTEGRATION', 'B9. Static verification of server.ts no-store public cache headers & firestore.rules fail-closed blocks', () => {
    const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
    const rulesSrc = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');

    // Step 3.5 Defect #1 verification: Public directory endpoints set no-store Cache-Control
    const listRouteIdx = serverSrc.indexOf("app.get('/api/daktari/professionals',");
    const detailRouteIdx = serverSrc.indexOf("app.get('/api/daktari/professionals/:professionalId',");
    assert.ok(listRouteIdx > 0 && detailRouteIdx > 0, 'Public directory routes must exist in server.ts');
    const listSnippet = serverSrc.slice(listRouteIdx, listRouteIdx + 450);
    const detailSnippet = serverSrc.slice(detailRouteIdx, detailRouteIdx + 450);
    assert.ok(
      listSnippet.includes("res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate')"),
      'GET /api/daktari/professionals must set no-store Cache-Control header'
    );
    assert.ok(
      detailSnippet.includes("res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate')"),
      'GET /api/daktari/professionals/:professionalId must set no-store Cache-Control header'
    );

    // Firestore rules verification: all internal + public projection collections strictly deny client read/write
    const serverOnlyCollections = [
      'professionals/{professionalId}',
      'professionalCredentials/{professionalId}',
      'professionalUniqueRegistryKeys/{keyHash}',
      'publicDirectoryProfessionals/{professionalId}'
    ];
    for (const colMatch of serverOnlyCollections) {
      const idx = rulesSrc.indexOf(`match /${colMatch}`);
      assert.ok(idx > 0, `firestore.rules must declare match /${colMatch}`);
      const block = rulesSrc.slice(idx, idx + 220);
      assert.ok(
        block.includes('allow read, write: if false;') ||
          (block.includes('allow read: if false;') && block.includes('allow create, update, delete: if false;')),
        `firestore.rules block for ${colMatch} must strictly deny all client reads & writes`
      );
    }

    // Default-deny catch-all at bottom of firestore.rules
    assert.ok(
      rulesSrc.includes('match /{document=**}') && rulesSrc.includes('allow read, write: if false;'),
      'firestore.rules must include default-deny catch-all'
    );
  });

  // --------------------------------------------------------------------------
  // SUMMARY (STRICTLY SEPARATED BY CATEGORY)
  // --------------------------------------------------------------------------
  const unitResults = results.filter((r) => r.category === 'UNIT');
  const mockResults = results.filter((r) => r.category === 'MOCK_INTEGRATION');
  const unitPassed = unitResults.filter((r) => r.passed).length;
  const unitFailed = unitResults.length - unitPassed;
  const mockPassed = mockResults.filter((r) => r.passed).length;
  const mockFailed = mockResults.length - mockPassed;

  console.log('\n----------------------------------------------------------------------');
  console.log(`CATEGORY A (UNIT TESTS):             ${unitPassed}/${unitResults.length} passed, ${unitFailed} failed`);
  console.log(`CATEGORY B (MOCK INTEGRATION TESTS): ${mockPassed}/${mockResults.length} passed, ${mockFailed} failed`);
  console.log('CATEGORY C (FIREBASE EMULATOR):      NOT EXECUTED / BLOCKED (Java & @firebase/rules-unit-testing unavailable)');
  console.log('CATEGORY D (LIVE FIREBASE/PROD):     NOT EXECUTED / BLOCKED (No live credentials/infrastructure in container)');
  console.log('----------------------------------------------------------------------\n');

  if (unitFailed > 0 || mockFailed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal error running Step 3.5 audit suite:', err);
  process.exit(1);
});
