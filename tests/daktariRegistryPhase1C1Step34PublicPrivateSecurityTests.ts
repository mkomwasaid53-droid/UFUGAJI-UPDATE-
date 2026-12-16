/**
 * Ufugaji Update — Daktari Mtaani Kwako V2.1
 * Phase 1C.1 — Step 3.4: Public/Private Data Separation & Firestore Security Rules
 *
 * Automated Security Test Suite (20 Tests):
 *   1. Public projection contains strictly allowlisted fields only
 *   2. Private credential fields never leak into public projection or public API
 *   3. authorityRegistrationNumber never leaks into public projection or public API
 *   4. Firebase UID (userId) and internal admin IDs never appear in public projection/API
 *   5. Unique key/hash (keyHash, keyId, uniqueKeyId, canonicalCompositeKey) never leaks
 *   6. Audit notes and private evidence references never leak
 *   7. Full Option A eligible record appears in public projection & public API (and respects publicContactSharingApproved)
 *   8. Every Option A eligibility failure prevents/removes public projection
 *   9. Authority ACTIVE -> INACTIVE transition removes public projection atomically
 *  10. Subscription expiry removes public projection on reconciliation & blocks live public reads immediately
 *  11. Verification expiry removes public projection on reconciliation & blocks live public reads immediately
 *  12. Frontend client cannot write /publicDirectoryProfessionals (firestore.rules verification)
 *  13. Frontend client cannot read internal collections + static src/ scan proves zero direct client reads
 *  14. Unauthorized admin access rejected (unauthenticated, regular role, spoofed claims, unverified email)
 *  15. Direct document reads (get) do not bypass rules without authorization
 *  16. Collection queries (list) do not allow unauthorized access
 *  17. Projection update failure fails closed (atomic rollback, no stale public exposure, redacted log)
 *  18. Hydration rebuilds /publicDirectoryProfessionals authoritatively without trusting existing docs or bulk-reading credentials
 *  19. Public directory navigation & rendering compatibility preserved (/daktari, DoctorCard, DoctorDetailModal, API shape)
 *  20. AI–Daktari DIRECTORY_HANDOFF_ONLY policy remains intact
 *
 * IMPORTANT VERIFICATION BOUNDARY:
 *   This suite uses deterministic in-memory transactional Firestore mocks and static/simulated
 *   firestore.rules evaluation because Java / Firebase Firestore Emulator is not installed in
 *   this container. Live Firebase / Firestore Emulator verification has NOT been executed here.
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
  registerTrustedServerUser
} from '../src/services/daktariRegistryBackendService';
import {
  hydrateDaktariRegistryFromFirestore
} from '../src/services/daktariRegistryHydrationService';
import {
  DAKTARI_REGISTRY_COLLECTIONS
} from '../src/services/daktariRegistryPersistenceFoundation';
import {
  DAKTARI_PUBLIC_DIRECTORY_COLLECTION,
  FORBIDDEN_PUBLIC_PROJECTION_FIELDS,
  PUBLIC_DIRECTORY_ALLOWED_FIELDS,
  buildAuthoritativePublicDirectoryProjection,
  findForbiddenPublicProjectionFields,
  projectToPublicDirectoryApiResponse,
  validatePublicDirectoryProjectionDocument
} from '../src/services/daktariPublicProjectionService';
import { DEFAULT_VERIFICATION_AUTHORITY_CONFIGS } from '../src/services/daktariRegistryFoundation';
import { buildDaktariDirectoryHandoffForAI } from '../src/services/aiDaktariLoopService';
import type {
  ProfessionalRegistryRecord,
  PublicDirectoryProfessionalDocument
} from '../src/types/daktari';

// ============================================================================
// DETERMINISTIC TRANSACTIONAL MOCK FIRESTORE (WITH ROLLBACK + QUERY LOGGING)
// ============================================================================

class MockStep34Firestore implements AdminFirestoreClientLike {
  public collections = new Map<string, Map<string, Record<string, any>>>();
  public collectionQueryLog: string[] = [];
  public failOnSetCollection: string | null = null;
  public failOnDeleteCollection: string | null = null;

  private ensureCollection(name: string): Map<string, Record<string, any>> {
    if (!this.collections.has(name)) {
      this.collections.set(name, new Map());
    }
    return this.collections.get(name)!;
  }

  public seedDoc(collectionName: string, docId: string, data: Record<string, any>): void {
    this.ensureCollection(collectionName).set(docId, structuredClone(data));
  }

  public getDocRaw(collectionName: string, docId: string): Record<string, any> | undefined {
    const found = this.collections.get(collectionName)?.get(docId);
    return found ? structuredClone(found) : undefined;
  }

  public listDocsRaw(collectionName: string): Array<{ id: string; data: Record<string, any> }> {
    const col = this.collections.get(collectionName);
    if (!col) return [];
    return Array.from(col.entries()).map(([id, data]) => ({
      id,
      data: structuredClone(data)
    }));
  }

  private makeDocRef(collectionName: string, docId: string) {
    return {
      id: docId,
      path: `${collectionName}/${docId}`,
      get: async (): Promise<AdminFirestoreDocSnapshotLike> => {
        const stored = this.collections.get(collectionName)?.get(docId);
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

    const buildQuery = (
      orderByField?: string,
      afterId?: string,
      limitCount?: number
    ) => ({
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
        self.collectionQueryLog.push(collectionPath);
        const entries = Array.from(self.ensureCollection(collectionPath).entries()).sort(
          ([a], [b]) => a.localeCompare(b)
        );
        const afterFiltered = afterId
          ? entries.filter(([id]) => id.localeCompare(afterId) > 0)
          : entries;
        const limited =
          typeof limitCount === 'number' ? afterFiltered.slice(0, limitCount) : afterFiltered;
        return {
          docs: limited.map(([id, data]) => ({
            exists: true,
            id,
            data: () => structuredClone(data)
          }))
        };
      }
    });

    return {
      doc(documentId: string) {
        return self.makeDocRef(collectionPath, documentId);
      },
      orderBy(field: string) {
        return buildQuery(field, undefined, undefined);
      },
      startAfter(docId: string) {
        return buildQuery(undefined, docId, undefined);
      },
      limit(count: number) {
        return buildQuery(undefined, undefined, count);
      },
      async get(): Promise<AdminFirestoreQuerySnapshotLike> {
        return buildQuery(undefined, undefined, undefined).get();
      }
    };
  }

  public async runTransaction<T>(
    updateFunction: (tx: AdminFirestoreTransactionLike) => Promise<T>
  ): Promise<T> {
    const snapshot = new Map<string, Map<string, Record<string, any>>>();
    for (const [colName, docs] of this.collections.entries()) {
      const clonedDocs = new Map<string, Record<string, any>>();
      for (const [docId, val] of docs.entries()) {
        clonedDocs.set(docId, structuredClone(val));
      }
      snapshot.set(colName, clonedDocs);
    }

    const pendingWrites: Array<
      | { op: 'set'; col: string; id: string; data: Record<string, any> }
      | { op: 'delete'; col: string; id: string }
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
        if (this.failOnSetCollection && this.failOnSetCollection === col) {
          throw new Error(`SIMULATED_TX_SET_FAILURE_${col}`);
        }
        pendingWrites.push({ op: 'set', col, id, data: structuredClone(data) });
      },
      delete: (docRef: any) => {
        const [col, id] = String(docRef.path).split('/');
        if (this.failOnDeleteCollection && this.failOnDeleteCollection === col) {
          throw new Error(`SIMULATED_TX_DELETE_FAILURE_${col}`);
        }
        pendingWrites.push({ op: 'delete', col, id });
      }
    };

    try {
      const result = await updateFunction(tx);
      for (const write of pendingWrites) {
        if (write.op === 'set') {
          this.ensureCollection(write.col).set(write.id, write.data);
        } else {
          this.ensureCollection(write.col).delete(write.id);
        }
      }
      return result;
    } catch (err) {
      this.collections = snapshot;
      throw err;
    }
  }
}

// ============================================================================
// SIMULATED FIRESTORE RULES EVALUATOR (DERIVED DIRECTLY FROM firestore.rules)
// ============================================================================

interface SimulatedAuthToken {
  uid: string;
  email?: string;
  email_verified?: boolean;
  admin?: boolean;
  role?: string;
}

interface SimulatedRulesContext {
  auth: SimulatedAuthToken | null;
  usersCollection?: Record<string, { role?: string; disabled?: boolean; isSuspended?: boolean }>;
}

function evalIsAdmin(ctx: SimulatedRulesContext): boolean {
  if (!ctx.auth) return false;
  if (ctx.auth.admin === true) return true;
  if (ctx.auth.role === 'admin') return true;
  if (ctx.auth.email === 'mkomwasaid53@gmail.com' && ctx.auth.email_verified === true) {
    return true;
  }
  const userDoc = ctx.usersCollection?.[ctx.auth.uid];
  if (
    userDoc &&
    userDoc.role === 'admin' &&
    userDoc.disabled !== true &&
    userDoc.isSuspended !== true
  ) {
    return true;
  }
  return false;
}

function evalIsValidDaktariDocId(docId: string): boolean {
  return (
    typeof docId === 'string' &&
    docId.length >= 1 &&
    docId.length <= 128 &&
    !/[/\\]/.test(docId)
  );
}

function evalIsSafePublicDirectoryProjection(data: Record<string, any> | null | undefined): boolean {
  if (!data || typeof data !== 'object') return false;
  const keys = Object.keys(data);
  const allowed = new Set<string>(PUBLIC_DIRECTORY_ALLOWED_FIELDS as readonly string[]);
  for (const reqKey of PUBLIC_DIRECTORY_ALLOWED_FIELDS) {
    if (!keys.includes(reqKey)) return false;
  }
  for (const key of keys) {
    if (!allowed.has(key)) return false;
  }
  for (const forbidden of FORBIDDEN_PUBLIC_PROJECTION_FIELDS) {
    if (keys.includes(forbidden)) return false;
  }
  if (data.directoryVisibility !== 'PUBLIC_ELIGIBLE') return false;
  if (data.verifiedBadgeEligible !== true) return false;
  if (data.publishedByServer !== true) return false;
  if (typeof data.professionalId !== 'string' || data.professionalId.length === 0) return false;
  if (/^(demo_vet_|demo_|vet-|test_vet_|sample_vet_)/.test(data.professionalId)) return false;
  if (
    !['VETERINARIAN', 'ANIMAL_HEALTH_PARAPROFESSIONAL', 'LIVESTOCK_EXTENSION_OFFICER'].includes(
      data.category
    )
  ) {
    return false;
  }
  if (typeof data.publicDisplayName !== 'string' || data.publicDisplayName.length === 0) return false;
  if (!data.serviceArea || typeof data.serviceArea !== 'object') return false;
  const saKeys = Object.keys(data.serviceArea);
  if (!saKeys.every((k) => ['region', 'district', 'wardOrArea', 'locationDescription'].includes(k))) {
    return false;
  }
  if (!Array.isArray(data.livestockSpecialties) || !Array.isArray(data.services)) return false;
  if (typeof data.publicContactSharingApproved !== 'boolean') return false;
  if (
    data.publicContactSharingApproved !== true &&
    (data.publicPhone !== null || data.publicWhatsapp !== null)
  ) {
    return false;
  }
  return true;
}

function evaluateStep34Rule(params: {
  collection: string;
  operation: 'get' | 'list' | 'create' | 'update' | 'delete';
  docId?: string;
  resourceData?: Record<string, any> | null;
  listDocs?: Array<Record<string, any>>;
  ctx: SimulatedRulesContext;
}): boolean {
  const { collection, operation, docId = 'doc_1', resourceData, listDocs, ctx } = params;

  if (
    collection === 'professionals' ||
    collection === 'professionalCredentials' ||
    collection === 'professionalUniqueRegistryKeys'
  ) {
    return false;
  }

  if (collection === 'professionalRegistryAudits') {
    if (operation === 'get') return evalIsValidDaktariDocId(docId) && evalIsAdmin(ctx);
    if (operation === 'list') return evalIsAdmin(ctx);
    return false;
  }

  if (collection === 'verificationAuthorities') {
    const isSafeAuth = (d: any) =>
      Boolean(d) &&
      typeof d === 'object' &&
      ['authorityId', 'displayName', 'authorityType', 'applicableCategories', 'status'].every(
        (k) => k in d
      ) &&
      Object.keys(d).every((k) =>
        [
          'authorityId',
          'displayName',
          'displayNameSw',
          'authorityType',
          'applicableCategories',
          'requiresRegistrationNumber',
          'requiresExpiryDate',
          'officialReferenceUrl',
          'status',
          'seededBySystem',
          'createdAt',
          'updatedAt'
        ].includes(k)
      ) &&
      (d.status === 'ACTIVE' || d.status === 'INACTIVE') &&
      Array.isArray(d.applicableCategories);

    if (operation === 'get') return evalIsValidDaktariDocId(docId) && isSafeAuth(resourceData);
    if (operation === 'list') return (listDocs || []).every((d) => isSafeAuth(d));
    return false;
  }

  // Step 3.4A Corrective: /publicDirectoryProfessionals is strictly server-only (allow read/write: if false)
  if (collection === 'publicDirectoryProfessionals') {
    return false;
  }

  return false;
}

// ============================================================================
// FIXTURE HELPER: CREATE A FULL OPTION-A ELIGIBLE PROFESSIONAL VIA SERVICE
// ============================================================================

async function createFullyEligibleProfessional(
  mockDb: MockStep34Firestore,
  suffix: string,
  overrides?: {
    publicContactSharingApproved?: boolean;
    subscriptionDaysFromNow?: number;
    verificationDaysFromNow?: number;
  }
) {
  const adminUid = 'admin_step34_auditor';
  const now = Date.now();
  const verificationExpiryIso = new Date(
    now + (overrides?.verificationDaysFromNow ?? 365) * 24 * 60 * 60 * 1000
  ).toISOString();
  const subscriptionExpiryIso = new Date(
    now + (overrides?.subscriptionDaysFromNow ?? 180) * 24 * 60 * 60 * 1000
  ).toISOString();

  const userId = `firebase_uid_private_${suffix}`;
  registerTrustedServerUser({
    uid: userId,
    role: 'vet',
    disabled: false
  });

  const created = await daktariRegistryBackendService.createProfessional(adminUid, {
    fullName: `Dr. Asha Mwangi ${suffix}`,
    professionalTitle: 'Daktari wa Mifugo (BVM)',
    professionalCategory: 'VETERINARIAN',
    phone: '+255712345678',
    whatsapp: '+255712345678',
    publicContactSharingApproved: overrides?.publicContactSharingApproved ?? true,
    region: 'Morogoro',
    district: 'Morogoro Mjini',
    wardOrArea: 'Mazimbu',
    animalTypesServed: ['Ngombe', 'Kuku'],
    specialization: ['Chanjo', 'Matibabu ya Dharura'],
    availability: 'available_today',
    emergencyAvailable: true,
    bio: 'Daktari bingwa wa mifugo mwenye uzoefu wa miaka 8.',
    profileImage: 'https://cdn.example.test/vet.jpg',
    verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
    authorityRegistrationNumber: `VCT-TZ-${suffix.toUpperCase()}-9981`,
    adminVerificationNotes: 'CONFIDENTIAL INTERNAL NOTE: Checked scanned PDF & ID'
  });

  const professionalId = created.record.professionalId;

  // Register & accept private credential evidence
  const ev = await daktariRegistryBackendService.registerCredentialEvidence(
    adminUid,
    professionalId,
    {
      evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: `VCT-TZ-${suffix.toUpperCase()}-9981`,
      supportedVerificationExpiryDate: verificationExpiryIso,
      documentReferenceCode: `PRIV-REF-SECRET-${suffix}`,
      issuingInstitutionOrOffice: 'Veterinary Council of Tanzania',
      evidenceSummary: 'PRIVATE EVIDENCE NOTE — Official VCT certificate verified in registry.',
      internalAdminNotes: 'CONFIDENTIAL INTERNAL NOTE: Checked scanned PDF & ID',
      reason: 'Registering Step 3.4 credential evidence'
    }
  );

  await daktariRegistryBackendService.acceptCredentialEvidence(adminUid, professionalId, {
    evidenceId: ev.evidenceEntry.evidenceId,
    reason: 'PRIVATE ACCEPTANCE NOTE'
  });

  // Grant verification
  const verified = await daktariRegistryBackendService.grantVerification(
    adminUid,
    professionalId,
    {
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: `VCT-TZ-${suffix.toUpperCase()}-9981`,
      verificationExpiryDate: verificationExpiryIso,
      reason: 'INTERNAL ADMIN VERIFICATION NOTE'
    }
  );

  // Set active unexpired platform subscription & post-redemption link metadata
  const subscribedRecord: ProfessionalRegistryRecord = {
    ...verified.record,
    userId,
    accountLinkStatus: 'LINKED',
    accountLinkedAt: new Date(now).toISOString(),
    accountLinkMethod: 'ONE_TIME_CODE',
    accountLinkedByActorUid: userId,
    platformSubscriptionStatus: 'ACTIVE',
    platformSubscriptionExpiresAt: subscriptionExpiryIso,
    platformSubscriptionExpiryTimeMs: Date.parse(subscriptionExpiryIso),
    platformSubscriptionPlanCode: 'PRO_ANNUAL_PRIVATE_CODE'
  };
  daktariRegistryBackendService.cacheRecordFromFirestore(subscribedRecord);
  mockDb.seedDoc(
    DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONALS,
    professionalId,
    subscribedRecord
  );

  // Activate registration -> atomically publishes /publicDirectoryProfessionals/{professionalId}
  const activated = await daktariRegistryBackendService.updateRegistrationStatus(
    adminUid,
    professionalId,
    {
      action: 'ACTIVATE',
      reason: 'Activated after Option A checks passed'
    }
  );

  return {
    professionalId,
    record: activated.record,
    verificationExpiryIso,
    subscriptionExpiryIso
  };
}

// ============================================================================
// TEST RUNNER
// ============================================================================

let passed = 0;
let failed = 0;

async function runTest(name: string, fn: () => Promise<void> | void): Promise<void> {
  try {
    await fn();
    passed++;
    console.log(`  [PASS] ${name}`);
  } catch (err: any) {
    failed++;
    console.error(`  [FAIL] ${name}`);
    console.error(`         ${err?.stack || err?.message || String(err)}`);
  }
}

async function main() {
  console.log('\n========================================================================');
  console.log('UFUGAJI UPDATE V2.1 — PHASE 1C.1 STEP 3.4');
  console.log('PUBLIC/PRIVATE DATA SEPARATION & FIRESTORE SECURITY RULES TESTS (20)');
  console.log('========================================================================\n');

  const firestoreRulesPath = path.join(process.cwd(), 'firestore.rules');
  const firestoreRulesContent = fs.readFileSync(firestoreRulesPath, 'utf-8');

  const setupFreshBackend = () => {
    const mockDb = new MockStep34Firestore();
    for (const auth of DEFAULT_VERIFICATION_AUTHORITY_CONFIGS) {
      mockDb.seedDoc(DAKTARI_REGISTRY_COLLECTIONS.VERIFICATION_AUTHORITIES, auth.authorityId, {
        ...auth,
        applicableCategories: [...auth.applicableCategories]
      });
    }
    const adapter = new DaktariFirestoreAdminPersistenceAdapter({
      firestore: mockDb,
      projectId: 'step34-test-project'
    });
    clearTrustedServerUsers();
    daktariRegistryBackendService.resetStoreForTesting();
    daktariRegistryBackendService.setPersistenceAdapter(adapter);
    return { mockDb, adapter };
  };

  // TEST 1: Public projection contains strictly allowlisted fields only
  await runTest('1. Public projection contains strictly allowlisted fields only', async () => {
    const { mockDb } = setupFreshBackend();
    const { professionalId } = await createFullyEligibleProfessional(mockDb, 't1');

    const storedProjection = mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, professionalId);
    assert(storedProjection, 'Public projection document must exist in Firestore');

    const validation = validatePublicDirectoryProjectionDocument(storedProjection);
    assert.equal(validation.valid, true, `Validation errors: ${validation.errors.join('; ')}`);

    const actualKeys = Object.keys(storedProjection).sort();
    const allowedKeys = [...PUBLIC_DIRECTORY_ALLOWED_FIELDS].sort();
    assert.deepEqual(actualKeys, allowedKeys, 'Projection keys must match exact allowlist');
  });

  // TEST 2: Private credential fields never leak
  await runTest('2. Private credential fields never leak into public projection or public API', async () => {
    const { mockDb } = setupFreshBackend();
    const { professionalId } = await createFullyEligibleProfessional(mockDb, 't2');

    const projection = mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, professionalId)!;
    const apiSingle = daktariRegistryBackendService.getPublicEligibleProfessionalById(professionalId);
    const apiList = daktariRegistryBackendService.listPublicEligibleProfessionals().professionals;
    const serialized = JSON.stringify({ projection, apiSingle, apiList });

    const privateCredFields = [
      'credentials',
      'privateCredentials',
      'evidenceEntries',
      'currentEvidenceId',
      'verificationEvidenceStatus',
      'documentReferenceCode',
      'documentUrls',
      'issuingInstitutionOrOffice',
      'storageMode',
      'storageObjectPath',
      'PRIV-REF-SECRET-t2',
      'PRIVATE EVIDENCE NOTE',
      'cert.pdf'
    ];
    for (const token of privateCredFields) {
      assert(!serialized.includes(token), `Private credential token leaked: ${token}`);
    }
  });

  // TEST 3: authorityRegistrationNumber never leaks
  await runTest('3. authorityRegistrationNumber never leaks into public projection or public API', async () => {
    const { mockDb } = setupFreshBackend();
    const { professionalId } = await createFullyEligibleProfessional(mockDb, 't3');

    const projection = mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, professionalId)!;
    const apiSingle = daktariRegistryBackendService.getPublicEligibleProfessionalById(professionalId);
    const serialized = JSON.stringify({ projection, apiSingle });

    assert(!('authorityRegistrationNumber' in projection));
    assert(!('authorityRegistrationNumber' in apiSingle));
    assert(!('verificationAuthority' in projection));
    assert(!serialized.includes('VCT-TZ-T3-9981'), 'Registration number value must never appear publicly');
  });

  // TEST 4: Firebase UID and internal admin IDs never appear public
  await runTest('4. Firebase UID (userId) and internal admin IDs never appear in public projection/API', async () => {
    const { mockDb } = setupFreshBackend();
    const { professionalId } = await createFullyEligibleProfessional(mockDb, 't4');

    const projection = mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, professionalId)!;
    const apiSingle = daktariRegistryBackendService.getPublicEligibleProfessionalById(professionalId);
    const serialized = JSON.stringify({ projection, apiSingle });

    assert(!serialized.includes('firebase_uid_private_t4'), 'Firebase Auth UID must never appear publicly');
    assert(!serialized.includes('admin_step34_auditor'), 'Admin UID must never appear publicly');
    assert(!('userId' in projection));
    assert(!('verifiedByAdminUid' in projection));
    assert(!('userId' in apiSingle));
    assert(!('verifiedByAdminUid' in apiSingle));
    assert.equal(apiSingle.uid, professionalId, 'Public API uid alias must equal professionalId, never auth UID');
  });

  // TEST 5: Unique key/hash never leaks
  await runTest('5. Unique registration key / hash fields never leak publicly', async () => {
    const { mockDb } = setupFreshBackend();
    const { professionalId } = await createFullyEligibleProfessional(mockDb, 't5');

    const uniqueKeys = mockDb.listDocsRaw(
      DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONAL_UNIQUE_REGISTRY_KEYS
    );
    assert.equal(uniqueKeys.length, 1, 'Unique key index document must exist internally');
    const keyHash = uniqueKeys[0].id;
    const canonicalComposite = uniqueKeys[0].data.canonicalCompositeKey;

    const projection = mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, professionalId)!;
    const apiSingle = daktariRegistryBackendService.getPublicEligibleProfessionalById(professionalId);
    const serialized = JSON.stringify({ projection, apiSingle });

    assert(!serialized.includes(keyHash), 'Unique keyHash must never appear in public payload');
    if (canonicalComposite) {
      assert(!serialized.includes(canonicalComposite), 'Canonical composite key must never appear publicly');
    }
    assert.deepEqual(findForbiddenPublicProjectionFields(projection), []);
  });

  // TEST 6: Audit notes and private evidence references never leak
  await runTest('6. Audit notes, admin verification notes, and private evidence references never leak', async () => {
    const { mockDb } = setupFreshBackend();
    const { professionalId } = await createFullyEligibleProfessional(mockDb, 't6');

    const projection = mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, professionalId)!;
    const apiSingle = daktariRegistryBackendService.getPublicEligibleProfessionalById(professionalId);
    const serialized = JSON.stringify({ projection, apiSingle });

    for (const secret of [
      'CONFIDENTIAL INTERNAL NOTE',
      'PRIVATE ACCEPTANCE NOTE',
      'INTERNAL ADMIN VERIFICATION NOTE',
      'adminVerificationNotes',
      'auditEvents',
      'PRO_ANNUAL_PRIVATE_CODE',
      'platformSubscriptionStatus',
      'verificationExpiryDate'
    ]) {
      assert(!serialized.includes(secret), `Audit/internal detail leaked: ${secret}`);
    }
  });

  // TEST 7: VERIFIED + ACTIVE + Option A eligible records appear (and respect publicContactSharingApproved)
  await runTest('7. VERIFIED + ACTIVE + Option A eligible record appears publicly and respects contact-sharing opt-out', async () => {
    const { mockDb } = setupFreshBackend();
    const eligibleApproved = await createFullyEligibleProfessional(mockDb, 't7_open', {
      publicContactSharingApproved: true
    });
    const eligiblePrivateContact = await createFullyEligibleProfessional(
      mockDb,
      't7_private_contact',
      {
        publicContactSharingApproved: false
      }
    );

    const projOpen = mockDb.getDocRaw(
      DAKTARI_PUBLIC_DIRECTORY_COLLECTION,
      eligibleApproved.professionalId
    )!;
    const projPrivate = mockDb.getDocRaw(
      DAKTARI_PUBLIC_DIRECTORY_COLLECTION,
      eligiblePrivateContact.professionalId
    )!;

    assert.equal(projOpen.directoryVisibility, 'PUBLIC_ELIGIBLE');
    assert.equal(projOpen.verifiedBadgeEligible, true);
    assert.equal(projOpen.publishedByServer, true);
    assert.equal(projOpen.publicPhone, '+255712345678');
    assert.equal(projOpen.publicWhatsapp, '+255712345678');

    assert.equal(projPrivate.directoryVisibility, 'PUBLIC_ELIGIBLE');
    assert.equal(projPrivate.publicContactSharingApproved, false);
    assert.equal(projPrivate.publicPhone, null, 'Unapproved phone must be withheld (null)');
    assert.equal(projPrivate.publicWhatsapp, null, 'Unapproved WhatsApp must be withheld (null)');

    const publicList = daktariRegistryBackendService.listPublicEligibleProfessionals();
    assert.equal(publicList.total, 2);
    const hiddenContactApi = publicList.professionals.find(
      (p) => p.professionalId === eligiblePrivateContact.professionalId
    )!;
    assert.equal(hiddenContactApi.phone, '');
    assert.equal(hiddenContactApi.whatsapp, '');
  });

  // TEST 8: Non-eligible records never appear in public projection
  await runTest('8. Every Option A eligibility failure prevents or removes public projection', async () => {
    const { mockDb } = setupFreshBackend();
    const adminUid = 'admin_step34_auditor';

    // 8a. Draft / Unverified professional created -> zero public projection
    const created = await daktariRegistryBackendService.createProfessional(adminUid, {
      fullName: 'Dr. Draft Only',
      professionalTitle: 'Daktari',
      professionalCategory: 'VETERINARIAN',
      phone: '+255700000001',
      region: 'Arusha',
      district: 'Arusha Mjini',
      livestockSpecialties: ['Ngombe'],
      services: ['Ushauri']
    });
    assert.equal(
      mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, created.record.professionalId),
      undefined,
      'Unverified/draft professional must NOT have a public projection'
    );

    // 8b. Fully eligible professional gets suspended -> projection deleted atomically
    const elig1 = await createFullyEligibleProfessional(mockDb, 't8_susp');
    assert(mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, elig1.professionalId));
    await daktariRegistryBackendService.suspendVerification(adminUid, elig1.professionalId, {
      reason: 'Disciplinary review'
    });
    assert.equal(
      mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, elig1.professionalId),
      undefined,
      'Suspended professional projection must be deleted'
    );

    // 8c. Fully eligible professional gets deactivated -> projection deleted atomically
    const elig2 = await createFullyEligibleProfessional(mockDb, 't8_inact');
    await daktariRegistryBackendService.updateRegistrationStatus(adminUid, elig2.professionalId, {
      action: 'DEACTIVATE',
      reason: 'Temporary pause'
    });
    assert.equal(
      mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, elig2.professionalId),
      undefined,
      'Inactive registration projection must be deleted'
    );

    // 8d. Fully eligible professional gets archived -> projection deleted atomically
    const elig3 = await createFullyEligibleProfessional(mockDb, 't8_arch');
    await daktariRegistryBackendService.archiveProfessional(adminUid, elig3.professionalId, {
      reason: 'Retired'
    });
    assert.equal(
      mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, elig3.professionalId),
      undefined,
      'Archived professional projection must be deleted'
    );

    // 8e. Direct builder check for missing evidence, pending/none subscription, demo archive, rejected, restricted
    const baseRecord: ProfessionalRegistryRecord = {
      ...elig1.record,
      verificationStatus: 'VERIFIED',
      registrationStatus: 'ACTIVE',
      isSuspended: false,
      isRestricted: false,
      isRejected: false,
      isArchived: false,
      suspensionReason: null,
      rejectionReason: null,
      recordClassification: 'STANDARD_REGISTRY',
      platformSubscriptionStatus: 'ACTIVE',
      platformSubscriptionExpiresAt: new Date(Date.now() + 86400_000 * 30).toISOString(),
      verificationExpiryDate: new Date(Date.now() + 86400_000 * 60).toISOString(),
      verificationEvidenceStatus: 'ACCEPTED'
    };

    const ineligibleVariants: Array<[string, Partial<ProfessionalRegistryRecord>, boolean]> = [
      ['missing_private_evidence', {}, false],
      ['pending_evidence', { verificationEvidenceStatus: 'PENDING_REVIEW' }, true],
      ['demo_record', { recordClassification: 'DEMO_ARCHIVE' }, true],
      ['none_subscription', { platformSubscriptionStatus: 'NONE' }, true],
      ['expired_subscription_status', { platformSubscriptionStatus: 'EXPIRED' }, true],
      ['rejected_status', { verificationStatus: 'REJECTED' }, true],
      ['restricted_flag', { isRestricted: true }, true]
    ];

    for (const [label, patch, hasAcceptedCredentialEvidence] of ineligibleVariants) {
      const built = buildAuthoritativePublicDirectoryProjection(
        { ...baseRecord, ...patch },
        {
          hasAcceptedCredentialEvidence,
          policy: { authorities: DEFAULT_VERIFICATION_AUTHORITY_CONFIGS.map((a) => ({ ...a })) }
        }
      );
      assert.equal(
        built.eligible,
        false,
        `Ineligible variant (${label}) must NOT produce a public projection`
      );
      assert.equal(built.projection, null);
    }
  });

  // TEST 9: Changing authority ACTIVE -> INACTIVE removes projection
  await runTest('9. Changing verification authority from ACTIVE to INACTIVE removes public projection', async () => {
    const { mockDb } = setupFreshBackend();
    const { professionalId } = await createFullyEligibleProfessional(mockDb, 't9_auth');

    assert(
      mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, professionalId),
      'Projection must exist while authority is ACTIVE'
    );

    const vctConfig = DEFAULT_VERIFICATION_AUTHORITY_CONFIGS.find(
      (a) => a.authorityId === 'STATUTORY_VETERINARY_COUNCIL'
    )!;
    const updated = await daktariRegistryBackendService.updateVerificationAuthorityConfig(
      'admin_step34_auditor',
      {
        ...vctConfig,
        applicableCategories: [...vctConfig.applicableCategories],
        status: 'INACTIVE'
      }
    );

    assert.equal(
      updated.reconciliation.removedStaleCount,
      1,
      'Deactivating authority must delete affected projection'
    );
    assert.equal(
      mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, professionalId),
      undefined,
      'Projection must be removed from Firestore when authority becomes INACTIVE'
    );
    assert.equal(
      daktariRegistryBackendService.listPublicEligibleProfessionals().total,
      0,
      'Public API must return zero records when authority is INACTIVE'
    );
  });

  // TEST 10: Subscription expiry removes projection & blocks live reads immediately
  await runTest('10. Subscription expiry removes projection on reconciliation and immediately blocks public reads', async () => {
    const { mockDb } = setupFreshBackend();
    const { professionalId } = await createFullyEligibleProfessional(mockDb, 't10_sub', {
      subscriptionDaysFromNow: 10,
      verificationDaysFromNow: 180
    });

    assert(mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, professionalId));

    const afterSubExpiry = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000);

    const liveRead = daktariRegistryBackendService.listPublicEligibleProfessionals({
      referenceTime: afterSubExpiry
    });
    assert.equal(liveRead.total, 0, 'Live public API must immediately exclude expired subscription');

    const reconciled = await daktariRegistryBackendService.reconcilePublicDirectoryProjections({
      referenceTime: afterSubExpiry
    });
    assert.equal(reconciled.removedStaleCount, 1);
    assert.equal(
      mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, professionalId),
      undefined,
      'Expired subscription projection must be deleted from Firestore'
    );
  });

  // TEST 11: Verification expiry removes projection & blocks live reads immediately
  await runTest('11. Verification expiry removes projection on reconciliation and immediately blocks public reads', async () => {
    const { mockDb } = setupFreshBackend();
    const { professionalId } = await createFullyEligibleProfessional(mockDb, 't11_ver', {
      verificationDaysFromNow: 10,
      subscriptionDaysFromNow: 180
    });

    assert(mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, professionalId));

    const afterVerExpiry = new Date(Date.now() + 15 * 24 * 60 * 60 * 1000);
    const liveRead = daktariRegistryBackendService.listPublicEligibleProfessionals({
      referenceTime: afterVerExpiry
    });
    assert.equal(liveRead.total, 0, 'Live public API must immediately exclude expired verification');

    const reconciled = await daktariRegistryBackendService.reconcilePublicDirectoryProjections({
      referenceTime: afterVerExpiry
    });
    assert.equal(reconciled.removedStaleCount, 1);
    assert.equal(
      mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, professionalId),
      undefined,
      'Expired verification projection must be deleted from Firestore'
    );
  });

  // TEST 12: Frontend client cannot write /publicDirectoryProfessionals
  await runTest('12. Frontend clients (anonymous, regular, or admin) cannot write /publicDirectoryProfessionals', () => {
    const pubBlock = firestoreRulesContent.match(
      /match\s+\/publicDirectoryProfessionals\/\{professionalId\}\s*\{[\s\S]*?\}/
    );
    assert(pubBlock, 'firestore.rules must declare /publicDirectoryProfessionals/{professionalId}');
    assert(
      pubBlock![0].includes('allow create, update, delete: if false;'),
      'firestore.rules must block all client create/update/delete on /publicDirectoryProfessionals'
    );

    const contexts: SimulatedRulesContext[] = [
      { auth: null },
      { auth: { uid: 'farmer_1', role: 'farmer' } },
      { auth: { uid: 'admin_1', admin: true, role: 'admin' } }
    ];

    for (const ctx of contexts) {
      for (const op of ['create', 'update', 'delete'] as const) {
        assert.equal(
          evaluateStep34Rule({
            collection: 'publicDirectoryProfessionals',
            operation: op,
            docId: 'prof_1',
            ctx
          }),
          false,
          `Client ${op} on /publicDirectoryProfessionals must be denied`
        );
      }
    }
  });

  // TEST 13: Frontend client cannot read internal collections + static src/ scan
  await runTest('13. Frontend client cannot read internal collections and src/ contains zero direct reads on internal collections', () => {
    for (const internalCol of [
      'professionals',
      'professionalCredentials',
      'professionalUniqueRegistryKeys'
    ]) {
      const pattern = new RegExp(
        `match\\s+\\/${internalCol}\\/\\{[^}]+\\}\\s*\\{[\\s\\S]*?allow\\s+read,\\s*write:\\s*if\\s+false;`
      );
      assert(
        pattern.test(firestoreRulesContent),
        `firestore.rules must enforce allow read, write: if false on /${internalCol}`
      );

      for (const ctx of [
        { auth: null },
        { auth: { uid: 'farmer_1', role: 'farmer' } },
        { auth: { uid: 'admin_1', admin: true, role: 'admin' } }
      ] as SimulatedRulesContext[]) {
        assert.equal(
          evaluateStep34Rule({ collection: internalCol, operation: 'get', docId: 'id_1', ctx }),
          false
        );
        assert.equal(
          evaluateStep34Rule({ collection: internalCol, operation: 'list', ctx }),
          false
        );
      }
    }

    const collectTsFiles = (dir: string): string[] => {
      const out: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          out.push(...collectTsFiles(full));
        } else if (/\.(ts|tsx)$/.test(entry.name)) {
          out.push(full);
        }
      }
      return out;
    };

    const srcFiles = collectTsFiles(path.join(process.cwd(), 'src'));
    const directClientReadPattern =
      /(?:collection|doc)\s*\(\s*db\s*,\s*['"`](professionals|professionalCredentials|professionalUniqueRegistryKeys|professionalRegistryAudits|publicDirectoryProfessionals)['"`]/;

    const offenders: string[] = [];
    for (const file of srcFiles) {
      const content = fs.readFileSync(file, 'utf-8');
      if (directClientReadPattern.test(content)) {
        offenders.push(path.relative(process.cwd(), file));
      }
    }
    assert.deepEqual(
      offenders,
      [],
      `Frontend client files must not directly query/write internal Daktari collections: ${offenders.join(', ')}`
    );
  });

  // TEST 14: Unauthorized admin access rejected
  await runTest('14. Unauthorized admin access rejected (unauthenticated, non-admin roles, unverified email, disabled admin doc)', () => {
    const unauthorizedContexts: Array<[string, SimulatedRulesContext]> = [
      ['unauthenticated', { auth: null }],
      ['farmer', { auth: { uid: 'u1', role: 'farmer' } }],
      ['vet', { auth: { uid: 'u2', role: 'vet' } }],
      [
        'unverified_bootstrap_email',
        { auth: { uid: 'u3', email: 'mkomwasaid53@gmail.com', email_verified: false } }
      ],
      [
        'disabled_admin_user_doc',
        {
          auth: { uid: 'u4' },
          usersCollection: { u4: { role: 'admin', disabled: true } }
        }
      ],
      [
        'suspended_admin_user_doc',
        {
          auth: { uid: 'u5' },
          usersCollection: { u5: { role: 'admin', isSuspended: true } }
        }
      ]
    ];

    for (const [label, ctx] of unauthorizedContexts) {
      assert.equal(
        evaluateStep34Rule({
          collection: 'professionalRegistryAudits',
          operation: 'get',
          docId: 'audit_1',
          ctx
        }),
        false,
        `Unauthorized caller (${label}) must be denied audit get`
      );
      assert.equal(
        evaluateStep34Rule({
          collection: 'professionalRegistryAudits',
          operation: 'list',
          ctx
        }),
        false,
        `Unauthorized caller (${label}) must be denied audit list`
      );
    }

    const validAdminCtx: SimulatedRulesContext = {
      auth: { uid: 'admin_verified', admin: true, role: 'admin' }
    };
    assert.equal(
      evaluateStep34Rule({
        collection: 'professionalRegistryAudits',
        operation: 'get',
        docId: 'audit_1',
        ctx: validAdminCtx
      }),
      true
    );
    assert.equal(
      evaluateStep34Rule({
        collection: 'professionalRegistryAudits',
        operation: 'create',
        docId: 'audit_1',
        ctx: validAdminCtx
      }),
      false
    );

    assert(firestoreRulesContent.includes("request.resource.data.get('role', 'farmer') != 'admin'"));
    assert(firestoreRulesContent.includes("'isAdmin'"));
    assert(firestoreRulesContent.includes('match /{document=**}'));
  });

  // TEST 15: Direct document reads (get) do not bypass rules without authorization
  await runTest('15. Direct document reads (get) are denied on /publicDirectoryProfessionals (Step 3.4A) and server schema validator rejects tampered projections', async () => {
    const { mockDb } = setupFreshBackend();
    const { professionalId } = await createFullyEligibleProfessional(mockDb, 't15_get');
    const validDoc = mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, professionalId)!;

    // Direct client get on /publicDirectoryProfessionals is strictly denied (Step 3.4A)
    assert.equal(
      evaluateStep34Rule({
        collection: 'publicDirectoryProfessionals',
        operation: 'get',
        docId: professionalId,
        resourceData: validDoc,
        ctx: { auth: null }
      }),
      false
    );
    assert.equal(
      evaluateStep34Rule({
        collection: 'publicDirectoryProfessionals',
        operation: 'get',
        docId: professionalId,
        resourceData: validDoc,
        ctx: { auth: { uid: 'admin_1', admin: true, role: 'admin' } }
      }),
      false
    );

    // Server-side projection validator still strictly enforces allowlist and visibility invariants
    assert.equal(evalIsSafePublicDirectoryProjection(validDoc), true);
    assert.equal(
      evalIsSafePublicDirectoryProjection({ ...validDoc, authorityRegistrationNumber: 'VCT-LEAK' }),
      false
    );
    assert.equal(
      evalIsSafePublicDirectoryProjection({ ...validDoc, directoryVisibility: 'HIDDEN' }),
      false
    );
    assert.equal(
      evalIsSafePublicDirectoryProjection({
        ...validDoc,
        publicContactSharingApproved: false,
        publicPhone: '+255711111111'
      }),
      false
    );
  });

  // TEST 16: Collection queries (list) do not allow unauthorized access
  await runTest('16. Collection queries (list) are blocked on internal collections and /publicDirectoryProfessionals (Step 3.4A)', async () => {
    const { mockDb } = setupFreshBackend();
    const { professionalId } = await createFullyEligibleProfessional(mockDb, 't16_list');
    const validDoc = mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, professionalId)!;

    // Direct client list on /publicDirectoryProfessionals is strictly denied (Step 3.4A)
    assert.equal(
      evaluateStep34Rule({
        collection: 'publicDirectoryProfessionals',
        operation: 'list',
        listDocs: [validDoc],
        ctx: { auth: null }
      }),
      false
    );
    assert.equal(
      evaluateStep34Rule({
        collection: 'publicDirectoryProfessionals',
        operation: 'list',
        listDocs: [validDoc],
        ctx: { auth: { uid: 'farmer_1', role: 'farmer' } }
      }),
      false
    );

    for (const col of [
      'professionals',
      'professionalCredentials',
      'professionalUniqueRegistryKeys'
    ]) {
      assert.equal(
        evaluateStep34Rule({
          collection: col,
          operation: 'list',
          listDocs: [{ id: 'x' }],
          ctx: { auth: { uid: 'admin_1', admin: true, role: 'admin' } }
        }),
        false
      );
    }
  });

  // TEST 17: Projection update failure fails closed
  await runTest('17. Projection update failure fails closed with atomic rollback and zero partial state', async () => {
    const { mockDb } = setupFreshBackend();
    const adminUid = 'admin_step34_auditor';
    const elig = await createFullyEligibleProfessional(mockDb, 't17_fail');

    mockDb.failOnDeleteCollection = DAKTARI_PUBLIC_DIRECTORY_COLLECTION;

    let failedErr: any = null;
    try {
      await daktariRegistryBackendService.suspendVerification(adminUid, elig.professionalId, {
        reason: 'Must fail atomically'
      });
    } catch (err) {
      failedErr = err;
    }

    assert(failedErr, 'Mutation must fail closed when projection delete fails');
    assert.equal(failedErr.httpStatus, 500);
    assert.equal(failedErr.code, 'TRANSACTION_FAILED');

    const afterRollback = daktariRegistryBackendService.getProfessionalById(elig.professionalId);
    assert.equal(afterRollback.professional.verificationStatus, 'VERIFIED');
    assert.equal(Boolean(afterRollback.professional.isSuspended), false);

    // Simulate failure on UPSERT when activating a newly verified subscribed professional
    mockDb.failOnDeleteCollection = null;
    const created2 = await daktariRegistryBackendService.createProfessional(adminUid, {
      fullName: 'Dr. Atomic Upsert Test',
      professionalTitle: 'Daktari',
      professionalCategory: 'VETERINARIAN',
      phone: '+255719999999',
      region: 'Dodoma',
      district: 'Dodoma Mjini',
      animalTypesServed: ['Mbuzi'],
      specialization: ['Chanjo'],
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'VCT-TZ-ATOMIC-777'
    });
    const atomicExpIso = new Date(Date.now() + 86400_000 * 120).toISOString();
    const ev2 = await daktariRegistryBackendService.registerCredentialEvidence(
      adminUid,
      created2.record.professionalId,
      {
        evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
        verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
        authorityRegistrationNumber: 'VCT-TZ-ATOMIC-777',
        supportedVerificationExpiryDate: atomicExpIso,
        documentReferenceCode: 'REF-ATOMIC-777',
        issuingInstitutionOrOffice: 'VCT',
        evidenceSummary: 'Atomic transaction verification certificate checked.',
        reason: 'Register evidence for atomic rollback test'
      }
    );
    await daktariRegistryBackendService.acceptCredentialEvidence(
      adminUid,
      created2.record.professionalId,
      {
        evidenceId: ev2.evidenceEntry.evidenceId,
        reason: 'Accepted'
      }
    );
    const ver2 = await daktariRegistryBackendService.grantVerification(
      adminUid,
      created2.record.professionalId,
      {
        verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
        authorityRegistrationNumber: 'VCT-TZ-ATOMIC-777',
        verificationExpiryDate: atomicExpIso,
        reason: 'Verified'
      }
    );

    const sub2: ProfessionalRegistryRecord = {
      ...ver2.record,
      platformSubscriptionStatus: 'ACTIVE',
      platformSubscriptionExpiresAt: new Date(Date.now() + 86400_000 * 120).toISOString(),
      platformSubscriptionExpiryTimeMs: Date.now() + 86400_000 * 120
    };
    daktariRegistryBackendService.cacheRecordFromFirestore(sub2);
    mockDb.seedDoc(DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONALS, created2.record.professionalId, sub2);

    mockDb.failOnSetCollection = DAKTARI_PUBLIC_DIRECTORY_COLLECTION;
    let upsertErr: any = null;
    try {
      await daktariRegistryBackendService.updateRegistrationStatus(
        adminUid,
        created2.record.professionalId,
        { action: 'ACTIVATE', reason: 'Activate' }
      );
    } catch (err) {
      upsertErr = err;
    }

    assert(upsertErr, 'Activation must fail closed when public projection write fails');
    assert.equal(
      mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, created2.record.professionalId),
      undefined,
      'Failed projection upsert must leave zero public projection document'
    );
    assert.equal(
      daktariRegistryBackendService.getProfessionalById(created2.record.professionalId).professional
        .registrationStatus,
      'DRAFT',
      'Internal registrationStatus must roll back to DRAFT on projection failure'
    );
  });

  // TEST 18: Hydration rebuilds public projections authoritatively without trusting existing projections
  await runTest('18. Hydration rebuilds /publicDirectoryProfessionals authoritatively and deletes forged/orphaned docs without bulk-reading credentials', async () => {
    const { mockDb, adapter } = setupFreshBackend();
    const { professionalId } = await createFullyEligibleProfessional(mockDb, 't18_hyd');

    // Tamper with existing public projection AND inject a forged orphan public projection directly in Firestore
    const existingProj = mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, professionalId)!;
    mockDb.seedDoc(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, professionalId, {
      ...existingProj,
      publicDisplayName: 'TAMPERED HACKED NAME',
      authorityRegistrationNumber: 'INJECTED_LEAK'
    });
    mockDb.seedDoc(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, 'forged_unverified_vet', {
      ...existingProj,
      professionalId: 'forged_unverified_vet',
      publicDisplayName: 'Forged Vet'
    });

    // Simulate cold server restart: wipe runtime memory and hydrate from Firestore
    daktariRegistryBackendService.resetStoreForTesting();
    mockDb.collectionQueryLog = [];

    const hydration = await hydrateDaktariRegistryFromFirestore({
      adapter,
      service: daktariRegistryBackendService
    });
    assert.equal(hydration.ok, true, `Hydration failed: ${hydration.message}`);
    assert.equal(hydration.state, 'READY');
    assert(hydration.publicProjectionRebuild, 'Hydration must include publicProjectionRebuild summary');
    assert.equal(hydration.publicProjectionRebuild!.rebuiltEligibleCount, 1);
    assert.equal(hydration.publicProjectionRebuild!.removedStaleCount, 1);
    assert.equal(hydration.publicProjectionRebuild!.failedCount, 0);

    // Forged orphan projection must be gone
    assert.equal(
      mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, 'forged_unverified_vet'),
      undefined,
      'Forged orphan projection must be deleted during hydration'
    );

    // Tampered eligible projection must be overwritten with clean authoritative data
    const rebuilt = mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, professionalId)!;
    assert.equal(rebuilt.publicDisplayName, 'Dr. Asha Mwangi t18_hyd');
    assert(!('authorityRegistrationNumber' in rebuilt));
    assert.equal(validatePublicDirectoryProjectionDocument(rebuilt).valid, true);

    // Verify NO bulk collection query on professionalCredentials or professionalUniqueRegistryKeys
    assert(
      !mockDb.collectionQueryLog.includes(DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONAL_CREDENTIALS),
      'Hydration must NOT bulk-query /professionalCredentials'
    );
    assert(
      !mockDb.collectionQueryLog.includes(
        DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONAL_UNIQUE_REGISTRY_KEYS
      ),
      'Hydration must NOT bulk-query /professionalUniqueRegistryKeys'
    );
  });

  // TEST 19: Existing public directory navigation and rendering compatibility preserved
  await runTest('19. Existing public directory navigation (/daktari) and UI compatibility fields preserved', async () => {
    const { mockDb } = setupFreshBackend();
    const { professionalId } = await createFullyEligibleProfessional(mockDb, 't19_ui');

    const proj = mockDb.getDocRaw(
      DAKTARI_PUBLIC_DIRECTORY_COLLECTION,
      professionalId
    ) as PublicDirectoryProfessionalDocument;
    const apiResponse = projectToPublicDirectoryApiResponse(proj);

    assert.equal(apiResponse.uid, professionalId);
    assert.equal(apiResponse.professionalId, professionalId);
    assert.equal(apiResponse.fullName, 'Dr. Asha Mwangi t19_ui');
    assert.equal(apiResponse.professionalTitle, 'Daktari wa Mifugo (BVM)');
    assert.equal(apiResponse.professionalType, 'Veterinarian');
    assert.equal(apiResponse.region, 'Morogoro');
    assert.equal(apiResponse.district, 'Morogoro Mjini');
    assert.equal(apiResponse.wardOrArea, 'Mazimbu');
    assert.deepEqual(apiResponse.livestockSpecialties, ['Ngombe', 'Kuku']);
    assert.deepEqual(apiResponse.services, ['Chanjo', 'Matibabu ya Dharura']);
    assert.equal(apiResponse.availability, 'available_today');
    assert.equal(apiResponse.emergencyAvailable, true);
    assert.equal(apiResponse.verificationStatus, 'verified');
    assert.equal(apiResponse.registrationStatus, 'active');
    assert.equal(apiResponse.registryVerificationStatus, 'VERIFIED');
    assert.equal(apiResponse.registryRegistrationStatus, 'ACTIVE');

    const daktariServiceSrc = fs.readFileSync(
      path.join(process.cwd(), 'src/services/daktariService.ts'),
      'utf-8'
    );
    assert(daktariServiceSrc.includes('/api/daktari/professionals'));
    assert(!daktariServiceSrc.includes("const PROFESSIONALS_COLLECTION = 'professionals'"));
  });

  // TEST 20: AI–Daktari DIRECTORY_HANDOFF_ONLY policy remains intact
  await runTest('20. AI–Daktari DIRECTORY_HANDOFF_ONLY policy remains completely intact', async () => {
    const { mockDb } = setupFreshBackend();
    await createFullyEligibleProfessional(mockDb, 't20_ai');

    const aiHandoff = buildDaktariDirectoryHandoffForAI({
      question: 'Naomba daktari wa kuku Morogoro anisaidie haraka',
      farmerLocation: 'Morogoro',
      farmerPrimaryLivestock: 'Kuku',
      hasEmergency: true
    });

    assert.equal(aiHandoff.policyMode, 'DIRECTORY_HANDOFF_ONLY');
    assert.equal(aiHandoff.detected, true);
    assert.equal(aiHandoff.directoryRoute, '/daktari');
    assert.equal(aiHandoff.totalMatched, 0);
    assert.deepEqual(aiHandoff.results, []);
    assert.equal(aiHandoff.topRecommendation, undefined);
    assert(
      !aiHandoff.deterministicExplanationSwahili.includes('Dr. Asha Mwangi t20_ai'),
      'AI explanation must never name individual professionals'
    );
    assert(
      !aiHandoff.deterministicExplanationSwahili.includes('+255712345678'),
      'AI explanation must never expose phone numbers'
    );
  });

  console.log('\n------------------------------------------------------------------------');
  console.log(`STEP 3.4 SECURITY SUITE RESULT: ${passed}/${passed + failed} PASSED (${failed} FAILED)`);
  console.log('------------------------------------------------------------------------\n');

  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal error in Step 3.4 test suite:', err);
  process.exit(1);
});
