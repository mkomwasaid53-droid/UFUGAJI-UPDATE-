/**
 * Ufugaji Update — Daktari Mtaani Kwako V2.1
 * Phase 1D — Step 3: Backend HTTP Endpoints, Authentication, Distributed Rate Limiting & Security Test Suite
 *
 * Strictly separates test execution into:
 *   - CATEGORY A: Pure Unit Tests (rate-limit policy/buckets/HMAC hashing, trusted client IP resolution,
 *                 allowlisted self-view builder, static firestore.rules / server.ts / router / client-isolation checks)
 *   - CATEGORY B: Real Express HTTP + Optimistic-Concurrency Mock Firestore Integration Tests
 *                 (AuthN/AuthZ matrix, issuance/revocation/redemption lifecycle, ownership & IDOR, self-unlink
 *                 re-auth & admin-unlink structured reasons, distributed rate limiting across 2 independent
 *                 Express server instances sharing a mock Firestore store, fail-closed outages, and hardened
 *                 standalone failed-attempt helper regression)
 *
 * HONEST VERIFICATION BOUNDARY:
 *   - Category C (Firebase Emulator) and Category D (Live Firebase / Production) are NOT executed in this container
 *     because Java / Firebase Emulator Suite and live Firebase Admin credentials are not available.
 *   - Multi-instance concurrency tests run 2 real Express HTTP servers against a shared in-process
 *     OptimisticConcurrencyMockFirestore, NOT live multi-instance Cloud Run + production Firestore.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import {
  generateAccountLinkingCode,
  generateOpaqueLinkTokenId,
  hashNormalizedLinkingSecret
} from '../src/services/daktariAccountLinkCrypto';
import {
  ACCOUNT_LINK_RATE_LIMIT_POLICY,
  ACCOUNT_LINK_RATE_LIMIT_RULES,
  ACCOUNT_LINK_RATE_LIMIT_WINDOW_MS,
  buildFixedWindowRateLimitBucket,
  consumeDistributedAccountLinkRateLimit,
  hashRateLimitSubject,
  resolveTrustedClientIp
} from '../src/services/daktariAccountLinkRateLimiter';
import {
  ADMIN_UNLINK_REASON_CODES,
  SELF_LINKED_PROFESSIONAL_ALLOWED_FIELDS,
  SELF_UNLINK_MAX_AUTH_AGE_SECONDS,
  buildSafeSelfLinkedProfessionalView,
  createDaktariAccountLinkRouter
} from '../src/services/daktariAccountLinkHttpRouter';
import {
  DaktariFirestoreAdminPersistenceAdapter,
  type AdminFirestoreClientLike,
  type AdminFirestoreDocSnapshotLike,
  type AdminFirestoreQuerySnapshotLike,
  type AdminFirestoreTransactionLike
} from '../src/services/daktariFirestoreAdminAdapter';
import {
  DAKTARI_ACCOUNT_LINKS_COLLECTION,
  DAKTARI_ACCOUNT_LINK_RATE_LIMITS_COLLECTION,
  DAKTARI_LINK_TOKENS_COLLECTION,
  DAKTARI_REGISTRY_COLLECTIONS,
  buildAccountLinkRateLimitDocumentPath
} from '../src/services/daktariRegistryPersistenceFoundation';
import {
  clearDaktariSecurityLogsAndRateLimits,
  clearTrustedServerUsers,
  getDaktariSecurityLogs,
  registerTrustedServerUser,
  setAuthenticatedUserAuthLookupForTesting,
  setAuthenticatedUserFirestoreReaderForTesting,
  setDaktariAuthServiceAvailability,
  setProductionIdTokenVerifierForTesting
} from '../src/services/daktariRegistryBackendService';
import type {
  ProfessionalAccountLinkDocument,
  ProfessionalRegistryRecord
} from '../src/types/daktari';

const TEST_PEPPER_ENV: NodeJS.ProcessEnv = {
  DAKTARI_LINK_TOKEN_PEPPER: 'ufugaji-v21-phase1d-step3-test-pepper-7a9d3c2e1f8b4a6c012345'
};

function deepClone<T>(val: T): T {
  return JSON.parse(JSON.stringify(val));
}

class OptimisticConcurrencyMockFirestore implements AdminFirestoreClientLike {
  private docs = new Map<string, { data: Record<string, any>; version: number }>();
  public failAllReads = false;
  public failAllTransactions = false;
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
        if (this.failAllReads) {
          throw new Error('Simulated Firestore read outage (UNAVAILABLE)');
        }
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
        if (self.failAllReads) {
          throw new Error('Simulated Firestore query outage (UNAVAILABLE)');
        }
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
    if (this.failAllTransactions) {
      const err: any = new Error('Simulated Firestore transaction outage (UNAVAILABLE)');
      err.code = 14;
      throw err;
    }

    const maxAttempts = 20;
    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      const readVersions = new Map<string, number>();
      const stagedWrites = new Map<string, { type: 'set'; data: Record<string, any> } | { type: 'delete' }>();
      let hasWritten = false;

      const tx: AdminFirestoreTransactionLike = {
        get: async (docRef) => {
          if (hasWritten) {
            throw new Error('Firestore transactions require all reads before writes.');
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

function makeProfessional(overrides: Partial<ProfessionalRegistryRecord> = {}): ProfessionalRegistryRecord {
  const nowIso = new Date().toISOString();
  return {
    professionalId: overrides.professionalId ?? 'prof_step3_001',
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
    region: 'Arusha',
    district: 'Arusha Mjini',
    wardOrArea: 'Kaloleni',
    locationDescription: 'Karibu na soko kuu',
    animalTypesServed: ['Ng\'ombe', 'Mbuzi', 'Kuku'],
    specialization: ['Tiba ya mifugo', 'Chanjo'],
    emergencyAvailable: true,
    availability: 'available_today',
    phone: '+255712345678',
    whatsapp: '+255712345678',
    publicContactSharingApproved: true,
    bio: 'Daktari mwenye uzoefu wa miaka 8.',
    profileImage: '',
    verificationStatus: 'VERIFIED',
    registrationStatus: 'ACTIVE',
    verificationAuthority: 'VCT_TZ',
    authorityRegistrationNumber: 'VCT-TZ-PRIVATE-998877',
    verificationExpiryDate: '2028-12-31',
    verificationEvidenceStatus: 'VERIFIED',
    verifiedByAdminUid: 'admin_verifier_secret_uid',
    verifiedAt: nowIso,
    platformSubscriptionStatus: 'ACTIVE',
    platformSubscriptionExpiresAt: '2028-12-31T23:59:59.000Z',
    recordClassification: 'VERIFIED_REAL',
    isDemoRecord: false,
    isRestricted: false,
    createdAt: nowIso,
    updatedAt: nowIso,
    ...overrides
  } as ProfessionalRegistryRecord;
}

interface TestHttpServerHandle {
  baseUrl: string;
  close: () => Promise<void>;
}

async function startTestExpressServer(options: {
  getAdapter: () => DaktariFirestoreAdminPersistenceAdapter | null;
  nowMs?: () => number;
  trustProxy?: boolean | number;
}): Promise<TestHttpServerHandle> {
  const app = express();
  app.set('trust proxy', options.trustProxy ?? false);
  app.use(express.json({ limit: '1mb' }));
  app.use(
    createDaktariAccountLinkRouter({
      getAdapter: options.getAdapter,
      nowMs: options.nowMs,
      pepperOptions: { env: TEST_PEPPER_ENV },
      nodeEnv: 'production'
    })
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === 'object');
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  return {
    baseUrl,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      })
  };
}

interface HttpJsonResponse {
  status: number;
  headers: Headers;
  body: any;
  rawText: string;
}

async function httpJson(
  baseUrl: string,
  method: 'GET' | 'POST',
  urlPath: string,
  opts: {
    token?: string;
    body?: any;
    headers?: Record<string, string>;
  } = {}
): Promise<HttpJsonResponse> {
  const headers: Record<string, string> = {
    ...(opts.headers || {})
  };
  if (opts.token) {
    headers.authorization = `Bearer ${opts.token}`;
  }
  if (opts.body !== undefined) {
    headers['content-type'] = 'application/json';
  }
  const resp = await fetch(`${baseUrl}${urlPath}`, {
    method,
    headers,
    body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined
  });
  const rawText = await resp.text();
  let body: any = null;
  try {
    body = rawText ? JSON.parse(rawText) : null;
  } catch {
    body = rawText;
  }
  return { status: resp.status, headers: resp.headers, body, rawText };
}

interface TestResultEntry {
  category: 'UNIT' | 'MOCK_INTEGRATION';
  name: string;
  passed: boolean;
  error?: string;
}

const results: TestResultEntry[] = [];

async function runCase(
  category: 'UNIT' | 'MOCK_INTEGRATION',
  name: string,
  fn: () => Promise<void> | void
): Promise<void> {
  try {
    await fn();
    results.push({ category, name, passed: true });
    console.log(`  [PASS][${category}] ${name}`);
  } catch (err: any) {
    results.push({ category, name, passed: false, error: err?.stack || err?.message || String(err) });
    console.error(`  [FAIL][${category}] ${name}\n    ${err?.stack || err?.message || String(err)}`);
  }
}

interface MockAuthHarness {
  users: Map<string, { uid: string; email: string; emailVerified: boolean; disabled: boolean }>;
  userDocs: Map<string, { uid: string; role: string; disabled?: boolean; isSuspended?: boolean }>;
  tokens: Map<
    string,
    {
      uid: string;
      email: string;
      role?: string;
      admin?: boolean;
      authTimeSeconds?: number | null;
      errorCode?: string;
    }
  >;
  getNowMs: () => number;
  setNowMs: (ms: number) => void;
  install: () => void;
  teardown: () => void;
}

function createMockAuthHarness(initialNowMs = 1_780_000_000_000): MockAuthHarness {
  let currentNowMs = initialNowMs;
  const users = new Map<string, { uid: string; email: string; emailVerified: boolean; disabled: boolean }>();
  const userDocs = new Map<string, { uid: string; role: string; disabled?: boolean; isSuspended?: boolean }>();
  const tokens = new Map<
    string,
    {
      uid: string;
      email: string;
      role?: string;
      admin?: boolean;
      authTimeSeconds?: number | null;
      errorCode?: string;
    }
  >();

  return {
    users,
    userDocs,
    tokens,
    getNowMs: () => currentNowMs,
    setNowMs: (ms: number) => {
      currentNowMs = ms;
    },
    install: () => {
      clearDaktariSecurityLogsAndRateLimits();
      clearTrustedServerUsers();
      setDaktariAuthServiceAvailability(true);

      setProductionIdTokenVerifierForTesting(async (token: string) => {
        const entry = tokens.get(token);
        if (!entry) {
          const err: any = new Error('auth/argument-error');
          err.code = 'auth/argument-error';
          throw err;
        }
        if (entry.errorCode) {
          const err: any = new Error(`Simulated auth error: ${entry.errorCode}`);
          err.code = entry.errorCode;
          throw err;
        }
        const nowSec = Math.floor(currentNowMs / 1000);
        const claims: Record<string, any> = {
          uid: entry.uid,
          sub: entry.uid,
          email: entry.email,
          email_verified: true,
          iat: nowSec - 30,
          exp: nowSec + 3600,
          aud: 'ufugaji-test',
          iss: 'https://securetoken.google.com/ufugaji-test',
          firebase: { identities: {}, sign_in_provider: 'password' }
        };
        if (entry.authTimeSeconds !== undefined && entry.authTimeSeconds !== null) {
          claims.auth_time = entry.authTimeSeconds;
        }
        if (entry.admin) {
          claims.admin = true;
          claims.role = 'admin';
        } else if (entry.role) {
          claims.role = entry.role;
        }
        return claims as any;
      });

      setAuthenticatedUserAuthLookupForTesting(async (uid: string) => users.get(uid) ?? null);
      setAuthenticatedUserFirestoreReaderForTesting(async (uid: string) => userDocs.get(uid) ?? null);
    },
    teardown: () => {
      setProductionIdTokenVerifierForTesting(null);
      setAuthenticatedUserAuthLookupForTesting(null);
      setAuthenticatedUserFirestoreReaderForTesting(null);
      clearTrustedServerUsers();
      clearDaktariSecurityLogsAndRateLimits();
    }
  };
}

function seedDefaultUsers(harness: MockAuthHarness): void {
  const nowSec = Math.floor(harness.getNowMs() / 1000);

  // Admin user
  registerTrustedServerUser({
    uid: 'admin_daktari_01',
    email: 'admin@ufugaji.co.tz',
    role: 'admin',
    disabled: false,
    isSuspended: false
  });
  harness.tokens.set('tok_admin_01', {
    uid: 'admin_daktari_01',
    email: 'admin@ufugaji.co.tz',
    admin: true,
    role: 'admin',
    authTimeSeconds: nowSec - 30
  });

  // Farmer A (fresh auth_time)
  harness.users.set('farmer_uid_a', {
    uid: 'farmer_uid_a',
    email: 'farmera@ufugaji.co.tz',
    emailVerified: true,
    disabled: false
  });
  harness.userDocs.set('farmer_uid_a', {
    uid: 'farmer_uid_a',
    role: 'farmer',
    disabled: false,
    isSuspended: false
  });
  harness.tokens.set('tok_farmer_a_fresh', {
    uid: 'farmer_uid_a',
    email: 'farmera@ufugaji.co.tz',
    role: 'farmer',
    authTimeSeconds: nowSec - 60 // 60s old (<= 300s)
  });
  harness.tokens.set('tok_farmer_a_stale', {
    uid: 'farmer_uid_a',
    email: 'farmera@ufugaji.co.tz',
    role: 'farmer',
    authTimeSeconds: nowSec - 600 // 600s old (> 300s)
  });
  harness.tokens.set('tok_farmer_a_no_authtime', {
    uid: 'farmer_uid_a',
    email: 'farmera@ufugaji.co.tz',
    role: 'farmer',
    authTimeSeconds: null
  });

  // Farmer B (fresh auth_time)
  harness.users.set('farmer_uid_b', {
    uid: 'farmer_uid_b',
    email: 'farmerb@ufugaji.co.tz',
    emailVerified: true,
    disabled: false
  });
  harness.userDocs.set('farmer_uid_b', {
    uid: 'farmer_uid_b',
    role: 'farmer',
    disabled: false,
    isSuspended: false
  });
  harness.tokens.set('tok_farmer_b_fresh', {
    uid: 'farmer_uid_b',
    email: 'farmerb@ufugaji.co.tz',
    role: 'farmer',
    authTimeSeconds: nowSec - 45
  });

  // Additional farmers for IP rate-limit testing
  for (const suffix of ['c', 'd', 'e']) {
    const uid = `farmer_uid_${suffix}`;
    harness.users.set(uid, {
      uid,
      email: `farmer${suffix}@ufugaji.co.tz`,
      emailVerified: true,
      disabled: false
    });
    harness.userDocs.set(uid, {
      uid,
      role: 'farmer',
      disabled: false,
      isSuspended: false
    });
    harness.tokens.set(`tok_farmer_${suffix}`, {
      uid,
      email: `farmer${suffix}@ufugaji.co.tz`,
      role: 'farmer',
      authTimeSeconds: nowSec - 20
    });
  }

  // Disabled Auth user
  harness.users.set('farmer_disabled_auth', {
    uid: 'farmer_disabled_auth',
    email: 'disabled@ufugaji.co.tz',
    emailVerified: true,
    disabled: true
  });
  harness.userDocs.set('farmer_disabled_auth', {
    uid: 'farmer_disabled_auth',
    role: 'farmer',
    disabled: false,
    isSuspended: false
  });
  harness.tokens.set('tok_disabled_auth', {
    uid: 'farmer_disabled_auth',
    email: 'disabled@ufugaji.co.tz',
    role: 'farmer',
    authTimeSeconds: nowSec - 10
  });

  // Missing /users/{uid} profile doc
  harness.users.set('farmer_missing_doc', {
    uid: 'farmer_missing_doc',
    email: 'missingdoc@ufugaji.co.tz',
    emailVerified: true,
    disabled: false
  });
  harness.tokens.set('tok_missing_doc', {
    uid: 'farmer_missing_doc',
    email: 'missingdoc@ufugaji.co.tz',
    role: 'farmer',
    authTimeSeconds: nowSec - 10
  });

  // Suspended /users/{uid} doc
  harness.users.set('farmer_suspended_doc', {
    uid: 'farmer_suspended_doc',
    email: 'suspended@ufugaji.co.tz',
    emailVerified: true,
    disabled: false
  });
  harness.userDocs.set('farmer_suspended_doc', {
    uid: 'farmer_suspended_doc',
    role: 'farmer',
    disabled: false,
    isSuspended: true
  });
  harness.tokens.set('tok_suspended_doc', {
    uid: 'farmer_suspended_doc',
    email: 'suspended@ufugaji.co.tz',
    role: 'farmer',
    authTimeSeconds: nowSec - 10
  });

  // Expired and revoked tokens
  harness.tokens.set('tok_expired', {
    uid: 'farmer_uid_a',
    email: 'farmera@ufugaji.co.tz',
    errorCode: 'auth/id-token-expired'
  });
  harness.tokens.set('tok_revoked', {
    uid: 'farmer_uid_a',
    email: 'farmera@ufugaji.co.tz',
    errorCode: 'auth/id-token-revoked'
  });
}

async function main() {
  console.log('\n========================================================================');
  console.log('UFUGAJI UPDATE V2.1 — PHASE 1D STEP 3 VERIFICATION SUITE');
  console.log('========================================================================\n');

  // ==========================================================================
  // CATEGORY A: PURE UNIT TESTS
  // ==========================================================================
  console.log('--- CATEGORY A: PURE UNIT TESTS ---');

  await runCase('UNIT', 'A1. Rate-limit policy constants, fixed-window bucket determinism, HMAC domain separation & pepper fail-closed', async () => {
    assert.equal(ACCOUNT_LINK_RATE_LIMIT_POLICY, 'FIXED_WINDOW_ATOMIC_FIRESTORE_COUNTER');
    assert.equal(ACCOUNT_LINK_RATE_LIMIT_WINDOW_MS, 900_000);
    assert.equal(ACCOUNT_LINK_RATE_LIMIT_RULES.REDEEM_UID.limit, 5);
    assert.equal(ACCOUNT_LINK_RATE_LIMIT_RULES.REDEEM_IP.limit, 15);
    assert.equal(ACCOUNT_LINK_RATE_LIMIT_RULES.ADMIN_ISSUE_CODE.limit, 10);
    assert.equal(ACCOUNT_LINK_RATE_LIMIT_RULES.ADMIN_REVOKE_CODE.limit, 20);
    assert.equal(ACCOUNT_LINK_RATE_LIMIT_RULES.ADMIN_UNLINK_ACCOUNT.limit, 20);
    assert.equal(ACCOUNT_LINK_RATE_LIMIT_RULES.SELF_UNLINK_UID.limit, 3);
    assert.equal(SELF_UNLINK_MAX_AUTH_AGE_SECONDS, 300);

    const ipHash = hashRateLimitSubject('IP', '196.45.120.77', { env: TEST_PEPPER_ENV });
    const uidHashSameText = hashRateLimitSubject('UID', '196.45.120.77', { env: TEST_PEPPER_ENV });
    assert.equal(ipHash.length, 64);
    assert.notEqual(ipHash, uidHashSameText, 'IP and UID hashes must use separate HMAC domains');
    assert.ok(!ipHash.includes('196.45.120.77'), 'Raw IP must never appear in hash');

    const bucketA = buildFixedWindowRateLimitBucket({
      scope: 'REDEEM_IP',
      rawSubject: '::ffff:196.45.120.77',
      nowMs: 1_780_000_200_000,
      pepperOptions: { env: TEST_PEPPER_ENV }
    });
    const bucketB = buildFixedWindowRateLimitBucket({
      scope: 'REDEEM_IP',
      rawSubject: '196.45.120.77',
      nowMs: 1_780_000_300_000,
      pepperOptions: { env: TEST_PEPPER_ENV }
    });
    assert.equal(bucketA.bucketKey, bucketB.bucketKey, 'IPv4-mapped IPv6 in same 15m window must map to identical bucket');
    assert.ok(!bucketA.bucketKey.includes('196.45.120.77'));
    assert.equal(
      buildAccountLinkRateLimitDocumentPath(bucketA.bucketKey),
      `/${DAKTARI_ACCOUNT_LINK_RATE_LIMITS_COLLECTION}/${bucketA.bucketKey}`
    );

    // Missing/short pepper must fail closed
    assert.throws(() => hashRateLimitSubject('IP', '1.2.3.4', { env: {} }));
    assert.throws(() => hashRateLimitSubject('UID', 'u1', { env: { DAKTARI_LINK_TOKEN_PEPPER: 'short' } }));

    // consumeDistributedAccountLinkRateLimit fails closed with 503 when adapter is null or pepper missing
    const noAdapterRes = await consumeDistributedAccountLinkRateLimit({
      adapter: null,
      scope: 'REDEEM_UID',
      rawSubject: 'farmer_uid_a',
      nowMs: 1_780_000_000_000,
      pepperOptions: { env: TEST_PEPPER_ENV }
    });
    assert.equal(noAdapterRes.ok, false);
    if (!noAdapterRes.ok) {
      assert.equal(noAdapterRes.httpStatus, 503);
      assert.equal(noAdapterRes.errorCode, 'RATE_LIMIT_UNAVAILABLE');
    }
  });

  await runCase('UNIT', 'A2. resolveTrustedClientIp() ignores spoofed forwarding headers unless trust proxy is explicitly enabled', () => {
    const fakeReqUntrusted: any = {
      ip: '198.51.100.99', // e.g., spoofed header parsed elsewhere
      socket: { remoteAddress: '::ffff:10.0.0.5' },
      app: { get: (k: string) => (k === 'trust proxy' ? false : undefined) }
    };
    assert.equal(resolveTrustedClientIp(fakeReqUntrusted), '10.0.0.5');

    const fakeReqZero: any = {
      ip: '198.51.100.99',
      socket: { remoteAddress: '127.0.0.1' },
      app: { get: (k: string) => (k === 'trust proxy' ? 0 : undefined) }
    };
    assert.equal(resolveTrustedClientIp(fakeReqZero), '127.0.0.1');

    const fakeReqTrusted: any = {
      ip: '::ffff:203.0.113.42',
      socket: { remoteAddress: '10.10.0.1' },
      app: { get: (k: string) => (k === 'trust proxy' ? 1 : undefined) }
    };
    assert.equal(resolveTrustedClientIp(fakeReqTrusted), '203.0.113.42');
  });

  await runCase('UNIT', 'A3. buildSafeSelfLinkedProfessionalView() strictly enforces allowlist and strips private/admin/token fields', () => {
    const prof = {
      ...makeProfessional({
        professionalId: 'prof_allow_01',
        userId: 'farmer_uid_a',
        accountLinkStatus: 'LINKED',
        accountLinkedAt: '2026-06-01T10:00:00.000Z',
        accountLinkMethod: 'ONE_TIME_CODE',
        accountLinkedByActorUid: 'farmer_uid_a',
        activeLinkTokenId: 'SHOULD_NOT_APPEAR_TOKEN_ID',
        activeLinkTokenHash: 'SHOULD_NOT_APPEAR_TOKEN_HASH',
        authorityRegistrationNumber: 'VCT-PRIVATE-LICENSE-999',
        verifiedByAdminUid: 'admin_uid_secret'
      }),
      internalAdminNotes: 'TOP SECRET ADMIN REVIEW NOTE'
    } as ProfessionalRegistryRecord;
    const linkDoc: ProfessionalAccountLinkDocument = {
      userId: 'farmer_uid_a',
      professionalId: 'prof_allow_01',
      status: 'ACTIVE',
      linkMethod: 'ONE_TIME_CODE',
      linkedAt: '2026-06-01T10:00:00.000Z',
      linkedByActorUid: 'farmer_uid_a',
      unlinkedAt: null,
      unlinkedByActorUid: null,
      unlinkReason: null,
      updatedAt: '2026-06-01T10:00:00.000Z'
    };

    const view = buildSafeSelfLinkedProfessionalView(prof, linkDoc);
    const viewKeys = Object.keys(view).sort();
    const expectedKeys = [...SELF_LINKED_PROFESSIONAL_ALLOWED_FIELDS].sort();
    assert.deepEqual(viewKeys, expectedKeys);

    const serialized = JSON.stringify(view);
    for (const forbidden of [
      'authorityRegistrationNumber',
      'VCT-PRIVATE-LICENSE-999',
      'verifiedByAdminUid',
      'admin_uid_secret',
      'internalAdminNotes',
      'TOP SECRET ADMIN REVIEW NOTE',
      'activeLinkTokenId',
      'SHOULD_NOT_APPEAR_TOKEN_ID',
      'activeLinkTokenHash',
      'SHOULD_NOT_APPEAR_TOKEN_HASH',
      'credentials',
      'evidenceEntries',
      'codeHash',
      'sourceTokenId',
      'tok_secret_source',
      'accountLinkedByActorUid'
    ]) {
      assert.ok(!serialized.includes(forbidden), `Forbidden field/value leaked in self-view: ${forbidden}`);
    }
    assert.equal(view.verificationStatus, 'VERIFIED');
    assert.equal(view.platformSubscriptionStatus, 'ACTIVE');
    assert.equal(view.accountLinkStatus, 'LINKED');
  });

  await runCase('UNIT', 'A4. Static checks: firestore.rules deny-all rate limits, server.ts wiring, zero Admin Direct Link, zero HTTP failed-attempt calls, zero client imports', () => {
    const rootDir = process.cwd();
    const rulesSrc = fs.readFileSync(path.join(rootDir, 'firestore.rules'), 'utf8');
    assert.ok(
      rulesSrc.includes('match /professionalAccountLinkRateLimits/{bucketKey}'),
      'firestore.rules must explicitly lock /professionalAccountLinkRateLimits/{bucketKey}'
    );
    assert.ok(
      rulesSrc.includes('match /professionalAccountLinks/{userId}'),
      'firestore.rules must preserve canonical /professionalAccountLinks/{userId}'
    );
    assert.ok(
      rulesSrc.includes('match /professionalLinkTokens/{tokenId}'),
      'firestore.rules must preserve /professionalLinkTokens/{tokenId}'
    );
    assert.ok(!rulesSrc.includes('professionalUserLinks'), 'Legacy non-canonical collection name must not exist');

    const serverSrc = fs.readFileSync(path.join(rootDir, 'server.ts'), 'utf8');
    assert.ok(serverSrc.includes("app.set('trust proxy'"), 'server.ts must configure Express trust proxy explicitly');
    assert.ok(serverSrc.includes('createDaktariAccountLinkRouter'), 'server.ts must mount createDaktariAccountLinkRouter');
    assert.ok(!serverSrc.includes('direct-link') && !serverSrc.includes('directLink'), 'No Admin Direct Link route allowed');

    const routerSrc = fs.readFileSync(path.join(rootDir, 'src/services/daktariAccountLinkHttpRouter.ts'), 'utf8');
    // Strip comments before checking executable calls
    const routerCodeOnly = routerSrc
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/\/\/.*$/gm, '');
    assert.ok(
      !routerCodeOnly.includes('recordLinkCodeFailedAttemptAtomically'),
      'HTTP router must NEVER invoke recordLinkCodeFailedAttemptAtomically()'
    );
    assert.ok(!routerCodeOnly.includes('direct-link') && !routerCodeOnly.includes('directLink'), 'No Admin Direct Link in router');
    assert.equal(ADMIN_UNLINK_REASON_CODES.length, 6);

    // Ensure no frontend UI files import Step 3 server modules
    const checkDirs = ['src/components', 'src/pages'];
    const forbiddenImports = [
      'daktariAccountLinkHttpRouter',
      'daktariAccountLinkRateLimiter',
      'daktariAccountLinkCrypto',
      'daktariFirestoreAdminAdapter'
    ];
    const scanFile = (filePath: string) => {
      if (!fs.existsSync(filePath)) return;
      const content = fs.readFileSync(filePath, 'utf8');
      for (const mod of forbiddenImports) {
        assert.ok(!content.includes(mod), `Client file ${filePath} must not reference server module ${mod}`);
      }
    };
    scanFile(path.join(rootDir, 'src/App.tsx'));
    for (const relDir of checkDirs) {
      const fullDir = path.join(rootDir, relDir);
      if (!fs.existsSync(fullDir)) continue;
      for (const entry of fs.readdirSync(fullDir)) {
        const p = path.join(fullDir, entry);
        if (fs.statSync(p).isFile() && /\.(ts|tsx|js|jsx)$/.test(entry)) {
          scanFile(p);
        }
      }
    }
  });

  // ==========================================================================
  // CATEGORY B: REAL EXPRESS HTTP + MOCK FIRESTORE INTEGRATION TESTS
  // ==========================================================================
  console.log('\n--- CATEGORY B: HTTP + OPTIMISTIC-CONCURRENCY MOCK INTEGRATION TESTS ---');

  await runCase('MOCK_INTEGRATION', 'B1. Authentication & Authorization matrix across all 6 endpoints (401/403/400, anti-spoofing, farmer blocked from admin)', async () => {
    const db = new OptimisticConcurrencyMockFirestore();
    const adapter = new DaktariFirestoreAdminPersistenceAdapter({
      firestore: db,
      projectId: 'ufugaji-test',
      mode: 'INJECTED_CLIENT'
    });
    db.seedDoc('professionals', 'prof_auth_01', makeProfessional({ professionalId: 'prof_auth_01' }));

    const harness = createMockAuthHarness();
    seedDefaultUsers(harness);
    harness.install();
    const srv = await startTestExpressServer({
      getAdapter: () => adapter,
      nowMs: harness.getNowMs
    });

    try {
      // 1. Unauthenticated requests to all 6 endpoints -> 401 + Cache-Control: no-store
      const endpoints: Array<['GET' | 'POST', string, any?]> = [
        ['POST', '/api/admin/daktari/professionals/prof_auth_01/link-code', {}],
        ['POST', '/api/admin/daktari/professionals/prof_auth_01/link-code/revoke', { tokenId: 'A'.repeat(26), reason: 'test' }],
        ['POST', '/api/admin/daktari/professionals/prof_auth_01/unlink-account', { reasonCode: 'COMPROMISED_ACCOUNT' }],
        ['POST', '/api/daktari/account-link/redeem', { code: 'DAK-test' }],
        ['GET', '/api/daktari/me/professional'],
        ['POST', '/api/daktari/me/professional/unlink', { confirm: true }]
      ];
      for (const [method, urlPath, body] of endpoints) {
        const res = await httpJson(srv.baseUrl, method, urlPath, {
          body,
          headers: {
            'x-user-id': 'farmer_uid_a',
            'x-user-role': 'admin',
            'x-is-admin': 'true'
          }
        });
        assert.equal(res.status, 401, `${method} ${urlPath} without Bearer must return 401`);
        assert.equal(res.headers.get('cache-control'), 'no-store, max-age=0');
        assert.equal(res.headers.get('pragma'), 'no-cache');
      }

      // 2. Invalid, expired, revoked tokens -> 401
      for (const badToken of ['totally_invalid_token', 'tok_expired', 'tok_revoked']) {
        const r = await httpJson(srv.baseUrl, 'GET', '/api/daktari/me/professional', { token: badToken });
        assert.equal(r.status, 401, `Token ${badToken} must return 401`);
      }

      // 3. Disabled Firebase Auth user, missing /users/{uid}, suspended /users/{uid} -> 403
      clearDaktariSecurityLogsAndRateLimits();
      for (const blockedToken of ['tok_disabled_auth', 'tok_missing_doc', 'tok_suspended_doc']) {
        const r = await httpJson(srv.baseUrl, 'GET', '/api/daktari/me/professional', { token: blockedToken });
        assert.equal(r.status, 403, `Blocked user token ${blockedToken} must return 403`);
      }

      // 4. Ordinary farmer calling all 3 admin endpoints -> 403 (even with spoofed x-is-admin headers)
      for (const [urlPath, body] of [
        ['/api/admin/daktari/professionals/prof_auth_01/link-code', {}],
        ['/api/admin/daktari/professionals/prof_auth_01/link-code/revoke', { tokenId: 'A'.repeat(26), reason: 'spoof attempt' }],
        ['/api/admin/daktari/professionals/prof_auth_01/unlink-account', { reasonCode: 'COMPROMISED_ACCOUNT' }]
      ] as const) {
        const r = await httpJson(srv.baseUrl, 'POST', urlPath, {
          token: 'tok_farmer_a_fresh',
          body,
          headers: { 'x-is-admin': 'true', 'x-user-role': 'admin' }
        });
        assert.equal(r.status, 403, `Farmer calling ${urlPath} must receive 403`);
      }

      // 5. Client-supplied uid/userId/professionalId/role rejected on redeem & self-unlink -> 400
      const rSpoofRedeem = await httpJson(srv.baseUrl, 'POST', '/api/daktari/account-link/redeem', {
        token: 'tok_farmer_a_fresh',
        body: { code: 'DAK-1234', userId: 'farmer_uid_b', professionalId: 'prof_auth_01', role: 'admin' }
      });
      assert.equal(rSpoofRedeem.status, 400);
      assert.equal(rSpoofRedeem.body.errorCode, 'INVALID_PAYLOAD');

      const rSpoofUnlink = await httpJson(srv.baseUrl, 'POST', '/api/daktari/me/professional/unlink', {
        token: 'tok_farmer_a_fresh',
        body: { confirm: true, professionalId: 'prof_auth_01', userId: 'farmer_uid_b' }
      });
      assert.equal(rSpoofUnlink.status, 400);
      assert.equal(rSpoofUnlink.body.errorCode, 'INVALID_PAYLOAD');
    } finally {
      await srv.close();
      harness.teardown();
    }
  });

  await runCase('MOCK_INTEGRATION', 'B2. Admin code issuance, blocked states, revocation, uniform generic 400, 5-attempt lockout & valid redemption', async () => {
    const db = new OptimisticConcurrencyMockFirestore();
    const adapter = new DaktariFirestoreAdminPersistenceAdapter({
      firestore: db,
      projectId: 'ufugaji-test',
      mode: 'INJECTED_CLIENT'
    });
    db.seedDoc('professionals', 'prof_ok', makeProfessional({ professionalId: 'prof_ok' }));
    db.seedDoc('professionals', 'prof_unverified', makeProfessional({ professionalId: 'prof_unverified', verificationStatus: 'UNVERIFIED' }));
    db.seedDoc('professionals', 'prof_rejected', makeProfessional({ professionalId: 'prof_rejected', verificationStatus: 'REJECTED' }));
    db.seedDoc('professionals', 'prof_suspended', makeProfessional({ professionalId: 'prof_suspended', verificationStatus: 'SUSPENDED', isSuspended: true }));
    db.seedDoc('professionals', 'prof_archived', makeProfessional({ professionalId: 'prof_archived', registrationStatus: 'ARCHIVED' }));
    db.seedDoc('professionals', 'prof_demo', makeProfessional({ professionalId: 'prof_demo', recordClassification: 'DEMO_ARCHIVE', isDemoRecord: true }));
    db.seedDoc('professionals', 'prof_restricted', makeProfessional({ professionalId: 'prof_restricted', isRestricted: true }));
    db.seedDoc(
      'professionals',
      'prof_already_linked',
      makeProfessional({ professionalId: 'prof_already_linked', userId: 'farmer_uid_b', accountLinkStatus: 'LINKED' })
    );

    const harness = createMockAuthHarness();
    seedDefaultUsers(harness);
    harness.install();
    const srv = await startTestExpressServer({
      getAdapter: () => adapter,
      nowMs: harness.getNowMs
    });

    try {
      // 1. Blocked professional states cannot receive codes
      for (const blockedId of [
        'prof_unverified',
        'prof_rejected',
        'prof_suspended',
        'prof_archived',
        'prof_demo',
        'prof_restricted',
        'prof_already_linked'
      ]) {
        const res = await httpJson(
          srv.baseUrl,
          'POST',
          `/api/admin/daktari/professionals/${blockedId}/link-code`,
          { token: 'tok_admin_01', body: {} }
        );
        assert.ok(res.status === 400 || res.status === 409, `Blocked prof ${blockedId} must be rejected, got ${res.status}`);
      }

      // 2. Out-of-range TTL rejected (0h, 73h)
      const rBadTtl0 = await httpJson(srv.baseUrl, 'POST', '/api/admin/daktari/professionals/prof_ok/link-code', {
        token: 'tok_admin_01',
        body: { ttlHours: 0 }
      });
      assert.equal(rBadTtl0.status, 400);
      assert.equal(rBadTtl0.body.errorCode, 'INVALID_LINKING_CODE_TTL');

      const rBadTtl73 = await httpJson(srv.baseUrl, 'POST', '/api/admin/daktari/professionals/prof_ok/link-code', {
        token: 'tok_admin_01',
        body: { ttlHours: 73 }
      });
      assert.equal(rBadTtl73.status, 400);

      // Reset admin issuance rate-limit window by advancing clock 16m so we have full quota for lifecycle tests
      harness.setNowMs(harness.getNowMs() + 16 * 60 * 1000);
      seedDefaultUsers(harness);

      // 3. Issue code #1 (default 48h TTL) -> 201, plaintext returned once, no-store headers, zero hash leaked
      const issue1 = await httpJson(srv.baseUrl, 'POST', '/api/admin/daktari/professionals/prof_ok/link-code', {
        token: 'tok_admin_01',
        body: {}
      });
      assert.equal(issue1.status, 201);
      assert.equal(issue1.headers.get('cache-control'), 'no-store, max-age=0');
      assert.equal(issue1.body.ttlHours, 48);
      assert.equal(issue1.body.maxAttempts, 5);
      assert.ok(typeof issue1.body.code === 'string' && issue1.body.code.startsWith('DAK-'));
      assert.ok(!issue1.rawText.includes('codeHash') && !issue1.rawText.includes('normalizedSecret'));

      // 4. Admin revokes code #1 (requires reason & matching professionalId)
      const revokeNoReason = await httpJson(
        srv.baseUrl,
        'POST',
        '/api/admin/daktari/professionals/prof_ok/link-code/revoke',
        { token: 'tok_admin_01', body: { tokenId: issue1.body.tokenId, reason: 'x' } }
      );
      assert.equal(revokeNoReason.status, 400);
      assert.equal(revokeNoReason.body.errorCode, 'REASON_REQUIRED');

      const revokeWrongProf = await httpJson(
        srv.baseUrl,
        'POST',
        '/api/admin/daktari/professionals/prof_unverified/link-code/revoke',
        { token: 'tok_admin_01', body: { tokenId: issue1.body.tokenId, reason: 'Wrong owner test' } }
      );
      assert.equal(revokeWrongProf.status, 403);

      const revokeOk = await httpJson(
        srv.baseUrl,
        'POST',
        '/api/admin/daktari/professionals/prof_ok/link-code/revoke',
        { token: 'tok_admin_01', body: { tokenId: issue1.body.tokenId, reason: 'Code sent to wrong phone number' } }
      );
      assert.equal(revokeOk.status, 200);
      assert.equal(revokeOk.body.status, 'REVOKED');
      assert.ok(!revokeOk.rawText.includes('codeHash'));

      // 5. Uniform generic 400 check across malformed, unknown selector, revoked, expired, wrong-secret, locked
      const malformedRes = await httpJson(srv.baseUrl, 'POST', '/api/daktari/account-link/redeem', {
        token: 'tok_farmer_c',
        body: { code: 'NOT-A-VALID-CODE' }
      });
      assert.equal(malformedRes.status, 400);
      assert.equal(malformedRes.body.errorCode, 'INVALID_OR_EXPIRED_LINK_CODE');

      const revokedRes = await httpJson(srv.baseUrl, 'POST', '/api/daktari/account-link/redeem', {
        token: 'tok_farmer_c',
        body: { code: issue1.body.code }
      });
      assert.equal(revokedRes.status, 400);
      assert.equal(revokedRes.body.errorCode, 'INVALID_OR_EXPIRED_LINK_CODE');
      assert.equal(revokedRes.body.error, malformedRes.body.error, 'Revoked and malformed codes must return identical generic message');

      // Unknown selector must return identical generic 400 AND perform zero token writes
      const fakeBundle = generateAccountLinkingCode({ ttlHours: 24, nowMs: harness.getNowMs(), pepperOptions: { env: TEST_PEPPER_ENV } });
      const tokensBeforeUnknown = db.listCollection(DAKTARI_LINK_TOKENS_COLLECTION).length;
      const unknownRes = await httpJson(srv.baseUrl, 'POST', '/api/daktari/account-link/redeem', {
        token: 'tok_farmer_c',
        body: { code: fakeBundle.rawCode }
      });
      assert.equal(unknownRes.status, 400);
      assert.equal(unknownRes.body.errorCode, 'INVALID_OR_EXPIRED_LINK_CODE');
      assert.equal(unknownRes.body.error, malformedRes.body.error);
      assert.equal(db.listCollection(DAKTARI_LINK_TOKENS_COLLECTION).length, tokensBeforeUnknown);

      // 6. Issue code #2 (1h TTL) -> test 5 wrong secrets lock the actual token via redeemLinkCodeAtomically
      const issue2 = await httpJson(srv.baseUrl, 'POST', '/api/admin/daktari/professionals/prof_ok/link-code', {
        token: 'tok_admin_01',
        body: { ttlHours: 1 }
      });
      assert.equal(issue2.status, 201);
      const tokenId2: string = issue2.body.tokenId;
      const wrongSecret2 = `DAK-${tokenId2}-${generateOpaqueLinkTokenId()}`;

      // 5 wrong attempts using farmer_d (within REDEEM_UID limit of 5)
      for (let i = 1; i <= 5; i++) {
        const wr = await httpJson(srv.baseUrl, 'POST', '/api/daktari/account-link/redeem', {
          token: 'tok_farmer_d',
          body: { code: wrongSecret2 }
        });
        assert.equal(wr.status, 400);
        assert.equal(wr.body.errorCode, 'INVALID_OR_EXPIRED_LINK_CODE');
        assert.equal(wr.body.error, malformedRes.body.error);
      }

      const lockedTokenDoc = db.getRawDoc(DAKTARI_LINK_TOKENS_COLLECTION, tokenId2)!;
      assert.equal(lockedTokenDoc.failedAttempts, 5);
      assert.equal(lockedTokenDoc.status, 'LOCKED');
      assert.equal(db.getRawDoc('professionals', 'prof_ok')!.activeLinkTokenId, null);

      // Even the real code #2 must now fail with generic 400 after lockout
      const lockedRealRes = await httpJson(srv.baseUrl, 'POST', '/api/daktari/account-link/redeem', {
        token: 'tok_farmer_e',
        body: { code: issue2.body.code }
      });
      assert.equal(lockedRealRes.status, 400);
      assert.equal(lockedRealRes.body.errorCode, 'INVALID_OR_EXPIRED_LINK_CODE');

      // 7. Issue code #3 (1h TTL) -> expire it by advancing clock 2 hours -> must fail with generic 400
      const issue3 = await httpJson(srv.baseUrl, 'POST', '/api/admin/daktari/professionals/prof_ok/link-code', {
        token: 'tok_admin_01',
        body: { ttlHours: 1 }
      });
      assert.equal(issue3.status, 201);
      harness.setNowMs(harness.getNowMs() + 2 * 60 * 60 * 1000);
      seedDefaultUsers(harness);

      const expiredRes = await httpJson(srv.baseUrl, 'POST', '/api/daktari/account-link/redeem', {
        token: 'tok_farmer_a_fresh',
        body: { code: issue3.body.code }
      });
      assert.equal(expiredRes.status, 400);
      assert.equal(expiredRes.body.errorCode, 'INVALID_OR_EXPIRED_LINK_CODE');
      assert.equal(expiredRes.body.error, malformedRes.body.error);

      // 8. Issue code #4 -> valid redemption succeeds once -> cannot be reused
      const issue4 = await httpJson(srv.baseUrl, 'POST', '/api/admin/daktari/professionals/prof_ok/link-code', {
        token: 'tok_admin_01',
        body: { ttlHours: 24 }
      });
      assert.equal(issue4.status, 201);

      const redeemOk = await httpJson(srv.baseUrl, 'POST', '/api/daktari/account-link/redeem', {
        token: 'tok_farmer_a_fresh',
        body: { code: issue4.body.code }
      });
      assert.equal(redeemOk.status, 200);
      assert.equal(redeemOk.body.ok, true);
      assert.equal(redeemOk.body.linked, true);
      assert.equal(redeemOk.body.professionalId, 'prof_ok');
      assert.equal(redeemOk.body.accountLinkStatus, 'LINKED');

      // Audit event recorded with actorType = USER
      const audits = db.listCollection(DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONAL_REGISTRY_AUDITS);
      const linkAudit = audits.find((a) => a.id === redeemOk.body.auditEventId);
      assert.ok(linkAudit, 'ACCOUNT_LINKED audit event must be written');
      assert.equal(linkAudit!.data.eventType, 'ACCOUNT_LINKED');
      assert.equal(linkAudit!.data.actorType, 'USER');
      assert.equal(linkAudit!.data.actorUid, 'farmer_uid_a');

      // Reusing consumed code #4 by another user returns generic 400
      const reuseRes = await httpJson(srv.baseUrl, 'POST', '/api/daktari/account-link/redeem', {
        token: 'tok_farmer_b_fresh',
        body: { code: issue4.body.code }
      });
      assert.equal(reuseRes.status, 400);
      assert.equal(reuseRes.body.errorCode, 'INVALID_OR_EXPIRED_LINK_CODE');
      assert.equal(reuseRes.body.error, malformedRes.body.error);

      // Zero plaintext codes leaked into security logs or audit events
      const logsJson = JSON.stringify(getDaktariSecurityLogs());
      const auditsJson = JSON.stringify(audits);
      for (const rawCode of [issue1.body.code, issue2.body.code, issue3.body.code, issue4.body.code]) {
        assert.ok(!logsJson.includes(rawCode), 'Raw linking code must never appear in security logs');
        assert.ok(!auditsJson.includes(rawCode), 'Raw linking code must never appear in Firestore audit events');
      }
    } finally {
      await srv.close();
      harness.teardown();
    }
  });

  await runCase('MOCK_INTEGRATION', 'B3. Ownership, IDOR prevention, allowlisted GET /me/professional, role invariance & Firestore outage 503 fail-closed', async () => {
    const db = new OptimisticConcurrencyMockFirestore();
    const adapter = new DaktariFirestoreAdminPersistenceAdapter({
      firestore: db,
      projectId: 'ufugaji-test',
      mode: 'INJECTED_CLIENT'
    });
    db.seedDoc('professionals', 'prof_owner_1', makeProfessional({ professionalId: 'prof_owner_1', fullName: 'Dkt. Mmiliki Moja' }));
    db.seedDoc('professionals', 'prof_owner_2', makeProfessional({ professionalId: 'prof_owner_2', fullName: 'Dkt. Mmiliki Mbili' }));

    const harness = createMockAuthHarness();
    seedDefaultUsers(harness);
    harness.install();
    const srv = await startTestExpressServer({
      getAdapter: () => adapter,
      nowMs: harness.getNowMs
    });

    try {
      // Unlinked farmer A -> { linked: false, professional: null }
      const meBefore = await httpJson(srv.baseUrl, 'GET', '/api/daktari/me/professional', {
        token: 'tok_farmer_a_fresh'
      });
      assert.equal(meBefore.status, 200);
      assert.equal(meBefore.body.linked, false);
      assert.equal(meBefore.body.professional, null);

      // Link farmer A to prof_owner_1
      const c1 = await httpJson(srv.baseUrl, 'POST', '/api/admin/daktari/professionals/prof_owner_1/link-code', {
        token: 'tok_admin_01',
        body: {}
      });
      assert.equal(c1.status, 201);
      const r1 = await httpJson(srv.baseUrl, 'POST', '/api/daktari/account-link/redeem', {
        token: 'tok_farmer_a_fresh',
        body: { code: c1.body.code }
      });
      assert.equal(r1.status, 200);

      // Farmer A's role remains strictly 'farmer'
      assert.equal(harness.userDocs.get('farmer_uid_a')!.role, 'farmer');

      // Farmer A reads own linked professional -> allowlisted view, zero private leaks
      const meA = await httpJson(srv.baseUrl, 'GET', '/api/daktari/me/professional', {
        token: 'tok_farmer_a_fresh'
      });
      assert.equal(meA.status, 200);
      assert.equal(meA.body.linked, true);
      assert.equal(meA.body.professional.professionalId, 'prof_owner_1');
      assert.equal(meA.body.professional.verificationStatus, 'VERIFIED');
      assert.equal(meA.body.professional.platformSubscriptionStatus, 'ACTIVE');
      assert.ok(!meA.rawText.includes('VCT-TZ-PRIVATE-998877'));
      assert.ok(!meA.rawText.includes('CONFIDENTIAL INTERNAL NOTE'));
      assert.ok(!meA.rawText.includes('admin_verifier_secret_uid'));

      // IDOR check: Farmer B sends spoofed headers & query params targeting Farmer A / prof_owner_1
      const meB = await httpJson(
        srv.baseUrl,
        'GET',
        '/api/daktari/me/professional?userId=farmer_uid_a&professionalId=prof_owner_1',
        {
          token: 'tok_farmer_b_fresh',
          headers: { 'x-user-id': 'farmer_uid_a', 'x-professional-id': 'prof_owner_1' }
        }
      );
      assert.equal(meB.status, 200);
      assert.equal(meB.body.linked, false, 'Farmer B must never read Farmer A professional');
      assert.equal(meB.body.professional, null);

      // Linked Farmer A cannot claim prof_owner_2 -> 409 USER_ALREADY_LINKED
      const c2 = await httpJson(srv.baseUrl, 'POST', '/api/admin/daktari/professionals/prof_owner_2/link-code', {
        token: 'tok_admin_01',
        body: {}
      });
      assert.equal(c2.status, 201);
      const rSecondClaim = await httpJson(srv.baseUrl, 'POST', '/api/daktari/account-link/redeem', {
        token: 'tok_farmer_a_fresh',
        body: { code: c2.body.code }
      });
      assert.equal(rSecondClaim.status, 409);
      assert.equal(rSecondClaim.body.errorCode, 'USER_ALREADY_LINKED');

      // Firestore outage on GET /api/daktari/me/professional must fail closed with 503 (never stale cache)
      db.failAllReads = true;
      const meOutage = await httpJson(srv.baseUrl, 'GET', '/api/daktari/me/professional', {
        token: 'tok_farmer_a_fresh'
      });
      assert.equal(meOutage.status, 503);
      assert.equal(meOutage.body.errorCode, 'PERSISTENCE_UNAVAILABLE');
      db.failAllReads = false;

      // Bidirectional mismatch check: corrupt professional.userId -> GET /me/professional fails closed 409
      const corruptedProf = db.getRawDoc('professionals', 'prof_owner_1')!;
      corruptedProf.userId = 'someone_else';
      db.seedDoc('professionals', 'prof_owner_1', corruptedProf);
      const meMismatch = await httpJson(srv.baseUrl, 'GET', '/api/daktari/me/professional', {
        token: 'tok_farmer_a_fresh'
      });
      assert.equal(meMismatch.status, 409);
      assert.equal(meMismatch.body.errorCode, 'LINK_OWNERSHIP_MISMATCH');
    } finally {
      await srv.close();
      harness.teardown();
    }
  });

  await runCase('MOCK_INTEGRATION', 'B4. Self-unlink (confirm + 300s auth_time) & Admin unlink (structured reasonCode) + mandatory new code to re-link', async () => {
    const db = new OptimisticConcurrencyMockFirestore();
    const adapter = new DaktariFirestoreAdminPersistenceAdapter({
      firestore: db,
      projectId: 'ufugaji-test',
      mode: 'INJECTED_CLIENT'
    });
    db.seedDoc('professionals', 'prof_unlink_1', makeProfessional({ professionalId: 'prof_unlink_1' }));

    const harness = createMockAuthHarness();
    seedDefaultUsers(harness);
    harness.install();
    const srv = await startTestExpressServer({
      getAdapter: () => adapter,
      nowMs: harness.getNowMs
    });

    try {
      // Link Farmer A to prof_unlink_1
      const c1 = await httpJson(srv.baseUrl, 'POST', '/api/admin/daktari/professionals/prof_unlink_1/link-code', {
        token: 'tok_admin_01',
        body: {}
      });
      const r1 = await httpJson(srv.baseUrl, 'POST', '/api/daktari/account-link/redeem', {
        token: 'tok_farmer_a_fresh',
        body: { code: c1.body.code }
      });
      assert.equal(r1.status, 200);

      // 1. Self-unlink without confirm: true -> 400 CONFIRMATION_REQUIRED
      const suNoConfirm = await httpJson(srv.baseUrl, 'POST', '/api/daktari/me/professional/unlink', {
        token: 'tok_farmer_a_fresh',
        body: { confirm: false }
      });
      assert.equal(suNoConfirm.status, 400);
      assert.equal(suNoConfirm.body.errorCode, 'CONFIRMATION_REQUIRED');

      // 2. Self-unlink with stale auth_time (> 300s) -> 403 RECENT_AUTHENTICATION_REQUIRED
      const suStale = await httpJson(srv.baseUrl, 'POST', '/api/daktari/me/professional/unlink', {
        token: 'tok_farmer_a_stale',
        body: { confirm: true }
      });
      assert.equal(suStale.status, 403);
      assert.equal(suStale.body.errorCode, 'RECENT_AUTHENTICATION_REQUIRED');

      // 3. Self-unlink with missing auth_time -> 403 RECENT_AUTHENTICATION_REQUIRED
      const suNoAuthTime = await httpJson(srv.baseUrl, 'POST', '/api/daktari/me/professional/unlink', {
        token: 'tok_farmer_a_no_authtime',
        body: { confirm: true }
      });
      assert.equal(suNoAuthTime.status, 403);
      assert.equal(suNoAuthTime.body.errorCode, 'RECENT_AUTHENTICATION_REQUIRED');

      // Advance clock 16 min so SELF_UNLINK_UID window resets before valid self-unlink
      harness.setNowMs(harness.getNowMs() + 16 * 60 * 1000);
      seedDefaultUsers(harness);

      // 4. Valid self-unlink with fresh auth_time (<= 300s) -> 200
      const suOk = await httpJson(srv.baseUrl, 'POST', '/api/daktari/me/professional/unlink', {
        token: 'tok_farmer_a_fresh',
        body: { confirm: true, reason: 'Badiliko la simu ya kazi' }
      });
      assert.equal(suOk.status, 200);
      assert.equal(suOk.body.linked, false);
      assert.equal(suOk.body.accountLinkStatus, 'UNLINKED');

      // Professional record, verification, subscription preserved
      const profAfterSelfUnlink = db.getRawDoc('professionals', 'prof_unlink_1')!;
      assert.equal(profAfterSelfUnlink.userId, null);
      assert.equal(profAfterSelfUnlink.accountLinkStatus, 'UNLINKED');
      assert.equal(profAfterSelfUnlink.verificationStatus, 'VERIFIED');
      assert.equal(profAfterSelfUnlink.platformSubscriptionStatus, 'ACTIVE');
      assert.equal(profAfterSelfUnlink.authorityRegistrationNumber, 'VCT-TZ-PRIVATE-998877');

      const selfAudit = db.getRawDoc(
        DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONAL_REGISTRY_AUDITS,
        suOk.body.auditEventId
      )!;
      assert.equal(selfAudit.eventType, 'ACCOUNT_UNLINKED_BY_USER');
      assert.equal(selfAudit.actorType, 'USER');
      assert.equal(selfAudit.actorUid, 'farmer_uid_a');

      // Unlinked user cannot unlink again -> 409 PROFESSIONAL_NOT_LINKED
      const suAgain = await httpJson(srv.baseUrl, 'POST', '/api/daktari/me/professional/unlink', {
        token: 'tok_farmer_a_fresh',
        body: { confirm: true }
      });
      assert.equal(suAgain.status, 409);
      assert.equal(suAgain.body.errorCode, 'PROFESSIONAL_NOT_LINKED');

      // Old consumed code cannot re-link after unlink -> generic 400
      const reOld = await httpJson(srv.baseUrl, 'POST', '/api/daktari/account-link/redeem', {
        token: 'tok_farmer_b_fresh',
        body: { code: c1.body.code }
      });
      assert.equal(reOld.status, 400);
      assert.equal(reOld.body.errorCode, 'INVALID_OR_EXPIRED_LINK_CODE');

      // Re-link requires a brand-new code -> issue c2 and link Farmer B
      const c2 = await httpJson(srv.baseUrl, 'POST', '/api/admin/daktari/professionals/prof_unlink_1/link-code', {
        token: 'tok_admin_01',
        body: {}
      });
      const r2 = await httpJson(srv.baseUrl, 'POST', '/api/daktari/account-link/redeem', {
        token: 'tok_farmer_b_fresh',
        body: { code: c2.body.code }
      });
      assert.equal(r2.status, 200);

      // 5. Admin unlink validation: missing/invalid reasonCode, OTHER_APPROVED_REASON without explanation, ownership-transfer fields
      const auBadReason = await httpJson(
        srv.baseUrl,
        'POST',
        '/api/admin/daktari/professionals/prof_unlink_1/unlink-account',
        { token: 'tok_admin_01', body: { reasonCode: 'RANDOM_REASON' } }
      );
      assert.equal(auBadReason.status, 400);
      assert.equal(auBadReason.body.errorCode, 'INVALID_UNLINK_REASON');

      const auOtherShort = await httpJson(
        srv.baseUrl,
        'POST',
        '/api/admin/daktari/professionals/prof_unlink_1/unlink-account',
        { token: 'tok_admin_01', body: { reasonCode: 'OTHER_APPROVED_REASON', explanation: 'too short' } }
      );
      assert.equal(auOtherShort.status, 400);
      assert.equal(auOtherShort.body.errorCode, 'EXPLANATION_REQUIRED');

      const auTransferAttempt = await httpJson(
        srv.baseUrl,
        'POST',
        '/api/admin/daktari/professionals/prof_unlink_1/unlink-account',
        { token: 'tok_admin_01', body: { reasonCode: 'WRONG_ACCOUNT_LINKED', targetUserId: 'farmer_uid_a' } }
      );
      assert.equal(auTransferAttempt.status, 400);
      assert.equal(auTransferAttempt.body.errorCode, 'INVALID_PAYLOAD');

      // 6. Valid Admin unlink -> 200, preserves record/governance, writes ACCOUNT_UNLINKED_BY_ADMIN
      const auOk = await httpJson(
        srv.baseUrl,
        'POST',
        '/api/admin/daktari/professionals/prof_unlink_1/unlink-account',
        {
          token: 'tok_admin_01',
          body: {
            reasonCode: 'OTHER_APPROVED_REASON',
            explanation: 'Verified clinic administrator request ticket #4412'
          }
        }
      );
      assert.equal(auOk.status, 200);
      assert.equal(auOk.body.accountLinkStatus, 'UNLINKED');
      assert.equal(auOk.body.reasonCode, 'OTHER_APPROVED_REASON');

      const adminAudit = db.getRawDoc(
        DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONAL_REGISTRY_AUDITS,
        auOk.body.auditEventId
      )!;
      assert.equal(adminAudit.eventType, 'ACCOUNT_UNLINKED_BY_ADMIN');
      assert.equal(adminAudit.actorType, 'ADMIN');
      assert.equal(adminAudit.actorAdminUid, 'admin_daktari_01');
      assert.ok(adminAudit.reason.includes('OTHER_APPROVED_REASON'));

      const profAfterAdminUnlink = db.getRawDoc('professionals', 'prof_unlink_1')!;
      assert.equal(profAfterAdminUnlink.userId, null);
      assert.equal(profAfterAdminUnlink.verificationStatus, 'VERIFIED');
      assert.equal(profAfterAdminUnlink.platformSubscriptionStatus, 'ACTIVE');
      const linkDocAfterAdminUnlink = db.getRawDoc(DAKTARI_ACCOUNT_LINKS_COLLECTION, 'farmer_uid_b')!;
      assert.equal(linkDocAfterAdminUnlink.status, 'UNLINKED');
    } finally {
      await srv.close();
      harness.teardown();
    }
  });

  await runCase('MOCK_INTEGRATION', 'B5. Distributed rate limiting (per-UID, per-IP, admin, self-unlink), 2-server multi-instance concurrency, fail-closed 503 & zero raw IP/secret persistence', async () => {
    const db = new OptimisticConcurrencyMockFirestore();
    db.transactionReadDelayMs = 4; // Force real Promise.all interleaving across instances
    const adapter = new DaktariFirestoreAdminPersistenceAdapter({
      firestore: db,
      projectId: 'ufugaji-test',
      mode: 'INJECTED_CLIENT'
    });
    db.seedDoc('professionals', 'prof_rl_1', makeProfessional({ professionalId: 'prof_rl_1' }));
    db.seedDoc('professionals', 'prof_rl_race', makeProfessional({ professionalId: 'prof_rl_race' }));

    const harness = createMockAuthHarness();
    seedDefaultUsers(harness);
    harness.install();

    // Start TWO independent Express server instances sharing the same Firestore backing store
    const srvA = await startTestExpressServer({
      getAdapter: () => adapter,
      nowMs: harness.getNowMs,
      trustProxy: false
    });
    const srvB = await startTestExpressServer({
      getAdapter: () => adapter,
      nowMs: harness.getNowMs,
      trustProxy: false
    });

    try {
      // 1. Multi-instance concurrent per-UID redemption rate limit (5 / 15 min across Server A + Server B)
      const uidRaceResponses = await Promise.all(
        Array.from({ length: 8 }, (_, idx) =>
          httpJson(idx % 2 === 0 ? srvA.baseUrl : srvB.baseUrl, 'POST', '/api/daktari/account-link/redeem', {
            token: 'tok_farmer_a_fresh',
            body: { code: `MALFORMED-${idx}` },
            headers: { 'x-forwarded-for': `203.0.113.${10 + idx}` } // Spoofed XFF must be ignored!
          })
        )
      );
      const uidAllowedCount = uidRaceResponses.filter((r) => r.status === 400).length;
      const uidLimitedCount = uidRaceResponses.filter((r) => r.status === 429).length;
      assert.equal(uidAllowedCount, 5, 'Exactly 5 attempts per UID must pass rate limit across 2 server instances');
      assert.equal(uidLimitedCount, 3, 'Remaining 3 attempts must be rate-limited 429');
      const sample429 = uidRaceResponses.find((r) => r.status === 429)!;
      assert.equal(sample429.body.errorCode, 'RATE_LIMIT_EXCEEDED');
      assert.ok(Number(sample429.headers.get('retry-after')) >= 1);
      assert.ok(sample429.body.retryAfterSeconds >= 1);

      // 2. Per-IP redemption rate limit (15 / 15 min) across multiple UIDs from same loopback IP
      //    Note: REDEEM_IP runs BEFORE REDEEM_UID, so Farmer A's 8 requests consumed 8 IP units
      //    (since spoofed XFF was ignored!), leaving exactly 7 IP units out of 15.
      const ipResults: number[] = [];
      for (const tok of ['tok_farmer_b_fresh', 'tok_farmer_c', 'tok_farmer_d']) {
        for (let i = 0; i < 4; i++) {
          const r = await httpJson(srvA.baseUrl, 'POST', '/api/daktari/account-link/redeem', {
            token: tok,
            body: { code: 'BAD-CODE' },
            headers: { 'x-forwarded-for': `198.51.100.${Math.floor(Math.random() * 200) + 1}` }
          });
          ipResults.push(r.status);
        }
      }
      // First 7 pass IP limit (8 + 7 = 15 total returning 400); remaining 5 hit 429 REDEEM_IP
      assert.equal(ipResults.filter((s) => s === 400).length, 7, 'Exactly 7 more attempts fit inside 15/15m IP cap (8 + 7 = 15)');
      assert.equal(ipResults.filter((s) => s === 429).length, 5, '16th..20th requests from same IP must hit 429 even with spoofed XFF');

      // 3. Admin issuance rate limit (10 / 15 min) across Server A & Server B
      const issueStatuses: number[] = [];
      for (let i = 0; i < 12; i++) {
        const r = await httpJson(
          i % 2 === 0 ? srvA.baseUrl : srvB.baseUrl,
          'POST',
          '/api/admin/daktari/professionals/prof_rl_1/link-code',
          { token: 'tok_admin_01', body: {} }
        );
        issueStatuses.push(r.status);
      }
      assert.equal(issueStatuses.filter((s) => s === 201).length, 10);
      assert.equal(issueStatuses.filter((s) => s === 429).length, 2);

      // 4. Self-unlink rate limit (3 / 15 min)
      const selfUnlinkStatuses: number[] = [];
      for (let i = 0; i < 4; i++) {
        const r = await httpJson(srvB.baseUrl, 'POST', '/api/daktari/me/professional/unlink', {
          token: 'tok_farmer_e',
          body: { confirm: true }
        });
        selfUnlinkStatuses.push(r.status);
      }
      assert.equal(selfUnlinkStatuses.filter((s) => s === 409).length, 3);
      assert.equal(selfUnlinkStatuses.filter((s) => s === 429).length, 1);

      // 5. Advance window by 16 minutes -> test 2-server concurrent race to redeem ONE valid code
      harness.setNowMs(harness.getNowMs() + 16 * 60 * 1000);
      seedDefaultUsers(harness);

      const raceCodeRes = await httpJson(srvA.baseUrl, 'POST', '/api/admin/daktari/professionals/prof_rl_race/link-code', {
        token: 'tok_admin_01',
        body: {}
      });
      assert.equal(raceCodeRes.status, 201);

      const [winOrLoseA, winOrLoseB] = await Promise.all([
        httpJson(srvA.baseUrl, 'POST', '/api/daktari/account-link/redeem', {
          token: 'tok_farmer_a_fresh',
          body: { code: raceCodeRes.body.code }
        }),
        httpJson(srvB.baseUrl, 'POST', '/api/daktari/account-link/redeem', {
          token: 'tok_farmer_b_fresh',
          body: { code: raceCodeRes.body.code }
        })
      ]);
      const raceStatuses = [winOrLoseA.status, winOrLoseB.status].sort((a, b) => a - b);
      assert.deepEqual(raceStatuses, [200, 400], 'Exactly 1 user must win the cross-instance redemption race and 1 must get generic 400');

      const profAfterRace = db.getRawDoc('professionals', 'prof_rl_race')!;
      assert.ok(profAfterRace.userId === 'farmer_uid_a' || profAfterRace.userId === 'farmer_uid_b');
      const winnerUid = profAfterRace.userId as string;
      const loserUid = winnerUid === 'farmer_uid_a' ? 'farmer_uid_b' : 'farmer_uid_a';
      assert.equal(db.getRawDoc(DAKTARI_ACCOUNT_LINKS_COLLECTION, winnerUid)!.professionalId, 'prof_rl_race');
      assert.equal(db.getRawDoc(DAKTARI_ACCOUNT_LINKS_COLLECTION, loserUid), null);

      // 6. Rate-limit Firestore outage -> strict fail-closed 503 RATE_LIMIT_UNAVAILABLE
      db.failAllTransactions = true;
      const outageRedeem = await httpJson(srvA.baseUrl, 'POST', '/api/daktari/account-link/redeem', {
        token: 'tok_farmer_c',
        body: { code: 'DAK-anything' }
      });
      assert.equal(outageRedeem.status, 503);
      assert.equal(outageRedeem.body.errorCode, 'RATE_LIMIT_UNAVAILABLE');
      db.failAllTransactions = false;

      // 7. Verify zero raw IPs, raw codes, or Bearer tokens stored in /professionalAccountLinkRateLimits or logs
      const rlDocs = db.listCollection(DAKTARI_ACCOUNT_LINK_RATE_LIMITS_COLLECTION);
      assert.ok(rlDocs.length > 0, 'Rate-limit docs must exist in Firestore');
      const rlSerialized = JSON.stringify(rlDocs);
      const logsSerialized = JSON.stringify(getDaktariSecurityLogs());
      for (const sensitive of [
        '127.0.0.1',
        '203.0.113.',
        '198.51.100.',
        'tok_farmer_a_fresh',
        'tok_admin_01',
        raceCodeRes.body.code
      ]) {
        assert.ok(!rlSerialized.includes(sensitive), `Sensitive value leaked in rate-limit docs: ${sensitive}`);
        assert.ok(!logsSerialized.includes(sensitive), `Sensitive value leaked in security logs: ${sensitive}`);
      }
    } finally {
      await srvA.close();
      await srvB.close();
      harness.teardown();
    }
  });

  await runCase('MOCK_INTEGRATION', 'B6. Hardened standalone recordLinkCodeFailedAttemptAtomically() rejects missing/stale/inactive/expired/exhausted tokens with zero writes', async () => {
    const db = new OptimisticConcurrencyMockFirestore();
    const adapter = new DaktariFirestoreAdminPersistenceAdapter({
      firestore: db,
      projectId: 'ufugaji-test',
      mode: 'INJECTED_CLIENT'
    });
    const nowMs = 1_780_000_000_000;

    // Seed professional & issue token #1 then supersede it with token #2
    db.seedDoc('professionals', 'prof_hard_01', makeProfessional({ professionalId: 'prof_hard_01' }));
    const b1 = generateAccountLinkingCode({ ttlHours: 24, nowMs, pepperOptions: { env: TEST_PEPPER_ENV } });
    const i1 = await adapter.issueLinkCodeAtomically({
      professionalId: 'prof_hard_01',
      actorAdminUid: 'admin_1',
      tokenId: b1.tokenId,
      codeHash: b1.codeHash,
      issuedAt: b1.issuedAt,
      expiresAt: b1.expiresAt,
      expiresAtMs: b1.expiresAtMs,
      maxAttempts: 5,
      auditEventId: 'aud_h_i1',
      reason: 'initial',
      nowMs
    });
    assert.equal(i1.ok, true);

    const b2 = generateAccountLinkingCode({ ttlHours: 1, nowMs, pepperOptions: { env: TEST_PEPPER_ENV } });
    const i2 = await adapter.issueLinkCodeAtomically({
      professionalId: 'prof_hard_01',
      actorAdminUid: 'admin_1',
      tokenId: b2.tokenId,
      codeHash: b2.codeHash,
      issuedAt: b2.issuedAt,
      expiresAt: b2.expiresAt,
      expiresAtMs: b2.expiresAtMs,
      maxAttempts: 5,
      auditEventId: 'aud_h_i2',
      reason: 'replacement',
      nowMs: nowMs + 1000
    });
    assert.equal(i2.ok, true);

    // 1. Superseded / REVOKED token b1 -> zero writes, recorded: false
    const snapBefore1 = db.snapshotAll();
    const rSuperseded = await adapter.recordLinkCodeFailedAttemptAtomically({
      tokenId: b1.tokenId,
      actorType: 'USER',
      actorUid: 'farmer_uid_a',
      auditEventId: 'aud_h_fail_1',
      nowMs: nowMs + 2000
    });
    assert.equal(rSuperseded.ok, true);
    if (rSuperseded.ok) assert.equal(rSuperseded.recorded, false);
    assert.deepEqual(db.snapshotAll(), snapBefore1);

    // 2. Expired token b2 (2h later) -> zero writes, recorded: false
    const snapBefore2 = db.snapshotAll();
    const rExpired = await adapter.recordLinkCodeFailedAttemptAtomically({
      tokenId: b2.tokenId,
      actorType: 'USER',
      actorUid: 'farmer_uid_a',
      auditEventId: 'aud_h_fail_2',
      nowMs: nowMs + 2 * 60 * 60 * 1000
    });
    assert.equal(rExpired.ok, true);
    if (rExpired.ok) assert.equal(rExpired.recorded, false);
    assert.deepEqual(db.snapshotAll(), snapBefore2);

    // 3. Stale activeLinkTokenId mismatch on professional -> zero writes, recorded: false
    const profCopy = db.getRawDoc('professionals', 'prof_hard_01')!;
    profCopy.activeLinkTokenId = 'DIFFERENT_ACTIVE_TOKEN_ID';
    db.seedDoc('professionals', 'prof_hard_01', profCopy);
    const snapBefore3 = db.snapshotAll();
    const rStaleLink = await adapter.recordLinkCodeFailedAttemptAtomically({
      tokenId: b2.tokenId,
      actorType: 'USER',
      actorUid: 'farmer_uid_a',
      auditEventId: 'aud_h_fail_3',
      nowMs: nowMs + 5000
    });
    assert.equal(rStaleLink.ok, true);
    if (rStaleLink.ok) assert.equal(rStaleLink.recorded, false);
    assert.deepEqual(db.snapshotAll(), snapBefore3);

    // Restore activeLinkTokenId and verify valid active token increments 1..5 and locks at 5
    profCopy.activeLinkTokenId = b2.tokenId;
    db.seedDoc('professionals', 'prof_hard_01', profCopy);

    for (let attempt = 1; attempt <= 5; attempt++) {
      const rInc = await adapter.recordLinkCodeFailedAttemptAtomically({
        tokenId: b2.tokenId,
        actorType: 'USER',
        actorUid: 'farmer_uid_a',
        auditEventId: `aud_h_inc_${attempt}`,
        nowMs: nowMs + 5000 + attempt * 100
      });
      assert.equal(rInc.ok, true);
      if (rInc.ok) {
        assert.equal(rInc.recorded, true);
        assert.equal(rInc.failedAttempts, attempt);
        assert.equal(rInc.locked, attempt === 5);
      }
    }

    // 6th call against now-LOCKED token -> zero writes, recorded: false
    const snapLocked = db.snapshotAll();
    const rAfterLock = await adapter.recordLinkCodeFailedAttemptAtomically({
      tokenId: b2.tokenId,
      actorType: 'USER',
      actorUid: 'farmer_uid_a',
      auditEventId: 'aud_h_inc_6',
      nowMs: nowMs + 9000
    });
    assert.equal(rAfterLock.ok, true);
    if (rAfterLock.ok) assert.equal(rAfterLock.recorded, false);
    assert.deepEqual(db.snapshotAll(), snapLocked);
  });

  // ==========================================================================
  // SUMMARY
  // ==========================================================================
  const unitResults = results.filter((r) => r.category === 'UNIT');
  const mockResults = results.filter((r) => r.category === 'MOCK_INTEGRATION');
  const failed = results.filter((r) => !r.passed);

  console.log('\n========================================================================');
  console.log('PHASE 1D STEP 3 TEST SUMMARY');
  console.log('========================================================================');
  console.log(`Category A (Pure Unit):               ${unitResults.filter((r) => r.passed).length}/${unitResults.length} PASSED`);
  console.log(`Category B (HTTP + Mock Integration): ${mockResults.filter((r) => r.passed).length}/${mockResults.length} PASSED`);
  console.log('Category C (Firebase Emulator):       NOT EXECUTED (Emulator / Java unavailable in container)');
  console.log('Category D (Live Firebase):           NOT EXECUTED (Live credentials / prod deploy excluded)');
  console.log(`Total Executed:                       ${results.length - failed.length}/${results.length} PASSED`);
  console.log('========================================================================\n');

  if (failed.length > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Fatal error in Phase 1D Step 3 test suite:', err);
  process.exit(1);
});
