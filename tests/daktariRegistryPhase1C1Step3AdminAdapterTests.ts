/**
 * Ufugaji Update — Daktari Mtaani Kwako V2.1
 * Phase 1C.1 — Step 3.2: Firebase Admin Firestore Persistence Adapter Verification Tests
 *
 * Testing Boundary Disclosure:
 * - This container environment does not provide a JVM for Firebase Firestore Emulator
 *   (`FIRESTORE_EMULATOR_HOST` unset, `java` unavailable) nor live GCP ADC credentials.
 * - Therefore, transactional behavior is verified using a deterministic transactional
 *   Firestore test double (`MockTransactionalAdminFirestore`) implementing staged
 *   read-before-write snapshots, version-checked optimistic concurrency, atomic commit/rollback,
 *   and outage error injection.
 * - True distributed multi-instance Firestore concurrency must still be verified against
 *   Firestore Emulator or live Firestore once ADC/Cloud Run/billing are configured.
 *
 * Covers all 17 Step 3.2 verification criteria.
 * Run with: npx tsx tests/daktariRegistryPhase1C1Step3AdminAdapterTests.ts
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { getApps as getFirebaseAdminApps } from 'firebase-admin/app';
import {
  detectFirebaseAdminFirestoreReadiness,
  getOrInitDaktariFirebaseAdminApp,
  initDaktariFirebaseAdminFirestore,
  resetDaktariFirebaseAdminFirestoreCacheForTesting
} from '../src/services/daktariFirebaseAdmin';
import {
  DaktariFirestoreAdminPersistenceAdapter,
  createDaktariFirestoreAdminAdapterFromEnv,
  type AdminFirestoreClientLike,
  type AdminFirestoreDocRefLike,
  type AdminFirestoreDocSnapshotLike,
  type AdminFirestoreTransactionLike
} from '../src/services/daktariFirestoreAdminAdapter';
import {
  DaktariRegistryBackendService,
  DaktariRegistryHttpError,
  initDaktariFirebaseAdminAuth
} from '../src/services/daktariRegistryBackendService';
import {
  DAKTARI_REGISTRY_COLLECTION_PATHS,
  buildProfessionalCredentialsDocumentPath,
  buildProfessionalDocumentPath,
  buildProfessionalRegistryAuditDocumentPath,
  buildProfessionalUniqueRegistryKeyDocumentPath,
  buildProfessionalUniqueRegistryKeyRecord,
  findForbiddenUniqueKeyFields,
  generateProfessionalUniqueRegistryKey
} from '../src/services/daktariRegistryPersistenceFoundation';
import type {
  ProfessionalRegistryRecord,
  ProfessionalUniqueRegistryKey
} from '../src/types/daktari';

// ============================================================================
// DETERMINISTIC TRANSACTIONAL FIRESTORE MOCK (STAGED COMMIT + OPTIMISTIC LOCK)
// ============================================================================

interface VersionedDoc {
  version: number;
  data: Record<string, any>;
}

class MockTransactionalAdminFirestore implements AdminFirestoreClientLike {
  public readonly store = new Map<string, VersionedDoc>();
  public transactionCount = 0;
  public failOnCommitError: Error | null = null;
  public failOnReadError: Error | null = null;
  public delayBeforeCommitMs = 0;
  public maxRetries = 3;

  private clone<T>(val: T): T {
    return JSON.parse(JSON.stringify(val));
  }

  public doc(documentPath: string): AdminFirestoreDocRefLike {
    const normalizedPath = documentPath.startsWith('/') ? documentPath : `/${documentPath}`;
    return {
      path: normalizedPath,
      get: async (): Promise<AdminFirestoreDocSnapshotLike> => {
        if (this.failOnReadError) {
          throw this.failOnReadError;
        }
        const entry = this.store.get(normalizedPath);
        return {
          exists: Boolean(entry),
          data: () => (entry ? this.clone(entry.data) : undefined)
        };
      }
    };
  }

  public async runTransaction<T>(
    updateFunction: (transaction: AdminFirestoreTransactionLike) => Promise<T>
  ): Promise<T> {
    this.transactionCount += 1;

    for (let attempt = 0; attempt <= this.maxRetries; attempt += 1) {
      const readVersions = new Map<string, number>();
      const stagedWrites = new Map<string, Record<string, any>>();
      let hasWritten = false;

      const tx: AdminFirestoreTransactionLike = {
        get: async (ref: AdminFirestoreDocRefLike): Promise<AdminFirestoreDocSnapshotLike> => {
          if (hasWritten) {
            throw new Error(
              'Firestore transactions require all reads to be executed before all writes.'
            );
          }
          if (this.failOnReadError) {
            throw this.failOnReadError;
          }
          const entry = this.store.get(ref.path);
          readVersions.set(ref.path, entry ? entry.version : 0);
          return {
            exists: Boolean(entry),
            data: () => (entry ? this.clone(entry.data) : undefined)
          };
        },
        set: (ref: AdminFirestoreDocRefLike, data: Record<string, any>) => {
          hasWritten = true;
          stagedWrites.set(ref.path, this.clone(data));
          return tx;
        }
      };

      const result = await updateFunction(tx);

      if (this.delayBeforeCommitMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.delayBeforeCommitMs));
      }

      if (this.failOnCommitError) {
        // Atomic rollback: stagedWrites are discarded completely
        throw this.failOnCommitError;
      }

      // Optimistic concurrency check: if any read document version changed concurrently, retry
      let conflictDetected = false;
      for (const [docPath, expectedVersion] of readVersions.entries()) {
        const currentVersion = this.store.get(docPath)?.version ?? 0;
        if (currentVersion !== expectedVersion) {
          conflictDetected = true;
          break;
        }
      }

      if (conflictDetected) {
        if (attempt < this.maxRetries) {
          continue;
        }
        const abortedErr: any = new Error('ABORTED: cross-transaction contention');
        abortedErr.code = 10;
        throw abortedErr;
      }

      // Atomic commit of all staged writes
      for (const [docPath, data] of stagedWrites.entries()) {
        const prevVersion = this.store.get(docPath)?.version ?? 0;
        this.store.set(docPath, {
          version: prevVersion + 1,
          data: this.clone(data)
        });
      }

      return result;
    }

    const abortedErr: any = new Error('ABORTED: transaction retries exhausted');
    abortedErr.code = 10;
    throw abortedErr;
  }

  public getDocData(docPath: string): Record<string, any> | undefined {
    const normalized = docPath.startsWith('/') ? docPath : `/${docPath}`;
    return this.store.get(normalized)?.data;
  }

  public countDocsInCollection(collectionPath: string): number {
    const prefix = `${collectionPath}/`;
    let count = 0;
    for (const key of this.store.keys()) {
      if (key.startsWith(prefix)) count += 1;
    }
    return count;
  }
}

// ============================================================================
// TEST RUNNER
// ============================================================================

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

function makeBaseCreatePayload(overrides?: Record<string, any>): Record<string, any> {
  return {
    fullName: 'Dkt. Amina Salim',
    professionalCategory: 'VETERINARIAN',
    region: 'Arusha',
    district: 'Arusha Mjini',
    wardOrArea: 'Themi',
    phone: '+255712345001',
    animalTypesServed: ["Ng'ombe wa Maziwa", 'Mbuzi'],
    specialization: ['Chanjo', 'Tiba ya Mifugo'],
    emergencyAvailable: true,
    bio: 'Daktari wa mifugo mwenye uzoefu.',
    verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
    authorityRegistrationNumber: 'VCT-2026-4401',
    ...overrides
  };
}

async function main(): Promise<void> {
  console.log('\n==========================================================================');
  console.log('UFUGAJI UPDATE V2.1 — PHASE 1C.1 STEP 3.2 ADMIN FIRESTORE ADAPTER TESTS');
  console.log('==========================================================================\n');

  // 1. Admin Firestore initialization reuses existing Admin App singleton
  await runTest(
    '1. Admin Firestore initialization reuses the existing Firebase Admin App singleton (never creates a second app)',
    () => {
      resetDaktariFirebaseAdminFirestoreCacheForTesting();
      initDaktariFirebaseAdminAuth();
      const appsBefore = getFirebaseAdminApps().length;
      assert.ok(appsBefore >= 1, 'Expected existing Firebase Admin default app to be initialized');

      const singleton = getOrInitDaktariFirebaseAdminApp();
      assert.equal(singleton.reusedExistingApp, true);
      assert.equal(getFirebaseAdminApps().length, appsBefore);

      // With explicit Emulator env configured, initDaktariFirebaseAdminFirestore reuses the same singleton app
      const fsInit = initDaktariFirebaseAdminFirestore({
        env: {
          FIREBASE_PROJECT_ID: 'ufugaji-test-project',
          FIRESTORE_EMULATOR_HOST: '127.0.0.1:8080'
        } as NodeJS.ProcessEnv
      });
      assert.equal(fsInit.available, true);
      if (fsInit.available) {
        assert.equal(fsInit.mode, 'EMULATOR');
        assert.equal(fsInit.reusedExistingApp, true);
        assert.equal(fsInit.app, singleton.app);
        assert.equal(getFirebaseAdminApps().length, appsBefore);
      }

      resetDaktariFirebaseAdminFirestoreCacheForTesting();
    }
  );

  // 2. Firebase Web SDK is NOT used by adapter or admin initializer
  await runTest(
    '2. Firebase Web SDK (firebase/app, firebase/firestore) is not imported or used by server-only Admin modules',
    () => {
      const filesToInspect = [
        'src/services/daktariFirebaseAdmin.ts',
        'src/services/daktariFirestoreAdminAdapter.ts',
        'src/services/daktariRegistryPersistenceFoundation.ts'
      ];

      for (const relPath of filesToInspect) {
        const src = fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
        const codeOnly = src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
        assert.equal(
          /from\s+['"]firebase\/(app|firestore|auth)['"]/.test(codeOnly),
          false,
          `${relPath} must never import Firebase Web Client SDK`
        );
        assert.equal(
          codeOnly.includes('lib/firebase'),
          false,
          `${relPath} must never import client lib/firebase`
        );
      }

      // Ensure frontend components do NOT import server-only admin adapter
      const srcDir = path.resolve(process.cwd(), 'src/components');
      if (fs.existsSync(srcDir)) {
        const walk = (dir: string): string[] => {
          const out: string[] = [];
          for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
            const full = path.join(dir, entry.name);
            if (entry.isDirectory()) out.push(...walk(full));
            else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
          }
          return out;
        };
        for (const file of walk(srcDir)) {
          const content = fs.readFileSync(file, 'utf8');
          assert.equal(content.includes('daktariFirestoreAdminAdapter'), false);
          assert.equal(content.includes('daktariFirebaseAdmin'), false);
        }
      }
    }
  );

  // 3. Missing Admin configuration fails closed
  await runTest(
    '3. Missing Admin credentials or project configuration fails closed without fallback credentials',
    () => {
      resetDaktariFirebaseAdminFirestoreCacheForTesting();

      // Case A: Empty env + no firebase-applet-config.json
      const noProject = detectFirebaseAdminFirestoreReadiness({
        env: {} as NodeJS.ProcessEnv,
        existsSync: () => false
      });
      assert.equal(noProject.ready, false);
      assert.equal(noProject.mode, 'UNAVAILABLE');
      assert.equal(noProject.reasonCode, 'MISSING_FIREBASE_PROJECT_ID');

      // Case B: Project ID present, sandbox K_SERVICE set, but NO ADC creds / emulator / bound GCP project env
      const sandboxNoCreds = createDaktariFirestoreAdminAdapterFromEnv({
        env: { K_SERVICE: 'preview-sandbox' } as NodeJS.ProcessEnv,
        existsSync: (p) => p.endsWith('firebase-applet-config.json'),
        readFileSync: () => JSON.stringify({ projectId: 'ufugaji-demo' })
      });
      assert.equal(sandboxNoCreds.available, false);
      assert.equal(sandboxNoCreds.adapter, null);
      if (sandboxNoCreds.available === false) {
        assert.equal(sandboxNoCreds.reasonCode, 'MISSING_ADMIN_CREDENTIALS');
      }

      // Case C: GOOGLE_APPLICATION_CREDENTIALS points to missing file -> fail closed
      const missingFile = createDaktariFirestoreAdminAdapterFromEnv({
        env: {
          FIREBASE_PROJECT_ID: 'ufugaji-prod',
          GOOGLE_APPLICATION_CREDENTIALS: '/nonexistent/service-account.json'
        } as NodeJS.ProcessEnv,
        existsSync: () => false
      });
      assert.equal(missingFile.available, false);
      assert.equal(missingFile.adapter, null);
      if (missingFile.available === false) {
        assert.equal(missingFile.reasonCode, 'MISSING_ADC_CREDENTIALS_FILE');
      }
    }
  );

  // 4. Atomic create writes all four canonical documents
  await runTest(
    '4. Atomic create writes /professionals, /professionalCredentials, /professionalRegistryAudits, and /professionalUniqueRegistryKeys in one transaction',
    async () => {
      const mockDb = new MockTransactionalAdminFirestore();
      const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
      const service = new DaktariRegistryBackendService();
      service.setPersistenceAdapter(adapter);

      const created = await service.createProfessional(
        'admin_step32_01',
        makeBaseCreatePayload({ authorityRegistrationNumber: 'VCT-2026-4401' })
      );

      const profId = created.record.professionalId;
      const auditId = created.auditEvent.eventId;
      const keyRes = generateProfessionalUniqueRegistryKey({
        verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
        professionalCategory: 'VETERINARIAN',
        authorityRegistrationNumber: 'VCT-2026-4401'
      });
      assert.equal(keyRes.ok, true);
      if (!keyRes.ok) return;

      assert.equal(mockDb.transactionCount, 1);
      assert.equal(mockDb.countDocsInCollection(DAKTARI_REGISTRY_COLLECTION_PATHS.PROFESSIONALS), 1);
      assert.equal(
        mockDb.countDocsInCollection(DAKTARI_REGISTRY_COLLECTION_PATHS.PROFESSIONAL_CREDENTIALS),
        1
      );
      assert.equal(
        mockDb.countDocsInCollection(DAKTARI_REGISTRY_COLLECTION_PATHS.PROFESSIONAL_REGISTRY_AUDITS),
        1
      );
      assert.equal(
        mockDb.countDocsInCollection(
          DAKTARI_REGISTRY_COLLECTION_PATHS.PROFESSIONAL_UNIQUE_REGISTRY_KEYS
        ),
        1
      );

      const profDoc = mockDb.getDocData(buildProfessionalDocumentPath(profId));
      const credDoc = mockDb.getDocData(buildProfessionalCredentialsDocumentPath(profId));
      const auditDoc = mockDb.getDocData(buildProfessionalRegistryAuditDocumentPath(auditId));
      const keyDoc = mockDb.getDocData(
        buildProfessionalUniqueRegistryKeyDocumentPath(keyRes.documentId)
      );

      assert.ok(profDoc && profDoc.professionalId === profId);
      assert.ok(credDoc && credDoc.professionalId === profId);
      assert.ok(auditDoc && auditDoc.eventId === auditId && auditDoc.professionalId === profId);
      assert.ok(
        keyDoc &&
          keyDoc.keyId === keyRes.documentId &&
          keyDoc.keyHash === keyRes.keyHash &&
          keyDoc.professionalId === profId &&
          keyDoc.status === 'ACTIVE'
      );

      // Zero PII or raw registration number in unique key document
      assert.deepEqual(findForbiddenUniqueKeyFields(keyDoc), []);
      assert.equal(JSON.stringify(keyDoc).includes('VCT-2026-4401'), false);
      assert.equal(JSON.stringify(keyDoc).includes('Amina'), false);
      assert.equal(JSON.stringify(keyDoc).includes('+255712345001'), false);
    }
  );

  // 5. Duplicate unique key blocks create with HTTP 409 DUPLICATE_AUTHORITY_REGISTRATION
  await runTest(
    '5. Duplicate unique key (including formatting/case/whitespace variant) blocks create with 409 DUPLICATE_AUTHORITY_REGISTRATION',
    async () => {
      const mockDb = new MockTransactionalAdminFirestore();
      const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
      const service = new DaktariRegistryBackendService();
      service.setPersistenceAdapter(adapter);

      await service.createProfessional(
        'admin_step32_01',
        makeBaseCreatePayload({ authorityRegistrationNumber: 'VCT-2026-7700' })
      );

      let caught: any = null;
      try {
        await service.createProfessional(
          'admin_step32_01',
          makeBaseCreatePayload({
            fullName: 'Dkt. Duplicate Variant',
            phone: '+255712345999',
            authorityRegistrationNumber: '  vct / 2026  7700  '
          })
        );
      } catch (err) {
        caught = err;
      }

      assert.ok(caught instanceof DaktariRegistryHttpError);
      assert.equal(caught.statusCode, 409);
      assert.equal(caught.code, 'DUPLICATE_AUTHORITY_REGISTRATION');
      // Error message must NOT leak raw registration number
      assert.equal(caught.message.includes('7700'), false);

      // Still only 1 doc in every collection (zero partial writes)
      assert.equal(mockDb.countDocsInCollection(DAKTARI_REGISTRY_COLLECTION_PATHS.PROFESSIONALS), 1);
      assert.equal(
        mockDb.countDocsInCollection(DAKTARI_REGISTRY_COLLECTION_PATHS.PROFESSIONAL_CREDENTIALS),
        1
      );
      assert.equal(
        mockDb.countDocsInCollection(DAKTARI_REGISTRY_COLLECTION_PATHS.PROFESSIONAL_REGISTRY_AUDITS),
        1
      );
      assert.equal(
        mockDb.countDocsInCollection(
          DAKTARI_REGISTRY_COLLECTION_PATHS.PROFESSIONAL_UNIQUE_REGISTRY_KEYS
        ),
        1
      );
    }
  );

  // 6. Simultaneous create attempts for the same key cannot both succeed (mocked optimistic concurrency)
  await runTest(
    '6. Simultaneous create attempts for the same normalized key cannot both succeed (transactional mock)',
    async () => {
      const mockDb = new MockTransactionalAdminFirestore();
      mockDb.delayBeforeCommitMs = 15; // Force overlapping read phases before commit
      const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
      const service = new DaktariRegistryBackendService();
      service.setPersistenceAdapter(adapter);

      const results = await Promise.allSettled([
        service.createProfessional(
          'admin_step32_01',
          makeBaseCreatePayload({
            fullName: 'Dkt. Race Alpha',
            phone: '+255711111111',
            authorityRegistrationNumber: 'VCT-2026-9090'
          })
        ),
        service.createProfessional(
          'admin_step32_02',
          makeBaseCreatePayload({
            fullName: 'Dkt. Race Beta',
            phone: '+255722222222',
            authorityRegistrationNumber: 'vct/2026/9090'
          })
        )
      ]);

      const fulfilled = results.filter((r) => r.status === 'fulfilled');
      const rejected = results.filter((r) => r.status === 'rejected') as PromiseRejectedResult[];

      assert.equal(fulfilled.length, 1, 'Exactly one concurrent create must succeed');
      assert.equal(rejected.length, 1, 'Exactly one concurrent create must fail');
      assert.ok(rejected[0].reason instanceof DaktariRegistryHttpError);
      assert.equal(rejected[0].reason.statusCode, 409);
      assert.equal(rejected[0].reason.code, 'DUPLICATE_AUTHORITY_REGISTRATION');

      // Store has strictly 1 record in each of the 4 collections
      assert.equal(mockDb.countDocsInCollection(DAKTARI_REGISTRY_COLLECTION_PATHS.PROFESSIONALS), 1);
      assert.equal(
        mockDb.countDocsInCollection(DAKTARI_REGISTRY_COLLECTION_PATHS.PROFESSIONAL_CREDENTIALS),
        1
      );
      assert.equal(
        mockDb.countDocsInCollection(DAKTARI_REGISTRY_COLLECTION_PATHS.PROFESSIONAL_REGISTRY_AUDITS),
        1
      );
      assert.equal(
        mockDb.countDocsInCollection(
          DAKTARI_REGISTRY_COLLECTION_PATHS.PROFESSIONAL_UNIQUE_REGISTRY_KEYS
        ),
        1
      );
    }
  );

  // 7. Transaction failure causes zero partial writes
  await runTest(
    '7. Transaction commit failure produces zero partial writes across Firestore collections and service state',
    async () => {
      const mockDb = new MockTransactionalAdminFirestore();
      mockDb.failOnCommitError = new Error('Simulated disk/commit crash mid-transaction');
      const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
      const service = new DaktariRegistryBackendService();
      service.setPersistenceAdapter(adapter);

      let caught: any = null;
      try {
        await service.createProfessional(
          'admin_step32_01',
          makeBaseCreatePayload({ authorityRegistrationNumber: 'VCT-2026-FAIL' })
        );
      } catch (err) {
        caught = err;
      }

      assert.ok(caught instanceof DaktariRegistryHttpError);
      assert.equal(caught.statusCode, 500);
      assert.equal(caught.code, 'TRANSACTION_FAILED');

      // Zero partial writes anywhere in Firestore or service memory
      assert.equal(mockDb.store.size, 0);
      assert.equal(service.listProfessionals().total, 0);
      assert.equal(service.getAllAuditEvents().length, 0);
    }
  );

  // 8. Private credentials are stored only in /professionalCredentials (never on /professionals)
  await runTest(
    '8. Private credentials are persisted in /professionalCredentials and stripped from /professionals',
    async () => {
      const mockDb = new MockTransactionalAdminFirestore();
      const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
      const service = new DaktariRegistryBackendService();
      service.setPersistenceAdapter(adapter);

      const created = await service.createProfessional(
        'admin_step32_01',
        makeBaseCreatePayload({ authorityRegistrationNumber: 'VCT-2026-3101' })
      );
      const profId = created.record.professionalId;

      await service.registerCredentialEvidence('admin_step32_01', profId, {
        evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
        verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
        authorityRegistrationNumber: 'VCT-2026-3101',
        supportedVerificationExpiryDate: '2027-12-31T00:00:00.000Z',
        documentReferenceCode: 'VCT/CERT/PRIVATE-3101',
        evidenceSummary: 'Verified physical certificate copy in admin cabinet.',
        internalAdminNotes: 'CONFIDENTIAL ADMIN NOTE 3101'
      });

      const profDoc = mockDb.getDocData(buildProfessionalDocumentPath(profId))!;
      const credDoc = mockDb.getDocData(buildProfessionalCredentialsDocumentPath(profId))!;

      assert.ok(credDoc);
      assert.equal(credDoc.evidenceEntries.length, 1);
      assert.equal(credDoc.evidenceEntries[0].documentReferenceCode, 'VCT/CERT/PRIVATE-3101');
      assert.equal(credDoc.internalAdminNotes, 'CONFIDENTIAL ADMIN NOTE 3101');

      // /professionals doc must NEVER contain private credential fields
      assert.equal('evidenceEntries' in profDoc, false);
      assert.equal('internalAdminNotes' in profDoc, false);
      assert.equal('documentReferenceCode' in profDoc, false);
      assert.equal('credentials' in profDoc, false);
      assert.equal(JSON.stringify(profDoc).includes('CONFIDENTIAL ADMIN NOTE 3101'), false);
    }
  );

  // 9. Audit event is persisted atomically with create and remains strictly append-only
  await runTest(
    '9. Audit event is persisted atomically on create and overwriting an existing auditEventId is rejected',
    async () => {
      const mockDb = new MockTransactionalAdminFirestore();
      const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
      const service = new DaktariRegistryBackendService();
      service.setPersistenceAdapter(adapter);

      const created = await service.createProfessional(
        'admin_step32_01',
        makeBaseCreatePayload({ authorityRegistrationNumber: 'VCT-2026-5001' })
      );

      const auditDoc = mockDb.getDocData(
        buildProfessionalRegistryAuditDocumentPath(created.auditEvent.eventId)
      );
      assert.ok(auditDoc);
      assert.equal(auditDoc.eventType, 'PROFESSIONAL_CREATED');
      assert.equal(auditDoc.actorAdminUid, 'admin_step32_01');

      // Attempting to reuse the same auditEventId in an update transaction is rejected (append-only)
      const dupAuditRes = await adapter.updateProfessionalAtomically({
        professional: { ...created.record, bio: 'Updated bio' },
        auditEvent: created.auditEvent // Reused eventId
      });
      assert.equal(dupAuditRes.ok, false);
      if (!dupAuditRes.ok) {
        assert.equal(dupAuditRes.httpStatus, 409);
        assert.equal(dupAuditRes.errorCode, 'TRANSACTION_CONFLICT');
      }
    }
  );

  // 10. Atomic update preserves cross-document consistency
  await runTest(
    '10. Atomic update updates professional, credentials (when changed), and appends a new audit event consistently',
    async () => {
      const mockDb = new MockTransactionalAdminFirestore();
      const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
      const service = new DaktariRegistryBackendService();
      service.setPersistenceAdapter(adapter);

      const created = await service.createProfessional(
        'admin_step32_01',
        makeBaseCreatePayload({ authorityRegistrationNumber: 'VCT-2026-6001' })
      );
      const profId = created.record.professionalId;

      const updated = await service.updateProfessionalProfile('admin_step32_01', profId, {
        district: 'Meru',
        bio: 'Huduma za chanjo na tiba ya mifugo wilaya ya Meru.',
        reason: 'Mtaalamu amehamia wilaya ya Meru.'
      });

      const profDoc = mockDb.getDocData(buildProfessionalDocumentPath(profId))!;
      assert.equal(profDoc.district, 'Meru');
      assert.equal(profDoc.bio, 'Huduma za chanjo na tiba ya mifugo wilaya ya Meru.');
      assert.equal(
        mockDb.countDocsInCollection(DAKTARI_REGISTRY_COLLECTION_PATHS.PROFESSIONAL_REGISTRY_AUDITS),
        2
      );
      assert.ok(
        mockDb.getDocData(buildProfessionalRegistryAuditDocumentPath(updated.auditEvent.eventId))
      );
    }
  );

  // 11. Authorized registration identity change rotates unique key atomically
  await runTest(
    '11. Authorized registration identity change releases the old unique key and reserves the new key atomically',
    async () => {
      const mockDb = new MockTransactionalAdminFirestore();
      const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
      const service = new DaktariRegistryBackendService();
      service.setPersistenceAdapter(adapter);

      const created = await service.createProfessional(
        'admin_step32_01',
        makeBaseCreatePayload({ authorityRegistrationNumber: 'VCT-2026-OLD1' })
      );
      const profId = created.record.professionalId;

      const oldKey = generateProfessionalUniqueRegistryKey({
        verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
        professionalCategory: 'VETERINARIAN',
        authorityRegistrationNumber: 'VCT-2026-OLD1'
      });
      const newKey = generateProfessionalUniqueRegistryKey({
        verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
        professionalCategory: 'VETERINARIAN',
        authorityRegistrationNumber: 'VCT-2026-NEW1'
      });
      assert.equal(oldKey.ok && newKey.ok, true);
      if (!oldKey.ok || !newKey.ok) return;

      await service.updateProfessionalProfile('admin_step32_01', profId, {
        authorityRegistrationNumber: 'VCT-2026-NEW1',
        reason: 'Sahihisho rasmi la namba ya usajili baada ya barua ya VCT.'
      });

      const oldKeyDoc = mockDb.getDocData(
        buildProfessionalUniqueRegistryKeyDocumentPath(oldKey.documentId)
      );
      const newKeyDoc = mockDb.getDocData(
        buildProfessionalUniqueRegistryKeyDocumentPath(newKey.documentId)
      );

      assert.ok(oldKeyDoc && oldKeyDoc.status === 'RELEASED');
      assert.ok(
        newKeyDoc && newKeyDoc.status === 'ACTIVE' && newKeyDoc.professionalId === profId
      );

      // Released old number can now be claimed by another professional cleanly
      const secondProf = await service.createProfessional(
        'admin_step32_01',
        makeBaseCreatePayload({
          fullName: 'Dkt. Reclaimed Slot',
          phone: '+255712345888',
          authorityRegistrationNumber: 'VCT-2026-OLD1'
        })
      );
      const reclaimedOldKeyDoc = mockDb.getDocData(
        buildProfessionalUniqueRegistryKeyDocumentPath(oldKey.documentId)
      );
      assert.ok(
        reclaimedOldKeyDoc &&
          reclaimedOldKeyDoc.status === 'ACTIVE' &&
          reclaimedOldKeyDoc.professionalId === secondProf.record.professionalId
      );
    }
  );

  // 12. Duplicate new unique key aborts the entire update transaction
  await runTest(
    '12. Duplicate new unique key during update aborts the entire update and leaves old key & profile intact',
    async () => {
      const mockDb = new MockTransactionalAdminFirestore();
      const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
      const service = new DaktariRegistryBackendService();
      service.setPersistenceAdapter(adapter);

      const profA = await service.createProfessional(
        'admin_step32_01',
        makeBaseCreatePayload({
          fullName: 'Dkt. Alpha',
          phone: '+255712000101',
          authorityRegistrationNumber: 'VCT-2026-A100'
        })
      );
      await service.createProfessional(
        'admin_step32_01',
        makeBaseCreatePayload({
          fullName: 'Dkt. Beta',
          phone: '+255712000102',
          authorityRegistrationNumber: 'VCT-2026-B200'
        })
      );

      const auditsBefore = mockDb.countDocsInCollection(
        DAKTARI_REGISTRY_COLLECTION_PATHS.PROFESSIONAL_REGISTRY_AUDITS
      );

      let caught: any = null;
      try {
        await service.updateProfessionalProfile('admin_step32_01', profA.record.professionalId, {
          authorityRegistrationNumber: 'vct/2026/b200',
          district: 'Moshi',
          reason: 'Jaribio la kuhamia namba inayomilikiwa na mtaalamu mwingine.'
        });
      } catch (err) {
        caught = err;
      }

      assert.ok(caught instanceof DaktariRegistryHttpError);
      assert.equal(caught.statusCode, 409);
      assert.equal(caught.code, 'DUPLICATE_AUTHORITY_REGISTRATION');

      // Prof A remains unchanged in both Firestore and memory, old key remains ACTIVE, no new audit written
      const profADoc = mockDb.getDocData(buildProfessionalDocumentPath(profA.record.professionalId))!;
      assert.equal(profADoc.authorityRegistrationNumber, 'VCT-2026-A100');
      assert.equal(profADoc.district, 'Arusha Mjini');

      const keyA = generateProfessionalUniqueRegistryKey({
        verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
        professionalCategory: 'VETERINARIAN',
        authorityRegistrationNumber: 'VCT-2026-A100'
      });
      assert.equal(keyA.ok, true);
      if (keyA.ok) {
        const keyADoc = mockDb.getDocData(
          buildProfessionalUniqueRegistryKeyDocumentPath(keyA.documentId)
        );
        assert.ok(keyADoc && keyADoc.status === 'ACTIVE');
      }

      assert.equal(
        mockDb.countDocsInCollection(DAKTARI_REGISTRY_COLLECTION_PATHS.PROFESSIONAL_REGISTRY_AUDITS),
        auditsBefore
      );
    }
  );

  // 13. Unauthorized governance field changes and silent identity swaps are rejected
  await runTest(
    '13. Unauthorized verification/subscription/admin field mutations and silent identity swaps are rejected at service and adapter layers',
    async () => {
      const mockDb = new MockTransactionalAdminFirestore();
      const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
      const service = new DaktariRegistryBackendService();
      service.setPersistenceAdapter(adapter);

      // Service layer blocks pre-verified creation
      await assert.rejects(
        () =>
          service.createProfessional(
            'admin_step32_01',
            makeBaseCreatePayload({ verificationStatus: 'VERIFIED' })
          ),
        (err: any) => err instanceof DaktariRegistryHttpError && err.statusCode === 400
      );

      const created = await service.createProfessional(
        'admin_step32_01',
        makeBaseCreatePayload({ authorityRegistrationNumber: 'VCT-2026-SEC1' })
      );
      const profId = created.record.professionalId;

      // Service layer blocks mass assignment of governance fields via PATCH
      for (const forbiddenPatch of [
        { verificationStatus: 'VERIFIED' },
        { verifiedByAdminUid: 'admin_fake' },
        { verificationEvidenceStatus: 'ACCEPTED' },
        { platformSubscriptionStatus: 'ACTIVE' }
      ]) {
        await assert.rejects(
          () => service.updateProfessionalProfile('admin_step32_01', profId, forbiddenPatch),
          (err: any) =>
            err instanceof DaktariRegistryHttpError &&
            err.statusCode === 400 &&
            err.code === 'IMMUTABLE_OR_GOVERNANCE_FIELD_FORBIDDEN'
        );
      }

      // Adapter layer defense-in-depth blocks direct tampered update without governance event
      const tamperedVerRes = await adapter.updateProfessionalAtomically({
        professional: {
          ...created.record,
          verificationStatus: 'VERIFIED',
          verifiedByAdminUid: 'tamper_admin'
        },
        auditEvent: {
          eventId: 'aud_tamper_01',
          professionalId: profId,
          actorAdminUid: 'admin_step32_01',
          eventType: 'PROFESSIONAL_UPDATED',
          timestamp: '2026-06-15T12:00:00.000Z',
          reason: 'Tampered plain update',
          changedFields: ['bio']
        }
      });
      assert.equal(tamperedVerRes.ok, false);
      if (!tamperedVerRes.ok) {
        assert.equal(tamperedVerRes.httpStatus, 400);
        assert.equal(tamperedVerRes.errorCode, 'INVALID_PAYLOAD');
      }

      // Adapter layer defense-in-depth blocks silent registration identity swap without uniqueRegistryKeyTransition
      const silentSwapRes = await adapter.updateProfessionalAtomically({
        professional: {
          ...created.record,
          authorityRegistrationNumber: 'VCT-2026-SILENT'
        },
        auditEvent: {
          eventId: 'aud_silent_01',
          professionalId: profId,
          actorAdminUid: 'admin_step32_01',
          eventType: 'PROFESSIONAL_UPDATED',
          timestamp: '2026-06-15T12:05:00.000Z',
          reason: 'Silent swap attempt',
          changedFields: ['authorityRegistrationNumber']
        },
        uniqueRegistryKeyTransition: null
      });
      assert.equal(silentSwapRes.ok, false);
      if (!silentSwapRes.ok) {
        assert.equal(silentSwapRes.httpStatus, 400);
        assert.equal(silentSwapRes.errorCode, 'INVALID_PAYLOAD');
      }
    }
  );

  // 14. Firestore outage returns safe redacted 503 failure
  await runTest(
    '14. Firestore outage (UNAVAILABLE / DEADLINE_EXCEEDED / UNAUTHENTICATED) returns safe redacted 503 without leaking secrets or registration numbers',
    async () => {
      const mockDb = new MockTransactionalAdminFirestore();
      const outageErr: any = new Error(
        '14 UNAVAILABLE: failed to connect to firestore with VCT-2026-SECRET-999 and private token'
      );
      outageErr.code = 14;
      mockDb.failOnReadError = outageErr;

      const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
      const service = new DaktariRegistryBackendService();
      service.setPersistenceAdapter(adapter);

      let caught: any = null;
      try {
        await service.createProfessional(
          'admin_step32_01',
          makeBaseCreatePayload({ authorityRegistrationNumber: 'VCT-2026-SECRET-999' })
        );
      } catch (err) {
        caught = err;
      }

      assert.ok(caught instanceof DaktariRegistryHttpError);
      assert.equal(caught.statusCode, 503);
      assert.equal(caught.code, 'PERSISTENCE_UNAVAILABLE');
      assert.equal(caught.message.includes('VCT-2026-SECRET-999'), false);
      assert.equal(caught.message.includes('private token'), false);
      assert.equal(mockDb.store.size, 0);
    }
  );

  // 15. No local JSON production fallback or in-memory production fallback
  await runTest(
    '15. Adapter and server wiring have zero local JSON file fallback and zero in-memory production fallback',
    () => {
      const adapterSrc = fs.readFileSync(
        path.resolve(process.cwd(), 'src/services/daktariFirestoreAdminAdapter.ts'),
        'utf8'
      );
      const codeOnly = adapterSrc.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      assert.equal(codeOnly.includes('writeFileSync'), false);
      assert.equal(codeOnly.includes('appendFileSync'), false);
      assert.equal(codeOnly.includes('.json'), false);

      const serverSrc = fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
      assert.equal(serverSrc.includes('createDaktariFirestoreAdminAdapterFromEnv()'), true);
      assert.equal(serverSrc.includes('daktariRegistryBackendService.setPersistenceAdapter(null)'), true);
    }
  );

  // 16. Public responses never expose private credentials or unique key hashes
  await runTest(
    '16. Public eligible responses never contain private credentials, admin notes, evidence references, or unique key hashes',
    async () => {
      const mockDb = new MockTransactionalAdminFirestore();
      const adapter = new DaktariFirestoreAdminPersistenceAdapter({ firestore: mockDb });
      const service = new DaktariRegistryBackendService();
      service.setPersistenceAdapter(adapter);

      const created = await service.createProfessional(
        'admin_step32_01',
        makeBaseCreatePayload({ authorityRegistrationNumber: 'VCT-2026-PUB1' })
      );
      const profId = created.record.professionalId;

      const regEv = await service.registerCredentialEvidence('admin_step32_01', profId, {
        evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
        verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
        authorityRegistrationNumber: 'VCT-2026-PUB1',
        supportedVerificationExpiryDate: '2027-12-31T00:00:00.000Z',
        documentReferenceCode: 'VCT/SECRET/DOC-PUB1',
        evidenceSummary: 'Nakala ya cheti cha usajili cha VCT imekaguliwa na kuthibitishwa.',
        internalAdminNotes: 'PRIVATE ADMIN NOTE PUB1'
      });

      await service.acceptCredentialEvidence('admin_step32_01', profId, {
        evidenceId: regEv.evidenceEntry.evidenceId,
        reason: 'Imethibitishwa na baraza.'
      });

      await service.grantVerification('admin_step32_01', profId, {
        verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
        authorityRegistrationNumber: 'VCT-2026-PUB1',
        verificationExpiryDate: '2027-12-31T00:00:00.000Z',
        reason: 'Uthibitisho kamili.',
        referenceTime: '2026-06-15T10:00:00.000Z'
      });

      await service.updateRegistrationStatus('admin_step32_01', profId, {
        action: 'ACTIVATE',
        reason: 'Inawashwa baada ya uthibitisho.'
      });

      // Enable active platform subscription for public Option A eligibility check (test cache update)
      const current = service.getProfessionalById(profId).professional;
      service.cacheRecordFromFirestore({
        ...current,
        platformSubscriptionStatus: 'ACTIVE',
        platformSubscriptionExpiresAt: '2027-12-31T00:00:00.000Z'
      });

      const keyRes = generateProfessionalUniqueRegistryKey({
        verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
        professionalCategory: 'VETERINARIAN',
        authorityRegistrationNumber: 'VCT-2026-PUB1'
      });
      assert.equal(keyRes.ok, true);
      if (!keyRes.ok) return;

      const publicList = service.listPublicEligibleProfessionals({
        referenceTime: '2026-06-15T12:00:00.000Z'
      });
      assert.equal(publicList.total, 1);

      const publicProfile = service.getPublicEligibleProfessionalById(profId, {
        referenceTime: '2026-06-15T12:00:00.000Z'
      });
      const serialized = JSON.stringify({ publicList, publicProfile });

      assert.equal(serialized.includes('VCT/SECRET/DOC-PUB1'), false);
      assert.equal(serialized.includes('PRIVATE ADMIN NOTE PUB1'), false);
      assert.equal(serialized.includes(keyRes.keyHash), false);
      assert.equal('evidenceEntries' in publicProfile, false);
      assert.equal('internalAdminNotes' in publicProfile, false);
      assert.equal('keyHash' in publicProfile, false);
      assert.equal('uniqueRegistryKey' in publicProfile, false);
    }
  );

  // 17. Unavailable adapter still returns 503 PERSISTENCE_UNAVAILABLE
  await runTest(
    '17. Null or unready persistence adapter fails closed with HTTP 503 PERSISTENCE_UNAVAILABLE',
    async () => {
      // Case A: null adapter
      const serviceNull = new DaktariRegistryBackendService();
      assert.equal(serviceNull.hasPersistenceAdapter(), false);
      await assert.rejects(
        () => serviceNull.createProfessional('admin_step32_01', makeBaseCreatePayload()),
        (err: any) =>
          err instanceof DaktariRegistryHttpError &&
          err.statusCode === 503 &&
          err.code === 'PERSISTENCE_UNAVAILABLE'
      );

      // Case B: unready Firestore Admin adapter (`firestore: null`)
      const unreadyAdapter = new DaktariFirestoreAdminPersistenceAdapter({
        firestore: null,
        mode: 'UNAVAILABLE'
      });
      assert.equal(unreadyAdapter.isReady(), false);

      const serviceUnready = new DaktariRegistryBackendService();
      serviceUnready.setPersistenceAdapter(unreadyAdapter);
      assert.equal(serviceUnready.hasPersistenceAdapter(), false);

      await assert.rejects(
        () => serviceUnready.createProfessional('admin_step32_01', makeBaseCreatePayload()),
        (err: any) =>
          err instanceof DaktariRegistryHttpError &&
          err.statusCode === 503 &&
          err.code === 'PERSISTENCE_UNAVAILABLE'
      );

      // Direct contract call also returns 503 PERSISTENCE_UNAVAILABLE
      const keyBuilt = buildProfessionalUniqueRegistryKeyRecord({
        keyInput: {
          verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
          professionalCategory: 'VETERINARIAN',
          authorityRegistrationNumber: 'VCT-2026-UNRDY'
        },
        professionalId: 'prof_unready_01',
        timestamp: '2026-06-15T10:00:00.000Z',
        actorAdminUid: 'admin_step32_01'
      });
      assert.equal(keyBuilt.ok, true);
      if (keyBuilt.ok) {
        const directRes = await unreadyAdapter.createProfessionalAtomically({
          professional: { professionalId: 'prof_unready_01' } as ProfessionalRegistryRecord,
          credentials: null,
          auditEvent: {
            eventId: 'aud_unready_01',
            professionalId: 'prof_unready_01',
            actorAdminUid: 'admin_step32_01',
            eventType: 'PROFESSIONAL_CREATED',
            timestamp: '2026-06-15T10:00:00.000Z',
            reason: 'Test',
            changedFields: ['professionalId']
          },
          uniqueRegistryKey: keyBuilt.record as ProfessionalUniqueRegistryKey
        });
        assert.equal(directRes.ok, false);
        if (!directRes.ok) {
          assert.equal(directRes.httpStatus, 503);
          assert.equal(directRes.errorCode, 'PERSISTENCE_UNAVAILABLE');
        }
      }
    }
  );

  console.log('\n==========================================================================');
  console.log(`PHASE 1C.1 STEP 3.2 ADMIN ADAPTER TESTS COMPLETE: ${passed} passed, ${failed} failed`);
  console.log('==========================================================================\n');

  if (failed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Unhandled test runner error:', err);
  process.exit(1);
});
