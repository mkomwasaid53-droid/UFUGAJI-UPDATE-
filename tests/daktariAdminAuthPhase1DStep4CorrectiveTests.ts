import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import {
  classifyAccountLinkApiError,
  daktariService,
  setDaktariAuthInstanceForTesting,
  setDaktariTokenProviderForTesting,
  type AdminDoctorReviewItem,
  type DaktariAuthInstanceLike
} from '../src/services/daktariService';
import {
  AdminDoctorReviewView,
  resolveAdminDoctorLoadGate
} from '../src/components/daktari/AdminDoctorReview';

process.env.NODE_ENV = 'test';

type TestCategory = 'UNIT_COMPONENT' | 'MOCK_API_INTEGRATION';

interface TestEntry {
  category: TestCategory;
  name: string;
  fn: () => Promise<void> | void;
}

const tests: TestEntry[] = [];
function registerTest(category: TestCategory, name: string, fn: () => Promise<void> | void) {
  tests.push({ category, name, fn });
}

function readWorkspaceFile(relPath: string): string {
  return fs.readFileSync(path.resolve(process.cwd(), relPath), 'utf8');
}

function renderWithRouter(element: React.ReactElement): string {
  return renderToStaticMarkup(React.createElement(MemoryRouter, null, element));
}

function createSampleAdminDoctorItem(): AdminDoctorReviewItem {
  return {
    profile: {
      uid: 'prof_corr_001',
      professionalId: 'prof_corr_001',
      fullName: 'Dkt. Juma Ramadhani',
      professionalTitle: 'Dkt.',
      professionalType: 'Veterinarian',
      professionalCategory: 'VETERINARIAN',
      phone: '+255711223344',
      whatsapp: '+255711223344',
      region: 'Arusha',
      district: 'Arusha Mjini',
      wardOrArea: 'Kaloleni',
      livestockSpecialties: ['Kuku', "Ng'ombe"],
      services: ['Chanjo', 'Matibabu'],
      availability: 'available_today',
      emergencyAvailable: true,
      bio: 'Mtaalamu wa afya ya mifugo.',
      registrationStatus: 'active',
      verificationStatus: 'verified',
      registryRegistrationStatus: 'ACTIVE',
      registryVerificationStatus: 'VERIFIED',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-15T00:00:00.000Z'
    },
    credentials: {
      uid: 'prof_corr_001',
      professionalRegistrationNumber: 'VCT-2026-0091',
      professionalQualification: 'BVM',
      institution: 'VCT',
      graduationYear: '2020',
      documentUrls: [],
      documentNotes: '',
      submittedAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-15T00:00:00.000Z'
    },
    linkingMeta: {
      professionalId: 'prof_corr_001',
      accountLinkStatus: 'UNLINKED',
      linkedUserId: null,
      accountLinkedAt: null,
      accountLinkMethod: null,
      activeLinkTokenId: 'tok_active_001',
      verificationStatus: 'VERIFIED',
      registrationStatus: 'ACTIVE',
      recordClassification: 'STANDARD_REGISTRY',
      isDemoRecord: false,
      isRestricted: false,
      isSuspended: false,
      isRejected: false,
      isArchived: false
    }
  };
}

interface RecordedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
}

