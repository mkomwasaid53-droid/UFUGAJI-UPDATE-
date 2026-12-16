import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import {
  buildFirebaseLoginTarget,
  resolveLoginReason,
  resolveSafeReturnTo,
  sanitizeInternalReturnTo,
  shouldLoginPageAutoRedirect
} from '../src/utils/authRedirectUtils';
import { LoginView } from '../src/pages/Login';
import {
  AdminDoctorReviewView,
  resolveAdminDoctorLoadGate
} from '../src/components/daktari/AdminDoctorReview';
import {
  classifyAccountLinkApiError,
  daktariService,
  setDaktariAuthInstanceForTesting,
  setDaktariTokenProviderForTesting,
  type AdminDoctorReviewItem,
  type DaktariAuthInstanceLike
} from '../src/services/daktariService';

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

function renderAtLocation(
  initialEntry: string | { pathname: string; search?: string; state?: unknown },
  element: React.ReactElement
): string {
  return renderToStaticMarkup(
    React.createElement(MemoryRouter, { initialEntries: [initialEntry] }, element)
  );
}

function createSampleAdminDoctorItem(): AdminDoctorReviewItem {
  return {
    profile: {
      uid: 'prof_c2_001',
      professionalId: 'prof_c2_001',
      fullName: 'Dkt. Amina Hassan',
      professionalTitle: 'Dkt.',
      professionalType: 'Veterinarian',
      professionalCategory: 'VETERINARIAN',
      phone: '+255712000111',
      whatsapp: '+255712000111',
      region: 'Morogoro',
      district: 'Morogoro Mjini',
      wardOrArea: 'Mazimbu',
      livestockSpecialties: ['Kuku', 'Mbuzi'],
      services: ['Chanjo', 'Matibabu'],
      availability: 'available_today',
      emergencyAvailable: true,
      bio: 'Daktari wa mifugo aliyesajiliwa.',
      registrationStatus: 'active',
      verificationStatus: 'verified',
      registryRegistrationStatus: 'ACTIVE',
      registryVerificationStatus: 'VERIFIED',
      createdAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-15T00:00:00.000Z'
    },
    credentials: {
      uid: 'prof_c2_001',
      professionalRegistrationNumber: 'VCT-2026-0412',
      professionalQualification: 'BVM',
      institution: 'VCT',
      graduationYear: '2019',
      documentUrls: [],
      documentNotes: '',
      submittedAt: '2026-12-01T00:00:00.000Z',
      updatedAt: '2026-12-15T00:00:00.000Z'
    },
    linkingMeta: {
      professionalId: 'prof_c2_001',
      accountLinkStatus: 'UNLINKED',
      linkedUserId: null,
      accountLinkedAt: null,
      accountLinkMethod: null,
      activeLinkTokenId: null,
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
}

async function withMockAuthAndFetch<T>(
  config: {
    authInstance: DaktariAuthInstanceLike;
    fetchHandler: (req: RecordedRequest) => { status: number; json: any };
  },
  fn: (requests: RecordedRequest[]) => Promise<T>
): Promise<T> {
  const originalFetch = globalThis.fetch;
  const requests: RecordedRequest[] = [];

  setDaktariTokenProviderForTesting(null);
  setDaktariAuthInstanceForTesting(config.authInstance);

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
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
    const req: RecordedRequest = { url, method, headers };
    requests.push(req);

    const spec = config.fetchHandler(req);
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
  '1. Admin authentication button builds & links to genuine /login with preserved internal returnTo and reason',
  () => {
    const target = buildFirebaseLoginTarget(
      { pathname: '/admin', search: '?tab=doctors', hash: '' },
      { reason: 'firebase_auth_required' }
    );
    assert.equal(
      target.to,
      '/login?returnTo=%2Fadmin%3Ftab%3Ddoctors&reason=firebase_auth_required'
    );
    assert.equal(target.state.returnTo, '/admin?tab=doctors');
    assert.equal(target.state.reason, 'firebase_auth_required');
    assert.equal(target.state.requireFirebaseAuth, true);

    const html = renderAtLocation(
      '/admin?tab=doctors',
      React.createElement(AdminDoctorReviewView, {
        authLoading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: false,
        userUid: 'admin_mkomwasaid53',
        userEmail: 'mkomwasaid53@gmail.com',
        isAdmin: true
      })
    );

    assert.ok(html.includes('admin-doctors-sign-in-required'));
    assert.ok(
      html.includes(
        'href="/login?returnTo=%2Fadmin%3Ftab%3Ddoctors&amp;reason=firebase_auth_required"'
      ),
      'Button must navigate directly to /login preserving /admin?tab=doctors'
    );
    assert.ok(html.includes('Ingia kwa Barua Pepe &amp; Nenosiri'));
  }
);

registerTest(
  'UNIT_COMPONENT',
  '2. Login route does NOT redirect prematurely to Home when legacy local-only Admin session exists or on session_expired',
  () => {
    // Previously Login.tsx checked `if (currentUser) navigate('/')` which bounced legacy local-only
    // Admin sessions immediately back to Home. Now it checks `hasFirebaseSession`.
    assert.equal(
      shouldLoginPageAutoRedirect({
        loading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: false,
        loginReason: 'firebase_auth_required',
        isSubmitting: false
      }),
      false,
      'Legacy local-only Admin session (hasFirebaseSession=false) must NEVER auto-redirect away from /login'
    );

    assert.equal(
      shouldLoginPageAutoRedirect({
        loading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: true,
        loginReason: 'session_expired',
        isSubmitting: false
      }),
      false,
      'Explicit session_expired re-authentication must stay on /login'
    );

    // Render genuine Firebase Email/Password LoginView while legacy local-only Admin session is active
    const html = renderAtLocation(
      '/login?returnTo=%2Fadmin&reason=firebase_auth_required',
      React.createElement(LoginView, {
        login: async () => {},
        loading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: false
      })
    );

    assert.ok(html.includes('id="login-email"'), 'Must render real Email input');
    assert.ok(html.includes('id="login-password"'), 'Must render real Password input');
    assert.ok(html.includes('id="login-submit-button"'), 'Must render submit button');
    assert.ok(
      html.includes('data-testid="login-firebase-auth-notice"'),
      'Must render Admin Firebase Auth contextual notice'
    );
    assert.ok(html.includes('Uthibitisho Halisi wa Firebase Auth Unahitajika'));
  }
);

registerTest(
  'UNIT_COMPONENT',
  '3. Firebase Auth initialization never causes competing redirects on /login',
  () => {
    assert.equal(
      shouldLoginPageAutoRedirect({
        loading: true,
        firebaseAuthReady: false,
        hasFirebaseSession: true,
        loginReason: null,
        isSubmitting: false
      }),
      false,
      'Must not redirect while loading is true'
    );

    assert.equal(
      shouldLoginPageAutoRedirect({
        loading: false,
        firebaseAuthReady: false,
        hasFirebaseSession: true,
        loginReason: null,
        isSubmitting: false
      }),
      false,
      'Must not redirect before firebaseAuthReady is true'
    );

    assert.equal(
      shouldLoginPageAutoRedirect({
        loading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: true,
        loginReason: null,
        isSubmitting: true
      }),
      false,
      'Must not race with active form submission'
    );

    // Once initialized AND genuine Firebase session exists (without session_expired), auto-redirect is allowed
    assert.equal(
      shouldLoginPageAutoRedirect({
        loading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: true,
        loginReason: 'firebase_auth_required',
        isSubmitting: false
      }),
      true
    );
  }
);

registerTest(
  'UNIT_COMPONENT',
  '4. Successful Email/Password login resolves preserved Admin returnTo, clears legacy admin session, and forces ID token refresh',
  () => {
    const resolvedFromQuery = resolveSafeReturnTo({
      search: '?returnTo=%2Fadmin%3Ftab%3Ddoctors&reason=firebase_auth_required',
      state: null,
      fallback: '/'
    });
    assert.equal(resolvedFromQuery, '/admin?tab=doctors');

    const resolvedFromState = resolveSafeReturnTo({
      search: '',
      state: { from: { pathname: '/admin', search: '?section=daktari', hash: '' } },
      fallback: '/'
    });
    assert.equal(resolvedFromState, '/admin?section=daktari');

    const loginSrc = readWorkspaceFile('src/pages/Login.tsx');
    const authContextSrc = readWorkspaceFile('src/context/AuthContext.tsx');

    // Login.tsx navigates to safeReturnTo (not hardcoded '/') after genuine login()
    assert.ok(
      loginSrc.includes('navigate(safeReturnTo, { replace: true })'),
      'Login.tsx must return user to validated safeReturnTo'
    );
    assert.ok(
      !loginSrc.includes("navigate('/', { replace: true })"),
      'Login.tsx must not hardcode unconditional redirect to Home'
    );

    // AuthContext.tsx login() uses genuine signInWithEmailAndPassword, clears legacy local-only admin session,
    // and refreshes genuine Firebase ID token via getIdToken(true)
    assert.ok(authContextSrc.includes('signInWithEmailAndPassword(auth, email, password)'));
    assert.ok(authContextSrc.includes("localStorage.removeItem('ufugaji_admin_session')"));
    assert.ok(authContextSrc.includes('await userCredential.user.getIdToken(true)'));
    assert.ok(authContextSrc.includes('setFirebaseUser(userCredential.user)'));
  }
);

registerTest(
  'UNIT_COMPONENT',
  '5. Valid Firebase user without Admin permission gets clear HTTP 403 UI with Home link, zero redirect loop, and zero auto-logout',
  () => {
    const html = renderAtLocation(
      '/admin',
      React.createElement(AdminDoctorReviewView, {
        authLoading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: true,
        userUid: 'firebase_farmer_uid_403',
        userEmail: 'mfugaji@example.com',
        isAdmin: false,
        initialStateForTesting: {
          isLoading: false,
          loadError: classifyAccountLinkApiError({ status: 403, code: 'FORBIDDEN' })
        }
      })
    );

    assert.ok(html.includes('admin-doctors-error-permission_denied'));
    assert.ok(html.includes('Huna ruhusa za Msimamizi (HTTP 403)'));
    assert.ok(html.includes('Akaunti yako haijatolewa nje'));
    assert.ok(html.includes('href="/"'), 'Must provide safe link back to Home');
    assert.ok(html.includes('Rudi Nyumbani'));
    assert.ok(!html.includes('href="/login'), '403 permission denied must NOT bounce back to /login in a loop');

    const adminReviewSrc = readWorkspaceFile('src/components/daktari/AdminDoctorReview.tsx');
    assert.ok(!adminReviewSrc.includes('logout('), 'Must NEVER auto-logout valid user on HTTP 403');
  }
);

registerTest(
  'UNIT_COMPONENT',
  '6. Unauthenticated user can open /login normally with default "/" destination and no spurious Admin banner',
  () => {
    assert.equal(resolveSafeReturnTo({ search: '', state: null, fallback: '/' }), '/');
    assert.equal(resolveLoginReason({ search: '', state: null }), null);

    const html = renderAtLocation(
      '/login',
      React.createElement(LoginView, {
        login: async () => {},
        loading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: false
      })
    );

    assert.ok(html.includes('Ingia kwenye Akaunti'));
    assert.ok(html.includes('id="login-email"'));
    assert.ok(html.includes('id="login-password"'));
    assert.ok(html.includes('href="/signup"'));
    assert.ok(
      !html.includes('data-testid="login-firebase-auth-notice"'),
      'Standard user visiting /login directly should not see Admin auth warning'
    );
  }
);

registerTest(
  'UNIT_COMPONENT',
  '7. Browser refresh preserves returnTo and reason via URL query parameters even when Router state is lost',
  () => {
    // After a full browser refresh, location.state is null, leaving only location.search
    const refreshedSearch = '?returnTo=%2Fadmin%3Ftab%3Ddoctors&reason=firebase_auth_required';
    assert.equal(
      resolveSafeReturnTo({ search: refreshedSearch, state: null, fallback: '/' }),
      '/admin?tab=doctors'
    );
    assert.equal(
      resolveLoginReason({ search: refreshedSearch, state: null }),
      'firebase_auth_required'
    );

    const htmlAfterRefresh = renderAtLocation(
      `/login${refreshedSearch}`,
      React.createElement(LoginView, {
        login: async () => {},
        loading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: false
      })
    );

    assert.ok(htmlAfterRefresh.includes('data-testid="login-firebase-auth-notice"'));
    assert.ok(
      htmlAfterRefresh.includes('kurudi moja kwa moja kwenye Paneli ya Msimamizi'),
      'Admin return context survives browser refresh'
    );
  }
);

registerTest(
  'UNIT_COMPONENT',
  '8. Open-redirect hardening: all external URLs, protocol-relative URLs, dangerous schemes, backslashes, control chars, and auth loops are rejected',
  () => {
    const maliciousInputs = [
      'https://evil.example/admin',
      'http://evil.example/admin',
      '//evil.example/admin',
      '///evil.example/admin',
      '/\\evil.example/admin',
      'javascript:alert(1)',
      'data:text/html,<script>alert(1)</script>',
      'vbscript:msgbox(1)',
      '/admin\r\nSet-Cookie: a=b',
      '/admin\u0000evil',
      '/login',
      '/login?returnTo=/admin',
      '/signup',
      '/signup/step2',
      '   ',
      ''
    ];

    for (const candidate of maliciousInputs) {
      assert.equal(
        sanitizeInternalReturnTo(candidate, '/'),
        '/',
        `Malicious or loop returnTo must be rejected: ${JSON.stringify(candidate)}`
      );
      assert.equal(
        resolveSafeReturnTo({
          search: `?returnTo=${encodeURIComponent(candidate)}`,
          state: { returnTo: candidate, from: candidate },
          fallback: '/'
        }),
        '/',
        `resolveSafeReturnTo must reject: ${JSON.stringify(candidate)}`
      );
    }

    // Valid internal paths remain accepted
    assert.equal(sanitizeInternalReturnTo('/admin', '/'), '/admin');
    assert.equal(sanitizeInternalReturnTo('/admin?tab=doctors#top', '/'), '/admin?tab=doctors#top');
    assert.equal(sanitizeInternalReturnTo('/profile', '/'), '/profile');
    assert.equal(sanitizeInternalReturnTo('/daktari', '/'), '/daktari');
  }
);

registerTest(
  'UNIT_COMPONENT',
  '9. Ordinary user routes (/login, /signup), Step 4 account-linking controls, and backend Admin auth guard remain intact',
  () => {
    const appSrc = readWorkspaceFile('src/App.tsx');
    const signupSrc = readWorkspaceFile('src/pages/Signup.tsx');
    const adminRouteSrc = readWorkspaceFile('src/components/AdminRoute.tsx');
    const serverSrc = readWorkspaceFile('server.ts');

    const daktariBackendSrc = readWorkspaceFile('src/services/daktariRegistryBackendService.ts');

    // Existing Login & Signup routes preserved (no duplicate login route introduced)
    assert.ok(appSrc.includes('path="/login" element={<Login />}'));
    assert.ok(appSrc.includes('path="/signup" element={<Signup />}'));
    assert.ok(signupSrc.includes('createUserWithEmailAndPassword') || signupSrc.includes('signup('));

    // AdminRoute uses buildFirebaseLoginTarget and keeps firebaseAuthReady guard
    assert.ok(adminRouteSrc.includes('buildFirebaseLoginTarget'));
    assert.ok(adminRouteSrc.includes('firebaseAuthReady'));

    // Backend Admin auth guard verifyDaktariAdminRequest() remains completely intact
    assert.ok(daktariBackendSrc.includes('export async function verifyDaktariAdminRequest'));
    assert.ok(serverSrc.includes('await verifyDaktariAdminRequest('));

    // Step 4 Account Linking controls & Admin review UI render normally for genuine Firebase Admin
    const html = renderAtLocation(
      '/admin',
      React.createElement(AdminDoctorReviewView, {
        authLoading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: true,
        userUid: 'firebase_admin_uid_live',
        userEmail: 'mkomwasaid53@gmail.com',
        isAdmin: true,
        initialStateForTesting: {
          isLoading: false,
          doctors: [createSampleAdminDoctorItem()]
        }
      })
    );
    assert.ok(html.includes('Dkt. Amina Hassan'));
    assert.ok(html.includes('VCT-2026-0412'));
    assert.ok(html.includes('Haijaunganishwa'));
    assert.ok(html.includes('Kagua Vyeti &amp; Wasifu'));
  }
);

// ============================================================================
// CATEGORY B — MOCK API INTEGRATION TESTS
// ============================================================================

registerTest(
  'MOCK_API_INTEGRATION',
  '10. Legacy local-only Admin session does NOT count as Firebase Auth in AdminDoctorReview or daktariService',
  async () => {
    // Gate returns SIGN_IN_REQUIRED when firebaseAuthReady=true & hasFirebaseSession=false
    assert.equal(
      resolveAdminDoctorLoadGate({
        authLoading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: false,
        userUid: 'admin_mkomwasaid53'
      }),
      'SIGN_IN_REQUIRED'
    );

    // Even if service is called directly while auth.currentUser is null, zero HTTP requests leave browser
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
        assert.equal(requests.length, 0);
        assert.equal(caught?.errorCode, 'AUTH_SESSION_MISSING');
      }
    );
  }
);

