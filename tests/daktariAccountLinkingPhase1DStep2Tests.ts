/**
 * Ufugaji Update — Daktari Mtaani Kwako V2.1
 * Phase 1D — Step 2: Account Linking Persistence Foundation, Crypto, Auth, Security & Atomic Transaction Test Suite
 *
 * Strictly separates test execution into:
 *   - CATEGORY A: Pure Unit Tests (crypto, normalization, pepper fail-closed, TTL, schema/eligibility/audit validation,
 *                 public projection redaction, static firestore.rules & .env.example verification)
 *   - CATEGORY B: Mock Integration Tests (optimistic-concurrency transactional Firestore mock with snapshot isolation,
 *                 atomicity/rollback, 5 real Promise.all concurrency scenarios, mass-assignment hardening,
 *                 adapter-level guards, and verifyAuthenticatedFirebaseUser() authentication matrix)
 *
 * HONEST VERIFICATION BOUNDARY:
 *   - Category C (Firebase Emulator) and Category D (Live Firebase / Production) are NOT executed in this container
 *     because Java / Firebase Emulator Suite and live Firebase Admin credentials are not available.
 *   - Mock transaction concurrency tests verify our transaction read/write invariants under optimistic locking,
 *     NOT live Firestore backend contention semantics.
 */

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  DaktariLinkCryptoError,
  LINKING_CODE_BASE32_LENGTH,
  LINKING_CODE_DEFAULT_MAX_ATTEMPTS,
  LINKING_CODE_DEFAULT_TTL_HOURS,
  LINKING_CODE_ENTROPY_BYTES,
  LINKING_CODE_MAX_TTL_HOURS,
  LINKING_CODE_MIN_TTL_HOURS,
  LINKING_CODE_PEPPER_ENV_KEY,
  LINKING_CODE_SECRET_LENGTH,
  LINKING_CODE_SELECTOR_LENGTH,
  decodeCrockfordBase32ToBytes,
  encodeBytesToCrockfordBase32,
  formatSplitLinkingCode,
  generateAccountLinkingCode,
  generateOpaqueLinkTokenId,
  hashNormalizedLinkingSecret,
  isValidLinkingTokenSelector,
  normalizeAndHashLinkingCode,
  normalizeLinkingCodeInput,
  parseAndHashLinkingCode,
  parseLinkingCodeInput,
  resolveLinkingCodeExpiry,
  resolveLinkingCodePepper,
  timingSafeCompareCodeHashes
} from '../src/services/daktariAccountLinkCrypto';
import {
  DAKTARI_ACCOUNT_LINKS_COLLECTION,
  DAKTARI_LINK_TOKENS_COLLECTION,
  DAKTARI_REGISTRY_COLLECTIONS,
  DAKTARI_REGISTRY_COLLECTION_PATHS,
  buildProfessionalAccountLinkDocumentPath,
  buildProfessionalLinkTokenDocumentPath,
  evaluateProfessionalAccountLinkEligibility,
  validateProfessionalAccountLinkDocument,
  validateProfessionalLinkTokenDocument
} from '../src/services/daktariRegistryPersistenceFoundation';
import {
  DEFAULT_VERIFICATION_AUTHORITY_CONFIGS,
  evaluateProfessionalPublicEligibility,
  validateRegistryAuditEvent
} from '../src/services/daktariRegistryFoundation';
import {
  FORBIDDEN_PUBLIC_PROJECTION_FIELDS,
  buildAuthoritativePublicDirectoryProjection
} from '../src/services/daktariPublicProjectionService';
import {
  DaktariFirestoreAdminPersistenceAdapter,
  type AdminFirestoreClientLike,
  type AdminFirestoreDocSnapshotLike,
  type AdminFirestoreQuerySnapshotLike,
  type AdminFirestoreTransactionLike
} from '../src/services/daktariFirestoreAdminAdapter';
import {
  ALLOWED_PROFESSIONAL_PATCH_FIELDS,
  FORBIDDEN_MASS_ASSIGNMENT_FIELDS,
  clearDaktariSecurityLogsAndRateLimits,
  clearTrustedServerUsers,
  createSignedTestJwt,
  daktariRegistryBackendService,
  getDaktariSecurityLogs,
  registerTrustedServerUser,
  setAuthenticatedUserAuthLookupForTesting,
  setAuthenticatedUserFirestoreReaderForTesting,
  setDaktariAuthServiceAvailability,
  setFirebaseAdminAuthAvailableForTesting,
  setProductionIdTokenVerifierForTesting,
  verifyAuthenticatedFirebaseUser,
  verifyDaktariAdminRequest
} from '../src/services/daktariRegistryBackendService';
import { hydrateDaktariRegistryFromFirestore } from '../src/services/daktariRegistryHydrationService';
import type {
  ProfessionalAccountLinkDocument,
  ProfessionalLinkTokenDocument,
  ProfessionalRegistryAuditEvent,
  ProfessionalRegistryRecord
} from '../src/types/daktari';

const TEST_PEPPER_ENV: NodeJS.ProcessEnv = {
  DAKTARI_LINK_TOKEN_PEPPER: 'ufugaji-v21-phase1d-test-pepper-8f9c2a4e7b1d6a3f90123456'
};

function deepClone<T>(val: T): T {
  return JSON.parse(JSON.stringify(val));
}

/**
 * Optimistic-concurrency transactional mock Firestore client with:
 * - Per-document version counters
 * - Read-set snapshot tracking inside transactions
 * - Automatic retry on optimistic write conflict (matching real Firestore transaction retry semantics)
 * - Optional async delay between reads and writes to force true Promise.all interleaving
 * - Optional fault injection mid-transaction to prove full rollback
 */
class OptimisticConcurrencyMockFirestore implements AdminFirestoreClientLike {
  private docs = new Map<string, { data: Record<string, any>; version: number }>();
  public failNextTransactionCommit = false;
  public transactionReadDelayMs = 0;
  public totalConflictsRetried = 0;

  private normalizePath(rawPath: string): string {
    return rawPath.replace(/^\/+/, '').replace(/\/+$/, '');
  }

  public seedDoc(collectionName: string, docId: string, data: Record<string, any>): void {
    const key = this.normalizePath(`${collectionName}/${docId}`);
    const prev = this.docs.get(key);
    this.docs.set(key, {
      data: deepClone(data),
      version: (prev?.version ?? 0) + 1
    });
  }

  public getRawDoc(collectionName: string, docId: string): Record<string, any> | null {
    const key = this.normalizePath(`${collectionName}/${docId}`);
    const entry = this.docs.get(key);
    return entry ? deepClone(entry.data) : null;
  }

  public listCollection(collectionName: string): Array<{ id: string; data: Record<string, any> }> {
    const prefix = `${this.normalizePath(collectionName)}/`;
    const out: Array<{ id: string; data: Record<string, any> }> = [];
    for (const [k, v] of this.docs.entries()) {
      if (k.startsWith(prefix)) {
        const rest = k.slice(prefix.length);
        if (!rest.includes('/')) {
          out.push({ id: rest, data: deepClone(v.data) });
        }
      }
    }
    return out;
  }

  public snapshotAll(): Record<string, Record<string, any>> {
    const out: Record<string, Record<string, any>> = {};
    for (const [k, v] of this.docs.entries()) {
      out[k] = deepClone(v.data);
    }
    return out;
  }

  public doc(documentPath: string) {
    const normalized = this.normalizePath(documentPath);
    const segments = normalized.split('/');
    const id = segments[segments.length - 1];
    return {
      id,
      path: normalized,
      get: async (): Promise<AdminFirestoreDocSnapshotLike> => {
        const entry = this.docs.get(normalized);
        return {
          exists: Boolean(entry),
          id,
          data: () => (entry ? deepClone(entry.data) : undefined)
        };
      }
    };
  }

  public collection(collectionPath: string) {
    const normalized = this.normalizePath(collectionPath);
    const self = this;
    const makeQuery = (limitNum?: number, afterId?: string) => ({
      orderBy: () => makeQuery(limitNum, afterId),
      limit: (n: number) => makeQuery(n, afterId),
      startAfter: (cursor: any) => makeQuery(limitNum, typeof cursor === 'string' ? cursor : cursor?.id),
      get: async (): Promise<AdminFirestoreQuerySnapshotLike> => {
        const items = self
          .listCollection(normalized)
          .sort((a, b) => a.id.localeCompare(b.id))
          .filter((item) => (!afterId ? true : item.id > afterId));
        const sliced = typeof limitNum === 'number' ? items.slice(0, limitNum) : items;
        return {
          docs: sliced.map((item) => ({
            exists: true,
            id: item.id,
            data: () => deepClone(item.data)
          }))
        };
      }
    });
    return makeQuery();
  }

  public async runTransaction<T>(
    updateFunction: (tx: AdminFirestoreTransactionLike) => Promise<T>
  ): Promise<T> {
    const maxAttempts = 12;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const readVersions = new Map<string, number>();
      const stagedWrites = new Map<string, { type: 'set'; data: Record<string, any> } | { type: 'delete' }>();
      let hasWritten = false;

      const tx: AdminFirestoreTransactionLike = {
        get: async (docRef) => {
          if (hasWritten) {
            throw new Error('Firestore transactions require all reads to be executed before all writes.');
          }
          const key = this.normalizePath(docRef.path);
          if (this.transactionReadDelayMs > 0) {
            await new Promise((r) => setTimeout(r, this.transactionReadDelayMs));
          }
          const entry = this.docs.get(key);
          if (!readVersions.has(key)) {
            readVersions.set(key, entry?.version ?? 0);
          }
          const segments = key.split('/');
          return {
            exists: Boolean(entry),
            id: segments[segments.length - 1],
            data: () => (entry ? deepClone(entry.data) : undefined)
          };
        },
        set: (docRef, data) => {
          hasWritten = true;
          const key = this.normalizePath(docRef.path);
          stagedWrites.set(key, { type: 'set', data: deepClone(data) });
        },
        delete: (docRef) => {
          hasWritten = true;
          const key = this.normalizePath(docRef.path);
          stagedWrites.set(key, { type: 'delete' });
        }
      };

      const result = await updateFunction(tx);

      if (this.failNextTransactionCommit) {
        this.failNextTransactionCommit = false;
        const err: any = new Error('Simulated mid-transaction Firestore commit failure');
        err.code = 10; // ABORTED
        throw err;
      }

      // Check optimistic concurrency conflict across all read paths
      let conflict = false;
      for (const [key, seenVersion] of readVersions.entries()) {
        const currentVersion = this.docs.get(key)?.version ?? 0;
        if (currentVersion !== seenVersion) {
          conflict = true;
          break;
        }
      }

      if (conflict) {
        this.totalConflictsRetried += 1;
        await new Promise((r) => setTimeout(r, attempt));
        continue;
      }

      // Atomic commit of all staged writes
      for (const [key, op] of stagedWrites.entries()) {
        if (op.type === 'delete') {
          this.docs.delete(key);
        } else {
          const prevVersion = this.docs.get(key)?.version ?? 0;
          this.docs.set(key, {
            data: deepClone(op.data),
            version: prevVersion + 1
          });
        }
      }

      return result;
    }

    const err: any = new Error('Transaction contention retries exhausted');
    err.code = 10;
    throw err;
  }
}

function makeBaseProfessionalRecord(
  overrides: Partial<ProfessionalRegistryRecord> = {}
): ProfessionalRegistryRecord {
  const nowIso = new Date().toISOString();
  return {
    professionalId: overrides.professionalId ?? 'prof_phase1d_001',
    userId: null,
    accountLinkStatus: 'UNLINKED',
    accountLinkedAt: null,
    accountUnlinkedAt: null,
    accountLinkMethod: null,
    accountLinkedByActorUid: null,
    activeLinkTokenId: null,
    activeLinkTokenHash: null,
    fullName: 'Dkt. Amina Kilonzo',
    professionalTitle: 'Daktari wa Mifugo (BVM)',
    professionalCategory: 'VETERINARIAN',
    legacyProfessionalType: 'Veterinarian',
    region: 'Morogoro',
    district: 'Morogoro Mjini',
    wardOrArea: 'Mazimbu',
    locationDescription: 'Karibu na SUA',
    animalTypesServed: ['Ngombe', 'Mbuzi'],
    specialization: ['Chanjo', 'Tiba'],
    emergencyAvailable: true,
    availability: 'available_today',
    phone: '+255712111222',
    whatsapp: '+255712111222',
    publicContactSharingApproved: true,
    bio: 'Daktari wa mifugo mwenye uzoefu.',
    profileImage: '',
    verificationStatus: 'PENDING',
    registrationStatus: 'DRAFT',
    verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
    authorityRegistrationNumber: 'VCT-2026-1001',
    verifiedByAdminUid: null,
    verifiedAt: null,
    verificationExpiryDate: null,
    verificationExpiryTimeMs: null,
    verificationEvidenceStatus: 'NOT_PROVIDED',
    platformSubscriptionStatus: 'NONE',
    platformSubscriptionExpiresAt: null,
    platformSubscriptionExpiryTimeMs: null,
    platformSubscriptionPlanCode: null,
    recordClassification: 'STANDARD_REGISTRY',
    isDemoRecord: false,
    isRestricted: false,
    authorityStatus: 'ACTIVE',
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides
  };
}

let unitPassed = 0;
let unitFailed = 0;
let mockPassed = 0;
let mockFailed = 0;

async function runCase(
  category: 'UNIT' | 'MOCK_INTEGRATION',
  name: string,
  fn: () => Promise<void> | void
): Promise<void> {
  try {
    await fn();
    if (category === 'UNIT') unitPassed += 1;
    else mockPassed += 1;
    console.log(`  [${category}] PASS: ${name}`);
  } catch (err: any) {
    if (category === 'UNIT') unitFailed += 1;
    else mockFailed += 1;
    console.error(`  [${category}] FAIL: ${name}`);
    console.error('       ', err?.stack || err?.message || err);
  }
}