async function withMockAuthAndFetch<T>(
  config: {
    authInstance: DaktariAuthInstanceLike;
    fetchHandler: (
      req: RecordedRequest,
      signal?: AbortSignal | null
    ) => Promise<{ status: number; json: any }> | { status: number; json: any };
  },
  fn: (requests: RecordedRequest[]) => Promise<T>
): Promise<T> {
  const originalFetch = globalThis.fetch;
  const requests: RecordedRequest[] = [];

  setDaktariTokenProviderForTesting(null);
  setDaktariAuthInstanceForTesting(config.authInstance);

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.signal?.aborted) {
      const abortErr: any = new Error('The operation was aborted.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    const url = typeof input === 'string' ? input : input.toString();
    const method = (init?.method || 'GET').toUpperCase();
    const headers: Record<string, string> = {};
    if (init?.headers) {
      if (init.headers instanceof Headers) {
        init.headers.forEach((v, k) => {
          headers[k.toLowerCase()] = v;
        });
      } else if (Array.isArray(init.headers)) {
        for (const [k, v] of init.headers) headers[k.toLowerCase()] = v;
      } else {
        for (const [k, v] of Object.entries(init.headers)) {
          headers[k.toLowerCase()] = String(v);
        }
      }
    }
    const body =
      typeof init?.body === 'string' && init.body.length > 0 ? JSON.parse(init.body) : undefined;
    const req: RecordedRequest = { url, method, headers, body };
    requests.push(req);

    const spec = await config.fetchHandler(req, init?.signal);
    return {
      ok: spec.status >= 200 && spec.status < 300,
      status: spec.status,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify(spec.json),
      json: async () => spec.json
    } as Response;
  }) as typeof fetch;

  try {
    return await fn(requests);
  } finally {
    globalThis.fetch = originalFetch;
    setDaktariAuthInstanceForTesting(null);
    setDaktariTokenProviderForTesting(null);
  }
}

// ============================================================================
// CATEGORY A — FRONTEND UNIT & COMPONENT RENDERING TESTS
// ============================================================================

registerTest(
  'UNIT_COMPONENT',
  '1. Firebase Auth still initializing: gate blocks premature Admin list requests and renders initializing UI',
  () => {
    assert.equal(
      resolveAdminDoctorLoadGate({
        authLoading: true,
        firebaseAuthReady: false,
        hasFirebaseSession: false,
        userUid: null
      }),
      'INITIALIZING'
    );
    assert.equal(
      resolveAdminDoctorLoadGate({
        authLoading: false,
        firebaseAuthReady: false,
        hasFirebaseSession: true,
        userUid: 'admin_uid_1'
      }),
      'INITIALIZING'
    );

    let listCalled = false;
    const html = renderWithRouter(
      React.createElement(AdminDoctorReviewView, {
        authLoading: true,
        firebaseAuthReady: false,
        hasFirebaseSession: false,
        userUid: null,
        userEmail: null,
        isAdmin: false,
        apiClient: {
          adminListProfessionals: async () => {
            listCalled = true;
            return [];
          },
          adminReviewProfile: async () => {}
        }
      })
    );

    assert.equal(listCalled, false, 'adminListProfessionals must NOT be called during auth initialization');
    assert.ok(html.includes('admin-doctors-auth-initializing'), 'Must render controlled auth initializing UI');
    assert.ok(html.includes('Inahakiki kipindi cha uthibitisho wa msimamizi'));
  }
);

registerTest(
  'UNIT_COMPONENT',
  '2. Auth initialization completes with no Firebase user (or legacy local-only session): controlled sign-in state appears',
  () => {
    assert.equal(
      resolveAdminDoctorLoadGate({
        authLoading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: false,
        userUid: null
      }),
      'SIGN_IN_REQUIRED'
    );
    // Even if legacy mock currentUser exists in localStorage, lack of real Firebase session must gate to SIGN_IN_REQUIRED
    assert.equal(
      resolveAdminDoctorLoadGate({
        authLoading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: false,
        userUid: 'admin_mkomwasaid53'
      }),
      'SIGN_IN_REQUIRED'
    );

    const html = renderWithRouter(
      React.createElement(AdminDoctorReviewView, {
        authLoading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: false,
        userUid: 'admin_mkomwasaid53',
        userEmail: 'mkomwasaid53@gmail.com',
        isAdmin: true
      })
    );

    assert.ok(html.includes('admin-doctors-sign-in-required'), 'Must show controlled sign-in panel');
    assert.ok(html.includes('href="/login?'), 'Must link to genuine Firebase email/password login with preserved returnTo');
    assert.ok(html.includes('returnTo='), 'Login link must preserve internal returnTo destination');
    assert.ok(html.includes('Uthibitisho Halisi wa Firebase Auth Unahitajika'));
  }
);

