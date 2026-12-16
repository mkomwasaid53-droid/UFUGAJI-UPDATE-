/**
 * Ufugaji Update — Daktari Mtaani Kwako V2.1
 * Phase 1C.1 — Step 3.3: Cold-Start Hydration & Authority Seeding Verification Tests
 *
 * Testing Boundary Disclosure:
 * - This environment does not provide a JVM for Firebase Firestore Emulator (`java` unavailable,
 *   `FIRESTORE_EMULATOR_HOST` unset) nor live GCP ADC credentials.
 * - Therefore, cursor pagination, transactional create-if-absent authority seeding,
 *   readiness transitions, and outage behavior are verified using a deterministic
 *   transactional Firestore mock (`MockPaginatedTransactionalFirestore`).
 * - Live Firestore cold-start latency, real Cloud Run ADC credentials, and distributed
 *   multi-instance cold-start races must still be verified in an Emulator / Cloud Run environment.
 *
 * Covers all 18 Step 3.3 verification criteria.
 * Run with: npx tsx tests/daktariRegistryPhase1C1Step3HydrationTests.ts
 */

import assert from 'node:assert/strict';
import {
  DaktariFirestoreAdminPersistenceAdapter,
  type AdminFirestoreClientLike,
  type AdminFirestoreCollectionRefLike,
  type AdminFirestoreDocRefLike,
  type AdminFirestoreDocSnapshotLike,
  type AdminFirestoreQueryDocSnapshotLike,
  type AdminFirestoreQueryLike,
  type AdminFirestoreQuerySnapshotLike,
  type AdminFirestoreTransactionLike
} from '../src/services/daktariFirestoreAdminAdapter';
import {
  CANONICAL_VERIFICATION_AUTHORITY_SEEDS,
  hydrateDaktariRegistryFromFirestore
} from '../src/services/daktariRegistryHydrationService';
import {
  DaktariRegistryBackendService,
  DaktariRegistryHttpError
} from '../src/services/daktariRegistryBackendService';
import {
  DAKTARI_REGISTRY_COLLECTIONS,
  DAKTARI_REGISTRY_COLLECTION_PATHS,
  buildProfessionalCredentialsDocumentPath,
  buildProfessionalDocumentPath,
  buildProfessionalUniqueRegistryKeyDocumentPath,
  buildVerificationAuthorityDocumentPath,
  generateProfessionalUniqueRegistryKey
} from '../src/services/daktariRegistryPersistenceFoundation';
import type {
  ProfessionalRegistryRecord,
  VerificationAuthorityConfig
} from '../src/types/daktari';

// ============================================================================
// DETERMINISTIC PAGINATED + TRANSACTIONAL FIRESTORE MOCK
// ============================================================================

class MockPaginatedTransactionalFirestore implements AdminFirestoreClientLike {
  public readonly store = new Map<string, Record<string, any>>();
  public readonly collectionQueryLog: Array<{ collection: string; pageSize: number }> = [];
  public failCollectionReadError: Error | null = null;
  public failTransactionError: Error | null = null;
  public failAfterQueryCount: number | null = null;
  private queryCounter = 0;

  private clone<T>(val: T): T {
    return JSON.parse(JSON.stringify(val));
  }

  public seedRawDoc(docPath: string, data: Record<string, any>): void {
    const normalized = docPath.startsWith('/') ? docPath : `/${docPath}`;
    this.store.set(normalized, this.clone(data));
  }

  public getRawDoc(docPath: string): Record<string, any> | undefined {
    const normalized = docPath.startsWith('/') ? docPath : `/${docPath}`;
    const data = this.store.get(normalized);
    return data ? this.clone(data) : undefined;
  }

  public listCollectionPaths(collectionName: string): string[] {
    const prefix = `/${collectionName}/`;
    return Array.from(this.store.keys())
      .filter((k) => k.startsWith(prefix))
      .sort();
  }

  public doc(documentPath: string): AdminFirestoreDocRefLike {
    const normalized = documentPath.startsWith('/') ? documentPath : `/${documentPath}`;
    return {
      path: normalized,
      get: async (): Promise<AdminFirestoreDocSnapshotLike> => {
        if (this.failTransactionError) throw this.failTransactionError;
        const data = this.store.get(normalized);
        const id = normalized.split('/').pop();
        return {
          id,
          exists: Boolean(data),
          data: () => (data ? this.clone(data) : undefined)
        };
      }
    };
  }