async function main(): Promise<void> {
  console.log('\n==========================================================================');
  console.log('UFUGAJI UPDATE V2.1 — PHASE 1D STEP 2 ACCOUNT LINKING TEST SUITE');
  console.log('==========================================================================\n');

  // ==========================================================================
  // CATEGORY A: PURE UNIT TESTS
  // ==========================================================================
  console.log('--- CATEGORY A: PURE UNIT TESTS ---');

  await runCase('UNIT', 'A1. CSPRNG split-token format (DAK-{26-selector}-{26-secret}), independent 128-bit entropy, and lossless round-trip', () => {
    const seenCodes = new Set<string>();
    const seenHashes = new Set<string>();
    const seenTokenIds = new Set<string>();
    const seenSecrets = new Set<string>();

    for (let i = 0; i < 50; i++) {
      const bundle = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });
      assert.match(
        bundle.rawCode,
        /^DAK-[0-9A-HJKMNP-TV-Z]{26}-[0-9A-HJKMNP-TV-Z]{26}$/,
        `Unexpected split-token format: ${bundle.rawCode}`
      );
      assert.match(bundle.codeHash, /^[a-f0-9]{64}$/);
      assert.equal(bundle.tokenId.length, LINKING_CODE_SELECTOR_LENGTH);
      assert.equal(isValidLinkingTokenSelector(bundle.tokenId), true);
      assert.equal(bundle.ttlHours, LINKING_CODE_DEFAULT_TTL_HOURS);
      assert.equal(bundle.maxAttempts, LINKING_CODE_DEFAULT_MAX_ATTEMPTS);

      const parsed = parseLinkingCodeInput(bundle.rawCode);
      assert.ok(parsed);
      assert.equal(parsed.tokenId, bundle.tokenId);
      assert.equal(parsed.canonicalSecret.length, LINKING_CODE_SECRET_LENGTH);
      assert.notEqual(parsed.tokenId, parsed.canonicalSecret, 'Selector and secret must be independently random');
      assert.equal(parsed.normalizedSecret, bundle.normalizedSecret);
      assert.equal(parsed.normalizedCode, bundle.normalizedCode);
      assert.equal(formatSplitLinkingCode(parsed.tokenId, parsed.canonicalSecret), bundle.rawCode);

      // Verify lossless 128-bit decode round-trip for BOTH selector and secret
      const decodedSelector = decodeCrockfordBase32ToBytes(parsed.tokenId);
      const decodedSecret = decodeCrockfordBase32ToBytes(parsed.canonicalSecret);
      assert.ok(decodedSelector && decodedSelector.length === LINKING_CODE_ENTROPY_BYTES);
      assert.ok(decodedSecret && decodedSecret.length === LINKING_CODE_ENTROPY_BYTES);
      assert.equal(encodeBytesToCrockfordBase32(decodedSelector), parsed.tokenId);
      assert.equal(encodeBytesToCrockfordBase32(decodedSecret), parsed.canonicalSecret);

      assert.equal(seenCodes.has(bundle.rawCode), false);
      assert.equal(seenHashes.has(bundle.codeHash), false);
      assert.equal(seenTokenIds.has(bundle.tokenId), false);
      assert.equal(seenSecrets.has(parsed.canonicalSecret), false);
      seenCodes.add(bundle.rawCode);
      seenHashes.add(bundle.codeHash);
      seenTokenIds.add(bundle.tokenId);
      seenSecrets.add(parsed.canonicalSecret);
    }

    // Explicit zero/max 16-byte edge vectors round-trip losslessly
    const allZero = encodeBytesToCrockfordBase32(Buffer.alloc(16, 0x00));
    assert.deepEqual(decodeCrockfordBase32ToBytes(allZero), Buffer.alloc(16, 0x00));
    const allMax = encodeBytesToCrockfordBase32(Buffer.alloc(16, 0xff));
    assert.deepEqual(decodeCrockfordBase32ToBytes(allMax), Buffer.alloc(16, 0xff));
  });

  await runCase('UNIT', 'A2. Split-code parsing handles case, separators, prefix omission, Crockford O/I/L, and rejects invalid selector or secret', () => {
    const bundle = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });
    const parsed = parseLinkingCodeInput(bundle.rawCode)!;
    const bare52 = `${parsed.tokenId}${parsed.canonicalSecret}`;

    // Lowercase, spaces, underscores, no separators, no prefix
    assert.equal(normalizeLinkingCodeInput(bundle.rawCode.toLowerCase()), bundle.normalizedCode);
    assert.equal(normalizeLinkingCodeInput(`  ${bundle.rawCode.replace(/-/g, ' ')}  `), bundle.normalizedCode);
    assert.equal(normalizeLinkingCodeInput(bundle.rawCode.replace(/-/g, '_')), bundle.normalizedCode);
    assert.equal(normalizeLinkingCodeInput(bundle.rawCode.replace(/-/g, '')), bundle.normalizedCode);
    assert.equal(normalizeLinkingCodeInput(bare52.toLowerCase()), bundle.normalizedCode);

    // Crockford O -> 0, I/L -> 1 transcription test across BOTH selector and secret
    const detSelectorBytes = Buffer.from('00084210842108421084210842108420', 'hex');
    const detSecretBytes = Buffer.from('10084210842108421084210842108420', 'hex');
    const canonicalSel = encodeBytesToCrockfordBase32(detSelectorBytes);
    const canonicalSec = encodeBytesToCrockfordBase32(detSecretBytes);
    const transcribedSel = canonicalSel.replace(/0/g, 'o').replace(/1/g, 'l');
    const transcribedSec = canonicalSec.replace(/0/g, 'O').replace(/1/g, 'I');
    const parsedTranscribed = parseLinkingCodeInput(`dak-${transcribedSel}-${transcribedSec}`);
    assert.ok(parsedTranscribed);
    assert.equal(parsedTranscribed.tokenId, canonicalSel);
    assert.equal(parsedTranscribed.canonicalSecret, canonicalSec);
    assert.equal(parsedTranscribed.normalizedCode, `DAK:${canonicalSel}:${canonicalSec}`);

    // Invalid inputs strictly return null
    assert.equal(normalizeLinkingCodeInput(''), null);
    assert.equal(normalizeLinkingCodeInput('   '), null);
    assert.equal(normalizeLinkingCodeInput(null), null);
    assert.equal(normalizeLinkingCodeInput(12345), null);
    assert.equal(normalizeLinkingCodeInput('DAK-SHORT'), null);
    assert.equal(normalizeLinkingCodeInput(`DAK-${canonicalSel}`), null); // Missing secret
    assert.equal(normalizeLinkingCodeInput(`BAD-${canonicalSel}-${canonicalSec}`), null);
    // 'U' is forbidden in Crockford Base32 (in selector or secret)
    assert.equal(normalizeLinkingCodeInput(`DAK-${'U'.repeat(26)}-${canonicalSec}`), null);
    assert.equal(normalizeLinkingCodeInput(`DAK-${canonicalSel}-${'U'.repeat(26)}`), null);
    // Special chars forbidden
    assert.equal(normalizeLinkingCodeInput(`DAK-${canonicalSel}-${canonicalSec.slice(0, 25)}!`), null);
    // Non-zero trailing padding bits rejected in EITHER selector OR secret
    assert.equal(normalizeLinkingCodeInput(`DAK-${'0'.repeat(25)}1-${canonicalSec}`), null);
    assert.equal(normalizeLinkingCodeInput(`DAK-${canonicalSel}-${'0'.repeat(25)}1`), null);
  });

  await runCase('UNIT', 'A3. Secret-only HMAC-SHA256 determinism, pepper isolation, missing/short pepper fail-closed, and timingSafeCompareCodeHashes', () => {
    const bundle = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });
    const parsed = parseLinkingCodeInput(bundle.rawCode)!;

    const res1 = parseAndHashLinkingCode(bundle.rawCode.toLowerCase().replace(/-/g, ' '), {
      env: TEST_PEPPER_ENV
    });
    assert.ok(res1);
    assert.equal(res1.tokenId, bundle.tokenId);
    assert.equal(res1.codeHash, bundle.codeHash);
    assert.equal(timingSafeCompareCodeHashes(res1.codeHash, bundle.codeHash), true);

    // Proof that codeHash hashes ONLY the secret component:
    // Same secret with a different selector produces the same codeHash,
    // while same selector with a different secret produces a different codeHash.
    const otherSelector = generateOpaqueLinkTokenId();
    const otherSecret = generateOpaqueLinkTokenId();
    const sameSecretDiffSel = parseAndHashLinkingCode(
      formatSplitLinkingCode(otherSelector, parsed.canonicalSecret),
      { env: TEST_PEPPER_ENV }
    )!;
    assert.equal(sameSecretDiffSel.tokenId, otherSelector);
    assert.equal(sameSecretDiffSel.codeHash, bundle.codeHash);

    const sameSelDiffSecret = parseAndHashLinkingCode(
      formatSplitLinkingCode(bundle.tokenId, otherSecret),
      { env: TEST_PEPPER_ENV }
    )!;
    assert.equal(sameSelDiffSecret.tokenId, bundle.tokenId);
    assert.notEqual(sameSelDiffSecret.codeHash, bundle.codeHash);

    // Different pepper yields different digest
    const otherPepperHash = hashNormalizedLinkingSecret(bundle.normalizedSecret, {
      env: { [LINKING_CODE_PEPPER_ENV_KEY]: 'different-server-pepper-value-999999999999' }
    });
    assert.notEqual(otherPepperHash, bundle.codeHash);
    assert.equal(timingSafeCompareCodeHashes(otherPepperHash, bundle.codeHash), false);

    // Missing / empty / short pepper fails closed
    for (const badEnv of [{}, { [LINKING_CODE_PEPPER_ENV_KEY]: '' }, { [LINKING_CODE_PEPPER_ENV_KEY]: 'short-123' }]) {
      assert.throws(
        () => resolveLinkingCodePepper({ env: badEnv }),
        (err: any) => err instanceof DaktariLinkCryptoError && err.code === 'LINK_TOKEN_PEPPER_MISSING'
      );
      assert.throws(
        () => generateAccountLinkingCode({ pepperOptions: { env: badEnv } }),
        (err: any) => err instanceof DaktariLinkCryptoError && err.code === 'LINK_TOKEN_PEPPER_MISSING'
      );
      assert.throws(
        () => normalizeAndHashLinkingCode(bundle.rawCode, { env: badEnv }),
        (err: any) => err instanceof DaktariLinkCryptoError && err.code === 'LINK_TOKEN_PEPPER_MISSING'
      );
    }

    // timingSafeCompareCodeHashes rejects malformed or unequal length inputs safely
    assert.equal(timingSafeCompareCodeHashes(null, bundle.codeHash), false);
    assert.equal(timingSafeCompareCodeHashes('abc', bundle.codeHash), false);
    assert.equal(timingSafeCompareCodeHashes('z'.repeat(64), bundle.codeHash), false);
    assert.equal(timingSafeCompareCodeHashes(bundle.codeHash.slice(0, 62), bundle.codeHash), false);
  });

  await runCase('UNIT', 'A4. TTL validation enforces default 48h, min 1h, max 72h, and rejects out-of-range values', () => {
    const fixedNow = Date.UTC(2026, 6, 1, 12, 0, 0);
    const def = resolveLinkingCodeExpiry({ nowMs: fixedNow });
    assert.equal(def.ttlHours, 48);
    assert.equal(def.expiresAtMs, fixedNow + 48 * 3600 * 1000);

    const min = resolveLinkingCodeExpiry({ ttlHours: LINKING_CODE_MIN_TTL_HOURS, nowMs: fixedNow });
    assert.equal(min.ttlHours, 1);
    const max = resolveLinkingCodeExpiry({ ttlHours: LINKING_CODE_MAX_TTL_HOURS, nowMs: fixedNow });
    assert.equal(max.ttlHours, 72);

    for (const badTtl of [0, -5, 0.5, 72.1, 73, 168, Number.NaN, Number.POSITIVE_INFINITY, '24' as any]) {
      assert.throws(
        () => resolveLinkingCodeExpiry({ ttlHours: badTtl, nowMs: fixedNow }),
        (err: any) => err instanceof DaktariLinkCryptoError && err.code === 'INVALID_LINKING_CODE_TTL'
      );
    }
  });

  await runCase('UNIT', 'A5. Collection constants, selector-keyed path builders, link eligibility matrix, and document validators', () => {
    assert.equal(DAKTARI_ACCOUNT_LINKS_COLLECTION, 'professionalAccountLinks');
    assert.equal(DAKTARI_LINK_TOKENS_COLLECTION, 'professionalLinkTokens');
    assert.equal(DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONAL_ACCOUNT_LINKS, 'professionalAccountLinks');
    assert.equal(DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONAL_LINK_TOKENS, 'professionalLinkTokens');
    assert.equal(DAKTARI_REGISTRY_COLLECTION_PATHS.PROFESSIONAL_ACCOUNT_LINKS, '/professionalAccountLinks');
    assert.equal(DAKTARI_REGISTRY_COLLECTION_PATHS.PROFESSIONAL_LINK_TOKENS, '/professionalLinkTokens');
    assert.equal(buildProfessionalAccountLinkDocumentPath('uid_abc'), '/professionalAccountLinks/uid_abc');
    const sampleSelector = generateOpaqueLinkTokenId();
    assert.equal(
      buildProfessionalLinkTokenDocumentPath(sampleSelector),
      `/professionalLinkTokens/${sampleSelector}`
    );
    assert.throws(() => buildProfessionalLinkTokenDocumentPath('a'.repeat(64)));
    assert.throws(() => buildProfessionalLinkTokenDocumentPath('DAK-RAW-CODE'));

    // Eligible statuses for linking: VERIFIED, PENDING, NEEDS_CORRECTION, EXPIRED
    for (const status of ['VERIFIED', 'PENDING', 'NEEDS_CORRECTION', 'EXPIRED'] as const) {
      const check = evaluateProfessionalAccountLinkEligibility(
        makeBaseProfessionalRecord({ verificationStatus: status })
      );
      assert.equal(check.eligible, true, `Expected ${status} to be eligible for linking`);
    }

    // Blocked statuses/flags: UNVERIFIED, REJECTED, SUSPENDED, ARCHIVED, DEMO_ARCHIVE, isDemoRecord, isRestricted
    for (const [label, patch] of [
      ['UNVERIFIED', { verificationStatus: 'UNVERIFIED' }],
      ['REJECTED', { verificationStatus: 'REJECTED' }],
      ['SUSPENDED', { verificationStatus: 'SUSPENDED' }],
      ['ARCHIVED reg', { registrationStatus: 'ARCHIVED' }],
      ['DEMO_ARCHIVE', { recordClassification: 'DEMO_ARCHIVE' }],
      ['isDemoRecord', { isDemoRecord: true }],
      ['isRestricted', { isRestricted: true }]
    ] as Array<[string, Partial<ProfessionalRegistryRecord>]>) {
      const check = evaluateProfessionalAccountLinkEligibility(makeBaseProfessionalRecord(patch));
      assert.equal(check.eligible, false, `Expected ${label} to be blocked from linking`);
    }

    // Token document validator rejects forbidden rawCode/pepper fields
    const validToken: ProfessionalLinkTokenDocument = {
      tokenId: generateOpaqueLinkTokenId(),
      codeHash: 'b'.repeat(64),
      professionalId: 'prof_001',
      status: 'ACTIVE',
      issuedByAdminUid: 'admin_01',
      issuedAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 3600_000).toISOString(),
      expiresAtMs: Date.now() + 3600_000,
      failedAttempts: 0,
      maxAttempts: 5,
      consumedByUserId: null,
      consumedAt: null,
      revokedByAdminUid: null,
      revokedAt: null,
      revokeReason: null
    };
    assert.equal(validateProfessionalLinkTokenDocument(validToken, validToken.tokenId).valid, true);
    assert.equal(
      validateProfessionalLinkTokenDocument(validToken, generateOpaqueLinkTokenId()).valid,
      false
    );
    assert.equal(
      validateProfessionalLinkTokenDocument({ ...validToken, rawCode: 'DAK-XXXX' } as any).valid,
      false
    );
    assert.equal(
      validateProfessionalLinkTokenDocument({ ...validToken, rawSecret: 'SECRET' } as any).valid,
      false
    );

    const validLink: ProfessionalAccountLinkDocument = {
      userId: 'farmer_001',
      professionalId: 'prof_001',
      status: 'ACTIVE',
      linkMethod: 'ONE_TIME_CODE',
      linkedAt: new Date().toISOString(),
      linkedByActorUid: 'farmer_001',
      unlinkedAt: null,
      unlinkedByActorUid: null,
      unlinkReason: null,
      updatedAt: new Date().toISOString()
    };
    assert.equal(validateProfessionalAccountLinkDocument(validLink).valid, true);
  });

  await runCase('UNIT', 'A6. Audit validator enforces strict actor rules for Phase 1C.1 admin events AND Phase 1D USER/ADMIN/SYSTEM events', () => {
    const nowIso = new Date().toISOString();

    // Phase 1C.1 admin event WITHOUT actorAdminUid -> MUST STILL FAIL
    const badPhase1CEvent: ProfessionalRegistryAuditEvent = {
      eventId: 'aud_001',
      professionalId: 'prof_001',
      eventType: 'VERIFICATION_GRANTED',
      actorAdminUid: null,
      changedFields: ['verificationStatus'],
      reason: 'Missing admin UID',
      timestamp: nowIso
    };
    assert.equal(validateRegistryAuditEvent(badPhase1CEvent).valid, false);

    // ACCOUNT_LINK_CODE_ISSUED requires ADMIN actorAdminUid
    assert.equal(
      validateRegistryAuditEvent({
        eventId: 'aud_issue_bad',
        professionalId: 'prof_001',
        eventType: 'ACCOUNT_LINK_CODE_ISSUED',
        actorType: 'USER',
        actorUid: 'farmer_001',
        actorAdminUid: null,
        changedFields: ['accountLinkStatus'],
        reason: 'User cannot issue code',
        timestamp: nowIso
      }).valid,
      false
    );
    assert.equal(
      validateRegistryAuditEvent({
        eventId: 'aud_issue_ok',
        professionalId: 'prof_001',
        eventType: 'ACCOUNT_LINK_CODE_ISSUED',
        actorType: 'ADMIN',
        actorUid: 'admin_01',
        actorAdminUid: 'admin_01',
        changedFields: ['accountLinkStatus'],
        tokenId: 'lnk_0123456789abcdef01234567',
        reason: 'Admin issued linking code',
        timestamp: nowIso
      }).valid,
      true
    );

    // ACCOUNT_LINKED requires USER actor with actorAdminUid === null
    assert.equal(
      validateRegistryAuditEvent({
        eventId: 'aud_link_ok',
        professionalId: 'prof_001',
        eventType: 'ACCOUNT_LINKED',
        actorType: 'USER',
        actorUid: 'farmer_001',
        actorAdminUid: null,
        changedFields: ['userId', 'accountLinkStatus'],
        targetUserId: 'farmer_001',
        tokenId: 'lnk_0123456789abcdef01234567',
        linkMethod: 'ONE_TIME_CODE',
        reason: 'User redeemed one-time linking code',
        timestamp: nowIso
      }).valid,
      true
    );
    assert.equal(
      validateRegistryAuditEvent({
        eventId: 'aud_link_bad_admin',
        professionalId: 'prof_001',
        eventType: 'ACCOUNT_LINKED',
        actorType: 'ADMIN',
        actorUid: 'admin_01',
        actorAdminUid: 'admin_01',
        changedFields: ['userId', 'accountLinkStatus'],
        reason: 'Admin cannot impersonate user link event',
        timestamp: nowIso
      }).valid,
      false
    );

    // SYSTEM event requires approved system actorUid
    assert.equal(
      validateRegistryAuditEvent({
        eventId: 'aud_sys_bad',
        professionalId: 'prof_001',
        eventType: 'ACCOUNT_LINK_CODE_REVOKED',
        actorType: 'SYSTEM',
        actorUid: 'arbitrary_unknown_sys',
        actorAdminUid: null,
        changedFields: ['accountLinkStatus'],
        reason: 'Unapproved system actor',
        timestamp: nowIso
      }).valid,
      false
    );
    assert.equal(
      validateRegistryAuditEvent({
        eventId: 'aud_sys_ok',
        professionalId: 'prof_001',
        eventType: 'ACCOUNT_LINK_CODE_REVOKED',
        actorType: 'SYSTEM',
        actorUid: 'SYSTEM_ACCOUNT_LINK_PROTECTION',
        actorAdminUid: null,
        changedFields: ['accountLinkStatus'],
        reason: 'Auto-revoked replaced token',
        timestamp: nowIso
      }).valid,
      true
    );

    // Audit event containing rawCode or codeHash in changedFields/newValues -> MUST BE REJECTED
    assert.equal(
      validateRegistryAuditEvent({
        eventId: 'aud_secret_leak',
        professionalId: 'prof_001',
        eventType: 'ACCOUNT_LINK_CODE_ISSUED',
        actorType: 'ADMIN',
        actorUid: 'admin_01',
        actorAdminUid: 'admin_01',
        changedFields: ['codeHash'],
        newValues: { rawCode: 'DAK-1234' },
        reason: 'Leak attempt',
        timestamp: nowIso
      }).valid,
      false
    );
  });

  await runCase('UNIT', 'A7. Public projection never exposes account-link fields and keeps linked PENDING/NEEDS_CORRECTION/EXPIRED hidden', () => {
    const expectedForbidden = [
      'userId',
      'accountLinkStatus',
      'accountLinkedAt',
      'accountUnlinkedAt',
      'accountLinkMethod',
      'accountLinkedByActorUid',
      'activeLinkTokenId',
      'activeLinkTokenHash',
      'codeHash',
      'tokenHash',
      'tokenId',
      'rawCode',
      'rawSecret',
      'linkingCode',
      'normalizedCode',
      'normalizedSecret',
      'canonicalSecret',
      'secret'
    ];
    for (const field of expectedForbidden) {
      assert.ok(
        (FORBIDDEN_PUBLIC_PROJECTION_FIELDS as readonly string[]).includes(field),
        `Expected ${field} in FORBIDDEN_PUBLIC_PROJECTION_FIELDS`
      );
    }

    const futureIso = new Date(Date.now() + 90 * 24 * 3600 * 1000).toISOString();
    const linkedEligible = makeBaseProfessionalRecord({
      userId: 'farmer_secret_uid_123',
      accountLinkStatus: 'LINKED',
      accountLinkedAt: new Date().toISOString(),
      accountLinkMethod: 'ONE_TIME_CODE',
      accountLinkedByActorUid: 'farmer_secret_uid_123',
      activeLinkTokenId: generateOpaqueLinkTokenId(),
      activeLinkTokenHash: 'c'.repeat(64),
      verificationStatus: 'VERIFIED',
      registrationStatus: 'ACTIVE',
      verificationEvidenceStatus: 'ACCEPTED',
      verifiedByAdminUid: 'admin_01',
      verifiedAt: new Date().toISOString(),
      verificationExpiryDate: futureIso,
      verificationExpiryTimeMs: Date.parse(futureIso),
      platformSubscriptionStatus: 'ACTIVE',
      platformSubscriptionExpiresAt: futureIso,
      platformSubscriptionExpiryTimeMs: Date.parse(futureIso)
    });

    const authorities = DEFAULT_VERIFICATION_AUTHORITY_CONFIGS.map((a) => ({
      ...a,
      status: 'ACTIVE' as const
    }));
    const projResult = buildAuthoritativePublicDirectoryProjection(linkedEligible, {
      referenceTime: Date.now(),
      hasAcceptedCredentialEvidence: true
    });
    assert.equal(projResult.eligible, true, 'Fully eligible linked professional should produce a public projection');
    assert.ok(projResult.projection);
    const serialized = JSON.stringify(projResult.projection);
    assert.equal(serialized.includes('farmer_secret_uid_123'), false);
    assert.equal(serialized.includes('accountLinkStatus'), false);
    assert.equal(serialized.includes('activeLinkTokenId'), false);
    assert.equal(serialized.includes('activeLinkTokenHash'), false);
    assert.equal(serialized.includes('ONE_TIME_CODE'), false);

    // Linked but PENDING / NEEDS_CORRECTION / EXPIRED remains strictly hidden
    for (const st of ['PENDING', 'NEEDS_CORRECTION', 'EXPIRED'] as const) {
      const hiddenRec = { ...linkedEligible, verificationStatus: st };
      assert.equal(
        evaluateProfessionalPublicEligibility(hiddenRec, {
          referenceTime: Date.now()
        }).eligible,
        false
      );
      const hiddenProj = buildAuthoritativePublicDirectoryProjection(hiddenRec, {
        referenceTime: Date.now(),
        hasAcceptedCredentialEvidence: true
      });
      assert.equal(hiddenProj.eligible, false);
      assert.equal(hiddenProj.projection, null);
    }
  });

  await runCase('UNIT', 'A8. Static verification of firestore.rules server-only linking rules and .env.example placeholder', () => {
    const rulesSrc = fs.readFileSync(path.resolve(process.cwd(), 'firestore.rules'), 'utf8');
    const envExampleSrc = fs.readFileSync(path.resolve(process.cwd(), '.env.example'), 'utf8');

    assert.match(
      rulesSrc,
      /match \/professionalAccountLinks\/\{userId\}\s*\{\s*allow read, write: if false;\s*\}/,
      'firestore.rules must strictly deny all client reads/writes on /professionalAccountLinks/{userId}'
    );
    assert.match(
      rulesSrc,
      /match \/professionalLinkTokens\/\{tokenId\}\s*\{\s*allow read, write: if false;\s*\}/,
      'firestore.rules must strictly deny all client reads/writes on /professionalLinkTokens/{tokenId}'
    );
    // Preserve existing Step 3.4A server-only collections and catch-all deny
    assert.match(rulesSrc, /match \/professionals\/\{professionalId\}\s*\{\s*allow read, write: if false;\s*\}/);
    assert.match(rulesSrc, /match \/publicDirectoryProfessionals\/\{professionalId\}\s*\{\s*allow read: if false;/);
    assert.match(rulesSrc, /match \/\{document=\*\*\}\s*\{\s*allow read, write: if false;\s*\}/);

    // .env.example documents DAKTARI_LINK_TOKEN_PEPPER="" with no embedded secret
    assert.match(envExampleSrc, /^DAKTARI_LINK_TOKEN_PEPPER=""$/m);
    assert.equal(envExampleSrc.includes('VITE_DAKTARI_LINK_TOKEN_PEPPER'), false);
  });

  // ==========================================================================
  // CATEGORY B: MOCK INTEGRATION TESTS
  // ==========================================================================
  console.log('\n--- CATEGORY B: MOCK INTEGRATION TESTS ---');

  await runCase('MOCK_INTEGRATION', 'B1. Mass-assignment & adapter-level guards block userId and account-link mutations on generic create/PATCH/update', async () => {
    const mockDb = new OptimisticConcurrencyMockFirestore();
    for (const auth of DEFAULT_VERIFICATION_AUTHORITY_CONFIGS) {
      mockDb.seedDoc('verificationAuthorities', auth.authorityId, { ...auth, status: 'ACTIVE' });
    }
    const adapter = new DaktariFirestoreAdminPersistenceAdapter({
      firestore: mockDb,
      projectId: 'ufugaji-phase1d-mock'
    });
    daktariRegistryBackendService.resetStoreForTesting();
    daktariRegistryBackendService.setPersistenceAdapter(adapter);
    await hydrateDaktariRegistryFromFirestore({
      adapter,
      service: daktariRegistryBackendService
    });

    // Verify allowlist & denylist constants
    assert.equal(ALLOWED_PROFESSIONAL_PATCH_FIELDS.includes('userId'), false);
    for (const f of [
      'userId',
      'accountLinkStatus',
      'accountLinkedAt',
      'accountUnlinkedAt',
      'accountLinkMethod',
      'accountLinkedByActorUid',
      'activeLinkTokenId',
      'activeLinkTokenHash'
    ]) {
      assert.equal(FORBIDDEN_MASS_ASSIGNMENT_FIELDS.includes(f), true, `${f} must be forbidden`);
    }

    // Generic createProfessional rejects non-null userId and link lifecycle fields with HTTP 400
    for (const badField of [
      { userId: 'farmer_001' },
      { userId: '' },
      { accountLinkStatus: 'LINKED' },
      { accountLinkedAt: new Date().toISOString() },
      { accountLinkMethod: 'ONE_TIME_CODE' },
      { activeLinkTokenId: generateOpaqueLinkTokenId() },
      { activeLinkTokenHash: 'a'.repeat(64) },
      { rawCode: 'DAK-1234' },
      { rawSecret: 'SECRET' }
    ]) {
      await assert.rejects(
        () =>
          daktariRegistryBackendService.createProfessional('admin_01', {
            fullName: 'Dkt. Blocked Create',
            professionalCategory: 'VETERINARIAN',
            region: 'Arusha',
            district: 'Arusha Mjini',
            phone: '+255712000111',
            ...badField
          }),
        (err: any) => err?.statusCode === 400 && err?.errorCode === 'ACCOUNT_LINK_FIELD_FORBIDDEN'
      );
    }

    // Valid unlinked creation succeeds
    const created = await daktariRegistryBackendService.createProfessional('admin_01', {
      fullName: 'Dkt. Halali Unlinked',
      professionalCategory: 'VETERINARIAN',
      region: 'Arusha',
      district: 'Arusha Mjini',
      phone: '+255712000222'
    });
    assert.equal(created.record.userId, null);
    assert.equal(created.record.accountLinkStatus, 'UNLINKED');
    assert.equal(created.record.activeLinkTokenId, null);

    // Generic PATCH rejects userId (set, reassign, OR null clear) and all link fields with HTTP 400
    for (const badPatch of [
      { userId: 'farmer_001' },
      { userId: null },
      { accountLinkStatus: 'LINKED' },
      { accountLinkedAt: new Date().toISOString() },
      { accountUnlinkedAt: new Date().toISOString() },
      { accountLinkMethod: 'ONE_TIME_CODE' },
      { accountLinkedByActorUid: 'farmer_001' },
      { activeLinkTokenId: generateOpaqueLinkTokenId() },
      { activeLinkTokenHash: 'd'.repeat(64) }
    ]) {
      await assert.rejects(
        () =>
          daktariRegistryBackendService.updateProfessionalProfile(
            'admin_01',
            created.record.professionalId,
            badPatch
          ),
        (err: any) =>
          err?.statusCode === 400 && err?.errorCode === 'IMMUTABLE_OR_GOVERNANCE_FIELD_FORBIDDEN'
      );
    }

    // Adapter-level defense-in-depth: direct call to updateProfessionalAtomically mutating userId is blocked
    const tamperedRecord: ProfessionalRegistryRecord = {
      ...created.record,
      userId: 'farmer_bypass_attempt',
      accountLinkStatus: 'LINKED'
    };
    const adapterRes = await adapter.updateProfessionalAtomically({
      professional: tamperedRecord,
      auditEvent: {
        eventId: 'aud_tamper_01',
        professionalId: created.record.professionalId,
        eventType: 'PROFESSIONAL_UPDATED',
        actorAdminUid: 'admin_01',
        changedFields: ['userId'],
        reason: 'Direct adapter tamper attempt',
        timestamp: new Date().toISOString()
      }
    });
    assert.equal(adapterRes.ok, false);
    if (adapterRes.ok === false) {
      assert.equal(adapterRes.httpStatus, 400);
      assert.equal(adapterRes.errorCode, 'INVALID_PAYLOAD');
    }
    const persistedAfterTamper = mockDb.getRawDoc('professionals', created.record.professionalId);
    assert.equal(persistedAfterTamper?.userId, null);
    assert.equal(persistedAfterTamper?.accountLinkStatus, 'UNLINKED');
  });

  await runCase('MOCK_INTEGRATION', 'B2. Issue code eligibility, replacement revocation, and zero secret persistence', async () => {
    const mockDb = new OptimisticConcurrencyMockFirestore();
    const adapter = new DaktariFirestoreAdminPersistenceAdapter({
      firestore: mockDb,
      projectId: 'ufugaji-phase1d-mock'
    });

    // Seed eligible (PENDING) and ineligible (UNVERIFIED, REJECTED, SUSPENDED, DEMO_ARCHIVE) professionals
    mockDb.seedDoc('professionals', 'prof_pending', makeBaseProfessionalRecord({ professionalId: 'prof_pending', verificationStatus: 'PENDING' }));
    mockDb.seedDoc('professionals', 'prof_unverified', makeBaseProfessionalRecord({ professionalId: 'prof_unverified', verificationStatus: 'UNVERIFIED' }));
    mockDb.seedDoc('professionals', 'prof_rejected', makeBaseProfessionalRecord({ professionalId: 'prof_rejected', verificationStatus: 'REJECTED' }));
    mockDb.seedDoc('professionals', 'prof_suspended', makeBaseProfessionalRecord({ professionalId: 'prof_suspended', verificationStatus: 'SUSPENDED' }));
    mockDb.seedDoc('professionals', 'prof_demo', makeBaseProfessionalRecord({ professionalId: 'prof_demo', verificationStatus: 'VERIFIED', recordClassification: 'DEMO_ARCHIVE', isDemoRecord: true }));

    for (const blockedId of ['prof_unverified', 'prof_rejected', 'prof_suspended', 'prof_demo']) {
      const c = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });
      const res = await adapter.issueLinkCodeAtomically({
        professionalId: blockedId,
        actorAdminUid: 'admin_01',
        tokenId: c.tokenId,
        codeHash: c.codeHash,
        issuedAt: c.issuedAt,
        expiresAt: c.expiresAt,
        expiresAtMs: c.expiresAtMs,
        maxAttempts: c.maxAttempts,
        auditEventId: `aud_block_${blockedId}`,
        reason: 'Attempt issue on blocked record'
      });
      assert.equal(res.ok, false, `Expected ${blockedId} to be blocked`);
      if (res.ok === false) {
        assert.equal(res.httpStatus, 400);
        assert.equal(res.errorCode, 'PROFESSIONAL_NOT_ELIGIBLE_FOR_LINKING');
      }
    }

    // Issue 1st code on PENDING professional
    const c1 = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });
    const issue1 = await adapter.issueLinkCodeAtomically({
      professionalId: 'prof_pending',
      actorAdminUid: 'admin_01',
      tokenId: c1.tokenId,
      codeHash: c1.codeHash,
      issuedAt: c1.issuedAt,
      expiresAt: c1.expiresAt,
      expiresAtMs: c1.expiresAtMs,
      maxAttempts: c1.maxAttempts,
      auditEventId: 'aud_issue_1',
      reason: 'First code issued'
    });
    assert.equal(issue1.ok, true);
    if (issue1.ok) {
      assert.equal(issue1.replacedPreviousTokenId, null);
    }

    // Zero rawCode, rawSecret, normalizedCode, normalizedSecret, or pepper persisted anywhere
    const parsedC1 = parseLinkingCodeInput(c1.rawCode)!;
    const dump1 = JSON.stringify(mockDb.snapshotAll());
    assert.equal(dump1.includes(c1.rawCode), false, 'Raw code must NEVER be persisted');
    assert.equal(dump1.includes(parsedC1.canonicalSecret), false, 'Raw secret must NEVER be persisted');
    assert.equal(dump1.includes(c1.normalizedCode), false, 'Normalized code must NEVER be persisted');
    assert.equal(dump1.includes(c1.normalizedSecret), false, 'Normalized secret must NEVER be persisted');
    assert.equal(dump1.includes(TEST_PEPPER_ENV.DAKTARI_LINK_TOKEN_PEPPER!), false, 'Pepper must NEVER be persisted');
    const audit1 = mockDb.getRawDoc('professionalRegistryAudits', 'aud_issue_1');
    assert.equal(JSON.stringify(audit1).includes(c1.codeHash), false, 'Audit log must NEVER contain codeHash');

    // Issue 2nd code -> atomically revokes 1st code
    const c2 = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });
    const issue2 = await adapter.issueLinkCodeAtomically({
      professionalId: 'prof_pending',
      actorAdminUid: 'admin_01',
      tokenId: c2.tokenId,
      codeHash: c2.codeHash,
      issuedAt: c2.issuedAt,
      expiresAt: c2.expiresAt,
      expiresAtMs: c2.expiresAtMs,
      maxAttempts: c2.maxAttempts,
      auditEventId: 'aud_issue_2',
      reason: 'Re-issued replacement code'
    });
    assert.equal(issue2.ok, true);
    if (issue2.ok) {
      assert.equal(issue2.replacedPreviousTokenId, c1.tokenId);
    }

    const oldTok = mockDb.getRawDoc('professionalLinkTokens', c1.tokenId);
    const newTok = mockDb.getRawDoc('professionalLinkTokens', c2.tokenId);
    const profAfter = mockDb.getRawDoc('professionals', 'prof_pending');
    assert.equal(oldTok?.status, 'REVOKED');
    assert.equal(oldTok?.revokeReason, 'REPLACED_BY_NEW_LINK_CODE');
    assert.equal(newTok?.status, 'ACTIVE');
    assert.equal(profAfter?.activeLinkTokenId, c2.tokenId);
    assert.equal(profAfter?.activeLinkTokenHash, null);
  });

  await runCase('MOCK_INTEGRATION', 'B3. Full redeem -> conflict checks -> user/admin unlink -> re-link lifecycle without mutating role, verification, or subscription', async () => {
    const mockDb = new OptimisticConcurrencyMockFirestore();
    const adapter = new DaktariFirestoreAdminPersistenceAdapter({
      firestore: mockDb,
      projectId: 'ufugaji-phase1d-mock'
    });

    mockDb.seedDoc('users', 'farmer_01', { uid: 'farmer_01', role: 'farmer', disabled: false });
    mockDb.seedDoc('users', 'farmer_02', { uid: 'farmer_02', role: 'farmer', disabled: false });
    mockDb.seedDoc('professionals', 'prof_1', makeBaseProfessionalRecord({
      professionalId: 'prof_1',
      verificationStatus: 'PENDING',
      registrationStatus: 'DRAFT',
      platformSubscriptionStatus: 'NONE'
    }));
    mockDb.seedDoc('professionals', 'prof_2', makeBaseProfessionalRecord({
      professionalId: 'prof_2',
      verificationStatus: 'NEEDS_CORRECTION',
      registrationStatus: 'DRAFT',
      platformSubscriptionStatus: 'NONE'
    }));
    mockDb.seedDoc('professionalCredentials', 'prof_1', {
      professionalId: 'prof_1',
      evidenceStatus: 'SUBMITTED',
      evidenceEntries: [{ evidenceId: 'ev_keep_01' }]
    });

    const c1 = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });
    assert.equal(
      (
        await adapter.issueLinkCodeAtomically({
          professionalId: 'prof_1',
          actorAdminUid: 'admin_01',
          tokenId: c1.tokenId,
          codeHash: c1.codeHash,
          issuedAt: c1.issuedAt,
          expiresAt: c1.expiresAt,
          expiresAtMs: c1.expiresAtMs,
          maxAttempts: 5,
          auditEventId: 'aud_lc_issue_1',
          reason: 'Issue for prof_1'
        })
      ).ok,
      true
    );

    // Redeem by farmer_01
    const redeem1 = await adapter.redeemLinkCodeAtomically({
      verifiedUserId: 'farmer_01',
      verifiedActorUid: 'farmer_01',
      tokenId: c1.tokenId,
      submittedCodeHash: c1.codeHash,
      auditEventId: 'aud_lc_redeem_1',
      reason: 'Farmer redeemed linking code'
    });
    assert.equal(redeem1.ok, true);

    const prof1After = mockDb.getRawDoc('professionals', 'prof_1')!;
    const link1After = mockDb.getRawDoc('professionalAccountLinks', 'farmer_01')!;
    const tok1After = mockDb.getRawDoc('professionalLinkTokens', c1.tokenId)!;
    const audit1After = mockDb.getRawDoc('professionalRegistryAudits', 'aud_lc_redeem_1')!;
    const user1After = mockDb.getRawDoc('users', 'farmer_01')!;

    assert.equal(prof1After.userId, 'farmer_01');
    assert.equal(prof1After.accountLinkStatus, 'LINKED');
    assert.equal(prof1After.accountLinkMethod, 'ONE_TIME_CODE');
    assert.equal(prof1After.accountLinkedByActorUid, 'farmer_01');
    assert.equal(prof1After.activeLinkTokenId, null);
    assert.equal(prof1After.activeLinkTokenHash, null);
    // Governance & role invariants strictly preserved!
    assert.equal(user1After.role, 'farmer', 'Farmer role MUST stay farmer after linking');
    assert.equal(prof1After.verificationStatus, 'PENDING', 'Linking MUST NOT auto-verify');
    assert.equal(prof1After.registrationStatus, 'DRAFT', 'Linking MUST NOT activate registration');
    assert.equal(prof1After.platformSubscriptionStatus, 'NONE', 'Linking MUST NOT activate subscription');
    assert.equal(link1After.professionalId, 'prof_1');
    assert.equal(link1After.status, 'ACTIVE');
    assert.equal(tok1After.status, 'CONSUMED');
    assert.equal(tok1After.consumedByUserId, 'farmer_01');
    assert.equal(audit1After.eventType, 'ACCOUNT_LINKED');
    assert.equal(audit1After.actorType, 'USER');
    assert.equal(audit1After.actorUid, 'farmer_01');
    assert.equal(audit1After.actorAdminUid, null);

    // Reusing consumed token returns uniform non-enumerating 400 INVALID_OR_EXPIRED_LINK_CODE
    const reuseRes = await adapter.redeemLinkCodeAtomically({
      verifiedUserId: 'farmer_02',
      verifiedActorUid: 'farmer_02',
      tokenId: c1.tokenId,
      submittedCodeHash: c1.codeHash,
      auditEventId: 'aud_lc_reuse',
      reason: 'Reuse attempt'
    });
    assert.equal(reuseRes.ok, false);
    if (reuseRes.ok === false) {
      assert.equal(reuseRes.httpStatus, 400);
      assert.equal(reuseRes.errorCode, 'INVALID_OR_EXPIRED_LINK_CODE');
    }

    // Issuing new code on ALREADY-LINKED prof_1 -> 409 PROFESSIONAL_ALREADY_LINKED (no UID leaked in message)
    const cAlready = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });
    const issueAlready = await adapter.issueLinkCodeAtomically({
      professionalId: 'prof_1',
      actorAdminUid: 'admin_01',
      tokenId: cAlready.tokenId,
      codeHash: cAlready.codeHash,
      issuedAt: cAlready.issuedAt,
      expiresAt: cAlready.expiresAt,
      expiresAtMs: cAlready.expiresAtMs,
      maxAttempts: 5,
      auditEventId: 'aud_lc_issue_already',
      reason: 'Try issuing on linked prof'
    });
    assert.equal(issueAlready.ok, false);
    if (issueAlready.ok === false) {
      assert.equal(issueAlready.httpStatus, 409);
      assert.equal(issueAlready.errorCode, 'PROFESSIONAL_ALREADY_LINKED');
      assert.equal(issueAlready.message.includes('farmer_01'), false);
    }

    // farmer_01 trying to link a 2nd professional (prof_2) -> 409 USER_ALREADY_LINKED (no prof_1 leaked)
    const c2 = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });
    assert.equal(
      (
        await adapter.issueLinkCodeAtomically({
          professionalId: 'prof_2',
          actorAdminUid: 'admin_01',
          tokenId: c2.tokenId,
          codeHash: c2.codeHash,
          issuedAt: c2.issuedAt,
          expiresAt: c2.expiresAt,
          expiresAtMs: c2.expiresAtMs,
          maxAttempts: 5,
          auditEventId: 'aud_lc_issue_2',
          reason: 'Issue for prof_2'
        })
      ).ok,
      true
    );
    const dupUserRes = await adapter.redeemLinkCodeAtomically({
      verifiedUserId: 'farmer_01',
      verifiedActorUid: 'farmer_01',
      tokenId: c2.tokenId,
      submittedCodeHash: c2.codeHash,
      auditEventId: 'aud_lc_dup_user',
      reason: 'Try second link for same farmer'
    });
    assert.equal(dupUserRes.ok, false);
    if (dupUserRes.ok === false) {
      assert.equal(dupUserRes.httpStatus, 409);
      assert.equal(dupUserRes.errorCode, 'USER_ALREADY_LINKED');
      assert.equal(dupUserRes.message.includes('prof_1'), false);
    }

    // Wrong user trying to unlink prof_1 -> rejected
    const wrongUnlink = await adapter.unlinkAccountAtomically({
      professionalId: 'prof_1',
      expectedUserId: 'farmer_02',
      actorType: 'USER',
      actorUid: 'farmer_02',
      actorAdminUid: null,
      auditEventId: 'aud_lc_wrong_unlink',
      reason: 'Unauthorized unlink'
    });
    assert.equal(wrongUnlink.ok, false);

    // Legitimate USER unlink of prof_1
    const userUnlink = await adapter.unlinkAccountAtomically({
      professionalId: 'prof_1',
      expectedUserId: 'farmer_01',
      actorType: 'USER',
      actorUid: 'farmer_01',
      actorAdminUid: null,
      auditEventId: 'aud_lc_user_unlink',
      reason: 'Farmer unlinked their own account'
    });
    assert.equal(userUnlink.ok, true);

    const prof1Unlinked = mockDb.getRawDoc('professionals', 'prof_1')!;
    const link1Unlinked = mockDb.getRawDoc('professionalAccountLinks', 'farmer_01')!;
    const cred1StillIntact = mockDb.getRawDoc('professionalCredentials', 'prof_1')!;
    const auditUnlink = mockDb.getRawDoc('professionalRegistryAudits', 'aud_lc_user_unlink')!;
    assert.equal(prof1Unlinked.userId, null);
    assert.equal(prof1Unlinked.accountLinkStatus, 'UNLINKED');
    assert.ok(prof1Unlinked.accountUnlinkedAt);
    assert.equal(link1Unlinked.status, 'UNLINKED');
    assert.equal(cred1StillIntact.evidenceStatus, 'SUBMITTED', 'Private credentials preserved on unlink');
    assert.equal(auditUnlink.eventType, 'ACCOUNT_UNLINKED_BY_USER');
    assert.equal(auditUnlink.actorAdminUid, null);

    // Now farmer_01 can cleanly link to prof_2, and then ADMIN unlinks prof_2
    const relinkRes = await adapter.redeemLinkCodeAtomically({
      verifiedUserId: 'farmer_01',
      verifiedActorUid: 'farmer_01',
      tokenId: c2.tokenId,
      submittedCodeHash: c2.codeHash,
      auditEventId: 'aud_lc_relink_2',
      reason: 'Farmer linked to prof_2 after unlinking prof_1'
    });
    assert.equal(relinkRes.ok, true);

    const adminUnlink = await adapter.unlinkAccountAtomically({
      professionalId: 'prof_2',
      expectedUserId: 'farmer_01',
      actorType: 'ADMIN',
      actorUid: 'admin_01',
      actorAdminUid: 'admin_01',
      auditEventId: 'aud_lc_admin_unlink',
      reason: 'Admin unlinked at professional request'
    });
    assert.equal(adminUnlink.ok, true);
    const auditAdminUnlink = mockDb.getRawDoc('professionalRegistryAudits', 'aud_lc_admin_unlink')!;
    assert.equal(auditAdminUnlink.eventType, 'ACCOUNT_UNLINKED_BY_ADMIN');
    assert.equal(auditAdminUnlink.actorAdminUid, 'admin_01');
  });

  await runCase('MOCK_INTEGRATION', 'B4. Revoke, expiry, stale activeLinkTokenId, and 5-attempt token lockout behave deterministically', async () => {
    const mockDb = new OptimisticConcurrencyMockFirestore();
    const adapter = new DaktariFirestoreAdminPersistenceAdapter({
      firestore: mockDb,
      projectId: 'ufugaji-phase1d-mock'
    });
    mockDb.seedDoc('users', 'farmer_lock', { uid: 'farmer_lock', role: 'farmer', disabled: false });
    mockDb.seedDoc('professionals', 'prof_lock', makeBaseProfessionalRecord({ professionalId: 'prof_lock', verificationStatus: 'EXPIRED' }));

    // 1. Issue & manually revoke token
    const cRev = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });
    assert.equal(
      (
        await adapter.issueLinkCodeAtomically({
          professionalId: 'prof_lock',
          actorAdminUid: 'admin_01',
          tokenId: cRev.tokenId,
          codeHash: cRev.codeHash,
          issuedAt: cRev.issuedAt,
          expiresAt: cRev.expiresAt,
          expiresAtMs: cRev.expiresAtMs,
          maxAttempts: 5,
          auditEventId: 'aud_rev_issue',
          reason: 'Issue to revoke'
        })
      ).ok,
      true
    );

    const revRes = await adapter.revokeLinkCodeAtomically({
      professionalId: 'prof_lock',
      tokenId: cRev.tokenId,
      actorType: 'ADMIN',
      actorUid: 'admin_01',
      actorAdminUid: 'admin_01',
      auditEventId: 'aud_rev_do',
      reason: 'Manual admin revocation'
    });
    assert.equal(revRes.ok, true);
    assert.equal(mockDb.getRawDoc('professionals', 'prof_lock')?.activeLinkTokenId, null);

    // Redeeming revoked token returns uniform 400
    const redeemRevoked = await adapter.redeemLinkCodeAtomically({
      verifiedUserId: 'farmer_lock',
      verifiedActorUid: 'farmer_lock',
      tokenId: cRev.tokenId,
      submittedCodeHash: cRev.codeHash,
      auditEventId: 'aud_rev_redeem',
      reason: 'Attempt redeem revoked'
    });
    assert.equal(redeemRevoked.ok, false);
    if (redeemRevoked.ok === false) {
      assert.equal(redeemRevoked.httpStatus, 400);
      assert.equal(redeemRevoked.errorCode, 'INVALID_OR_EXPIRED_LINK_CODE');
    }

    // Failed attempt on REVOKED token must NOT overwrite REVOKED status
    const failOnRevoked = await adapter.recordLinkCodeFailedAttemptAtomically({
      tokenId: cRev.tokenId,
      actorType: 'USER',
      actorUid: 'farmer_lock',
      auditEventId: 'aud_fail_revoked',
      reason: 'Attempt on revoked'
    });
    assert.equal(failOnRevoked.ok, true);
    assert.equal(mockDb.getRawDoc('professionalLinkTokens', cRev.tokenId)?.status, 'REVOKED');

    // 2. Expired token rejection
    const pastNow = Date.now() - 48 * 3600 * 1000;
    const cExp = generateAccountLinkingCode({ ttlHours: 1, nowMs: pastNow, pepperOptions: { env: TEST_PEPPER_ENV } });
    assert.equal(
      (
        await adapter.issueLinkCodeAtomically({
          professionalId: 'prof_lock',
          actorAdminUid: 'admin_01',
          tokenId: cExp.tokenId,
          codeHash: cExp.codeHash,
          issuedAt: cExp.issuedAt,
          expiresAt: cExp.expiresAt,
          expiresAtMs: cExp.expiresAtMs,
          maxAttempts: 5,
          nowMs: pastNow,
          auditEventId: 'aud_exp_issue',
          reason: 'Issued in past'
        })
      ).ok,
      true
    );
    const redeemExp = await adapter.redeemLinkCodeAtomically({
      verifiedUserId: 'farmer_lock',
      verifiedActorUid: 'farmer_lock',
      tokenId: cExp.tokenId,
      submittedCodeHash: cExp.codeHash,
      nowMs: Date.now(),
      auditEventId: 'aud_exp_redeem',
      reason: 'Attempt expired'
    });
    assert.equal(redeemExp.ok, false);
    if (redeemExp.ok === false) {
      assert.equal(redeemExp.httpStatus, 400);
      assert.equal(redeemExp.errorCode, 'INVALID_OR_EXPIRED_LINK_CODE');
    }

    // 3. 5 failed attempts via recordLinkCodeFailedAttemptAtomically atomically LOCK the token and clear activeLinkTokenId
    const cLock = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });
    assert.equal(
      (
        await adapter.issueLinkCodeAtomically({
          professionalId: 'prof_lock',
          actorAdminUid: 'admin_01',
          tokenId: cLock.tokenId,
          codeHash: cLock.codeHash,
          issuedAt: cLock.issuedAt,
          expiresAt: cLock.expiresAt,
          expiresAtMs: cLock.expiresAtMs,
          maxAttempts: 5,
          auditEventId: 'aud_lock_issue',
          reason: 'Issue for lock test'
        })
      ).ok,
      true
    );

    for (let attempt = 1; attempt <= 5; attempt++) {
      const fRes = await adapter.recordLinkCodeFailedAttemptAtomically({
        tokenId: cLock.tokenId,
        actorType: 'USER',
        actorUid: 'farmer_lock',
        auditEventId: `aud_lock_fail_${attempt}`,
        reason: `Failed attempt #${attempt}`
      });
      assert.equal(fRes.ok, true);
      if (fRes.ok) {
        assert.equal(fRes.recorded, true);
        assert.equal(fRes.failedAttempts, attempt);
        assert.equal(fRes.locked, attempt === 5);
      }
    }

    const lockedTok = mockDb.getRawDoc('professionalLinkTokens', cLock.tokenId)!;
    assert.equal(lockedTok.status, 'LOCKED');
    assert.equal(lockedTok.failedAttempts, 5);
    assert.equal(mockDb.getRawDoc('professionals', 'prof_lock')?.activeLinkTokenId, null);

    // Locked token cannot be redeemed
    const redeemLocked = await adapter.redeemLinkCodeAtomically({
      verifiedUserId: 'farmer_lock',
      verifiedActorUid: 'farmer_lock',
      tokenId: cLock.tokenId,
      submittedCodeHash: cLock.codeHash,
      auditEventId: 'aud_redeem_locked',
      reason: 'Attempt redeem locked'
    });
    assert.equal(redeemLocked.ok, false);
    if (redeemLocked.ok === false) {
      assert.equal(redeemLocked.httpStatus, 400);
      assert.equal(redeemLocked.errorCode, 'INVALID_OR_EXPIRED_LINK_CODE');
    }

    // Unknown selector writes nothing and reveals nothing
    const snapBeforeUnknown = JSON.stringify(mockDb.snapshotAll());
    const unknownFail = await adapter.recordLinkCodeFailedAttemptAtomically({
      tokenId: generateOpaqueLinkTokenId(),
      actorType: 'USER',
      actorUid: 'farmer_lock',
      auditEventId: 'aud_unknown_fail',
      reason: 'Unknown selector'
    });
    assert.equal(unknownFail.ok, true);
    if (unknownFail.ok) {
      assert.equal(unknownFail.recorded, false);
    }
    assert.equal(JSON.stringify(mockDb.snapshotAll()), snapBeforeUnknown);

    // Stale activeLinkTokenId mismatch fails closed
    const cStale = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });
    assert.equal(
      (
        await adapter.issueLinkCodeAtomically({
          professionalId: 'prof_lock',
          actorAdminUid: 'admin_01',
          tokenId: cStale.tokenId,
          codeHash: cStale.codeHash,
          issuedAt: cStale.issuedAt,
          expiresAt: cStale.expiresAt,
          expiresAtMs: cStale.expiresAtMs,
          maxAttempts: 5,
          auditEventId: 'aud_stale_issue',
          reason: 'Issue before stale pointer test'
        })
      ).ok,
      true
    );
    const profBeforeTamper = mockDb.getRawDoc('professionals', 'prof_lock')!;
    mockDb.seedDoc('professionals', 'prof_lock', {
      ...profBeforeTamper,
      activeLinkTokenId: generateOpaqueLinkTokenId()
    });
    const staleRedeem = await adapter.redeemLinkCodeAtomically({
      verifiedUserId: 'farmer_lock',
      verifiedActorUid: 'farmer_lock',
      tokenId: cStale.tokenId,
      submittedCodeHash: cStale.codeHash,
      auditEventId: 'aud_stale_redeem',
      reason: 'Stale active token pointer'
    });
    assert.equal(staleRedeem.ok, false);
    if (staleRedeem.ok === false) {
      assert.equal(staleRedeem.httpStatus, 400);
      assert.equal(staleRedeem.errorCode, 'INVALID_OR_EXPIRED_LINK_CODE');
    }
  });

  await runCase('MOCK_INTEGRATION', 'B5. Mid-transaction commit failure rolls back completely with zero partial writes', async () => {
    const mockDb = new OptimisticConcurrencyMockFirestore();
    const adapter = new DaktariFirestoreAdminPersistenceAdapter({
      firestore: mockDb,
      projectId: 'ufugaji-phase1d-mock'
    });
    mockDb.seedDoc('users', 'farmer_rb', { uid: 'farmer_rb', role: 'farmer', disabled: false });
    mockDb.seedDoc('professionals', 'prof_rb', makeBaseProfessionalRecord({ professionalId: 'prof_rb', verificationStatus: 'VERIFIED' }));

    const cRb = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });

    // Fault on issue
    const snapBeforeIssue = JSON.stringify(mockDb.snapshotAll());
    mockDb.failNextTransactionCommit = true;
    const failedIssue = await adapter.issueLinkCodeAtomically({
      professionalId: 'prof_rb',
      actorAdminUid: 'admin_01',
      tokenId: cRb.tokenId,
      codeHash: cRb.codeHash,
      issuedAt: cRb.issuedAt,
      expiresAt: cRb.expiresAt,
      expiresAtMs: cRb.expiresAtMs,
      maxAttempts: 5,
      auditEventId: 'aud_rb_issue_fail',
      reason: 'Should roll back'
    });
    assert.equal(failedIssue.ok, false);
    assert.equal(JSON.stringify(mockDb.snapshotAll()), snapBeforeIssue, 'Issue failure must leave zero partial writes');

    // Succeed issue, then fault on redeem
    assert.equal(
      (
        await adapter.issueLinkCodeAtomically({
          professionalId: 'prof_rb',
          actorAdminUid: 'admin_01',
          tokenId: cRb.tokenId,
          codeHash: cRb.codeHash,
          issuedAt: cRb.issuedAt,
          expiresAt: cRb.expiresAt,
          expiresAtMs: cRb.expiresAtMs,
          maxAttempts: 5,
          auditEventId: 'aud_rb_issue_ok',
          reason: 'Clean issue'
        })
      ).ok,
      true
    );
    const snapBeforeRedeem = JSON.stringify(mockDb.snapshotAll());
    mockDb.failNextTransactionCommit = true;
    const failedRedeem = await adapter.redeemLinkCodeAtomically({
      verifiedUserId: 'farmer_rb',
      verifiedActorUid: 'farmer_rb',
      tokenId: cRb.tokenId,
      submittedCodeHash: cRb.codeHash,
      auditEventId: 'aud_rb_redeem_fail',
      reason: 'Should roll back'
    });
    assert.equal(failedRedeem.ok, false);
    assert.equal(JSON.stringify(mockDb.snapshotAll()), snapBeforeRedeem, 'Redeem failure must leave zero partial writes');
  });

  await runCase('MOCK_INTEGRATION', 'B6. Concurrency (5 Phase 1D Step 2 Promise.all scenarios under optimistic transactional locking)', async () => {
    const newDb = () => {
      const db = new OptimisticConcurrencyMockFirestore();
      db.transactionReadDelayMs = 4;
      const adapter = new DaktariFirestoreAdminPersistenceAdapter({
        firestore: db,
        projectId: 'ufugaji-phase1d-conc'
      });
      return { db, adapter };
    };

    // C1: Same code redeemed by 2 different users simultaneously -> exactly 1 succeeds, 1 fails
    {
      const { db, adapter } = newDb();
      db.seedDoc('users', 'user_a', { uid: 'user_a', role: 'farmer', disabled: false });
      db.seedDoc('users', 'user_b', { uid: 'user_b', role: 'farmer', disabled: false });
      db.seedDoc('professionals', 'p_c1', makeBaseProfessionalRecord({ professionalId: 'p_c1', verificationStatus: 'PENDING' }));
      const code = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });
      assert.equal(
        (
          await adapter.issueLinkCodeAtomically({
            professionalId: 'p_c1',
            actorAdminUid: 'admin_01',
            tokenId: code.tokenId,
            codeHash: code.codeHash,
            issuedAt: code.issuedAt,
            expiresAt: code.expiresAt,
            expiresAtMs: code.expiresAtMs,
            maxAttempts: 5,
            auditEventId: 'aud_c1_issue',
            reason: 'C1 issue'
          })
        ).ok,
        true
      );

      const [r1, r2] = await Promise.all([
        adapter.redeemLinkCodeAtomically({ verifiedUserId: 'user_a', verifiedActorUid: 'user_a', tokenId: code.tokenId, submittedCodeHash: code.codeHash, auditEventId: 'aud_c1_a', reason: 'C1 user A' }),
        adapter.redeemLinkCodeAtomically({ verifiedUserId: 'user_b', verifiedActorUid: 'user_b', tokenId: code.tokenId, submittedCodeHash: code.codeHash, auditEventId: 'aud_c1_b', reason: 'C1 user B' })
      ]);
      const successes = [r1, r2].filter((r) => r.ok);
      assert.equal(successes.length, 1, 'C1: Exactly 1 user must win the same linking code');
      const winnerUid = (successes[0] as any).userId;
      assert.equal(db.getRawDoc('professionals', 'p_c1')?.userId, winnerUid);
      assert.equal(db.listCollection('professionalAccountLinks').filter((d) => d.data.status === 'ACTIVE').length, 1);
    }

    // C2: Same UID redeeming 2 valid codes for 2 different professionals simultaneously -> exactly 1 active link
    {
      const { db, adapter } = newDb();
      db.seedDoc('users', 'u_same', { uid: 'u_same', role: 'farmer', disabled: false });
      db.seedDoc('professionals', 'p_c2_1', makeBaseProfessionalRecord({ professionalId: 'p_c2_1', verificationStatus: 'PENDING' }));
      db.seedDoc('professionals', 'p_c2_2', makeBaseProfessionalRecord({ professionalId: 'p_c2_2', verificationStatus: 'PENDING' }));
      const c1 = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });
      const c2 = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });
      await adapter.issueLinkCodeAtomically({
        professionalId: 'p_c2_1', actorAdminUid: 'admin_01', tokenId: c1.tokenId, codeHash: c1.codeHash,
        issuedAt: c1.issuedAt, expiresAt: c1.expiresAt, expiresAtMs: c1.expiresAtMs, maxAttempts: 5, auditEventId: 'aud_c2_i1', reason: 'i1'
      });
      await adapter.issueLinkCodeAtomically({
        professionalId: 'p_c2_2', actorAdminUid: 'admin_01', tokenId: c2.tokenId, codeHash: c2.codeHash,
        issuedAt: c2.issuedAt, expiresAt: c2.expiresAt, expiresAtMs: c2.expiresAtMs, maxAttempts: 5, auditEventId: 'aud_c2_i2', reason: 'i2'
      });

      const [r1, r2] = await Promise.all([
        adapter.redeemLinkCodeAtomically({ verifiedUserId: 'u_same', verifiedActorUid: 'u_same', tokenId: c1.tokenId, submittedCodeHash: c1.codeHash, auditEventId: 'aud_c2_r1', reason: 'r1' }),
        adapter.redeemLinkCodeAtomically({ verifiedUserId: 'u_same', verifiedActorUid: 'u_same', tokenId: c2.tokenId, submittedCodeHash: c2.codeHash, auditEventId: 'aud_c2_r2', reason: 'r2' })
      ]);
      const successes = [r1, r2].filter((r) => r.ok);
      const failures = [r1, r2].filter((r) => !r.ok);
      assert.equal(successes.length, 1, 'C2: Exactly 1 link may succeed for same UID');
      assert.equal(failures.length, 1);
      assert.equal((failures[0] as any).errorCode, 'USER_ALREADY_LINKED');
      const linkedProfs = db.listCollection('professionals').filter((p) => p.data.userId === 'u_same');
      assert.equal(linkedProfs.length, 1);
    }

    // C3: Revoke vs Redeem concurrently -> exactly 1 succeeds, fully consistent final state
    {
      const { db, adapter } = newDb();
      db.seedDoc('users', 'u_c3', { uid: 'u_c3', role: 'farmer', disabled: false });
      db.seedDoc('professionals', 'p_c3', makeBaseProfessionalRecord({ professionalId: 'p_c3', verificationStatus: 'VERIFIED' }));
      const code = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });
      await adapter.issueLinkCodeAtomically({
        professionalId: 'p_c3', actorAdminUid: 'admin_01', tokenId: code.tokenId, codeHash: code.codeHash,
        issuedAt: code.issuedAt, expiresAt: code.expiresAt, expiresAtMs: code.expiresAtMs, maxAttempts: 5, auditEventId: 'aud_c3_i', reason: 'i'
      });

      const [rev, red] = await Promise.all([
        adapter.revokeLinkCodeAtomically({
          professionalId: 'p_c3', tokenId: code.tokenId, actorType: 'ADMIN', actorUid: 'admin_01', actorAdminUid: 'admin_01', auditEventId: 'aud_c3_rev', reason: 'rev'
        }),
        adapter.redeemLinkCodeAtomically({ verifiedUserId: 'u_c3', verifiedActorUid: 'u_c3', tokenId: code.tokenId, submittedCodeHash: code.codeHash, auditEventId: 'aud_c3_red', reason: 'red' })
      ]);
      assert.equal([rev, red].filter((r) => r.ok).length, 1, 'C3: Exactly 1 of revoke or redeem must succeed');
      const tok = db.getRawDoc('professionalLinkTokens', code.tokenId)!;
      const prof = db.getRawDoc('professionals', 'p_c3')!;
      if (red.ok) {
        assert.equal(tok.status, 'CONSUMED');
        assert.equal(prof.userId, 'u_c3');
        assert.equal(prof.accountLinkStatus, 'LINKED');
      } else {
        assert.equal(tok.status, 'REVOKED');
        assert.equal(prof.userId, null);
        assert.equal(prof.accountLinkStatus, 'UNLINKED');
      }
    }

    // C4: Unlink vs concurrent redemption on same professional -> no inconsistent ownership
    {
      const { db, adapter } = newDb();
      db.seedDoc('users', 'u_old', { uid: 'u_old', role: 'farmer', disabled: false });
      db.seedDoc('users', 'u_new', { uid: 'u_new', role: 'farmer', disabled: false });
      db.seedDoc('professionals', 'p_c4', makeBaseProfessionalRecord({ professionalId: 'p_c4', verificationStatus: 'PENDING' }));
      const cOld = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });
      await adapter.issueLinkCodeAtomically({
        professionalId: 'p_c4', actorAdminUid: 'admin_01', tokenId: cOld.tokenId, codeHash: cOld.codeHash,
        issuedAt: cOld.issuedAt, expiresAt: cOld.expiresAt, expiresAtMs: cOld.expiresAtMs, maxAttempts: 5, auditEventId: 'aud_c4_i1', reason: 'i1'
      });
      await adapter.redeemLinkCodeAtomically({ verifiedUserId: 'u_old', verifiedActorUid: 'u_old', tokenId: cOld.tokenId, submittedCodeHash: cOld.codeHash, auditEventId: 'aud_c4_r1', reason: 'r1' });

      // Simulate stale/concurrent token redemption racing against unlink
      const cRace = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });
      db.seedDoc('professionalLinkTokens', cRace.tokenId, {
        tokenId: cRace.tokenId, codeHash: cRace.codeHash, professionalId: 'p_c4',
        status: 'ACTIVE', issuedByAdminUid: 'admin_01', issuedAt: cRace.issuedAt,
        expiresAt: cRace.expiresAt, expiresAtMs: cRace.expiresAtMs, failedAttempts: 0, maxAttempts: 5,
        consumedByUserId: null, consumedAt: null, revokedByAdminUid: null, revokedAt: null, revokeReason: null
      });

      await Promise.all([
        adapter.unlinkAccountAtomically({
          professionalId: 'p_c4', expectedUserId: 'u_old', actorType: 'USER', actorUid: 'u_old', actorAdminUid: null, auditEventId: 'aud_c4_unlink', reason: 'unlink'
        }),
        adapter.redeemLinkCodeAtomically({ verifiedUserId: 'u_new', verifiedActorUid: 'u_new', tokenId: cRace.tokenId, submittedCodeHash: cRace.codeHash, auditEventId: 'aud_c4_race', reason: 'race' })
      ]);

      const prof = db.getRawDoc('professionals', 'p_c4')!;
      const oldLink = db.getRawDoc('professionalAccountLinks', 'u_old')!;
      const newLink = db.getRawDoc('professionalAccountLinks', 'u_new');
      // Because activeLinkTokenId was null, cRace must fail and u_old must cleanly unlink
      assert.equal(prof.userId, null);
      assert.equal(prof.accountLinkStatus, 'UNLINKED');
      assert.equal(oldLink.status, 'UNLINKED');
      assert.equal(newLink, null);
    }

    // C5: Duplicate issue requests concurrently for same professional -> at most 1 ACTIVE token
    {
      const { db, adapter } = newDb();
      db.seedDoc('professionals', 'p_c5', makeBaseProfessionalRecord({ professionalId: 'p_c5', verificationStatus: 'PENDING' }));
      const cA = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });
      const cB = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });

      const [iA, iB] = await Promise.all([
        adapter.issueLinkCodeAtomically({
          professionalId: 'p_c5', actorAdminUid: 'admin_01', tokenId: cA.tokenId, codeHash: cA.codeHash,
          issuedAt: cA.issuedAt, expiresAt: cA.expiresAt, expiresAtMs: cA.expiresAtMs, maxAttempts: 5, auditEventId: 'aud_c5_a', reason: 'issue A'
        }),
        adapter.issueLinkCodeAtomically({
          professionalId: 'p_c5', actorAdminUid: 'admin_01', tokenId: cB.tokenId, codeHash: cB.codeHash,
          issuedAt: cB.issuedAt, expiresAt: cB.expiresAt, expiresAtMs: cB.expiresAtMs, maxAttempts: 5, auditEventId: 'aud_c5_b', reason: 'issue B'
        })
      ]);

      assert.equal(iA.ok && iB.ok, true, 'C5: Serialized concurrent issues should both succeed with replacement');
      const activeTokens = db.listCollection('professionalLinkTokens').filter((t) => t.data.status === 'ACTIVE');
      const revokedTokens = db.listCollection('professionalLinkTokens').filter((t) => t.data.status === 'REVOKED');
      assert.equal(activeTokens.length, 1, 'C5: Must have strictly 1 ACTIVE token after concurrent issues');
      assert.equal(revokedTokens.length, 1, 'C5: Earlier token must be atomically REVOKED');
      assert.equal(
        db.getRawDoc('professionals', 'p_c5')?.activeLinkTokenId,
        activeTokens[0].data.tokenId
      );
      assert.equal(db.getRawDoc('professionals', 'p_c5')?.activeLinkTokenHash, null);
    }
  });

  await runCase('MOCK_INTEGRATION', 'B8. Step 2A Corrective: Incorrect secrets via redeemLinkCodeAtomically increment actual token, lock at 5, isolate other tokens, and preserve non-enumeration & secret hygiene', async () => {
    const mockDb = new OptimisticConcurrencyMockFirestore();
    const adapter = new DaktariFirestoreAdminPersistenceAdapter({
      firestore: mockDb,
      projectId: 'ufugaji-phase1d-step2a'
    });

    mockDb.seedDoc('users', 'farmer_target', { uid: 'farmer_target', role: 'farmer', disabled: false });
    mockDb.seedDoc('users', 'farmer_other', { uid: 'farmer_other', role: 'farmer', disabled: false });
    mockDb.seedDoc('professionals', 'prof_target', makeBaseProfessionalRecord({
      professionalId: 'prof_target',
      verificationStatus: 'PENDING',
      registrationStatus: 'DRAFT',
      platformSubscriptionStatus: 'NONE'
    }));
    mockDb.seedDoc('professionals', 'prof_other', makeBaseProfessionalRecord({
      professionalId: 'prof_other',
      verificationStatus: 'VERIFIED',
      registrationStatus: 'ACTIVE',
      platformSubscriptionStatus: 'NONE'
    }));

    const codeTarget = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });
    const codeOther = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });

    assert.equal(
      (
        await adapter.issueLinkCodeAtomically({
          professionalId: 'prof_target',
          actorAdminUid: 'admin_01',
          tokenId: codeTarget.tokenId,
          codeHash: codeTarget.codeHash,
          issuedAt: codeTarget.issuedAt,
          expiresAt: codeTarget.expiresAt,
          expiresAtMs: codeTarget.expiresAtMs,
          maxAttempts: 5,
          auditEventId: 'aud_2a_issue_target',
          reason: 'Issue target code'
        })
      ).ok,
      true
    );

    assert.equal(
      (
        await adapter.issueLinkCodeAtomically({
          professionalId: 'prof_other',
          actorAdminUid: 'admin_01',
          tokenId: codeOther.tokenId,
          codeHash: codeOther.codeHash,
          issuedAt: codeOther.issuedAt,
          expiresAt: codeOther.expiresAt,
          expiresAtMs: codeOther.expiresAtMs,
          maxAttempts: 5,
          auditEventId: 'aud_2a_issue_other',
          reason: 'Issue other code'
        })
      ).ok,
      true
    );

    // 1. Unknown selector returns uniform generic 400 with ZERO Firestore writes and reveals nothing
    const snapBeforeUnknown = JSON.stringify(mockDb.snapshotAll());
    const unknownCode = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });
    const unknownRes = await adapter.redeemLinkCodeAtomically({
      verifiedUserId: 'farmer_target',
      verifiedActorUid: 'farmer_target',
      tokenId: unknownCode.tokenId,
      submittedCodeHash: unknownCode.codeHash,
      auditEventId: 'aud_2a_unknown',
      reason: 'Unknown selector attempt'
    });
    assert.equal(unknownRes.ok, false);
    assert.equal(JSON.stringify(mockDb.snapshotAll()), snapBeforeUnknown, 'Unknown selector must write ZERO documents');
    assert.equal(mockDb.getRawDoc('professionalLinkTokens', codeTarget.tokenId)?.failedAttempts, 0);
    assert.equal(mockDb.getRawDoc('professionalLinkTokens', codeOther.tokenId)?.failedAttempts, 0);

    // 2. Five incorrect secrets against codeTarget.tokenId atomically increment failedAttempts 1..5 and LOCK at 5
    const wrongSecretsRaw: string[] = [];
    for (let attempt = 1; attempt <= 5; attempt++) {
      const wrongSecret = generateOpaqueLinkTokenId();
      const submittedWrongCode = formatSplitLinkingCode(codeTarget.tokenId, wrongSecret);
      wrongSecretsRaw.push(wrongSecret, submittedWrongCode);
      const parsedWrong = parseAndHashLinkingCode(submittedWrongCode, { env: TEST_PEPPER_ENV })!;
      assert.equal(parsedWrong.tokenId, codeTarget.tokenId);
      assert.notEqual(parsedWrong.codeHash, codeTarget.codeHash);

      const failRes = await adapter.redeemLinkCodeAtomically({
        verifiedUserId: 'farmer_target',
        verifiedActorUid: 'farmer_target',
        tokenId: parsedWrong.tokenId,
        submittedCodeHash: parsedWrong.codeHash,
        auditEventId: `aud_2a_wrong_${attempt}`,
        reason: `Wrong secret attempt #${attempt}`
      });

      assert.equal(failRes.ok, false);
      if (failRes.ok === false && unknownRes.ok === false) {
        // Exact non-enumerating error parity with unknown selector!
        assert.equal(failRes.httpStatus, unknownRes.httpStatus);
        assert.equal(failRes.errorCode, unknownRes.errorCode);
        assert.equal(failRes.message, unknownRes.message);
        assert.equal(failRes.message.includes('prof_target'), false);
        assert.equal(failRes.message.includes(codeTarget.tokenId), false);
        assert.equal(failRes.message.includes(codeTarget.codeHash), false);
      }

      const tokNow = mockDb.getRawDoc('professionalLinkTokens', codeTarget.tokenId)!;
      assert.equal(tokNow.failedAttempts, attempt);
      assert.equal(tokNow.status, attempt === 5 ? 'LOCKED' : 'ACTIVE');

      const failAudit = mockDb.getRawDoc('professionalRegistryAudits', `aud_2a_wrong_${attempt}`)!;
      assert.equal(failAudit.eventType, 'ACCOUNT_LINK_FAILED_ATTEMPT');
      assert.equal(failAudit.actorType, 'USER');
      assert.equal(failAudit.actorUid, 'farmer_target');
      assert.equal(failAudit.actorAdminUid, null);
      assert.equal(failAudit.tokenId, codeTarget.tokenId);
      assert.equal(failAudit.newValues.failedAttempts, attempt);
      assert.equal(failAudit.newValues.locked, attempt === 5);

      // Cross-token isolation: Token B (prof_other) is completely untouched
      const otherTokNow = mockDb.getRawDoc('professionalLinkTokens', codeOther.tokenId)!;
      assert.equal(otherTokNow.failedAttempts, 0);
      assert.equal(otherTokNow.status, 'ACTIVE');
    }

    // Verify locked terminal state on prof_target
    const lockedTargetTok = mockDb.getRawDoc('professionalLinkTokens', codeTarget.tokenId)!;
    assert.equal(lockedTargetTok.status, 'LOCKED');
    assert.equal(lockedTargetTok.failedAttempts, 5);
    assert.equal(lockedTargetTok.revokeReason, 'MAX_FAILED_ATTEMPTS_EXCEEDED');
    assert.equal(mockDb.getRawDoc('professionals', 'prof_target')?.activeLinkTokenId, null);
    assert.equal(mockDb.getRawDoc('professionals', 'prof_target')?.userId, null);

    // 3. Even submitting the CORRECT secret on the locked token is now strictly rejected (zero writes)
    const snapAfterLock = JSON.stringify(mockDb.snapshotAll());
    const correctAfterLock = await adapter.redeemLinkCodeAtomically({
      verifiedUserId: 'farmer_target',
      verifiedActorUid: 'farmer_target',
      tokenId: codeTarget.tokenId,
      submittedCodeHash: codeTarget.codeHash,
      auditEventId: 'aud_2a_after_lock',
      reason: 'Correct secret after lockout'
    });
    assert.equal(correctAfterLock.ok, false);
    if (correctAfterLock.ok === false && unknownRes.ok === false) {
      assert.equal(correctAfterLock.httpStatus, unknownRes.httpStatus);
      assert.equal(correctAfterLock.errorCode, unknownRes.errorCode);
      assert.equal(correctAfterLock.message, unknownRes.message);
    }
    assert.equal(JSON.stringify(mockDb.snapshotAll()), snapAfterLock, 'Locked token must reject with zero writes');

    // 4. Token B (prof_other) was isolated and STILL redeems cleanly once (and fails on second use)
    const redeemOther = await adapter.redeemLinkCodeAtomically({
      verifiedUserId: 'farmer_other',
      verifiedActorUid: 'farmer_other',
      tokenId: codeOther.tokenId,
      submittedCodeHash: codeOther.codeHash,
      auditEventId: 'aud_2a_redeem_other',
      reason: 'Redeem isolated token B'
    });
    assert.equal(redeemOther.ok, true);
    assert.equal(mockDb.getRawDoc('professionalLinkTokens', codeOther.tokenId)?.status, 'CONSUMED');

    const redeemOtherAgain = await adapter.redeemLinkCodeAtomically({
      verifiedUserId: 'farmer_target',
      verifiedActorUid: 'farmer_target',
      tokenId: codeOther.tokenId,
      submittedCodeHash: codeOther.codeHash,
      auditEventId: 'aud_2a_redeem_other_2',
      reason: 'Second use of token B'
    });
    assert.equal(redeemOtherAgain.ok, false);
    assert.equal(mockDb.getRawDoc('professionalLinkTokens', codeOther.tokenId)?.status, 'CONSUMED');

    // 5. Secret hygiene across ALL persisted collections & audits
    const fullDbDump = JSON.stringify(mockDb.snapshotAll());
    const targetParsed = parseLinkingCodeInput(codeTarget.rawCode)!;
    const otherParsed = parseLinkingCodeInput(codeOther.rawCode)!;
    for (const forbiddenSecret of [
      codeTarget.rawCode,
      codeTarget.normalizedCode,
      codeTarget.normalizedSecret,
      targetParsed.canonicalSecret,
      codeOther.rawCode,
      codeOther.normalizedCode,
      codeOther.normalizedSecret,
      otherParsed.canonicalSecret,
      TEST_PEPPER_ENV.DAKTARI_LINK_TOKEN_PEPPER!,
      ...wrongSecretsRaw
    ]) {
      assert.equal(
        fullDbDump.includes(forbiddenSecret),
        false,
        `Secret material must NEVER appear anywhere in persisted Firestore docs`
      );
    }

    const auditsDump = JSON.stringify(mockDb.listCollection('professionalRegistryAudits'));
    assert.equal(auditsDump.includes(codeTarget.codeHash), false, 'codeHash must NEVER appear in audit events');
    assert.equal(auditsDump.includes(codeOther.codeHash), false, 'codeHash must NEVER appear in audit events');
  });

  await runCase('MOCK_INTEGRATION', 'B9. Step 2A Concurrency: Concurrent incorrect attempts (zero lost increments), concurrent correct + wrong attempts, and revoke vs wrong attempts', async () => {
    const newDb = () => {
      const db = new OptimisticConcurrencyMockFirestore();
      db.transactionReadDelayMs = 4;
      const adapter = new DaktariFirestoreAdminPersistenceAdapter({
        firestore: db,
        projectId: 'ufugaji-phase1d-2a-conc'
      });
      return { db, adapter };
    };

    // C6: 6 simultaneous incorrect attempts on same token -> zero lost increments, strictly locks at 5
    {
      const { db, adapter } = newDb();
      db.seedDoc('users', 'u_c6', { uid: 'u_c6', role: 'farmer', disabled: false });
      db.seedDoc('professionals', 'p_c6', makeBaseProfessionalRecord({ professionalId: 'p_c6', verificationStatus: 'PENDING' }));
      const code = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });
      await adapter.issueLinkCodeAtomically({
        professionalId: 'p_c6', actorAdminUid: 'admin_01', tokenId: code.tokenId, codeHash: code.codeHash,
        issuedAt: code.issuedAt, expiresAt: code.expiresAt, expiresAtMs: code.expiresAtMs, maxAttempts: 5,
        auditEventId: 'aud_c6_issue', reason: 'C6 issue'
      });

      const wrongPromises = Array.from({ length: 6 }, (_, idx) => {
        const wrongHash = hashNormalizedLinkingSecret(`DAK_SECRET:${generateOpaqueLinkTokenId()}`, {
          env: TEST_PEPPER_ENV
        });
        return adapter.redeemLinkCodeAtomically({
          verifiedUserId: 'u_c6',
          verifiedActorUid: 'u_c6',
          tokenId: code.tokenId,
          submittedCodeHash: wrongHash,
          auditEventId: `aud_c6_wrong_${idx + 1}`,
          reason: `C6 concurrent wrong #${idx + 1}`
        });
      });

      const results = await Promise.all(wrongPromises);
      for (const r of results) {
        assert.equal(r.ok, false);
        if (r.ok === false) {
          assert.equal(r.httpStatus, 400);
          assert.equal(r.errorCode, 'INVALID_OR_EXPIRED_LINK_CODE');
        }
      }

      const tok = db.getRawDoc('professionalLinkTokens', code.tokenId)!;
      const prof = db.getRawDoc('professionals', 'p_c6')!;
      assert.equal(tok.failedAttempts, 5, 'C6: Must record all 5 attempts with zero lost increments and cap at 5');
      assert.equal(tok.status, 'LOCKED', 'C6: Token must lock atomically at 5 attempts');
      assert.equal(prof.activeLinkTokenId, null, 'C6: activeLinkTokenId must be cleared on lock');
      assert.equal(prof.userId, null);
      assert.equal(
        db.listCollection('professionalRegistryAudits').filter((a) => a.data.eventType === 'ACCOUNT_LINK_FAILED_ATTEMPT').length,
        5,
        'C6: Exactly 5 failed-attempt audit events written (6th rejected post-lock with zero writes)'
      );
    }

    // C7a: 1 correct redemption racing with 3 incorrect attempts -> correct succeeds, CONSUMED never corrupted
    {
      const { db, adapter } = newDb();
      db.seedDoc('users', 'u_c7a', { uid: 'u_c7a', role: 'farmer', disabled: false });
      db.seedDoc('professionals', 'p_c7a', makeBaseProfessionalRecord({ professionalId: 'p_c7a', verificationStatus: 'PENDING' }));
      const code = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });
      await adapter.issueLinkCodeAtomically({
        professionalId: 'p_c7a', actorAdminUid: 'admin_01', tokenId: code.tokenId, codeHash: code.codeHash,
        issuedAt: code.issuedAt, expiresAt: code.expiresAt, expiresAtMs: code.expiresAtMs, maxAttempts: 5,
        auditEventId: 'aud_c7a_issue', reason: 'C7a issue'
      });

      const [rCorrect, ...rWrongs] = await Promise.all([
        adapter.redeemLinkCodeAtomically({
          verifiedUserId: 'u_c7a', verifiedActorUid: 'u_c7a', tokenId: code.tokenId,
          submittedCodeHash: code.codeHash, auditEventId: 'aud_c7a_ok', reason: 'C7a correct'
        }),
        ...Array.from({ length: 3 }, (_, idx) =>
          adapter.redeemLinkCodeAtomically({
            verifiedUserId: 'u_c7a',
            verifiedActorUid: 'u_c7a',
            tokenId: code.tokenId,
            submittedCodeHash: hashNormalizedLinkingSecret(`DAK_SECRET:${generateOpaqueLinkTokenId()}`, { env: TEST_PEPPER_ENV }),
            auditEventId: `aud_c7a_wrong_${idx + 1}`,
            reason: `C7a wrong #${idx + 1}`
          })
        )
      ]);

      assert.equal(rCorrect.ok, true, 'C7a: Correct secret must succeed when max 3 wrong attempts race against maxAttempts=5');
      for (const rw of rWrongs) {
        assert.equal(rw.ok, false);
      }
      const tok = db.getRawDoc('professionalLinkTokens', code.tokenId)!;
      const prof = db.getRawDoc('professionals', 'p_c7a')!;
      const link = db.getRawDoc('professionalAccountLinks', 'u_c7a')!;
      assert.equal(tok.status, 'CONSUMED', 'C7a: CONSUMED status must never be overwritten by losing wrong attempts');
      assert.equal(tok.consumedByUserId, 'u_c7a');
      assert.equal(prof.userId, 'u_c7a');
      assert.equal(prof.accountLinkStatus, 'LINKED');
      assert.equal(prof.activeLinkTokenId, null);
      assert.equal(link.status, 'ACTIVE');
    }

    // C7b: 1 correct redemption racing with 5 incorrect attempts -> deterministic mutually exclusive terminal state
    {
      const { db, adapter } = newDb();
      db.seedDoc('users', 'u_c7b', { uid: 'u_c7b', role: 'farmer', disabled: false });
      db.seedDoc('professionals', 'p_c7b', makeBaseProfessionalRecord({ professionalId: 'p_c7b', verificationStatus: 'PENDING' }));
      const code = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });
      await adapter.issueLinkCodeAtomically({
        professionalId: 'p_c7b', actorAdminUid: 'admin_01', tokenId: code.tokenId, codeHash: code.codeHash,
        issuedAt: code.issuedAt, expiresAt: code.expiresAt, expiresAtMs: code.expiresAtMs, maxAttempts: 5,
        auditEventId: 'aud_c7b_issue', reason: 'C7b issue'
      });

      const [rCorrect] = await Promise.all([
        adapter.redeemLinkCodeAtomically({
          verifiedUserId: 'u_c7b', verifiedActorUid: 'u_c7b', tokenId: code.tokenId,
          submittedCodeHash: code.codeHash, auditEventId: 'aud_c7b_ok', reason: 'C7b correct'
        }),
        ...Array.from({ length: 5 }, (_, idx) =>
          adapter.redeemLinkCodeAtomically({
            verifiedUserId: 'u_c7b',
            verifiedActorUid: 'u_c7b',
            tokenId: code.tokenId,
            submittedCodeHash: hashNormalizedLinkingSecret(`DAK_SECRET:${generateOpaqueLinkTokenId()}`, { env: TEST_PEPPER_ENV }),
            auditEventId: `aud_c7b_wrong_${idx + 1}`,
            reason: `C7b wrong #${idx + 1}`
          })
        )
      ]);

      const tok = db.getRawDoc('professionalLinkTokens', code.tokenId)!;
      const prof = db.getRawDoc('professionals', 'p_c7b')!;
      const link = db.getRawDoc('professionalAccountLinks', 'u_c7b');
      if (rCorrect.ok) {
        assert.equal(tok.status, 'CONSUMED');
        assert.equal(prof.userId, 'u_c7b');
        assert.equal(prof.accountLinkStatus, 'LINKED');
        assert.equal(link?.status, 'ACTIVE');
      } else {
        assert.equal(tok.status, 'LOCKED');
        assert.equal(tok.failedAttempts, 5);
        assert.equal(prof.userId, null);
        assert.equal(prof.accountLinkStatus, 'UNLINKED');
        assert.equal(prof.activeLinkTokenId, null);
        assert.equal(link, null);
      }
    }

    // C8: Revoke racing against concurrent wrong-secret attempts -> REVOKED is never corrupted
    {
      const { db, adapter } = newDb();
      db.seedDoc('users', 'u_c8', { uid: 'u_c8', role: 'farmer', disabled: false });
      db.seedDoc('professionals', 'p_c8', makeBaseProfessionalRecord({ professionalId: 'p_c8', verificationStatus: 'PENDING' }));
      const code = generateAccountLinkingCode({ pepperOptions: { env: TEST_PEPPER_ENV } });
      await adapter.issueLinkCodeAtomically({
        professionalId: 'p_c8', actorAdminUid: 'admin_01', tokenId: code.tokenId, codeHash: code.codeHash,
        issuedAt: code.issuedAt, expiresAt: code.expiresAt, expiresAtMs: code.expiresAtMs, maxAttempts: 5,
        auditEventId: 'aud_c8_issue', reason: 'C8 issue'
      });

      const [revRes] = await Promise.all([
        adapter.revokeLinkCodeAtomically({
          professionalId: 'p_c8', tokenId: code.tokenId, actorType: 'ADMIN',
          actorUid: 'admin_01', actorAdminUid: 'admin_01', auditEventId: 'aud_c8_rev', reason: 'C8 revoke'
        }),
        ...Array.from({ length: 3 }, (_, idx) =>
          adapter.redeemLinkCodeAtomically({
            verifiedUserId: 'u_c8',
            verifiedActorUid: 'u_c8',
            tokenId: code.tokenId,
            submittedCodeHash: hashNormalizedLinkingSecret(`DAK_SECRET:${generateOpaqueLinkTokenId()}`, { env: TEST_PEPPER_ENV }),
            auditEventId: `aud_c8_wrong_${idx + 1}`,
            reason: `C8 wrong #${idx + 1}`
          })
        )
      ]);

      assert.equal(revRes.ok, true);
      const tok = db.getRawDoc('professionalLinkTokens', code.tokenId)!;
      const prof = db.getRawDoc('professionals', 'p_c8')!;
      assert.equal(tok.status, 'REVOKED');
      assert.equal(prof.activeLinkTokenId, null);
      assert.equal(prof.userId, null);
    }
  });

  await runCase('MOCK_INTEGRATION', 'B7. verifyAuthenticatedFirebaseUser() enforces strict Bearer, getUser, /users/{uid}, fail-closed, anti-spoofing, and role isolation', async () => {
    clearDaktariSecurityLogsAndRateLimits();
    clearTrustedServerUsers();
    setDaktariAuthServiceAvailability(true);

    const mockAuthUsers = new Map<string, { uid: string; email: string; emailVerified: boolean; disabled: boolean }>([
      ['farmer_auth_01', { uid: 'farmer_auth_01', email: 'farmer01@ufugaji.co.tz', emailVerified: true, disabled: false }],
      ['farmer_disabled_auth', { uid: 'farmer_disabled_auth', email: 'dis@ufugaji.co.tz', emailVerified: true, disabled: true }],
      ['farmer_no_doc', { uid: 'farmer_no_doc', email: 'nodoc@ufugaji.co.tz', emailVerified: true, disabled: false }],
      ['farmer_suspended_doc', { uid: 'farmer_suspended_doc', email: 'susp@ufugaji.co.tz', emailVerified: true, disabled: false }]
    ]);
    const mockFirestoreUsers = new Map<string, { uid: string; role: string; disabled?: boolean; isSuspended?: boolean }>([
      ['farmer_auth_01', { uid: 'farmer_auth_01', role: 'farmer', disabled: false, isSuspended: false }],
      ['farmer_disabled_auth', { uid: 'farmer_disabled_auth', role: 'farmer', disabled: false, isSuspended: false }],
      ['farmer_suspended_doc', { uid: 'farmer_suspended_doc', role: 'farmer', disabled: false, isSuspended: true }]
    ]);

    setProductionIdTokenVerifierForTesting(async (token: string) => {
      const nowSec = Math.floor(Date.now() / 1000);
      const base = {
        aud: 'ufugaji-test',
        auth_time: nowSec - 30,
        iat: nowSec - 30,
        exp: nowSec + 3600,
        iss: 'https://securetoken.google.com/ufugaji-test',
        firebase: { identities: {}, sign_in_provider: 'password' }
      };
      if (token === 'valid_farmer_token') {
        return { ...base, uid: 'farmer_auth_01', sub: 'farmer_auth_01', email: 'farmer01@ufugaji.co.tz', email_verified: true };
      }
      if (token === 'disabled_auth_token') {
        return { ...base, uid: 'farmer_disabled_auth', sub: 'farmer_disabled_auth', email: 'dis@ufugaji.co.tz', email_verified: true };
      }
      if (token === 'missing_auth_token') {
        return { ...base, uid: 'ghost_uid_999', sub: 'ghost_uid_999', email: 'ghost@ufugaji.co.tz', email_verified: true };
      }
      if (token === 'missing_doc_token') {
        return { ...base, uid: 'farmer_no_doc', sub: 'farmer_no_doc', email: 'nodoc@ufugaji.co.tz', email_verified: true };
      }
      if (token === 'suspended_doc_token') {
        return { ...base, uid: 'farmer_suspended_doc', sub: 'farmer_suspended_doc', email: 'susp@ufugaji.co.tz', email_verified: true };
      }
      if (token === 'revoked_token') {
        const err: any = new Error('Firebase ID token has been revoked.');
        err.code = 'auth/id-token-revoked';
        throw err;
      }
      if (token === 'expired_token') {
        const err: any = new Error('Firebase ID token has expired.');
        err.code = 'auth/id-token-expired';
        throw err;
      }
      throw new Error('auth/argument-error');
    });

    setAuthenticatedUserAuthLookupForTesting(async (uid: string) => {
      return mockAuthUsers.get(uid) ?? null;
    });
    setAuthenticatedUserFirestoreReaderForTesting(async (uid: string) => {
      return mockFirestoreUsers.get(uid) ?? null;
    });

    try {
      // 1. Missing Bearer token -> 401
      const rMissing = await verifyAuthenticatedFirebaseUser({
        headers: { 'x-user-id': 'farmer_auth_01', 'x-user-role': 'admin', 'x-is-admin': 'true' },
        clientIp: 'ip_1',
        nodeEnv: 'production'
      });
      assert.equal(rMissing.authenticated, false);
      assert.equal(rMissing.statusCode, 401);

      // 2. Client mock/unsigned base64 JWT in production mode -> 401
      const fakeMockJwt = `${Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')}.${Buffer.from(
        JSON.stringify({ uid: 'farmer_auth_01', sub: 'farmer_auth_01', role: 'admin', exp: Math.floor(Date.now() / 1000) + 3600 })
      ).toString('base64url')}.unsigned_mock_sig`;
      const rMockJwt = await verifyAuthenticatedFirebaseUser({
        headers: { authorization: `Bearer ${fakeMockJwt}` },
        clientIp: 'ip_2',
        nodeEnv: 'production'
      });
      assert.equal(rMockJwt.authenticated, false);
      assert.equal(rMockJwt.statusCode, 401);

      // 3. Revoked token -> 401 TOKEN_REVOKED
      const rRevoked = await verifyAuthenticatedFirebaseUser({
        headers: { authorization: 'Bearer revoked_token' },
        clientIp: 'ip_3',
        nodeEnv: 'production'
      });
      assert.equal(rRevoked.authenticated, false);
      assert.equal(rRevoked.statusCode, 401);
      assert.equal(rRevoked.code, 'TOKEN_REVOKED');

      // 4. Expired token -> 401 TOKEN_EXPIRED
      const rExpired = await verifyAuthenticatedFirebaseUser({
        headers: { authorization: 'Bearer expired_token' },
        clientIp: 'ip_4',
        nodeEnv: 'production'
      });
      assert.equal(rExpired.authenticated, false);
      assert.equal(rExpired.statusCode, 401);
      assert.equal(rExpired.code, 'TOKEN_EXPIRED');

      // 5. Disabled Firebase Auth user -> 403 USER_ACCOUNT_DISABLED
      const rDisAuth = await verifyAuthenticatedFirebaseUser({
        headers: { authorization: 'Bearer disabled_auth_token' },
        clientIp: 'ip_5',
        nodeEnv: 'production'
      });
      assert.equal(rDisAuth.authenticated, false);
      assert.equal(rDisAuth.statusCode, 403);
      assert.equal(rDisAuth.code, 'USER_ACCOUNT_DISABLED');

      // 6. Missing Firebase Auth user -> 403 USER_AUTH_ACCOUNT_NOT_FOUND
      const rGhost = await verifyAuthenticatedFirebaseUser({
        headers: { authorization: 'Bearer missing_auth_token' },
        clientIp: 'ip_6',
        nodeEnv: 'production'
      });
      assert.equal(rGhost.authenticated, false);
      assert.equal(rGhost.statusCode, 403);
      assert.equal(rGhost.code, 'USER_AUTH_ACCOUNT_NOT_FOUND');

      // 7. Missing /users/{uid} Firestore doc -> 403 USER_PROFILE_NOT_FOUND
      const rNoDoc = await verifyAuthenticatedFirebaseUser({
        headers: { authorization: 'Bearer missing_doc_token' },
        clientIp: 'ip_7',
        nodeEnv: 'production'
      });
      assert.equal(rNoDoc.authenticated, false);
      assert.equal(rNoDoc.statusCode, 403);
      assert.equal(rNoDoc.code, 'USER_PROFILE_NOT_FOUND');

      // 8. Suspended /users/{uid} doc -> 403 USER_ACCOUNT_DISABLED_OR_SUSPENDED
      const rSuspDoc = await verifyAuthenticatedFirebaseUser({
        headers: { authorization: 'Bearer suspended_doc_token' },
        clientIp: 'ip_8',
        nodeEnv: 'production'
      });
      assert.equal(rSuspDoc.authenticated, false);
      assert.equal(rSuspDoc.statusCode, 403);
      assert.equal(rSuspDoc.code, 'USER_ACCOUNT_DISABLED_OR_SUSPENDED');

      // 9. Valid farmer with spoofed x-user-id / x-is-admin / x-user-role headers:
      //    UID strictly from token, role stays 'farmer', and admin auth STILL rejects them (403)!
      const rValid = await verifyAuthenticatedFirebaseUser({
        headers: {
          authorization: 'Bearer valid_farmer_token',
          'x-user-id': 'spoofed_other_uid',
          'x-is-admin': 'true',
          'x-user-role': 'admin'
        },
        clientIp: 'ip_9',
        nodeEnv: 'production'
      });
      assert.equal(rValid.authenticated, true);
      assert.equal(rValid.statusCode, 200);
      assert.equal(rValid.uid, 'farmer_auth_01', 'Must strictly ignore spoofed x-user-id header');
      assert.equal(rValid.role, 'farmer', 'Farmer role must remain farmer');

      // Confirm admin auth remains completely separate and rejects this farmer token
      registerTrustedServerUser({ uid: 'farmer_auth_01', role: 'farmer', disabled: false });
      const rAdminAttempt = await verifyDaktariAdminRequest({
        headers: { authorization: 'Bearer valid_farmer_token', 'x-is-admin': 'true' },
        clientIp: 'ip_9b',
        nodeEnv: 'production'
      });
      assert.equal(rAdminAttempt.authorized, false);
      assert.equal(rAdminAttempt.statusCode, 403);

      // 10. Firebase Auth getUser outage -> fails closed 503
      setAuthenticatedUserAuthLookupForTesting(async () => {
        throw new Error('ECONNREFUSED auth outage');
      });
      const rAuthOutage = await verifyAuthenticatedFirebaseUser({
        headers: { authorization: 'Bearer valid_farmer_token' },
        clientIp: 'ip_10',
        nodeEnv: 'production'
      });
      assert.equal(rAuthOutage.authenticated, false);
      assert.equal(rAuthOutage.statusCode, 503);
      assert.equal(rAuthOutage.code, 'AUTH_SERVICE_UNAVAILABLE');

      // 11. Firestore /users/{uid} read outage -> fails closed 503
      setAuthenticatedUserAuthLookupForTesting(async (uid: string) => mockAuthUsers.get(uid) ?? null);
      setAuthenticatedUserFirestoreReaderForTesting(async () => {
        throw new Error('Firestore UNAVAILABLE');
      });
      const rFsOutage = await verifyAuthenticatedFirebaseUser({
        headers: { authorization: 'Bearer valid_farmer_token' },
        clientIp: 'ip_11',
        nodeEnv: 'production'
      });
      assert.equal(rFsOutage.authenticated, false);
      assert.equal(rFsOutage.statusCode, 503);
      assert.equal(rFsOutage.code, 'FIRESTORE_UNAVAILABLE');

      // 12. Security logs never contain raw Bearer token strings
      const serializedLogs = JSON.stringify(getDaktariSecurityLogs());
      assert.equal(serializedLogs.includes('valid_farmer_token'), false);
      assert.equal(serializedLogs.includes(fakeMockJwt), false);

      // 13. Test-mode forged JWT signature rejected
      const prevEnv = process.env.NODE_ENV;
      process.env.NODE_ENV = 'test';
      try {
        const forgedTestJwt = createSignedTestJwt(
          { uid: 'farmer_auth_01' },
          { forgedSignature: 'forged_sig_12345' }
        );
        const rForged = await verifyAuthenticatedFirebaseUser({
          headers: { authorization: `Bearer ${forgedTestJwt}` },
          clientIp: 'ip_12',
          nodeEnv: 'test'
        });
        assert.equal(rForged.authenticated, false);
        assert.equal(rForged.statusCode, 401);
      } finally {
        process.env.NODE_ENV = prevEnv;
      }
    } finally {
      setProductionIdTokenVerifierForTesting(null);
      setAuthenticatedUserAuthLookupForTesting(null);
      setAuthenticatedUserFirestoreReaderForTesting(null);
      setFirebaseAdminAuthAvailableForTesting(true);
      setDaktariAuthServiceAvailability(true);
      clearTrustedServerUsers();
      clearDaktariSecurityLogsAndRateLimits();
    }
  });

  console.log('\n--------------------------------------------------------------------------');
  console.log(`CATEGORY A (PURE UNIT TESTS):        ${unitPassed}/${unitPassed + unitFailed} passed, ${unitFailed} failed`);
  console.log(`CATEGORY B (MOCK INTEGRATION TESTS): ${mockPassed}/${mockPassed + mockFailed} passed, ${mockFailed} failed`);
  console.log('CATEGORY C (FIREBASE EMULATOR):      NOT EXECUTED / BLOCKED (Java & Firebase Emulator unavailable in container)');
  console.log('CATEGORY D (LIVE FIREBASE / PROD):   NOT EXECUTED / BLOCKED (No live credentials/infrastructure in container)');
  console.log('--------------------------------------------------------------------------\n');

  if (unitFailed > 0 || mockFailed > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('Unhandled error in Phase 1D Step 2 test suite:', err);
  process.exit(1);
});