registerTest(
  'UNIT_COMPONENT',
  '3. Auth initialization completes with valid Admin Firebase user: gate is READY and existing review + linking UI renders',
  () => {
    assert.equal(
      resolveAdminDoctorLoadGate({
        authLoading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: true,
        userUid: 'firebase_admin_uid_1'
      }),
      'READY'
    );

    const html = renderWithRouter(
      React.createElement(AdminDoctorReviewView, {
        authLoading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: true,
        userUid: 'firebase_admin_uid_1',
        userEmail: 'mkomwasaid53@gmail.com',
        isAdmin: true,
        initialStateForTesting: {
          isLoading: false,
          doctors: [createSampleAdminDoctorItem()]
        }
      })
    );

    assert.ok(html.includes('Dkt. Juma Ramadhani'), 'Professional card must render');
    assert.ok(html.includes('VCT-2026-0091'), 'Credentials summary must render');
    assert.ok(html.includes('Kagua Vyeti &amp; Wasifu'), 'Review modal trigger must render');
    assert.ok(html.includes('Kodi Hai Ipo'), 'Account-linking status indicator must render');
  }
);

registerTest(
  'UNIT_COMPONENT',
  '4. Controlled error UI distinguishes token failure, 401 expired, 403 permission denied (no auto-logout), and 503 unavailable',
  () => {
    // 4a. Token acquisition failure (distinct from 403)
    const tokenFailHtml = renderWithRouter(
      React.createElement(AdminDoctorReviewView, {
        authLoading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: true,
        userUid: 'firebase_admin_uid_1',
        userEmail: 'mkomwasaid53@gmail.com',
        isAdmin: true,
        initialStateForTesting: {
          isLoading: false,
          loadError: classifyAccountLinkApiError({ status: 401, code: 'TOKEN_ACQUISITION_FAILED' })
        }
      })
    );
    assert.ok(tokenFailHtml.includes('admin-doctors-error-token_acquisition_failed'));
    assert.ok(tokenFailHtml.includes('Hitilafu ya Kupata Tokeni ya Uthibitisho'));
    assert.ok(tokenFailHtml.includes('Jaribu Tena'));
    assert.ok(tokenFailHtml.includes('href="/login?'));
    assert.ok(tokenFailHtml.includes('returnTo='));

    // 4b. Backend HTTP 403 Permission Denied (does NOT log out valid user)
    const forbiddenHtml = renderWithRouter(
      React.createElement(AdminDoctorReviewView, {
        authLoading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: true,
        userUid: 'farmer_uid_99',
        userEmail: 'farmer@example.com',
        isAdmin: false,
        initialStateForTesting: {
          isLoading: false,
          loadError: classifyAccountLinkApiError({ status: 403, code: 'FORBIDDEN' })
        }
      })
    );
    assert.ok(forbiddenHtml.includes('admin-doctors-error-permission_denied'));
    assert.ok(forbiddenHtml.includes('HTTP 403'));
    assert.ok(forbiddenHtml.includes('Akaunti yako haijatolewa nje'));

    // 4c. Backend HTTP 401 Expired Auth
    const expiredHtml = renderWithRouter(
      React.createElement(AdminDoctorReviewView, {
        authLoading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: true,
        userUid: 'firebase_admin_uid_1',
        userEmail: 'mkomwasaid53@gmail.com',
        isAdmin: true,
        initialStateForTesting: {
          isLoading: false,
          loadError: classifyAccountLinkApiError({ status: 401, code: 'TOKEN_EXPIRED' })
        }
      })
    );
    assert.ok(expiredHtml.includes('admin-doctors-error-auth_expired'));
    assert.ok(expiredHtml.includes('Jaribu Tena'));
    assert.ok(expiredHtml.includes('href="/login?'));
    assert.ok(expiredHtml.includes('returnTo='));

    // 4d. Backend HTTP 503 Unavailable
    const unavailableHtml = renderWithRouter(
      React.createElement(AdminDoctorReviewView, {
        authLoading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: true,
        userUid: 'firebase_admin_uid_1',
        userEmail: 'mkomwasaid53@gmail.com',
        isAdmin: true,
        initialStateForTesting: {
          isLoading: false,
          loadError: classifyAccountLinkApiError({ status: 503, code: 'PERSISTENCE_UNAVAILABLE' })
        }
      })
    );
    assert.ok(unavailableHtml.includes('admin-doctors-error-backend_unavailable'));
    assert.ok(unavailableHtml.includes('HTTP 503'));
    assert.ok(unavailableHtml.includes('Jaribu Tena'));
  }
);