  public collection(collectionPath: string): AdminFirestoreCollectionRefLike {
    const cleanCollection = collectionPath.replace(/^\/+|\/+$/g, '');
    const self = this;

    const buildQuery = (state: {
      limitVal: number | null;
      startAfterId: string | null;
    }): AdminFirestoreQueryLike => ({
      orderBy(_fieldPath: string) {
        return buildQuery(state);
      },
      limit(limitNum: number) {
        return buildQuery({ ...state, limitVal: limitNum });
      },
      startAfter(...values: unknown[]) {
        const cursor = values[0] as AdminFirestoreQueryDocSnapshotLike | string | undefined;
        const cursorId =
          typeof cursor === 'string'
            ? cursor
            : cursor && typeof cursor === 'object' && typeof cursor.id === 'string'
            ? cursor.id
            : null;
        return buildQuery({ ...state, startAfterId: cursorId });
      },
      async get(): Promise<AdminFirestoreQuerySnapshotLike> {
        self.queryCounter += 1;
        self.collectionQueryLog.push({
          collection: cleanCollection,
          pageSize: state.limitVal ?? -1
        });

        if (self.failCollectionReadError) {
          throw self.failCollectionReadError;
        }
        if (self.failAfterQueryCount !== null && self.queryCounter > self.failAfterQueryCount) {
          throw new Error('SIMULATED_PAGINATION_MID_READ_FAILURE');
        }

        const prefix = `/${cleanCollection}/`;
        let entries = Array.from(self.store.entries())
          .filter(([k]) => k.startsWith(prefix))
          .map(([k, v]) => ({
            id: k.slice(prefix.length),
            data: v
          }))
          .sort((a, b) => a.id.localeCompare(b.id));

        if (state.startAfterId !== null) {
          entries = entries.filter((e) => e.id.localeCompare(state.startAfterId!) > 0);
        }

        if (state.limitVal !== null && state.limitVal >= 0) {
          entries = entries.slice(0, state.limitVal);
        }

        const docs: AdminFirestoreQueryDocSnapshotLike[] = entries.map((e) => ({
          id: e.id,
          data: () => self.clone(e.data)
        }));

        return {
          docs,
          empty: docs.length === 0
        };
      }
    });

    return {
      path: cleanCollection,
      ...buildQuery({ limitVal: null, startAfterId: null })
    };
  }

  public async runTransaction<T>(
    updateFunction: (transaction: AdminFirestoreTransactionLike) => Promise<T>
  ): Promise<T> {
    if (this.failTransactionError) {
      throw this.failTransactionError;
    }

    const stagedWrites = new Map<string, Record<string, any>>();
    let hasWritten = false;

    const tx: AdminFirestoreTransactionLike = {
      get: async (ref: AdminFirestoreDocRefLike): Promise<AdminFirestoreDocSnapshotLike> => {
        if (hasWritten) {
          throw new Error('Firestore transactions require all reads before writes.');
        }
        const existing = this.store.get(ref.path);
        const id = ref.path.split('/').pop();
        return {
          id,
          exists: Boolean(existing),
          data: () => (existing ? this.clone(existing) : undefined)
        };
      },
      set: (ref: AdminFirestoreDocRefLike, data: Record<string, any>) => {
        hasWritten = true;
        stagedWrites.set(ref.path, this.clone(data));
        return tx;
      }
    };

    const result = await updateFunction(tx);
    for (const [docPath, data] of stagedWrites.entries()) {
      this.store.set(docPath, this.clone(data));
    }
    return result;
  }
}

// ============================================================================
// FIXTURE BUILDERS & TEST RUNNER
// ============================================================================