registerTest(
  'MOCK_API_INTEGRATION',
  '11. After genuine Firebase Admin login, Admin Panel loads professionals with real Bearer ID token',
  async () => {
    const mockAuth: DaktariAuthInstanceLike = {
      currentUser: {
        uid: 'genuine_firebase_admin_uid',
        email: 'mkomwasaid53@gmail.com',
        getIdToken: async () => 'genuine_firebase_jwt_after_login'
      },
      authStateReady: async () => {}
    };

    assert.equal(
      resolveAdminDoctorLoadGate({
        authLoading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: true,
        userUid: 'genuine_firebase_admin_uid'
      }),
      'READY'
    );

    await withMockAuthAndFetch(
      {
        authInstance: mockAuth,
        fetchHandler: () => ({
          status: 200,
          json: {
            status: 'ok',
            professionals: [
              {
                professionalId: 'prof_after_login_1',
                fullName: 'Dkt. Amina Hassan',
                professionalTitle: 'Dkt.',
                professionalCategory: 'VETERINARIAN',
                phone: '+255712000111',
                whatsapp: '+255712000111',
                region: 'Morogoro',
                district: 'Morogoro Mjini',
                wardOrArea: 'Mazimbu',
                animalTypesServed: ['Kuku'],
                specialization: ['Chanjo'],
                emergencyAvailable: true,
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
        const items = await daktariService.adminListProfessionals();
        assert.equal(items.length, 1);
        assert.equal(items[0].profile.fullName, 'Dkt. Amina Hassan');
        assert.equal(requests.length, 1);
        assert.equal(requests[0].url, '/api/admin/daktari/professionals?includeDemo=false');
        assert.equal(requests[0].headers['authorization'], 'Bearer genuine_firebase_jwt_after_login');
      }
    );
  }
);

registerTest(
  'MOCK_API_INTEGRATION',
  '12. Valid non-admin Firebase user receives HTTP 403 classified as PERMISSION_DENIED with zero retry and zero redirect loop',
  async () => {
    const mockAuth: DaktariAuthInstanceLike = {
      currentUser: {
        uid: 'genuine_farmer_uid',
        email: 'mfugaji@example.com',
        getIdToken: async () => 'genuine_farmer_firebase_jwt'
      },
      authStateReady: async () => {}
    };

    await withMockAuthAndFetch(
      {
        authInstance: mockAuth,
        fetchHandler: () => ({
          status: 403,
          json: { ok: false, code: 'FORBIDDEN', error: 'Huna ruhusa za Msimamizi.' }
        })
      },
      async (requests) => {
        let caught: any = null;
        try {
          await daktariService.adminListProfessionals();
        } catch (err) {
          caught = err;
        }
        assert.equal(requests.length, 1, 'HTTP 403 must never retry');
        const classified = classifyAccountLinkApiError(caught);
        assert.equal(classified.kind, 'PERMISSION_DENIED');
        assert.equal(classified.httpStatus, 403);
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
  console.log('PHASE 1D STEP 4 CORRECTIVE 2 — ADMIN LOGIN REDIRECT REGRESSION SUITE');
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