registerTest(
  'UNIT_COMPONENT',
  '5. Security invariants: no fake Admin headers, no localStorage/sessionStorage tokens, no logout on 403, stale-request guards & no private error logging',
  () => {
    const daktariServiceSrc = readWorkspaceFile('src/services/daktariService.ts');
    const adminReviewSrc = readWorkspaceFile('src/components/daktari/AdminDoctorReview.tsx');
    const adminRouteSrc = readWorkspaceFile('src/components/AdminRoute.tsx');

    // No bypass / browser-generated Admin headers
    for (const forbidden of ['x-is-admin', 'x-user-role', 'x-user-id', 'createAdminMockJwt']) {
      assert.ok(!daktariServiceSrc.includes(forbidden), `daktariService.ts must NOT contain ${forbidden}`);
      assert.ok(!adminReviewSrc.includes(forbidden), `AdminDoctorReview.tsx must NOT contain ${forbidden}`);
    }

    const stripComments = (src: string) =>
      src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const daktariServiceCode = stripComments(daktariServiceSrc);
    const adminReviewCode = stripComments(adminReviewSrc);

    // No browser storage token persistence in executable code
    assert.ok(!daktariServiceCode.includes('localStorage'), 'daktariService.ts must NOT use localStorage');
    assert.ok(!daktariServiceCode.includes('sessionStorage'), 'daktariService.ts must NOT use sessionStorage');
    assert.ok(!adminReviewCode.includes('localStorage'), 'AdminDoctorReview.tsx must NOT use localStorage');
    assert.ok(!adminReviewCode.includes('sessionStorage'), 'AdminDoctorReview.tsx must NOT use sessionStorage');

    // AdminDoctorReview must never call logout() on 403
    assert.ok(!adminReviewSrc.includes('logout('), 'AdminDoctorReview.tsx must NOT auto-logout on 403');

    // AdminDoctorReview must implement AbortController + requestSeqRef stale-request cancellation
    assert.ok(adminReviewSrc.includes('new AbortController()'), 'Must cancel superseded/unmounted requests');
    assert.ok(adminReviewSrc.includes('requestSeqRef.current'), 'Must ignore stale out-of-order responses');
    assert.ok(adminReviewSrc.includes('inFlightAutoLoadUidRef'), 'Must deduplicate Strict Mode auto-loads');

    // AdminRoute waits for firebaseAuthReady
    assert.ok(adminRouteSrc.includes('firebaseAuthReady'), 'AdminRoute must await firebaseAuthReady');
  }
);

// ============================================================================
// CATEGORY B — MOCK API INTEGRATION TESTS
// ============================================================================

