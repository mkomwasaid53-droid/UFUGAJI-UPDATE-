/**
 * Ufugaji Update — Daktari Mtaani Kwako V2.1
 * Phase 1C.1 — Step 3.4A Corrective: Public Directory Expiry & Direct Firestore Read Protection
 *
 * Automated Corrective Test Suite (12 Tests):
 *   1. Direct public Firestore document read on /publicDirectoryProfessionals is denied
 *   2. Direct public Firestore collection query on /publicDirectoryProfessionals is denied (no wildcard bypass)
 *   3. Client write/update/delete of /publicDirectoryProfessionals is denied
 *   4. Firebase Admin server adapter can still perform projection operations (read/list/upsert/delete/hydrate)
 *   5. Public API returns ONLY Option A eligible professionals (never trusts stale projection)
 *   6. Subscription expiry causes Public API to immediately exclude/reject professional even with stale projection
 *   7. Verification expiry causes Public API to immediately exclude/reject professional even with stale projection
 *   8. Authority changing to INACTIVE causes Public API to immediately exclude/reject professional even with stale projection
 *   9. Authority/category mismatch is immediately rejected by Public API even with stale projection
 *  10. Firestore unavailable returns HTTP 503 PERSISTENCE_UNAVAILABLE (never stale cached results)
 *  11. Public API list & detail responses never leak private fields
 *  12. Existing Daktari directory frontend routes exclusively through /api/daktari/professionals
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
import { hydrateDaktariRegistryFromFirestore } from '../src/services/daktariRegistryHydrationService';
import { DAKTARI_REGISTRY_COLLECTIONS } from '../src/services/daktariRegistryPersistenceFoundation';
import {
  DAKTARI_PUBLIC_DIRECTORY_COLLECTION,
  FORBIDDEN_PUBLIC_PROJECTION_FIELDS,
  validatePublicDirectoryProjectionDocument
} from '../src/services/daktariPublicProjectionService';
import { DEFAULT_VERIFICATION_AUTHORITY_CONFIGS } from '../src/services/daktariRegistryFoundation';
import type { ProfessionalRegistryRecord } from '../src/types/daktari';

// ============================================================================
// DETERMINISTIC TRANSACTIONAL MOCK FIRESTORE WITH FAULT INJECTION & LOGGING
// ============================================================================

class MockStep34AFirestore implements AdminFirestoreClientLike {
  public collections = new Map<string, Map<string, Record<string, any>>>();
  public collectionQueryLog: string[] = [];
  public docReadLog: string[] = [];
  public simulateUnavailableOnRead = false;
  public failReadOnCollection: string | null = null;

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

  private makeDocRef(collectionName: string, docId: string) {
    return {
      id: docId,
      path: `${collectionName}/${docId}`,
      get: async (): Promise<AdminFirestoreDocSnapshotLike> => {
        if (this.simulateUnavailableOnRead || this.failReadOnCollection === collectionName) {
          throw new Error(`SIMULATED_FIRESTORE_UNAVAILABLE_READ_${collectionName}`);
        }
        this.docReadLog.push(`${collectionName}/${docId}`);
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
        if (self.simulateUnavailableOnRead || self.failReadOnCollection === collectionPath) {
          throw new Error(`SIMULATED_FIRESTORE_UNAVAILABLE_QUERY_${collectionPath}`);
        }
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
        const [col, id] = String(docRef.path).replace(/^\/+/, '').split('/');
        const stored = this.collections.get(col)?.get(id);
        return {
          exists: stored !== undefined,
          id,
          data: () => (stored !== undefined ? structuredClone(stored) : undefined)
        };
      },
      set: (docRef: any, data: Record<string, any>) => {
        const [col, id] = String(docRef.path).replace(/^\/+/, '').split('/');
        pendingWrites.push({ op: 'set', col, id, data: structuredClone(data) });
      },
      delete: (docRef: any) => {
        const [col, id] = String(docRef.path).replace(/^\/+/, '').split('/');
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
// RULES PARSER & EVALUATOR FOR /publicDirectoryProfessionals
// ============================================================================

function parseFirestorePublicProjectionRule(rulesText: string): {
  blockText: string;
  deniesRead: boolean;
  deniesWrite: boolean;
  hasAnyWildcardReopening: boolean;
} {
  const match = rulesText.match(
    /match\s+\/publicDirectoryProfessionals\/\{professionalId\}\s*\{([\s\S]*?)\}/
  );
  const blockText = match ? match[1] : '';
  const deniesRead = /allow\s+read:\s*if\s+false;/.test(blockText);
  const deniesWrite =
    /allow\s+create,\s*update,\s*delete:\s*if\s+false;/.test(blockText) ||
    /allow\s+write:\s*if\s+false;/.test(blockText);

  // Parse top-level match blocks directly under `match /databases/{database}/documents`
  // (brace depth === 2) so nested subcollection wildcards under `/users/{uid}/aiConversations`
  // or `/chat/{chatId}` are not misclassified as root-level matches.
  let hasAnyWildcardReopening = false;
  let depth = 0;
  const lines = rulesText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const trimmed = line.trim();
    if (depth === 2 && trimmed.startsWith('match /')) {
      const m = trimmed.match(/^match\s+(\S+)\s*\{/);
      if (m) {
        const pattern = m[1];
        // Collect this block's full text until its closing brace
        let blockDepth = 0;
        const blockLines: string[] = [];
        for (let j = i; j < lines.length; j++) {
          blockLines.push(lines[j]);
          for (const ch of lines[j]) {
            if (ch === '{') blockDepth++;
            else if (ch === '}') blockDepth--;
          }
          if (blockDepth === 0) break;
        }
        const fullBlock = blockLines.join('\n');
        // Check if a top-level wildcard pattern could match `/publicDirectoryProfessionals/{professionalId}`
        const isRootWildcard =
          /^\/\{[^}]+\}/.test(pattern) && !pattern.includes('/messages/');
        if (isRootWildcard && !/allow\s+read,\s*write:\s*if\s+false;/.test(fullBlock)) {
          hasAnyWildcardReopening = true;
        }
      }
    }
    for (const ch of line) {
      if (ch === '{') depth++;
      else if (ch === '}') depth--;
    }
  }

  return { blockText, deniesRead, deniesWrite, hasAnyWildcardReopening };
}

function evaluateClientProjectionRule(
  rulesText: string,
  operation: 'get' | 'list' | 'create' | 'update' | 'delete',
  _caller: 'anonymous' | 'farmer' | 'admin'
): boolean {
  const parsed = parseFirestorePublicProjectionRule(rulesText);
  if (parsed.hasAnyWildcardReopening) return true;
  if (operation === 'get' || operation === 'list') {
    return !parsed.deniesRead;
  }
  return !parsed.deniesWrite;
}

// ============================================================================
// FIXTURE HELPER
// ============================================================================

async function createEligibleProfessionalInMockDb(
  mockDb: MockStep34AFirestore,
  suffix: string,
  opts?: {
    subscriptionDaysFromNow?: number;
    verificationDaysFromNow?: number;
  }
) {
  const adminUid = 'admin_step34a_auditor';
  const now = Date.now();
  const verificationExpiryIso = new Date(
    now + (opts?.verificationDaysFromNow ?? 365) * 24 * 60 * 60 * 1000
  ).toISOString();
  const subscriptionExpiryIso = new Date(
    now + (opts?.subscriptionDaysFromNow ?? 180) * 24 * 60 * 60 * 1000
  ).toISOString();

  const userId = `uid_private_34a_${suffix}`;
  registerTrustedServerUser({ uid: userId, role: 'vet', disabled: false });

  const created = await daktariRegistryBackendService.createProfessional(adminUid, {
    fullName: `Dr. Neema Kileo ${suffix}`,
    professionalTitle: 'Daktari wa Mifugo (BVM)',
    professionalCategory: 'VETERINARIAN',
    phone: '+255754112233',
    whatsapp: '+255754112233',
    publicContactSharingApproved: true,
    region: 'Arusha',
    district: 'Arusha Mjini',
    wardOrArea: 'Sakina',
    animalTypesServed: ['Ngombe', 'Mbuzi'],
    specialization: ['Chanjo', 'Upasuaji'],
    availability: 'available_today',
    emergencyAvailable: true,
    bio: 'Daktari mwenye uzoefu wa mifugo Arusha.',
    verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
    authorityRegistrationNumber: `VCT-34A-${suffix.toUpperCase()}-4421`
  });

  const professionalId = created.record.professionalId;

  const ev = await daktariRegistryBackendService.registerCredentialEvidence(
    adminUid,
    professionalId,
    {
      evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: `VCT-34A-${suffix.toUpperCase()}-4421`,
      supportedVerificationExpiryDate: verificationExpiryIso,
      documentReferenceCode: `SECRET-DOC-34A-${suffix}`,
      issuingInstitutionOrOffice: 'Veterinary Council of Tanzania',
      evidenceSummary: 'PRIVATE SUMMARY 34A: Verified original VCT certificate.',
      internalAdminNotes: 'PRIVATE ADMIN NOTE 34A: Do not expose publicly',
      reason: 'Registering Step 3.4A credential evidence'
    }
  );

  await daktariRegistryBackendService.acceptCredentialEvidence(adminUid, professionalId, {
    evidenceId: ev.evidenceEntry.evidenceId,
    reason: 'PRIVATE ACCEPTANCE 34A'
  });

  const verified = await daktariRegistryBackendService.grantVerification(
    adminUid,
    professionalId,
    {
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: `VCT-34A-${suffix.toUpperCase()}-4421`,
      verificationExpiryDate: verificationExpiryIso,
      reason: 'Verified against VCT register'
    }
  );

  const subscribed: ProfessionalRegistryRecord = {
    ...verified.record,
    userId,
    accountLinkStatus: 'LINKED',
    accountLinkedAt: new Date(now).toISOString(),
    accountLinkMethod: 'ONE_TIME_CODE',
    accountLinkedByActorUid: userId,
    platformSubscriptionStatus: 'ACTIVE',
    platformSubscriptionExpiresAt: subscriptionExpiryIso,
    platformSubscriptionExpiryTimeMs: Date.parse(subscriptionExpiryIso),
    platformSubscriptionPlanCode: 'PRIVATE_PLAN_34A'
  };
  daktariRegistryBackendService.cacheRecordFromFirestore(subscribed);
  mockDb.seedDoc(DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONALS, professionalId, subscribed);

  const activated = await daktariRegistryBackendService.updateRegistrationStatus(
    adminUid,
    professionalId,
    { action: 'ACTIVATE', reason: 'Activated for Step 3.4A test' }
  );

  return { professionalId, record: activated.record, userId };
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
  console.log('UFUGAJI UPDATE V2.1 — PHASE 1C.1 STEP 3.4A CORRECTIVE');
  console.log('PUBLIC DIRECTORY EXPIRY & DIRECT FIRESTORE READ PROTECTION TESTS (12)');
  console.log('========================================================================\n');

  const firestoreRulesText = fs.readFileSync(
    path.join(process.cwd(), 'firestore.rules'),
    'utf-8'
  );

  const setupFresh = () => {
    const mockDb = new MockStep34AFirestore();
    for (const auth of DEFAULT_VERIFICATION_AUTHORITY_CONFIGS) {
      mockDb.seedDoc(DAKTARI_REGISTRY_COLLECTIONS.VERIFICATION_AUTHORITIES, auth.authorityId, {
        ...auth,
        applicableCategories: [...auth.applicableCategories]
      });
    }
    const adapter = new DaktariFirestoreAdminPersistenceAdapter({
      firestore: mockDb,
      projectId: 'step34a-test-project'
    });
    clearTrustedServerUsers();
    daktariRegistryBackendService.resetStoreForTesting();
    daktariRegistryBackendService.setPersistenceAdapter(adapter);
    return { mockDb, adapter };
  };

  // TEST 1: Direct public Firestore document read is denied
  await runTest('1. Direct public Firestore document read (get) on /publicDirectoryProfessionals is denied', () => {
    const parsed = parseFirestorePublicProjectionRule(firestoreRulesText);
    assert.equal(parsed.deniesRead, true, 'firestore.rules must specify allow read: if false;');
    assert.equal(parsed.hasAnyWildcardReopening, false, 'No wildcard rule may re-open /publicDirectoryProfessionals');

    for (const caller of ['anonymous', 'farmer', 'admin'] as const) {
      assert.equal(
        evaluateClientProjectionRule(firestoreRulesText, 'get', caller),
        false,
        `Direct get must be denied for ${caller}`
      );
    }
  });

  // TEST 2: Direct public Firestore collection query is denied
  await runTest('2. Direct public Firestore collection query (list) on /publicDirectoryProfessionals is denied', () => {
    const parsed = parseFirestorePublicProjectionRule(firestoreRulesText);
    assert.equal(parsed.deniesRead, true);
    assert.equal(parsed.hasAnyWildcardReopening, false);

    for (const caller of ['anonymous', 'farmer', 'admin'] as const) {
      assert.equal(
        evaluateClientProjectionRule(firestoreRulesText, 'list', caller),
        false,
        `Direct list must be denied for ${caller}`
      );
    }
  });

  // TEST 3: Client write/update/delete of projection is denied
  await runTest('3. Client create/update/delete on /publicDirectoryProfessionals is denied', () => {
    const parsed = parseFirestorePublicProjectionRule(firestoreRulesText);
    assert.equal(parsed.deniesWrite, true, 'firestore.rules must deny create, update, delete');

    for (const caller of ['anonymous', 'farmer', 'admin'] as const) {
      for (const op of ['create', 'update', 'delete'] as const) {
        assert.equal(
          evaluateClientProjectionRule(firestoreRulesText, op, caller),
          false,
          `Client ${op} must be denied for ${caller}`
        );
      }
    }
  });

  // TEST 4: Firebase Admin server adapter can still perform projection operations
  await runTest('4. Firebase Admin server adapter continues performing projection upsert, get, list, delete, and hydration rebuild', async () => {
    const { mockDb, adapter } = setupFresh();
    const { professionalId } = await createEligibleProfessionalInMockDb(mockDb, 't4');

    // Adapter reads & lists projection
    const fetched = await adapter.getPublicDirectoryProjectionById(professionalId);
    assert(fetched, 'Admin adapter must read projection document');
    assert.equal(validatePublicDirectoryProjectionDocument(fetched).valid, true);

    const listed = await adapter.listPublicDirectoryProjectionsPaginated({ pageSize: 50 });
    assert.equal(listed.items.length, 1);
    assert.equal(listed.items[0].professionalId, professionalId);

    // Adapter deletes projection atomically
    const delRes = await adapter.syncPublicDirectoryProjectionAtomically(professionalId, {
      action: 'DELETE',
      reasons: ['STEP34A_TEST_DELETE']
    });
    assert.equal(delRes.ok, true);
    assert.equal(await adapter.getPublicDirectoryProjectionById(professionalId), null);

    // Hydration rebuilds projection authoritatively
    daktariRegistryBackendService.resetStoreForTesting();
    const hyd = await hydrateDaktariRegistryFromFirestore({
      adapter,
      service: daktariRegistryBackendService
    });
    assert.equal(hyd.ok, true);
    assert.equal(hyd.publicProjectionRebuild?.rebuiltEligibleCount, 1);
    assert(await adapter.getPublicDirectoryProjectionById(professionalId));
  });

  // TEST 5: Public API returns ONLY Option A eligible professionals and ignores stale projections
  await runTest('5. Authoritative Public API returns eligible professionals ONLY and never reads /publicDirectoryProfessionals as truth', async () => {
    const { mockDb } = setupFresh();
    const elig = await createEligibleProfessionalInMockDb(mockDb, 't5_ok');

    // Also create a draft/unverified record AND plant a forged/stale PUBLIC_ELIGIBLE projection for it
    const draft = await daktariRegistryBackendService.createProfessional('admin_step34a_auditor', {
      fullName: 'Dr. Unverified Draft',
      professionalTitle: 'Daktari',
      professionalCategory: 'VETERINARIAN',
      phone: '+255700111222',
      region: 'Arusha',
      district: 'Arusha Mjini',
      animalTypesServed: ['Kuku'],
      specialization: ['Ushauri']
    });
    const staleProjectionTemplate = mockDb.getDocRaw(
      DAKTARI_PUBLIC_DIRECTORY_COLLECTION,
      elig.professionalId
    )!;
    mockDb.seedDoc(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, draft.record.professionalId, {
      ...staleProjectionTemplate,
      professionalId: draft.record.professionalId,
      publicDisplayName: 'Dr. Unverified Draft'
    });

    mockDb.collectionQueryLog = [];
    const listRes = await daktariRegistryBackendService.listPublicEligibleProfessionalsAuthoritative();
    assert.equal(listRes.total, 1, 'Only the genuinely eligible professional must be returned');
    assert.equal(listRes.professionals[0].professionalId, elig.professionalId);

    // Confirm /publicDirectoryProfessionals was NEVER queried as truth during public API read
    assert(
      !mockDb.collectionQueryLog.includes(DAKTARI_PUBLIC_DIRECTORY_COLLECTION),
      'Public API must evaluate authoritative registry collections, never trust /publicDirectoryProfessionals'
    );

    // Direct detail read for eligible succeeds; direct detail read for unverified fails closed (403)
    const detailOk =
      await daktariRegistryBackendService.getPublicEligibleProfessionalByIdAuthoritative(
        elig.professionalId
      );
    assert.equal(detailOk.professionalId, elig.professionalId);

    let deniedErr: any = null;
    try {
      await daktariRegistryBackendService.getPublicEligibleProfessionalByIdAuthoritative(
        draft.record.professionalId
      );
    } catch (err) {
      deniedErr = err;
    }
    assert(deniedErr && deniedErr.httpStatus === 403 && deniedErr.code === 'PUBLIC_ACCESS_DENIED');
  });

  // TEST 6: Subscription expiry rejected immediately even with stale projection
  await runTest('6. Subscription expiry causes Public API to immediately reject professional even when stale projection still says PUBLIC_ELIGIBLE', async () => {
    const { mockDb } = setupFresh();
    const { professionalId } = await createEligibleProfessionalInMockDb(mockDb, 't6_sub', {
      subscriptionDaysFromNow: 5,
      verificationDaysFromNow: 180
    });

    // Confirm stale projection exists with directoryVisibility === 'PUBLIC_ELIGIBLE'
    const staleProj = mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, professionalId)!;
    assert.equal(staleProj.directoryVisibility, 'PUBLIC_ELIGIBLE');

    // Advance referenceTime past subscription expiry WITHOUT running reconciliation
    const afterSubExpiry = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);

    const listRes = await daktariRegistryBackendService.listPublicEligibleProfessionalsAuthoritative({
      referenceTime: afterSubExpiry
    });
    assert.equal(listRes.total, 0, 'List API must immediately exclude expired subscription');

    let detailErr: any = null;
    try {
      await daktariRegistryBackendService.getPublicEligibleProfessionalByIdAuthoritative(
        professionalId,
        { referenceTime: afterSubExpiry }
      );
    } catch (err) {
      detailErr = err;
    }
    assert(detailErr && detailErr.httpStatus === 403 && detailErr.code === 'PUBLIC_ACCESS_DENIED');
    // Stale projection is still sitting untouched in Firestore, proving security did NOT depend on reconciliation!
    assert.equal(
      mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, professionalId)?.directoryVisibility,
      'PUBLIC_ELIGIBLE'
    );
  });

  // TEST 7: Verification expiry rejected immediately even with stale projection
  await runTest('7. Verification expiry causes Public API to immediately reject professional even when stale projection still says PUBLIC_ELIGIBLE', async () => {
    const { mockDb } = setupFresh();
    const { professionalId } = await createEligibleProfessionalInMockDb(mockDb, 't7_ver', {
      verificationDaysFromNow: 5,
      subscriptionDaysFromNow: 180
    });

    assert.equal(
      mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, professionalId)?.directoryVisibility,
      'PUBLIC_ELIGIBLE'
    );

    const afterVerExpiry = new Date(Date.now() + 10 * 24 * 60 * 60 * 1000);

    const listRes = await daktariRegistryBackendService.listPublicEligibleProfessionalsAuthoritative({
      referenceTime: afterVerExpiry
    });
    assert.equal(listRes.total, 0, 'List API must immediately exclude expired verification');

    let detailErr: any = null;
    try {
      await daktariRegistryBackendService.getPublicEligibleProfessionalByIdAuthoritative(
        professionalId,
        { referenceTime: afterVerExpiry }
      );
    } catch (err) {
      detailErr = err;
    }
    assert(detailErr && detailErr.httpStatus === 403 && detailErr.code === 'PUBLIC_ACCESS_DENIED');
  });

  // TEST 8: Authority changing to INACTIVE in Firestore rejected immediately even with stale projection
  await runTest('8. Authority changing to INACTIVE in Firestore immediately rejects professional via Public API even with stale projection and zero reconciliation', async () => {
    const { mockDb } = setupFresh();
    const { professionalId } = await createEligibleProfessionalInMockDb(mockDb, 't8_auth');

    // Out-of-band Firestore authority change to INACTIVE (simulating another server instance or console update; NO reconciliation run)
    const existingAuth = mockDb.getDocRaw(
      DAKTARI_REGISTRY_COLLECTIONS.VERIFICATION_AUTHORITIES,
      'STATUTORY_VETERINARY_COUNCIL'
    )!;
    mockDb.seedDoc(
      DAKTARI_REGISTRY_COLLECTIONS.VERIFICATION_AUTHORITIES,
      'STATUTORY_VETERINARY_COUNCIL',
      { ...existingAuth, status: 'INACTIVE' }
    );

    // Confirm stale projection still sits untouched with PUBLIC_ELIGIBLE
    assert.equal(
      mockDb.getDocRaw(DAKTARI_PUBLIC_DIRECTORY_COLLECTION, professionalId)?.directoryVisibility,
      'PUBLIC_ELIGIBLE'
    );

    // Authoritative public API immediately reads live Firestore authority status and blocks exposure
    const listRes = await daktariRegistryBackendService.listPublicEligibleProfessionalsAuthoritative();
    assert.equal(listRes.total, 0, 'List API must immediately reject professional under INACTIVE authority');

    let detailErr: any = null;
    try {
      await daktariRegistryBackendService.getPublicEligibleProfessionalByIdAuthoritative(
        professionalId
      );
    } catch (err) {
      detailErr = err;
    }
    assert(detailErr && detailErr.httpStatus === 403 && detailErr.code === 'PUBLIC_ACCESS_DENIED');
  });

  // TEST 9: Authority/category mismatch rejected immediately even with stale projection
  await runTest('9. Authority/category mismatch in Firestore is immediately rejected by Public API even with stale projection', async () => {
    const { mockDb } = setupFresh();
    const { professionalId } = await createEligibleProfessionalInMockDb(mockDb, 't9_mismatch');

    // Remove VETERINARIAN from authority applicableCategories out-of-band in Firestore
    const existingAuth = mockDb.getDocRaw(
      DAKTARI_REGISTRY_COLLECTIONS.VERIFICATION_AUTHORITIES,
      'STATUTORY_VETERINARY_COUNCIL'
    )!;
    mockDb.seedDoc(
      DAKTARI_REGISTRY_COLLECTIONS.VERIFICATION_AUTHORITIES,
      'STATUTORY_VETERINARY_COUNCIL',
      { ...existingAuth, applicableCategories: ['LIVESTOCK_EXTENSION_OFFICER'] }
    );

    const listRes = await daktariRegistryBackendService.listPublicEligibleProfessionalsAuthoritative();
    assert.equal(listRes.total, 0, 'Authority/category mismatch must be excluded from list API');

    let detailErr: any = null;
    try {
      await daktariRegistryBackendService.getPublicEligibleProfessionalByIdAuthoritative(
        professionalId
      );
    } catch (err) {
      detailErr = err;
    }
    assert(detailErr && detailErr.httpStatus === 403 && detailErr.code === 'PUBLIC_ACCESS_DENIED');
  });

  // TEST 10: Firestore unavailable returns HTTP 503, NEVER stale cached results
  await runTest('10. Firestore unavailable returns HTTP 503 PERSISTENCE_UNAVAILABLE and never serves stale cached results', async () => {
    const { mockDb } = setupFresh();
    const { professionalId } = await createEligibleProfessionalInMockDb(mockDb, 't10_503');

    // Confirm working first
    const okBefore = await daktariRegistryBackendService.listPublicEligibleProfessionalsAuthoritative();
    assert.equal(okBefore.total, 1);

    // 10a. Simulate Firestore outage during authoritative list read
    mockDb.simulateUnavailableOnRead = true;
    let listErr: any = null;
    try {
      await daktariRegistryBackendService.listPublicEligibleProfessionalsAuthoritative();
    } catch (err) {
      listErr = err;
    }
    assert(listErr, 'Must throw on Firestore outage');
    assert.equal(listErr.httpStatus, 503);
    assert.equal(listErr.code, 'PERSISTENCE_UNAVAILABLE');

    // 10b. Even after outage, stale in-memory fallback must stay cleared & fail closed with 503
    let syncErr: any = null;
    try {
      daktariRegistryBackendService.listPublicEligibleProfessionals();
    } catch (err) {
      syncErr = err;
    }
    assert(syncErr && syncErr.httpStatus === 503);

    // 10c. Simulate credential lookup outage during detail read -> must also fail closed with 503
    const { mockDb: mockDb2 } = setupFresh();
    const { professionalId: profId2 } = await createEligibleProfessionalInMockDb(mockDb2, 't10_cred');
    mockDb2.failReadOnCollection = DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONAL_CREDENTIALS;

    let detailErr: any = null;
    try {
      await daktariRegistryBackendService.getPublicEligibleProfessionalByIdAuthoritative(profId2);
    } catch (err) {
      detailErr = err;
    }
    assert(detailErr && detailErr.httpStatus === 503 && detailErr.code === 'PERSISTENCE_UNAVAILABLE');

    // 10d. Null persistence adapter -> 503
    daktariRegistryBackendService.setPersistenceAdapter(null);
    let nullErr: any = null;
    try {
      await daktariRegistryBackendService.listPublicEligibleProfessionalsAuthoritative();
    } catch (err) {
      nullErr = err;
    }
    assert(nullErr && nullErr.httpStatus === 503 && nullErr.code === 'PERSISTENCE_UNAVAILABLE');
  });

  // TEST 11: Public profile responses never leak private fields
  await runTest('11. Authoritative Public API list and detail responses never leak private, credential, UID, audit, or subscription fields', async () => {
    const { mockDb } = setupFresh();
    const { professionalId, userId } = await createEligibleProfessionalInMockDb(mockDb, 't11_priv');

    const listRes = await daktariRegistryBackendService.listPublicEligibleProfessionalsAuthoritative();
    const detailRes =
      await daktariRegistryBackendService.getPublicEligibleProfessionalByIdAuthoritative(
        professionalId
      );
    const serialized = JSON.stringify({ listRes, detailRes });

    for (const forbiddenKey of FORBIDDEN_PUBLIC_PROJECTION_FIELDS) {
      assert(!(forbiddenKey in detailRes), `Forbidden key present in detail response: ${forbiddenKey}`);
      assert(
        !(forbiddenKey in listRes.professionals[0]),
        `Forbidden key present in list response: ${forbiddenKey}`
      );
    }

    for (const secretValue of [
      userId,
      'admin_step34a_auditor',
      'VCT-34A-T11_PRIV-4421',
      'SECRET-DOC-34A-t11_priv',
      'PRIVATE SUMMARY 34A',
      'PRIVATE ADMIN NOTE 34A',
      'PRIVATE ACCEPTANCE 34A',
      'PRIVATE_PLAN_34A'
    ]) {
      assert(!serialized.includes(secretValue), `Private secret value leaked: ${secretValue}`);
    }

    assert.equal(detailRes.uid, professionalId, 'uid alias must equal professionalId, never Firebase Auth UID');
  });

  // TEST 12: Existing Daktari directory frontend uses API exclusively with zero direct Firestore reads
  await runTest('12. Existing Daktari directory frontend uses /api/daktari/professionals exclusively with zero direct Firestore reads on directory collections', () => {
    const serverSrc = fs.readFileSync(path.join(process.cwd(), 'server.ts'), 'utf-8');
    assert(
      serverSrc.includes('listPublicEligibleProfessionalsAuthoritative'),
      'server.ts GET /api/daktari/professionals must invoke listPublicEligibleProfessionalsAuthoritative'
    );
    assert(
      serverSrc.includes('getPublicEligibleProfessionalByIdAuthoritative'),
      'server.ts GET /api/daktari/professionals/:professionalId must invoke getPublicEligibleProfessionalByIdAuthoritative'
    );

    const daktariServiceSrc = fs.readFileSync(
      path.join(process.cwd(), 'src/services/daktariService.ts'),
      'utf-8'
    );
    assert(daktariServiceSrc.includes('/api/daktari/professionals'));
    assert(
      !/(collection|doc)\s*\(\s*db\s*,\s*['"`](professionals|publicDirectoryProfessionals|professionalCredentials|professionalUniqueRegistryKeys)/.test(
        daktariServiceSrc
      ),
      'daktariService.ts must not directly query Firestore for directory collections'
    );

    // Scan entire src/ directory for any direct client read/snapshot on publicDirectoryProfessionals or internal collections
    const walkTs = (dir: string): string[] => {
      const files: string[] = [];
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) files.push(...walkTs(full));
        else if (/\.(ts|tsx)$/.test(entry.name)) files.push(full);
      }
      return files;
    };

    const offenders: string[] = [];
    const forbiddenClientQuery =
      /(?:collection|doc)\s*\(\s*db\s*,\s*['"`](publicDirectoryProfessionals|professionals|professionalCredentials|professionalUniqueRegistryKeys|professionalRegistryAudits)['"`]/;
    for (const f of walkTs(path.join(process.cwd(), 'src'))) {
      const src = fs.readFileSync(f, 'utf-8');
      if (forbiddenClientQuery.test(src)) {
        offenders.push(path.relative(process.cwd(), f));
      }
    }
    assert.deepEqual(offenders, [], `Unexpected direct client Firestore access found in: ${offenders.join(', ')}`);
  });

  console.log('\n------------------------------------------------------------------------');
  console.log(
    `STEP 3.4A CORRECTIVE SUITE RESULT: ${passed}/${passed + failed} PASSED (${failed} FAILED)`
  );
  console.log('------------------------------------------------------------------------\n');

  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Fatal error in Step 3.4A corrective test suite:', err);
  process.exit(1);
});