function makeStoredProfessional(
  id: string,
  overrides?: Partial<ProfessionalRegistryRecord> & Record<string, any>
): Record<string, any> {
  return {
    professionalId: id,
    userId: null,
    fullName: `Dkt. Mtaalamu ${id}`,
    professionalTitle: 'Daktari wa Mifugo',
    professionalCategory: 'VETERINARIAN',
    legacyProfessionalType: 'Veterinarian',
    region: 'Arusha',
    district: 'Arusha Mjini',
    wardOrArea: 'Themi',
    locationDescription: 'Karibu na soko kuu',
    animalTypesServed: ["Ng'ombe wa Maziwa", 'Mbuzi'],
    specialization: ['Chanjo', 'Tiba'],
    emergencyAvailable: true,
    availability: 'available_today',
    phone: '+255712000100',
    whatsapp: '+255712000100',
    bio: 'Huduma bora za afya ya mifugo.',
    profileImage: '',
    verificationStatus: 'VERIFIED',
    registrationStatus: 'ACTIVE',
    verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
    authorityRegistrationNumber: `VCT-2026-${id}`,
    verifiedByAdminUid: 'admin_verifier_01',
    verifiedAt: '2026-06-01T00:00:00.000Z',
    verificationExpiryDate: '2027-12-31T00:00:00.000Z',
    verificationExpiryTimeMs: Date.parse('2027-12-31T00:00:00.000Z'),
    verificationEvidenceStatus: 'ACCEPTED',
    platformSubscriptionStatus: 'ACTIVE',
    platformSubscriptionExpiresAt: '2027-12-31T00:00:00.000Z',
    platformSubscriptionExpiryTimeMs: Date.parse('2027-12-31T00:00:00.000Z'),
    platformSubscriptionPlanCode: 'MONTHLY_3000',
    recordClassification: 'STANDARD_REGISTRY',
    isDemoRecord: false,
    isRestricted: false,
    authorityStatus: 'ACTIVE',
    createdAt: '2026-06-01T00:00:00.000Z',
    updatedAt: '2026-06-01T00:00:00.000Z',
    ...overrides
  };
}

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
  console.log('\n===========================================================================');
  console.log('UFUGAJI UPDATE V2.1 — PHASE 1C.1 STEP 3.3 HYDRATION & SEEDING TESTS');
  console.log('===========================================================================\n');

  // 1. Startup starts in INITIALIZING
  await runTest('1. Fresh registry startup begins in INITIALIZING state (ready === false)', () => {
    const service = new DaktariRegistryBackendService();
    const status = service.getReadinessStatus();
    assert.equal(status.state, 'INITIALIZING');
    assert.equal(status.ready, false);
    assert.equal(service.isRegistryReady(), false);

    // Wiring durable adapter with requireHydration: true keeps state in INITIALIZING
    const mockDb = new MockPaginatedTransactionalFirestore();
    const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
    service.setPersistenceAdapter(adapter, { requireHydration: true });
    assert.equal(service.getReadinessStatus().state, 'INITIALIZING');
    assert.equal(service.isRegistryReady(), false);
  });

  // 2. READY is announced only after hydration succeeds
  await runTest('2. READY state is announced only after authoritative hydration completes', async () => {
    const mockDb = new MockPaginatedTransactionalFirestore();
    mockDb.seedRawDoc(buildProfessionalDocumentPath('prof_h_01'), makeStoredProfessional('prof_h_01'));
    const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
    const service = new DaktariRegistryBackendService();
    service.setPersistenceAdapter(adapter, { requireHydration: true });

    const observedLogs: string[] = [];
    assert.equal(service.getReadinessStatus().state, 'INITIALIZING');

    const res = await hydrateDaktariRegistryFromFirestore({
      service,
      adapter,
      logger: (_lvl, msg) => observedLogs.push(msg)
    });

    assert.equal(res.ok, true);
    assert.equal(res.state, 'READY');
    assert.equal(service.getReadinessStatus().state, 'READY');
    assert.equal(service.isRegistryReady(), true);
    assert.ok(service.getReadinessStatus().lastHydratedAt);
    assert.ok(observedLogs.some((m) => m.includes('INITIALIZING')));
    assert.ok(observedLogs.some((m) => m.includes('READY')));
    // Logs must never leak registration numbers
    assert.equal(observedLogs.join(' ').includes('VCT-2026-prof_h_01'), false);
  });

  // 3. Hydration failure yields HYDRATION_FAILED
  await runTest('3. Unexpected hydration error transitions registry to HYDRATION_FAILED and clears stale cache', async () => {
    const mockDb = new MockPaginatedTransactionalFirestore();
    mockDb.failCollectionReadError = new Error('CORRUPT_INDEX_READ_ERROR');
    const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
    const service = new DaktariRegistryBackendService();
    service.setPersistenceAdapter(adapter, { requireHydration: true });
    // Pre-populate stale data to prove failed hydration wipes it
    service.cacheRecordFromFirestore(makeStoredProfessional('stale_prof_01'));

    const res = await hydrateDaktariRegistryFromFirestore({
      service,
      adapter,
      seedAuthorities: false,
      logger: () => {}
    });

    assert.equal(res.ok, false);
    assert.equal(res.state, 'HYDRATION_FAILED');
    assert.equal(service.getReadinessStatus().state, 'HYDRATION_FAILED');
    assert.equal(service.isRegistryReady(), false);
    assert.equal(service.listProfessionals().total, 0);
  });

  // 4. Firestore unavailable yields UNAVAILABLE
  await runTest('4. Missing or unavailable Firestore Admin adapter transitions registry to UNAVAILABLE', async () => {
    const service = new DaktariRegistryBackendService();
    const unreadyAdapter = new DaktariFirestoreAdminPersistenceAdapter({
      firestore: null,
      mode: 'UNAVAILABLE'
    });

    const res = await hydrateDaktariRegistryFromFirestore({
      service,
      adapter: unreadyAdapter,
      logger: () => {}
    });

    assert.equal(res.ok, false);
    assert.equal(res.state, 'UNAVAILABLE');
    assert.equal(service.getReadinessStatus().state, 'UNAVAILABLE');
    assert.equal(service.isRegistryReady(), false);

    // Also test gRPC 14 UNAVAILABLE during read
    const outageDb = new MockPaginatedTransactionalFirestore();
    const outageErr: any = new Error('14 UNAVAILABLE: Firestore offline');
    outageErr.code = 14;
    outageDb.failCollectionReadError = outageErr;
    const outageAdapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: outageDb });

    const resOutage = await hydrateDaktariRegistryFromFirestore({
      service,
      adapter: outageAdapter,
      seedAuthorities: false,
      logger: () => {}
    });
    assert.equal(resOutage.ok, false);
    assert.equal(resOutage.state, 'UNAVAILABLE');
    assert.equal(service.getReadinessStatus().state, 'UNAVAILABLE');
  });

  // 5. Registry requests before READY do not use stale memory
  await runTest('5. Public reads and mutations before READY (INITIALIZING / HYDRATION_FAILED / UNAVAILABLE) return HTTP 503 and never serve stale memory', async () => {
    const mockDb = new MockPaginatedTransactionalFirestore();
    const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
    const service = new DaktariRegistryBackendService();
    service.setPersistenceAdapter(adapter, { requireHydration: true });
    // Even if stale memory had a record, INITIALIZING must block it with 503
    service.cacheRecordFromFirestore(makeStoredProfessional('stale_pre_ready'));

    assert.throws(
      () => service.listPublicEligibleProfessionals(),
      (err: any) =>
        err instanceof DaktariRegistryHttpError &&
        err.statusCode === 503 &&
        err.code === 'REGISTRY_INITIALIZING'
    );
    assert.throws(
      () => service.getPublicEligibleProfessionalById('stale_pre_ready'),
      (err: any) =>
        err instanceof DaktariRegistryHttpError &&
        err.statusCode === 503 &&
        err.code === 'REGISTRY_INITIALIZING'
    );
    await assert.rejects(
      () =>
        service.createProfessional('admin_01', {
          fullName: 'Dkt. Blocked Init',
          professionalCategory: 'VETERINARIAN',
          region: 'Arusha',
          district: 'Arusha Mjini',
          phone: '+255712111222'
        }),
      (err: any) =>
        err instanceof DaktariRegistryHttpError &&
        err.statusCode === 503 &&
        err.code === 'REGISTRY_INITIALIZING'
    );

    // HYDRATION_FAILED also blocks with 503 REGISTRY_HYDRATION_FAILED
    service.setReadinessState('HYDRATION_FAILED');
    assert.throws(
      () => service.listPublicEligibleProfessionals(),
      (err: any) =>
        err instanceof DaktariRegistryHttpError &&
        err.statusCode === 503 &&
        err.code === 'REGISTRY_HYDRATION_FAILED'
    );
  });

  // 6. Hydration restores professional records from Firestore (simulated server restart)
  await runTest('6. Cold-start hydration restores professional records from Firestore after server restart', async () => {
    const mockDb = new MockPaginatedTransactionalFirestore();
    const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });

    // Server Instance 1 writes a professional via Firestore Admin transaction
    const instance1 = new DaktariRegistryBackendService();
    instance1.setPersistenceAdapter(adapter);
    const created = await instance1.createProfessional('admin_restart_01', {
      fullName: 'Dkt. Rehema Juma',
      professionalCategory: 'VETERINARIAN',
      region: 'Morogoro',
      district: 'Morogoro Mjini',
      phone: '+255713555001',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: 'VCT-2026-RST1'
    });

    // Server Instance 2 starts completely empty (simulated cold restart)
    const instance2 = new DaktariRegistryBackendService();
    instance2.setPersistenceAdapter(adapter, { requireHydration: true });
    assert.equal(instance2.listProfessionals().total, 0);

    const hydRes = await hydrateDaktariRegistryFromFirestore({
      service: instance2,
      adapter,
      logger: () => {}
    });

    assert.equal(hydRes.ok, true);
    assert.equal(hydRes.hydratedProfessionalCount, 1);
    const restored = instance2.getProfessionalById(created.record.professionalId).professional;
    assert.equal(restored.professionalId, created.record.professionalId);
    assert.equal(restored.fullName, 'Dkt. Rehema Juma');
    assert.equal(restored.authorityRegistrationNumber, 'VCT-2026-RST1');
    assert.equal(restored.verificationStatus, 'UNVERIFIED');
    assert.equal(restored.registrationStatus, 'DRAFT');
  });

  // 7. Hydration restores authority configurations from Firestore
  await runTest('7. Cold-start hydration restores authoritative /verificationAuthorities configurations from Firestore', async () => {
    const mockDb = new MockPaginatedTransactionalFirestore();
    const adminConfiguredVct: VerificationAuthorityConfig = {
      authorityId: 'STATUTORY_VETERINARY_COUNCIL',
      displayName: 'Veterinary Council (Admin Approved)',
      displayNameSw: 'Baraza la Madaktari wa Mifugo (Limeidhinishwa na Admin)',
      authorityType: 'STATUTORY_COUNCIL',
      applicableCategories: ['VETERINARIAN'],
      requiresRegistrationNumber: true,
      requiresExpiryDate: true,
      officialReferenceUrl: 'https://registry.example.tz/vct',
      status: 'ACTIVE'
    };
    mockDb.seedRawDoc(
      buildVerificationAuthorityDocumentPath('STATUTORY_VETERINARY_COUNCIL'),
      adminConfiguredVct
    );

    const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
    const service = new DaktariRegistryBackendService();
    service.setPersistenceAdapter(adapter, { requireHydration: true });

    const res = await hydrateDaktariRegistryFromFirestore({
      service,
      adapter,
      logger: () => {}
    });

    assert.equal(res.ok, true);
    assert.equal(res.hydratedAuthorityCount, CANONICAL_VERIFICATION_AUTHORITY_SEEDS.length);
    const authorities = service.getVerificationAuthorities();
    const vct = authorities.find((a) => a.authorityId === 'STATUTORY_VETERINARY_COUNCIL');
    const para = authorities.find((a) => a.authorityId === 'PARAPROFESSIONAL_REGULATORY_AUTHORITY');
    assert.ok(vct && vct.status === 'ACTIVE' && vct.officialReferenceUrl === 'https://registry.example.tz/vct');
    assert.ok(para && para.status === 'UNCONFIGURED' && para.officialReferenceUrl === null);
  });

  // 8. Hydration is idempotent
  await runTest('8. Running hydration repeatedly is strictly idempotent with zero duplicate records or state mutations', async () => {
    const mockDb = new MockPaginatedTransactionalFirestore();
    mockDb.seedRawDoc(buildProfessionalDocumentPath('prof_idem_01'), makeStoredProfessional('prof_idem_01'));
    mockDb.seedRawDoc(buildProfessionalDocumentPath('prof_idem_02'), makeStoredProfessional('prof_idem_02'));

    const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
    const service = new DaktariRegistryBackendService();
    service.setPersistenceAdapter(adapter, { requireHydration: true });

    const run1 = await hydrateDaktariRegistryFromFirestore({ service, adapter, logger: () => {} });
    const snapshotAfterRun1 = JSON.stringify(service.listProfessionals().professionals);
    const authoritiesAfterRun1 = JSON.stringify(service.getVerificationAuthorities());

    const run2 = await hydrateDaktariRegistryFromFirestore({ service, adapter, logger: () => {} });
    const run3 = await hydrateDaktariRegistryFromFirestore({ service, adapter, logger: () => {} });

    assert.equal(run1.ok && run2.ok && run3.ok, true);
    assert.equal(run2.seededAuthorityIds.length, 0);
    assert.equal(run3.seededAuthorityIds.length, 0);
    assert.equal(service.listProfessionals().total, 2);
    assert.equal(JSON.stringify(service.listProfessionals().professionals), snapshotAfterRun1);
    assert.equal(JSON.stringify(service.getVerificationAuthorities()), authoritiesAfterRun1);
  });

  // 9. Pagination reads all records across multiple pages
  await runTest('9. Cursor pagination reads all /professionals and /verificationAuthorities across multiple pages', async () => {
    const mockDb = new MockPaginatedTransactionalFirestore();
    for (let i = 1; i <= 5; i += 1) {
      const id = `prof_page_0${i}`;
      mockDb.seedRawDoc(buildProfessionalDocumentPath(id), makeStoredProfessional(id));
    }

    const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
    const service = new DaktariRegistryBackendService();
    service.setPersistenceAdapter(adapter, { requireHydration: true });

    const res = await hydrateDaktariRegistryFromFirestore({
      service,
      adapter,
      pageSize: 2, // 5 professionals -> 3 pages; 4 authorities -> 2 pages
      logger: () => {}
    });

    assert.equal(res.ok, true);
    assert.equal(res.hydratedProfessionalCount, 5);
    assert.equal(res.professionalPagesRead, 3);
    assert.equal(res.hydratedAuthorityCount, 4);
    assert.equal(res.authorityPagesRead, 2);
    assert.equal(service.listProfessionals().total, 5);
  });

  // 10. Private credentials do not leak into public runtime objects
  await runTest('10. Hydration does not bulk-read /professionalCredentials and strips any private credential fields from runtime objects', async () => {
    const mockDb = new MockPaginatedTransactionalFirestore();
    // Seed a professional doc containing accidental private fields + separate private credential doc
    mockDb.seedRawDoc(
      buildProfessionalDocumentPath('prof_priv_01'),
      makeStoredProfessional('prof_priv_01', {
        internalAdminNotes: 'TOP SECRET ADMIN NOTE',
        documentReferenceCode: 'CERT/PRIVATE/999',
        evidenceEntries: [{ evidenceId: 'ev_leak_01' }]
      })
    );
    mockDb.seedRawDoc(buildProfessionalCredentialsDocumentPath('prof_priv_01'), {
      professionalId: 'prof_priv_01',
      currentEvidenceId: 'ev_01',
      evidenceStatus: 'ACCEPTED',
      evidenceEntries: [{ evidenceId: 'ev_01', documentReferenceCode: 'PRIVATE-CRED-DOC-01' }],
      internalAdminNotes: 'CONFIDENTIAL CREDENTIAL RECORD',
      updatedByAdminUid: 'admin_01',
      updatedAt: '2026-06-01T00:00:00.000Z'
    });

    const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
    const service = new DaktariRegistryBackendService();
    service.setPersistenceAdapter(adapter, { requireHydration: true });

    const res = await hydrateDaktariRegistryFromFirestore({ service, adapter, logger: () => {} });
    assert.equal(res.ok, true);

    // /professionalCredentials collection was NEVER queried during hydration
    const queriedCollections = new Set(mockDb.collectionQueryLog.map((q) => q.collection));
    assert.equal(queriedCollections.has(DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONAL_CREDENTIALS), false);
    assert.equal(
      queriedCollections.has(DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONAL_UNIQUE_REGISTRY_KEYS),
      false
    );

    const hydratedProf = service.getProfessionalById('prof_priv_01').professional as Record<string, any>;
    assert.equal('internalAdminNotes' in hydratedProf, false);
    assert.equal('documentReferenceCode' in hydratedProf, false);
    assert.equal('evidenceEntries' in hydratedProf, false);
    assert.equal(JSON.stringify(hydratedProf).includes('TOP SECRET ADMIN NOTE'), false);
    assert.equal(JSON.stringify(hydratedProf).includes('CONFIDENTIAL CREDENTIAL RECORD'), false);
  });

  // 11. Unique key hashes never leak into public responses
  await runTest('11. Unique key hashes are stripped during hydration and never appear in public responses', async () => {
    const mockDb = new MockPaginatedTransactionalFirestore();
    const keyRes = generateProfessionalUniqueRegistryKey({
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      professionalCategory: 'VETERINARIAN',
      authorityRegistrationNumber: 'VCT-2026-HASH1'
    });
    assert.equal(keyRes.ok, true);
    if (!keyRes.ok) return;

    // Seed active admin-approved authority so record is eligible when policy skips credential store check
    mockDb.seedRawDoc(buildVerificationAuthorityDocumentPath('STATUTORY_VETERINARY_COUNCIL'), {
      authorityId: 'STATUTORY_VETERINARY_COUNCIL',
      displayName: 'Statutory Veterinary Council',
      displayNameSw: 'Baraza la Madaktari',
      authorityType: 'STATUTORY_COUNCIL',
      applicableCategories: ['VETERINARIAN'],
      requiresRegistrationNumber: true,
      requiresExpiryDate: true,
      officialReferenceUrl: null,
      status: 'ACTIVE'
    });
    mockDb.seedRawDoc(
      buildProfessionalDocumentPath('prof_hash_01'),
      makeStoredProfessional('prof_hash_01', {
        authorityRegistrationNumber: 'VCT-2026-HASH1',
        keyHash: keyRes.keyHash,
        uniqueKeyId: keyRes.documentId
      })
    );
    mockDb.seedRawDoc(buildProfessionalUniqueRegistryKeyDocumentPath(keyRes.documentId), {
      keyId: keyRes.documentId,
      keyHash: keyRes.keyHash,
      professionalId: 'prof_hash_01',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      professionalCategory: 'VETERINARIAN',
      status: 'ACTIVE',
      createdAt: '2026-06-01T00:00:00.000Z',
      updatedAt: '2026-06-01T00:00:00.000Z'
    });

    const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
    const service = new DaktariRegistryBackendService();
    service.setPersistenceAdapter(adapter, { requireHydration: true });

    await hydrateDaktariRegistryFromFirestore({ service, adapter, logger: () => {} });

    const publicList = service.listPublicEligibleProfessionals({
      referenceTime: '2026-07-01T00:00:00.000Z',
      policy: { requireAcceptedEvidence: false }
    });
    assert.equal(publicList.total, 1);
    const publicJson = JSON.stringify(publicList);
    assert.equal(publicJson.includes(keyRes.keyHash), false);
    assert.equal(publicJson.includes('uniqueKeyId'), false);
    assert.equal(publicJson.includes('keyHash'), false);
  });

  // 12. Authority seeding creates missing records only
  await runTest('12. Safe authority seeding creates missing /verificationAuthorities records only', async () => {
    const mockDb = new MockPaginatedTransactionalFirestore();
    mockDb.seedRawDoc(buildVerificationAuthorityDocumentPath('STATUTORY_VETERINARY_COUNCIL'), {
      authorityId: 'STATUTORY_VETERINARY_COUNCIL',
      displayName: 'Existing Authority',
      displayNameSw: 'Mamlaka Iliyopo',
      authorityType: 'STATUTORY_COUNCIL',
      applicableCategories: ['VETERINARIAN'],
      requiresRegistrationNumber: true,
      requiresExpiryDate: true,
      officialReferenceUrl: null,
      status: 'INACTIVE'
    });

    const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
    const seedRes = await adapter.seedVerificationAuthoritiesIfAbsent(
      CANONICAL_VERIFICATION_AUTHORITY_SEEDS
    );

    assert.equal(seedRes.ok, true);
    if (seedRes.ok) {
      assert.deepEqual(seedRes.existingAuthorityIds, ['STATUTORY_VETERINARY_COUNCIL']);
      assert.equal(seedRes.createdAuthorityIds.length, 3);
      assert.equal(seedRes.createdAuthorityIds.includes('STATUTORY_VETERINARY_COUNCIL'), false);
      assert.equal(
        mockDb.listCollectionPaths(DAKTARI_REGISTRY_COLLECTIONS.VERIFICATION_AUTHORITIES).length,
        4
      );
    }
  });

  // 13. Authority seeding never overwrites existing admin configuration
  await runTest('13. Authority seeding never overwrites existing admin-configured status, URL, or display metadata', async () => {
    const mockDb = new MockPaginatedTransactionalFirestore();
    const customAdminAuthority: VerificationAuthorityConfig = {
      authorityId: 'MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY',
      displayName: 'Custom Admin Ministry Registry',
      displayNameSw: 'Usajili Maalum wa Ugani',
      authorityType: 'MINISTRY_DEPARTMENT',
      applicableCategories: ['LIVESTOCK_EXTENSION_OFFICER'],
      requiresRegistrationNumber: true,
      requiresExpiryDate: false,
      officialReferenceUrl: 'https://admin-verified.example.tz/extension',
      status: 'ACTIVE'
    };
    mockDb.seedRawDoc(
      buildVerificationAuthorityDocumentPath('MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY'),
      customAdminAuthority
    );

    const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
    const seedRes = await adapter.seedVerificationAuthoritiesIfAbsent(
      CANONICAL_VERIFICATION_AUTHORITY_SEEDS
    );

    assert.equal(seedRes.ok, true);
    const stored = mockDb.getRawDoc(
      buildVerificationAuthorityDocumentPath('MINISTRY_LIVESTOCK_EXTENSION_AUTHORITY')
    );
    assert.deepEqual(stored, customAdminAuthority);
  });

  // 14. Newly seeded authorities never start ACTIVE
  await runTest('14. Newly seeded authorities always start UNCONFIGURED (never ACTIVE) with null officialReferenceUrl', async () => {
    const mockDb = new MockPaginatedTransactionalFirestore();
    const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });

    // Even if a caller mistakenly passes status: 'ACTIVE' in a seed object, adapter forces non-active default
    const tamperedSeeds = CANONICAL_VERIFICATION_AUTHORITY_SEEDS.map((s) => ({
      ...s,
      status: 'ACTIVE' as const,
      officialReferenceUrl: 'https://fabricated-partnership.example.gov'
    }));

    const seedRes = await adapter.seedVerificationAuthoritiesIfAbsent(tamperedSeeds);
    assert.equal(seedRes.ok, true);

    for (const seed of CANONICAL_VERIFICATION_AUTHORITY_SEEDS) {
      assert.equal(seed.status, 'UNCONFIGURED');
      assert.equal(seed.officialReferenceUrl, null);

      const stored = mockDb.getRawDoc(buildVerificationAuthorityDocumentPath(seed.authorityId));
      assert.ok(stored);
      assert.notEqual(stored.status, 'ACTIVE');
      assert.equal(stored.status, 'UNCONFIGURED');
      assert.equal(stored.officialReferenceUrl, null);
    }
  });

  // 15. Multiple startup attempts do not create duplicate authority records
  await runTest('15. Multiple sequential and concurrent startup hydrations create zero duplicate authority records', async () => {
    const mockDb = new MockPaginatedTransactionalFirestore();
    const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
    const serviceA = new DaktariRegistryBackendService();
    const serviceB = new DaktariRegistryBackendService();
    serviceA.setPersistenceAdapter(adapter, { requireHydration: true });
    serviceB.setPersistenceAdapter(adapter, { requireHydration: true });

    const [resA, resB] = await Promise.all([
      hydrateDaktariRegistryFromFirestore({ service: serviceA, adapter, logger: () => {} }),
      hydrateDaktariRegistryFromFirestore({ service: serviceB, adapter, logger: () => {} })
    ]);
    const resC = await hydrateDaktariRegistryFromFirestore({
      service: serviceA,
      adapter,
      logger: () => {}
    });

    assert.equal(resA.ok && resB.ok && resC.ok, true);
    assert.equal(
      mockDb.listCollectionPaths(DAKTARI_REGISTRY_COLLECTIONS.VERIFICATION_AUTHORITIES).length,
      CANONICAL_VERIFICATION_AUTHORITY_SEEDS.length
    );
    assert.equal(resC.seededAuthorityIds.length, 0);
  });

  // 16. Firestore outage after startup does not fall back to stale memory
  await runTest('16. Post-startup Firestore outage transitions registry to UNAVAILABLE and clears stale memory instead of serving stale data', async () => {
    const mockDb = new MockPaginatedTransactionalFirestore();
    mockDb.seedRawDoc(buildVerificationAuthorityDocumentPath('STATUTORY_VETERINARY_COUNCIL'), {
      authorityId: 'STATUTORY_VETERINARY_COUNCIL',
      displayName: 'Approved Council',
      displayNameSw: 'Baraza',
      authorityType: 'STATUTORY_COUNCIL',
      applicableCategories: ['VETERINARIAN'],
      requiresRegistrationNumber: true,
      requiresExpiryDate: true,
      officialReferenceUrl: null,
      status: 'ACTIVE'
    });
    mockDb.seedRawDoc(buildProfessionalDocumentPath('prof_live_01'), makeStoredProfessional('prof_live_01'));

    const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
    const service = new DaktariRegistryBackendService();
    service.setPersistenceAdapter(adapter, { requireHydration: true });

    const hyd = await hydrateDaktariRegistryFromFirestore({ service, adapter, logger: () => {} });
    assert.equal(hyd.ok, true);
    assert.equal(
      service.listPublicEligibleProfessionals({
        referenceTime: '2026-07-01T00:00:00.000Z',
        policy: { requireAcceptedEvidence: false }
      }).total,
      1
    );

    // Simulate Firestore outage after startup
    const outageErr: any = new Error('14 UNAVAILABLE: Firestore outage mid-flight');
    outageErr.code = 14;
    mockDb.failTransactionError = outageErr;

    await assert.rejects(
      () =>
        service.createProfessional('admin_01', {
          fullName: 'Dkt. During Outage',
          professionalCategory: 'VETERINARIAN',
          region: 'Arusha',
          district: 'Arusha Mjini',
          phone: '+255712999000'
        }),
      (err: any) =>
        err instanceof DaktariRegistryHttpError &&
        err.statusCode === 503 &&
        err.code === 'PERSISTENCE_UNAVAILABLE'
    );

    // Registry is now UNAVAILABLE and stale memory CANNOT be served on public directory reads
    assert.equal(service.getReadinessStatus().state, 'UNAVAILABLE');
    assert.throws(
      () =>
        service.listPublicEligibleProfessionals({
          referenceTime: '2026-07-01T00:00:00.000Z',
          policy: { requireAcceptedEvidence: false }
        }),
      (err: any) =>
        err instanceof DaktariRegistryHttpError &&
        err.statusCode === 503 &&
        err.code === 'PERSISTENCE_UNAVAILABLE'
    );
  });

  // 17. Public eligibility remains fail-closed if authority is not approved/ACTIVE
  await runTest('17. Public eligibility stays fail-closed when hydrated authority is UNCONFIGURED or INACTIVE', async () => {
    const mockDb = new MockPaginatedTransactionalFirestore();
    // Do NOT pre-approve any authority -> seeding creates them as UNCONFIGURED
    mockDb.seedRawDoc(
      buildProfessionalDocumentPath('prof_unapproved_auth'),
      makeStoredProfessional('prof_unapproved_auth')
    );

    const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
    const service = new DaktariRegistryBackendService();
    service.setPersistenceAdapter(adapter, { requireHydration: true });

    const hyd = await hydrateDaktariRegistryFromFirestore({ service, adapter, logger: () => {} });
    assert.equal(hyd.ok, true);

    // Even with VERIFIED + ACTIVE + ACTIVE subscription, unapproved authority MUST fail closed
    const listRes = service.listPublicEligibleProfessionals({
      referenceTime: '2026-07-01T00:00:00.000Z',
      policy: { requireAcceptedEvidence: false }
    });
    assert.equal(listRes.total, 0);

    assert.throws(
      () =>
        service.getPublicEligibleProfessionalById('prof_unapproved_auth', {
          referenceTime: '2026-07-01T00:00:00.000Z',
          policy: { requireAcceptedEvidence: false }
        }),
      (err: any) =>
        err instanceof DaktariRegistryHttpError &&
        err.statusCode === 403 &&
        err.message.includes('INCOMPATIBLE_OR_INACTIVE_AUTHORITY')
    );
  });

  // 18. Existing verification, subscription, expiry, evidence, legacy, and demo states are preserved untouched
  await runTest('18. Hydration preserves verification, subscription, expiry, evidence, legacy UNVERIFIED, and DEMO_ARCHIVE states unchanged', async () => {
    const mockDb = new MockPaginatedTransactionalFirestore();
    mockDb.seedRawDoc(buildVerificationAuthorityDocumentPath('STATUTORY_VETERINARY_COUNCIL'), {
      authorityId: 'STATUTORY_VETERINARY_COUNCIL',
      displayName: 'Approved Council',
      displayNameSw: 'Baraza',
      authorityType: 'STATUTORY_COUNCIL',
      applicableCategories: ['VETERINARIAN'],
      requiresRegistrationNumber: true,
      requiresExpiryDate: true,
      officialReferenceUrl: null,
      status: 'ACTIVE'
    });

    const verifiedUnpaid = makeStoredProfessional('prof_state_verified_unpaid', {
      verificationStatus: 'VERIFIED',
      registrationStatus: 'ACTIVE',
      verificationEvidenceStatus: 'ACCEPTED',
      verificationExpiryDate: '2027-08-15T00:00:00.000Z',
      platformSubscriptionStatus: 'NONE',
      platformSubscriptionExpiresAt: null
    });
    const legacyUnverified = makeStoredProfessional('prof_state_legacy', {
      verificationStatus: 'UNVERIFIED',
      registrationStatus: 'DRAFT',
      verificationEvidenceStatus: 'NOT_PROVIDED',
      verifiedByAdminUid: null,
      verifiedAt: null,
      platformSubscriptionStatus: 'NONE',
      platformSubscriptionExpiresAt: null,
      recordClassification: 'LEGACY_MIGRATED'
    });
    const demoArchive = makeStoredProfessional('prof_state_demo', {
      recordClassification: 'DEMO_ARCHIVE',
      isDemoRecord: true
    });

    mockDb.seedRawDoc(buildProfessionalDocumentPath('prof_state_verified_unpaid'), verifiedUnpaid);
    mockDb.seedRawDoc(buildProfessionalDocumentPath('prof_state_legacy'), legacyUnverified);
    mockDb.seedRawDoc(buildProfessionalDocumentPath('prof_state_demo'), demoArchive);

    const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
    const service = new DaktariRegistryBackendService();
    service.setPersistenceAdapter(adapter, { requireHydration: true });

    const hyd = await hydrateDaktariRegistryFromFirestore({ service, adapter, logger: () => {} });
    assert.equal(hyd.ok, true);

    const r1 = service.getProfessionalById('prof_state_verified_unpaid').professional;
    assert.equal(r1.verificationStatus, 'VERIFIED');
    assert.equal(r1.platformSubscriptionStatus, 'NONE');
    assert.equal(r1.verificationExpiryDate, '2027-08-15T00:00:00.000Z');
    assert.equal(r1.verificationEvidenceStatus, 'ACCEPTED');

    const r2 = service.getProfessionalById('prof_state_legacy').professional;
    assert.equal(r2.verificationStatus, 'UNVERIFIED');
    assert.equal(r2.recordClassification, 'LEGACY_MIGRATED');

    const r3 = service.getProfessionalById('prof_state_demo').professional;
    assert.equal(r3.recordClassification, 'DEMO_ARCHIVE');
    assert.equal(r3.isDemoRecord, true);

    // None of unpaid, legacy UNVERIFIED, or DEMO_ARCHIVE may become public under Option A!
    const publicList = service.listPublicEligibleProfessionals({
      referenceTime: '2026-07-01T00:00:00.000Z',
      policy: { requireAcceptedEvidence: false }
    });
    assert.equal(publicList.total, 0);
  });

  console.log('\n===========================================================================');
  console.log(`PHASE 1C.1 STEP 3.3 HYDRATION TESTS COMPLETE: ${passed} passed, ${failed} failed`);
  console.log('===========================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Unhandled test runner error:', err);
  process.exit(1);
});