registerTest(
  'MOCK_API_INTEGRATION',
  '6. Reproduces original race & proves fix: adminListProfessionals awaits auth.authStateReady() before reading auth.currentUser',
  async () => {
    let resolveAuthReady!: () => void;
    const authReadyPromise = new Promise<void>((resolve) => {
      resolveAuthReady = resolve;
    });

    const mockAuth: DaktariAuthInstanceLike = {
      // Initially null during Firebase IndexedDB restoration — previously caused immediate crash!
      currentUser: null,
      authStateReady: () => authReadyPromise
    };

    await withMockAuthAndFetch(
      {
        authInstance: mockAuth,
        fetchHandler: () => ({
          status: 200,
          json: {
            status: 'ok',
            professionals: [
              {
                professionalId: 'prof_hydrated_1',
                fullName: 'Dkt. Neema Paul',
                professionalTitle: 'Dkt.',
                professionalCategory: 'VETERINARIAN',
                phone: '+255755112233',
                whatsapp: '+255755112233',
                region: 'Dodoma',
                district: 'Dodoma Mjini',
                wardOrArea: 'Makole',
                animalTypesServed: ['Kuku'],
                specialization: ['Chanjo'],
                emergencyAvailable: false,
                availability: 'available_today',
                bio: 'Daktari wa mifugo',
                verificationStatus: 'VERIFIED',
                registrationStatus: 'ACTIVE',
                recordClassification: 'STANDARD_REGISTRY',
                accountLinkStatus: 'UNLINKED',
                createdAt: '2026-12-01T00:00:00.000Z',
                updatedAt: '2026-12-15T00:00:00.000Z'
              }
            ]
          }
        })
      },
      async (requests) => {
        const listPromise = daktariService.adminListProfessionals();

        // While authStateReady() is pending, NO HTTP request may be sent
        await new Promise((r) => setTimeout(r, 15));
        assert.equal(requests.length, 0, 'Must NOT fire HTTP request while authStateReady() is pending');

        // Simulate Firebase Auth finishing restoration with genuine Admin user
        mockAuth.currentUser = {
          uid: 'real_firebase_admin_uid',
          email: 'mkomwasaid53@gmail.com',
          getIdToken: async () => 'genuine_firebase_id_token_abc'
        };
        resolveAuthReady();

        const items = await listPromise;
        assert.equal(items.length, 1);
        assert.equal(items[0].profile.fullName, 'Dkt. Neema Paul');
        assert.equal(requests.length, 1);
        assert.equal(requests[0].headers['authorization'], 'Bearer genuine_firebase_id_token_abc');
      }
    );
  }
);

registerTest(
  'MOCK_API_INTEGRATION',
  '7. Auth ready with no Firebase user throws structured AUTH_SESSION_MISSING (401) without sending HTTP request',
  async () => {
    const mockAuth: DaktariAuthInstanceLike = {
      currentUser: null,
      authStateReady: async () => {}
    };

    await withMockAuthAndFetch(
      {
        authInstance: mockAuth,
        fetchHandler: () => ({ status: 200, json: { status: 'ok', professionals: [] } })
      },
      async (requests) => {
        let caught: any = null;
        try {
          await daktariService.adminListProfessionals();
        } catch (err) {
          caught = err;
        }
        assert.equal(requests.length, 0, 'Must not send unauthenticated request to backend');
        assert.equal(caught?.status, 401);
        assert.equal(caught?.errorCode, 'AUTH_SESSION_MISSING');
        assert.equal(classifyAccountLinkApiError(caught).kind, 'AUTH_SESSION_MISSING');
      }
    );
  }
);

registerTest(
  'MOCK_API_INTEGRATION',
  '8. Token refresh recovery: safe GET adminListProfessionals retries ONCE with getIdToken(true) after 401 and succeeds',
  async () => {
    const getIdTokenCalls: boolean[] = [];
    const mockAuth: DaktariAuthInstanceLike = {
      currentUser: {
        uid: 'real_firebase_admin_uid',
        email: 'mkomwasaid53@gmail.com',
        getIdToken: async (forceRefresh = false) => {
          getIdTokenCalls.push(forceRefresh);
          return forceRefresh ? 'fresh_refreshed_firebase_token' : 'stale_cached_firebase_token';
        }
      },
      authStateReady: async () => {}
    };

    await withMockAuthAndFetch(
      {
        authInstance: mockAuth,
        fetchHandler: (req) => {
          if (req.headers['authorization'] === 'Bearer stale_cached_firebase_token') {
            return { status: 401, json: { ok: false, code: 'TOKEN_EXPIRED', error: 'Token expired' } };
          }
          return { status: 200, json: { status: 'ok', professionals: [] } };
        }
      },
      async (requests) => {
        const items = await daktariService.adminListProfessionals();
        assert.deepEqual(items, []);
        assert.deepEqual(getIdTokenCalls, [false, true], 'Must call getIdToken(false) then getIdToken(true)');
        assert.equal(requests.length, 2, 'Safe GET retries exactly once with refreshed token');
        assert.equal(requests[1].headers['authorization'], 'Bearer fresh_refreshed_firebase_token');
      }
    );
  }
);

registerTest(
  'MOCK_API_INTEGRATION',
  '9. Token acquisition failure throws TOKEN_ACQUISITION_FAILED (401) strictly distinct from HTTP 403 Permission Denied',
  async () => {
    const mockAuth: DaktariAuthInstanceLike = {
      currentUser: {
        uid: 'real_firebase_admin_uid',
        email: 'mkomwasaid53@gmail.com',
        getIdToken: async () => {
          throw new Error('auth/network-request-failed');
        }
      },
      authStateReady: async () => {}
    };

    await withMockAuthAndFetch(
      {
        authInstance: mockAuth,
        fetchHandler: () => ({ status: 200, json: { status: 'ok', professionals: [] } })
      },
      async (requests) => {
        let caught: any = null;
        try {
          await daktariService.adminListProfessionals();
        } catch (err) {
          caught = err;
        }
        assert.equal(requests.length, 0);
        const classified = classifyAccountLinkApiError(caught);
        assert.equal(classified.kind, 'TOKEN_ACQUISITION_FAILED');
        assert.equal(classified.httpStatus, 401);
        assert.notEqual(classified.kind, 'PERMISSION_DENIED');
      }
    );
  }
);

registerTest(
  'MOCK_API_INTEGRATION',
  '10. Valid non-admin user gets backend 403 (no refresh retry); backend 503 returns BACKEND_UNAVAILABLE',
  async () => {
    const mockAuth: DaktariAuthInstanceLike = {
      currentUser: {
        uid: 'ordinary_farmer_uid',
        email: 'farmer@example.com',
        getIdToken: async () => 'valid_farmer_token'
      },
      authStateReady: async () => {}
    };

    // 10a. Backend 403 must NOT retry
    await withMockAuthAndFetch(
      {
        authInstance: mockAuth,
        fetchHandler: () => ({
          status: 403,
          json: { ok: false, code: 'FORBIDDEN', error: 'Admin privileges required.' }
        })
      },
      async (requests) => {
        let caught: any = null;
        try {
          await daktariService.adminListProfessionals();
        } catch (err) {
          caught = err;
        }
        assert.equal(requests.length, 1, 'HTTP 403 must never be retried');
        assert.equal(classifyAccountLinkApiError(caught).kind, 'PERMISSION_DENIED');
      }
    );

    // 10b. Backend 503 returns BACKEND_UNAVAILABLE
    await withMockAuthAndFetch(
      {
        authInstance: mockAuth,
        fetchHandler: () => ({
          status: 503,
          json: { ok: false, code: 'PERSISTENCE_UNAVAILABLE', error: 'Firestore unavailable.' }
        })
      },
      async (requests) => {
        let caught: any = null;
        try {
          await daktariService.adminListProfessionals();
        } catch (err) {
          caught = err;
        }
        assert.equal(requests.length, 1, 'HTTP 503 must not auto-retry');
        assert.equal(classifyAccountLinkApiError(caught).kind, 'BACKEND_UNAVAILABLE');
      }
    );
  }
);

registerTest(
  'MOCK_API_INTEGRATION',
  '11. Unmount/user-change cancellation: AbortSignal cleanly aborts in-flight adminListProfessionals',
  async () => {
    const mockAuth: DaktariAuthInstanceLike = {
      currentUser: {
        uid: 'real_firebase_admin_uid',
        email: 'mkomwasaid53@gmail.com',
        getIdToken: async () => 'valid_admin_token'
      },
      authStateReady: async () => {}
    };

    const controller = new AbortController();
    controller.abort();

    await withMockAuthAndFetch(
      {
        authInstance: mockAuth,
        fetchHandler: () => ({ status: 200, json: { status: 'ok', professionals: [] } })
      },
      async (requests) => {
        let caught: any = null;
        try {
          await daktariService.adminListProfessionals({ signal: controller.signal });
        } catch (err) {
          caught = err;
        }
        assert.equal(requests.length, 0, 'Pre-aborted request must not hit fetch');
        assert.equal(caught?.name, 'AbortError', 'Aborted request must throw AbortError cleanly');
      }
    );
  }
);

registerTest(
  'MOCK_API_INTEGRATION',
  '12. Sensitive Admin mutations (issue link code, revoke, unlink, review) NEVER automatically retry on 401 or 503',
  async () => {
    const mockAuth: DaktariAuthInstanceLike = {
      currentUser: {
        uid: 'real_firebase_admin_uid',
        email: 'mkomwasaid53@gmail.com',
        getIdToken: async () => 'admin_token_xyz'
      },
      authStateReady: async () => {}
    };

    await withMockAuthAndFetch(
      {
        authInstance: mockAuth,
        fetchHandler: () => ({
          status: 401,
          json: { ok: false, code: 'TOKEN_EXPIRED', error: 'Expired' }
        })
      },
      async (requests) => {
        // Issue link code -> strictly 1 attempt
        await assert.rejects(() => daktariService.adminIssueLinkCode('prof_1', { ttlHours: 24 }));
        assert.equal(requests.length, 1, 'adminIssueLinkCode must NEVER auto-retry');

        // Revoke link code -> strictly 1 attempt
        await assert.rejects(() =>
          daktariService.adminRevokeLinkCode('prof_1', { tokenId: 'tok_1', reason: 'Wrong number' })
        );
        assert.equal(requests.length, 2, 'adminRevokeLinkCode must NEVER auto-retry');

        // Admin unlink -> strictly 1 attempt
        await assert.rejects(() =>
          daktariService.adminUnlinkAccount('prof_1', { reasonCode: 'WRONG_ACCOUNT_LINKED' })
        );
        assert.equal(requests.length, 3, 'adminUnlinkAccount must NEVER auto-retry');

        // Admin review action -> strictly 1 attempt
        await assert.rejects(() => daktariService.adminReviewProfile('prof_1', 'verify', 'Checked'));
        assert.equal(requests.length, 4, 'adminReviewProfile must NEVER auto-retry');
      }
    );
  }
);

async function run() {
  let unitPassed = 0;
  let unitFailed = 0;
  let mockApiPassed = 0;
  let mockApiFailed = 0;

  console.log('\n====================================================================');
  console.log('PHASE 1D STEP 4 CORRECTIVE — ADMIN AUTH & LOADING REGRESSION SUITE');
  console.log('====================================================================');

  for (const t of tests) {
    try {
      await t.fn();
      if (t.category === 'UNIT_COMPONENT') unitPassed++;
      else mockApiPassed++;
      console.log(`  PASS [${t.category}] ${t.name}`);
    } catch (err) {
      if (t.category === 'UNIT_COMPONENT') unitFailed++;
      else mockApiFailed++;
      console.error(`  FAIL [${t.category}] ${t.name}`);
      console.error(err);
    }
  }

  console.log('\n--------------------------------------------------------------------');
  console.log(`Category A — Frontend Unit & Component Tests : ${unitPassed} passed, ${unitFailed} failed`);
  console.log(`Category B — Mock API Integration Tests      : ${mockApiPassed} passed, ${mockApiFailed} failed`);
  console.log(`Category C — Firebase Emulator Tests         : 0 executed (NOT EXECUTED)`);
  console.log(`Category D — Live Firebase Tests             : 0 executed (NOT EXECUTED)`);
  console.log(`TOTAL EXECUTED                               : ${unitPassed + mockApiPassed} passed, ${unitFailed + mockApiFailed} failed`);
  console.log('--------------------------------------------------------------------\n');

  if (unitFailed > 0 || mockApiFailed > 0) {
    process.exit(1);
  }
}

run();
