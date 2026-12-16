/**
 * Ufugaji Update — Email Verification & Account Activation Test Suite (18 Required Tests)
 *
 * Explicitly separates:
 * - Category A: Unit & Component Tests (pure helpers, React SSR views, static security invariants)
 * - Category B: Mock Firebase / API Integration Tests (real Express routers + mock Firebase Auth/Firestore)
 * - Category C: Firebase Emulator Tests (NOT EXECUTED in this container)
 * - Category D: Live Firebase / Real Email Delivery Tests (NOT EXECUTED in this container)
 *
 * Does NOT claim real email delivery or live Firebase verification.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import {
  EMAIL_VERIFICATION_RESEND_COOLDOWN_SECONDS,
  calculateResendCooldownRemainingSeconds,
  checkFirebaseVerificationStatus,
  classifyFirebaseEmailVerificationError,
  isFirebaseUserEmailVerified,
  sendFirebaseVerificationEmail,
  type FirebaseAuthUserLike
} from '../src/services/emailVerificationService';
import {
  buildVerifyEmailTarget,
  resolveSafeReturnTo,
  sanitizeInternalReturnTo
} from '../src/utils/authRedirectUtils';
import {
  VerifyEmailView,
  resolveVerifyEmailRouteDecision
} from '../src/pages/VerifyEmail';
import {
  ProtectedRouteView,
  resolveProtectedRouteDecision
} from '../src/components/ProtectedRoute';
import { AdminRouteView } from '../src/components/AdminRoute';
import {
  clearDaktariSecurityLogsAndRateLimits,
  clearTrustedServerUsers,
  createSignedTestJwt,
  setAuthenticatedUserAuthLookupForTesting,
  setAuthenticatedUserFirestoreReaderForTesting,
  setTestOnlyIdTokenVerifier,
  verifyAuthenticatedFirebaseUser,
  verifyDaktariAdminRequest
} from '../src/services/daktariRegistryBackendService';
import {
  InMemoryPlatformAdminGovernanceTestAdapter,
  platformAdminGovernanceService
} from '../src/services/platformAdminGovernanceService';
import { createPlatformAdminGovernanceRouter } from '../src/services/platformAdminGovernanceHttpRouter';
import { createDaktariAccountLinkRouter } from '../src/services/daktariAccountLinkHttpRouter';
import { DaktariFirestoreAdminPersistenceAdapter } from '../src/services/daktariFirestoreAdminAdapter';

process.env.NODE_ENV = 'test';

type TestCategory = 'UNIT_COMPONENT' | 'MOCK_FIREBASE_API_INTEGRATION';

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

function renderWithMemoryRouter(
  element: React.ReactElement,
  initialEntries: Array<string | { pathname: string; search?: string; state?: any }>
): string {
  return renderToStaticMarkup(
    React.createElement(MemoryRouter, { initialEntries }, element)
  );
}

async function httpRequest(
  baseUrl: string,
  method: string,
  urlPath: string,
  options?: {
    headers?: Record<string, string>;
    body?: unknown;
  }
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: any }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlPath, baseUrl);
    const payload = options?.body !== undefined ? JSON.stringify(options.body) : undefined;
    const reqHeaders: Record<string, string> = {
      ...(options?.headers || {})
    };
    if (payload !== undefined && !reqHeaders['Content-Type']) {
      reqHeaders['Content-Type'] = 'application/json';
    }
    if (payload !== undefined) {
      reqHeaders['Content-Length'] = String(Buffer.byteLength(payload));
    }

    const req = http.request(
      {
        hostname: parsed.hostname,
        port: parsed.port,
        path: `${parsed.pathname}${parsed.search}`,
        method,
        headers: reqHeaders
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: any = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = text;
          }
          resolve({ status: res.statusCode || 0, headers: res.headers, body: json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

// Minimal deterministic in-memory Firestore mock for account-linking router tests
function createMockAdminFirestore(userDocs: Map<string, Record<string, any>>) {
  const store = new Map<string, Map<string, Record<string, any>>>();
  store.set('users', new Map(userDocs));

  const getCol = (name: string) => {
    let col = store.get(name);
    if (!col) {
      col = new Map();
      store.set(name, col);
    }
    return col;
  };

  const makeDocRef = (colName: string, docId: string) => ({
    id: docId,
    path: `${colName}/${docId}`,
    async get() {
      const data = getCol(colName).get(docId);
      return {
        exists: Boolean(data),
        id: docId,
        data: () => (data ? structuredClone(data) : undefined)
      };
    },
    async set(data: Record<string, any>) {
      getCol(colName).set(docId, structuredClone(data));
    },
    async delete() {
      getCol(colName).delete(docId);
    }
  });

  return {
    store,
    doc(documentPath: string) {
      const normalized = documentPath.replace(/^\/+/, '').replace(/\/+$/, '');
      const [colName, ...rest] = normalized.split('/');
      const docId = rest.join('/');
      return makeDocRef(colName, docId);
    },
    collection(colName: string) {
      return {
        doc: (docId: string) => makeDocRef(colName, docId),
        async get() {
          const entries = Array.from(getCol(colName).entries());
          return {
            empty: entries.length === 0,
            size: entries.length,
            docs: entries.map(([id, data]) => ({
              id,
              exists: true,
              data: () => structuredClone(data)
            }))
          };
        }
      };
    },
    async runTransaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
      const tx = {
        get: async (ref: any) => ref.get(),
        set: (ref: any, data: any) => {
          const [c, id] = String(ref.path).split('/');
          getCol(c).set(id, structuredClone(data));
        },
        create: (ref: any, data: any) => {
          const [c, id] = String(ref.path).split('/');
          if (getCol(c).has(id)) throw new Error('ALREADY_EXISTS');
          getCol(c).set(id, structuredClone(data));
        },
        update: (ref: any, data: any) => {
          const [c, id] = String(ref.path).split('/');
          const existing = getCol(c).get(id) || {};
          getCol(c).set(id, { ...existing, ...structuredClone(data) });
        },
        delete: (ref: any) => {
          const [c, id] = String(ref.path).split('/');
          getCol(c).delete(id);
        }
      };
      return fn(tx);
    }
  };
}

function setAuthenticatedUserVerificationDepsForTesting(
  deps: {
    verifyIdToken: (token: string) => Promise<Record<string, any>>;
    getUser: (uid: string) => Promise<{
      uid: string;
      email?: string | null;
      emailVerified?: boolean;
      disabled?: boolean;
    } | null>;
    getFirestore: () => { store: Map<string, Map<string, Record<string, any>>> };
  } | null
): void {
  if (!deps) {
    setTestOnlyIdTokenVerifier(null);
    setAuthenticatedUserAuthLookupForTesting(null);
    setAuthenticatedUserFirestoreReaderForTesting(null);
    return;
  }
  setTestOnlyIdTokenVerifier(deps.verifyIdToken);
  setAuthenticatedUserAuthLookupForTesting(deps.getUser);
  setAuthenticatedUserFirestoreReaderForTesting(async (uid) => {
    const doc = deps.getFirestore().store.get('users')?.get(uid);
    return doc ? (structuredClone(doc) as any) : null;
  });
}

// ============================================================================
// CATEGORY A & B — ALL 18 REQUIRED EMAIL VERIFICATION & ACTIVATION TESTS
// ============================================================================

registerTest(
  'UNIT_COMPONENT',
  '1. New registration triggers sendEmailVerification() using existing Firebase Auth SDK without faking delivery',
  async () => {
    let sendCalledWith: any = null;
    const mockNewUser: FirebaseAuthUserLike = {
      uid: 'uid_new_farmer_01',
      email: 'newfarmer@ufugaji.tz',
      emailVerified: false,
      reload: async () => {},
      getIdToken: async () => 'mock_token'
    };

    const sendRes = await sendFirebaseVerificationEmail(mockNewUser, {
      sendFn: async (u) => {
        sendCalledWith = u;
      },
      nowMs: () => 1_750_000_000_000
    });

    assert.equal(sendRes.ok, true);
    assert.equal(sendCalledWith, mockNewUser);
    if (sendRes.ok) {
      assert.equal(sendRes.acceptedAtMs, 1_750_000_000_000);
    }

    // Verify AuthContext.signup wires sendFirebaseVerificationEmail(user) and never creates a second auth instance
    const authCtxSrc = readWorkspaceFile('src/context/AuthContext.tsx');
    const signupSrc = readWorkspaceFile('src/pages/Signup.tsx');
    assert(
      authCtxSrc.includes('await sendFirebaseVerificationEmail(user,'),
      'AuthContext.signup must invoke sendFirebaseVerificationEmail(user, ...)'
    );
    assert(
      signupSrc.includes('buildVerifyEmailTarget('),
      'Signup.tsx must route newly registered user to /verify-email'
    );
    assert(
      !authCtxSrc.includes('initializeApp('),
      'AuthContext must NOT initialize a second Firebase App/Auth instance'
    );
  }
);

registerTest(
  'UNIT_COMPONENT',
  '2. Verification screen appears for an unverified user with required Swahili copy and controls',
  () => {
    const html = renderWithMemoryRouter(
      React.createElement(VerifyEmailView, {
        loading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: true,
        emailVerified: false,
        userEmail: 'mfugaji@ufugaji.tz',
        checkEmailVerification: async () => ({ ok: true, verified: false, tokenRefreshed: false }),
        resendVerificationEmail: async () => ({
          ok: true,
          acceptedAtMs: Date.now(),
          continueUrl: 'https://app.ufugajiupdate.co.tz/verify-email',
          environment: 'production'
        }),
        logout: async () => {}
      }),
      ['/verify-email']
    );

    assert(html.includes('Thibitisha Barua Pepe Yako'), 'Heading must be rendered');
    assert(
      html.includes('Tumetuma kiungo cha uthibitisho kwenye barua pepe uliyotumia kujisajili'),
      'Clear Swahili instructions must be rendered'
    );
    assert(html.includes('mfugaji@ufugaji.tz'), 'Authenticated email must be displayed');
    assert(html.includes('id="verify-email-check-btn"'), 'Check status button must be present');
    assert(html.includes('id="verify-email-resend-btn"'), 'Resend button must be present');
    assert(html.includes('id="verify-email-signout-btn"'), 'Sign out button must be present');

    // ProtectedRouteView gates unverified user away from protected page to /verify-email
    const routedHtml = renderWithMemoryRouter(
      React.createElement(
        Routes,
        null,
        React.createElement(Route, {
          path: '/profile',
          element: React.createElement(
            ProtectedRouteView,
            {
              loading: false,
              firebaseAuthReady: true,
              hasFirebaseSession: true,
              emailVerified: false
            },
            React.createElement('div', null, 'SECRET_PROFILE_CONTENT')
          )
        })
      ),
      ['/profile']
    );

    assert(!routedHtml.includes('SECRET_PROFILE_CONTENT'), 'Unverified user must NOT see protected page');
    const gateDecision = resolveProtectedRouteDecision({
      loading: false,
      firebaseAuthReady: true,
      hasFirebaseSession: true,
      emailVerified: false,
      location: { pathname: '/profile' }
    });
    assert.equal(gateDecision.action, 'REDIRECT');
    if (gateDecision.action === 'REDIRECT') {
      assert.equal(gateDecision.to, '/verify-email?returnTo=%2Fprofile');
    }
  }
);

registerTest(
  'UNIT_COMPONENT',
  '3. Verified user proceeds after reload() and emailVerified=true',
  async () => {
    let reloadCount = 0;
    const mockUser: FirebaseAuthUserLike = {
      uid: 'uid_farmer_reload_01',
      email: 'verified@ufugaji.tz',
      emailVerified: false,
      reload: async () => {
        reloadCount++;
        // Simulate Firebase Auth server updating emailVerified=true upon reload()
        mockUser.emailVerified = true;
      },
      getIdToken: async () => 'refreshed_verified_jwt'
    };

    const result = await checkFirebaseVerificationStatus(mockUser);
    assert.equal(reloadCount, 1, 'reload() must be called once');
    assert.equal(result.ok, true);
    assert.equal(result.verified, true);

    // Once verified, VerifyEmailView stops rendering the verification screen and redirects to intended returnTo
    const verifiedRedirectHtml = renderWithMemoryRouter(
      React.createElement(VerifyEmailView, {
        loading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: true,
        emailVerified: true,
        userEmail: 'verified@ufugaji.tz',
        checkEmailVerification: async () => ({ ok: true, verified: true, tokenRefreshed: true }),
        resendVerificationEmail: async () => ({
          ok: true,
          acceptedAtMs: Date.now(),
          continueUrl: 'https://app.ufugajiupdate.co.tz/verify-email',
          environment: 'production'
        }),
        logout: async () => {}
      }),
      ['/verify-email?returnTo=%2Fprofile']
    );
    assert(
      !verifiedRedirectHtml.includes('Thibitisha Barua Pepe Yako'),
      'Verified user must not stay on verification screen'
    );

    const verifyDecision = resolveVerifyEmailRouteDecision({
      loading: false,
      firebaseAuthReady: true,
      hasFirebaseSession: true,
      emailVerified: true,
      location: { search: '?returnTo=%2Fprofile' }
    });
    assert.equal(verifyDecision.action, 'REDIRECT');
    if (verifyDecision.action === 'REDIRECT') {
      assert.equal(verifyDecision.to, '/profile', 'Verified user must proceed to safe returnTo destination');
    }
  }
);

registerTest(
  'UNIT_COMPONENT',
  '4. getIdToken(true) is called after successful verification (and NOT called while still unverified)',
  async () => {
    const tokenRefreshCalls: Array<boolean | undefined> = [];

    // Case A: Still unverified after reload() -> getIdToken(true) must NOT be called
    const unverifiedUser: FirebaseAuthUserLike = {
      uid: 'uid_unverified_04',
      email: 'pending@ufugaji.tz',
      emailVerified: false,
      reload: async () => {
        unverifiedUser.emailVerified = false;
      },
      getIdToken: async (forceRefresh) => {
        tokenRefreshCalls.push(forceRefresh);
        return 'tok';
      }
    };

    const pendingRes = await checkFirebaseVerificationStatus(unverifiedUser);
    assert.equal(pendingRes.ok, true);
    assert.equal(pendingRes.verified, false);
    assert.equal(pendingRes.tokenRefreshed, false);
    assert.equal(tokenRefreshCalls.length, 0, 'getIdToken(true) should not run while still unverified');

    // Case B: Verified after reload() -> getIdToken(true) MUST be called with forceRefresh=true
    const verifiedUser: FirebaseAuthUserLike = {
      uid: 'uid_verified_04',
      email: 'done@ufugaji.tz',
      emailVerified: false,
      reload: async () => {
        verifiedUser.emailVerified = true;
      },
      getIdToken: async (forceRefresh) => {
        tokenRefreshCalls.push(forceRefresh);
        return 'fresh_verified_token';
      }
    };

    const verifiedRes = await checkFirebaseVerificationStatus(verifiedUser);
    assert.equal(verifiedRes.ok, true);
    assert.equal(verifiedRes.verified, true);
    assert.equal(verifiedRes.tokenRefreshed, true);
    assert.deepEqual(tokenRefreshCalls, [true], 'getIdToken(true) MUST be called with forceRefresh=true');
  }
);

registerTest(
  'UNIT_COMPONENT',
  '5. Resend verification works through Firebase SDK sendEmailVerification()',
  async () => {
    let calls = 0;
    const mockUser: FirebaseAuthUserLike = {
      uid: 'uid_resend_05',
      email: 'resend@ufugaji.tz',
      emailVerified: false,
      reload: async () => {},
      getIdToken: async () => 'tok'
    };

    const res = await sendFirebaseVerificationEmail(mockUser, {
      sendFn: async () => {
        calls++;
      },
      nowMs: () => 1_750_000_123_000
    });

    assert.equal(calls, 1);
    assert.equal(res.ok, true);
    if (res.ok) {
      assert.equal(res.acceptedAtMs, 1_750_000_123_000);
    }
  }
);

registerTest(
  'UNIT_COMPONENT',
  '6. Resend cooldown prevents repeated clicks and renders visible countdown state',
  () => {
    const t0 = 1_750_000_000_000;
    assert.equal(
      calculateResendCooldownRemainingSeconds(t0, t0),
      EMAIL_VERIFICATION_RESEND_COOLDOWN_SECONDS
    );
    assert.equal(calculateResendCooldownRemainingSeconds(t0, t0 + 25_000), 35);
    assert.equal(calculateResendCooldownRemainingSeconds(t0, t0 + 60_000), 0);
    assert.equal(calculateResendCooldownRemainingSeconds(null, t0), 0);

    // When verificationSent=true is passed in route state, resend button starts disabled with visible countdown
    const htmlWithCooldown = renderWithMemoryRouter(
      React.createElement(VerifyEmailView, {
        loading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: true,
        emailVerified: false,
        userEmail: 'cooldown@ufugaji.tz',
        checkEmailVerification: async () => ({ ok: true, verified: false, tokenRefreshed: false }),
        resendVerificationEmail: async () => ({
          ok: true,
          acceptedAtMs: t0,
          continueUrl: 'https://app.ufugajiupdate.co.tz/verify-email',
          environment: 'production'
        }),
        logout: async () => {},
        cooldownSeconds: 60
      }),
      [{ pathname: '/verify-email', state: { verificationSent: true } }]
    );

    assert(
      htmlWithCooldown.includes('Tuma Tena Baada ya Sekunde 60'),
      'Resend button must display visible cooldown seconds'
    );
    assert(
      /id="verify-email-resend-btn"[^>]*disabled=""/.test(htmlWithCooldown),
      'Resend button must be disabled while cooldown is active'
    );
  }
);

registerTest(
  'UNIT_COMPONENT',
  '7. Firebase auth/too-many-requests error is handled safely without auto-retry loops or internal leaks',
  async () => {
    let attempts = 0;
    const mockUser: FirebaseAuthUserLike = {
      uid: 'uid_ratelimit_07',
      email: 'limit@ufugaji.tz',
      emailVerified: false,
      reload: async () => {},
      getIdToken: async () => 'tok'
    };

    const res = await sendFirebaseVerificationEmail(mockUser, {
      sendFn: async () => {
        attempts++;
        const err: any = new Error('Firebase: Error (auth/too-many-requests). Internal trace xyz');
        err.code = 'auth/too-many-requests';
        throw err;
      }
    });

    assert.equal(attempts, 1, 'Must NOT automatically retry repeatedly on too-many-requests');
    assert.equal(res.ok, false);
    if (!res.ok) {
      assert.equal(res.isRateLimited, true);
      assert.equal(res.code, 'auth/too-many-requests');
      assert(res.messageSw.includes('mara nyingi sana'), 'Must show Swahili rate-limit message');
      assert(!res.messageSw.includes('Internal trace'), 'Must NOT leak Firebase internal details');
    }
  }
);

registerTest(
  'UNIT_COMPONENT',
  '8. Network errors and expired session errors are handled cleanly without faking delivery',
  async () => {
    const mockUser: FirebaseAuthUserLike = {
      uid: 'uid_network_08',
      email: 'net@ufugaji.tz',
      emailVerified: false,
      reload: async () => {
        const err: any = new Error('Network failure');
        err.code = 'auth/network-request-failed';
        throw err;
      },
      getIdToken: async () => 'tok'
    };

    const sendRes = await sendFirebaseVerificationEmail(mockUser, {
      sendFn: async () => {
        const err: any = new Error('auth/network-request-failed');
        err.code = 'auth/network-request-failed';
        throw err;
      }
    });
    assert.equal(sendRes.ok, false);
    if (!sendRes.ok) {
      assert.equal(sendRes.isNetworkError, true);
      assert(sendRes.messageSw.includes('muunganisho wa intaneti'));
    }

    const checkRes = await checkFirebaseVerificationStatus(mockUser);
    assert.equal(checkRes.ok, false);
    assert.equal(checkRes.verified, false);
    assert.equal(checkRes.tokenRefreshed, false);

    const expiredErr = classifyFirebaseEmailVerificationError({ code: 'auth/user-token-expired' });
    assert.equal(expiredErr.requiresReauth, true);
    assert(expiredErr.messageSw.includes('Sign Out'));

    // Verify initialSendFailed UI does NOT falsely claim email was delivered
    const failedSendHtml = renderWithMemoryRouter(
      React.createElement(VerifyEmailView, {
        loading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: true,
        emailVerified: false,
        userEmail: 'net@ufugaji.tz',
        checkEmailVerification: async () => ({ ok: true, verified: false, tokenRefreshed: false }),
        resendVerificationEmail: async () => ({
          ok: true,
          acceptedAtMs: Date.now(),
          continueUrl: 'https://app.ufugajiupdate.co.tz/verify-email',
          environment: 'production'
        }),
        logout: async () => {}
      }),
      [
        {
          pathname: '/verify-email',
          state: {
            verificationSent: false,
            verificationSendError: 'Hitilafu ya muunganisho wa intaneti.'
          }
        }
      ]
    );
    assert(
      !failedSendHtml.includes('Tumetuma kiungo cha uthibitisho kwenye barua pepe uliyotumia kujisajili'),
      'Must NOT falsely claim email was sent when initial send failed'
    );
    assert(failedSendHtml.includes('Hitilafu ya muunganisho wa intaneti.'));
  }
);

registerTest(
  'UNIT_COMPONENT',
  '9. Unverified users cannot access Admin routes (AdminRouteView blocks and preserves returnTo)',
  () => {
    const html = renderWithMemoryRouter(
      React.createElement(
        AdminRouteView,
        {
          loading: false,
          firebaseAuthReady: true,
          adminStatusReady: true,
          hasFirebaseSession: true,
          emailVerified: false,
          isAdmin: true, // Even if somehow passed true, AdminRouteView still blocks unverified email
          userEmail: 'unverified.admin@ufugaji.tz',
          role: 'farmer'
        },
        React.createElement('div', null, 'SECRET_ADMIN_PANEL_CONTENT')
      ),
      ['/admin?tab=admins']
    );

    assert(!html.includes('SECRET_ADMIN_PANEL_CONTENT'), 'Unverified user must NEVER see Admin Panel');
    assert(
      html.includes('data-testid="admin-route-email-unverified"'),
      'Must render email-unverified Admin block screen'
    );
    assert(
      html.includes('/verify-email?returnTo=%2Fadmin%3Ftab%3Dadmins'),
      'Must preserve safe Admin returnTo link to /verify-email'
    );
  }
);

registerTest(
  'MOCK_FIREBASE_API_INTEGRATION',
  '10. Unverified users cannot call Admin Governance endpoints or receive Admin grants (HTTP 403 EMAIL_VERIFICATION_REQUIRED)',
  async () => {
    clearDaktariSecurityLogsAndRateLimits();
    clearTrustedServerUsers();
    const adapter = new InMemoryPlatformAdminGovernanceTestAdapter();
    platformAdminGovernanceService.setPersistenceAdapter(adapter);

    const primaryUid = 'uid_primary_ev_test';
    const unverifiedAdminUid = 'uid_unverified_delegated_admin';
    const unverifiedTargetUid = 'uid_unverified_target_user';

    // Pre-seed an ACTIVE grant for unverifiedAdminUid to prove email_verified=false STILL blocks access!
    await adapter.grantAdminAccessAtomic({
      targetUid: unverifiedAdminUid,
      adminLevel: 'ADMIN',
      targetEmail: 'unverified.admin@ufugaji.tz',
      targetDisplayName: 'Unverified Admin',
      reason: 'Seeded grant for unverified-email enforcement test',
      actorUid: primaryUid,
      actorEmail: 'mkomwasaid53@gmail.com',
      nowIso: new Date().toISOString()
    });

    platformAdminGovernanceService.setTargetUserLookupForTesting(async (uid) => {
      if (uid === unverifiedTargetUid) {
        return {
          uid: unverifiedTargetUid,
          email: 'pending.target@ufugaji.tz',
          displayName: 'Pending User',
          disabled: false,
          emailVerified: false
        };
      }
      return null;
    });

    const app = express();
    app.use(express.json());
    app.use('/api/admin/governance', createPlatformAdminGovernanceRouter());
    const server = app.listen(0);
    const addr = server.address() as any;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const unverifiedAdminToken = createSignedTestJwt({
        uid: unverifiedAdminUid,
        sub: unverifiedAdminUid,
        email: 'unverified.admin@ufugaji.tz',
        email_verified: false,
        admin: true // Even with custom claim + ACTIVE grant, unverified email MUST be rejected
      });
      const verifiedSuperAdminToken = createSignedTestJwt({
        uid: primaryUid,
        sub: primaryUid,
        email: 'mkomwasaid53@gmail.com',
        email_verified: true
      });

      // A. GET /me for unverified user -> authenticated: true, emailVerified: false, isAdmin: false
      const meRes = await httpRequest(baseUrl, 'GET', '/api/admin/governance/me', {
        headers: {
          Authorization: `Bearer ${unverifiedAdminToken}`,
          'x-email-verified': 'true' // Spoofed header must be ignored
        }
      });
      assert.equal(meRes.status, 200);
      assert.equal(meRes.body.emailVerified, false);
      assert.equal(meRes.body.isAdmin, false);
      assert.equal(meRes.body.isSuperAdmin, false);

      // B. GET /grants with unverified token -> HTTP 403 EMAIL_VERIFICATION_REQUIRED
      const grantsRes = await httpRequest(baseUrl, 'GET', '/api/admin/governance/grants', {
        headers: {
          Authorization: `Bearer ${unverifiedAdminToken}`,
          'x-email-verified': 'true'
        }
      });
      assert.equal(grantsRes.status, 403);
      assert.equal(grantsRes.body.code, 'EMAIL_VERIFICATION_REQUIRED');

      // C. Verified SUPER_ADMIN attempting to grant Admin to an UNVERIFIED target Firebase user -> HTTP 403 EMAIL_VERIFICATION_REQUIRED
      const grantUnverifiedTargetRes = await httpRequest(
        baseUrl,
        'POST',
        '/api/admin/governance/grants',
        {
          headers: { Authorization: `Bearer ${verifiedSuperAdminToken}` },
          body: {
            targetUid: unverifiedTargetUid,
            adminLevel: 'ADMIN',
            reason: 'Attempting grant to unverified user'
          }
        }
      );
      assert.equal(grantUnverifiedTargetRes.status, 403);
      assert.equal(grantUnverifiedTargetRes.body.code, 'EMAIL_VERIFICATION_REQUIRED');

      // D. Unverified user attempting to revoke -> HTTP 403 EMAIL_VERIFICATION_REQUIRED
      const unverifiedRevokeRes = await httpRequest(
        baseUrl,
        'POST',
        `/api/admin/governance/grants/${primaryUid}/revoke`,
        {
          headers: { Authorization: `Bearer ${unverifiedAdminToken}` },
          body: { reason: 'Unauthorized attempt', email_verified: true }
        }
      );
      assert.equal(unverifiedRevokeRes.status, 403);
      assert.equal(unverifiedRevokeRes.body.code, 'EMAIL_VERIFICATION_REQUIRED');
    } finally {
      server.close();
      platformAdminGovernanceService.setPersistenceAdapter(null);
      platformAdminGovernanceService.setTargetUserLookupForTesting(null);
      clearTrustedServerUsers();
      clearDaktariSecurityLogsAndRateLimits();
    }
  }
);

registerTest(
  'MOCK_FIREBASE_API_INTEGRATION',
  '11. Unverified users cannot perform professional account-linking operations (HTTP 403 EMAIL_VERIFICATION_REQUIRED)',
  async () => {
    clearDaktariSecurityLogsAndRateLimits();
    const unverifiedUid = 'uid_unverified_farmer_link';
    const userDocs = new Map<string, Record<string, any>>([
      [
        unverifiedUid,
        {
          uid: unverifiedUid,
          email: 'unverified.farmer@ufugaji.tz',
          role: 'farmer',
          disabled: false,
          isSuspended: false
        }
      ]
    ]);
    const mockDb = createMockAdminFirestore(userDocs);
    const adapter = new DaktariFirestoreAdminPersistenceAdapter({
      firestore: mockDb as any,
      mode: 'INJECTED_CLIENT',
      projectId: 'ufugaji-update-test'
    });

    setAuthenticatedUserVerificationDepsForTesting({
      verifyIdToken: async (token) => {
        if (token === 'unverified_farmer_jwt') {
          return {
            uid: unverifiedUid,
            sub: unverifiedUid,
            email: 'unverified.farmer@ufugaji.tz',
            email_verified: false,
            auth_time: Math.floor(Date.now() / 1000)
          };
        }
        throw new Error('INVALID_TOKEN');
      },
      getUser: async (uid) => ({
        uid,
        email: 'unverified.farmer@ufugaji.tz',
        emailVerified: false,
        disabled: false
      }),
      getFirestore: () => mockDb as any
    });

    const app = express();
    app.use(express.json());
    app.use(
      createDaktariAccountLinkRouter({
        getAdapter: () => adapter,
        nodeEnv: 'test'
      })
    );
    const server = app.listen(0);
    const addr = server.address() as any;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const redeemRes = await httpRequest(baseUrl, 'POST', '/api/daktari/account-link/redeem', {
        headers: {
          Authorization: 'Bearer unverified_farmer_jwt',
          'x-email-verified': 'true'
        },
        body: { code: 'DAK-ABCDEF1234567890ABCDEF1234-ABCDEF1234567890ABCDEF1234' }
      });
      assert.equal(redeemRes.status, 403);
      assert.equal(redeemRes.body.errorCode, 'EMAIL_VERIFICATION_REQUIRED');

      const meProfRes = await httpRequest(baseUrl, 'GET', '/api/daktari/me/professional', {
        headers: { Authorization: 'Bearer unverified_farmer_jwt' }
      });
      assert.equal(meProfRes.status, 403);
      assert.equal(meProfRes.body.errorCode, 'EMAIL_VERIFICATION_REQUIRED');

      const unlinkRes = await httpRequest(baseUrl, 'POST', '/api/daktari/me/professional/unlink', {
        headers: { Authorization: 'Bearer unverified_farmer_jwt' },
        body: { confirm: true }
      });
      assert.equal(unlinkRes.status, 403);
      assert.equal(unlinkRes.body.errorCode, 'EMAIL_VERIFICATION_REQUIRED');
    } finally {
      server.close();
      setAuthenticatedUserVerificationDepsForTesting(null);
      clearDaktariSecurityLogsAndRateLimits();
    }
  }
);

registerTest(
  'MOCK_FIREBASE_API_INTEGRATION',
  '12. A forged Firestore emailVerified=true does NOT bypass Firebase verification (frontend & backend)',
  async () => {
    clearDaktariSecurityLogsAndRateLimits();

    // Frontend helper ignores any Firestore object and inspects Firebase Auth user strictly
    assert.equal(isFirebaseUserEmailVerified({ emailVerified: false }), false);
    assert.equal(isFirebaseUserEmailVerified({ emailVerified: 'true' }), false);
    assert.equal(isFirebaseUserEmailVerified(null), false);

    // Static check: AuthContext.saveProfile explicitly forbids setting emailVerified
    const authCtxSrc = readWorkspaceFile('src/context/AuthContext.tsx');
    assert(
      authCtxSrc.includes('rawAny.emailVerified !== undefined'),
      'AuthContext.saveProfile must explicitly reject emailVerified tampering'
    );
    // Static check: firestore.rules forbids user self-updating emailVerified on /users/{userId}
    const rulesSrc = readWorkspaceFile('firestore.rules');
    assert(rulesSrc.includes("'emailVerified'"), 'firestore.rules must block client emailVerified writes');

    // Backend check: Firestore /users/{uid} has FORGED emailVerified: true, while Firebase Auth token has email_verified: false
    const forgedUid = 'uid_forged_firestore_ev';
    const userDocs = new Map<string, Record<string, any>>([
      [
        forgedUid,
        {
          uid: forgedUid,
          email: 'forged@ufugaji.tz',
          role: 'farmer',
          emailVerified: true, // FORGED Firestore field!
          disabled: false,
          isSuspended: false
        }
      ]
    ]);
    const mockDb = createMockAdminFirestore(userDocs);
    const adapter = new DaktariFirestoreAdminPersistenceAdapter({
      firestore: mockDb as any,
      mode: 'INJECTED_CLIENT',
      projectId: 'ufugaji-update-test'
    });

    setAuthenticatedUserVerificationDepsForTesting({
      verifyIdToken: async () => ({
        uid: forgedUid,
        sub: forgedUid,
        email: 'forged@ufugaji.tz',
        email_verified: false, // Authoritative Firebase JWT claim is FALSE
        auth_time: Math.floor(Date.now() / 1000)
      }),
      getUser: async (uid) => ({
        uid,
        email: 'forged@ufugaji.tz',
        emailVerified: false,
        disabled: false
      }),
      getFirestore: () => mockDb as any
    });

    try {
      const authRes = await verifyAuthenticatedFirebaseUser({
        headers: {
          authorization: 'Bearer forged_fs_token',
          'x-email-verified': 'true'
        },
        clientIp: '127.0.0.1',
        nodeEnv: 'test'
      });
      assert.equal(authRes.authenticated, true);
      assert.equal(
        authRes.emailVerified,
        false,
        'Backend MUST ignore forged Firestore emailVerified=true and trust Firebase token/Auth'
      );

      // And account-linking router rejects with HTTP 403 EMAIL_VERIFICATION_REQUIRED
      const app = express();
      app.use(express.json());
      app.use(createDaktariAccountLinkRouter({ getAdapter: () => adapter, nodeEnv: 'test' }));
      const server = app.listen(0);
      const addr = server.address() as any;
      try {
        const res = await httpRequest(
          `http://127.0.0.1:${addr.port}`,
          'GET',
          '/api/daktari/me/professional',
          { headers: { Authorization: 'Bearer forged_fs_token' } }
        );
        assert.equal(res.status, 403);
        assert.equal(res.body.errorCode, 'EMAIL_VERIFICATION_REQUIRED');
      } finally {
        server.close();
      }
    } finally {
      setAuthenticatedUserVerificationDepsForTesting(null);
      clearDaktariSecurityLogsAndRateLimits();
    }
  }
);

registerTest(
  'MOCK_FIREBASE_API_INTEGRATION',
  '13. Existing verified users retain normal access across ProtectedRoute, AdminRoute, Admin Governance, and Account Linking',
  async () => {
    clearDaktariSecurityLogsAndRateLimits();

    // ProtectedRouteView allows verified user
    const protectedHtml = renderWithMemoryRouter(
      React.createElement(
        ProtectedRouteView,
        {
          loading: false,
          firebaseAuthReady: true,
          hasFirebaseSession: true,
          emailVerified: true
        },
        React.createElement('div', null, 'VERIFIED_FARMER_DASHBOARD')
      ),
      ['/']
    );
    assert(protectedHtml.includes('VERIFIED_FARMER_DASHBOARD'));

    // AdminRouteView allows verified Admin
    const adminHtml = renderWithMemoryRouter(
      React.createElement(
        AdminRouteView,
        {
          loading: false,
          firebaseAuthReady: true,
          adminStatusReady: true,
          hasFirebaseSession: true,
          emailVerified: true,
          isAdmin: true,
          userEmail: 'mkomwasaid53@gmail.com',
          role: 'farmer'
        },
        React.createElement('div', null, 'VERIFIED_ADMIN_DASHBOARD')
      ),
      ['/admin']
    );
    assert(adminHtml.includes('VERIFIED_ADMIN_DASHBOARD'));

    // Backend verified farmer can call GET /api/daktari/me/professional -> HTTP 200
    const verifiedUid = 'uid_existing_verified_farmer';
    const userDocs = new Map<string, Record<string, any>>([
      [
        verifiedUid,
        {
          uid: verifiedUid,
          email: 'existing.verified@ufugaji.tz',
          role: 'farmer',
          disabled: false,
          isSuspended: false
        }
      ]
    ]);
    const mockDb = createMockAdminFirestore(userDocs);
    const adapter = new DaktariFirestoreAdminPersistenceAdapter({
      firestore: mockDb as any,
      mode: 'INJECTED_CLIENT',
      projectId: 'ufugaji-update-test'
    });

    setAuthenticatedUserVerificationDepsForTesting({
      verifyIdToken: async () => ({
        uid: verifiedUid,
        sub: verifiedUid,
        email: 'existing.verified@ufugaji.tz',
        email_verified: true,
        auth_time: Math.floor(Date.now() / 1000)
      }),
      getUser: async (uid) => ({
        uid,
        email: 'existing.verified@ufugaji.tz',
        emailVerified: true,
        disabled: false
      }),
      getFirestore: () => mockDb as any
    });

    const app = express();
    app.use(express.json());
    app.use(createDaktariAccountLinkRouter({ getAdapter: () => adapter, nodeEnv: 'test' }));
    const server = app.listen(0);
    const addr = server.address() as any;

    try {
      const res = await httpRequest(
        `http://127.0.0.1:${addr.port}`,
        'GET',
        '/api/daktari/me/professional',
        { headers: { Authorization: 'Bearer existing_verified_jwt' } }
      );
      assert.equal(res.status, 200);
      assert.equal(res.body.ok, true);
      assert.equal(res.body.linked, false);
    } finally {
      server.close();
      setAuthenticatedUserVerificationDepsForTesting(null);
      clearDaktariSecurityLogsAndRateLimits();
    }
  }
);

registerTest(
  'MOCK_FIREBASE_API_INTEGRATION',
  '14. Existing unverified users are prompted to verify without losing or mutating their /users records or roles',
  async () => {
    clearDaktariSecurityLogsAndRateLimits();
    const legacyUid = 'uid_existing_unverified_farmer_14';
    const originalRecord = {
      uid: legacyUid,
      email: 'legacy.farmer@ufugaji.tz',
      role: 'farmer',
      displayName: 'Juma Mfugaji',
      phone: '0712000111',
      location: 'Morogoro',
      disabled: false,
      isSuspended: false
    };
    const userDocs = new Map<string, Record<string, any>>([[legacyUid, { ...originalRecord }]]);
    const mockDb = createMockAdminFirestore(userDocs);

    setAuthenticatedUserVerificationDepsForTesting({
      verifyIdToken: async () => ({
        uid: legacyUid,
        sub: legacyUid,
        email: 'legacy.farmer@ufugaji.tz',
        email_verified: false,
        auth_time: Math.floor(Date.now() / 1000)
      }),
      getUser: async (uid) => ({
        uid,
        email: 'legacy.farmer@ufugaji.tz',
        emailVerified: false,
        disabled: false
      }),
      getFirestore: () => mockDb as any
    });

    try {
      // Backend verifies identity without deleting or mutating /users/{uid}
      const authRes = await verifyAuthenticatedFirebaseUser({
        headers: { authorization: 'Bearer legacy_unverified_token' },
        clientIp: '127.0.0.1',
        nodeEnv: 'test'
      });
      assert.equal(authRes.authenticated, true);
      assert.equal(authRes.emailVerified, false);
      assert.deepEqual(mockDb.store.get('users')?.get(legacyUid), originalRecord);

      // Frontend ProtectedRouteView prompts existing unverified user to verify via /verify-email
      const html = renderWithMemoryRouter(
        React.createElement(
          Routes,
          null,
          React.createElement(Route, {
            path: '/my-assistant',
            element: React.createElement(
              ProtectedRouteView,
              {
                loading: false,
                firebaseAuthReady: true,
                hasFirebaseSession: true,
                emailVerified: false
              },
              React.createElement('div', null, 'MY_ASSISTANT_PRIVATE')
            )
          })
        ),
        ['/my-assistant']
      );
      assert(!html.includes('MY_ASSISTANT_PRIVATE'));

      const decision = resolveProtectedRouteDecision({
        loading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: true,
        emailVerified: false,
        location: { pathname: '/my-assistant' }
      });
      assert.equal(decision.action, 'REDIRECT');
      if (decision.action === 'REDIRECT') {
        assert.equal(decision.to, '/verify-email?returnTo=%2Fmy-assistant');
      }

      // Rendering the target /verify-email screen displays prompt with user's existing email
      const verifyScreenHtml = renderWithMemoryRouter(
        React.createElement(VerifyEmailView, {
          loading: false,
          firebaseAuthReady: true,
          hasFirebaseSession: true,
          emailVerified: false,
          userEmail: 'legacy.farmer@ufugaji.tz',
          checkEmailVerification: async () => ({ ok: true, verified: false, tokenRefreshed: false }),
          resendVerificationEmail: async () => ({
          ok: true,
          acceptedAtMs: Date.now(),
          continueUrl: 'https://app.ufugajiupdate.co.tz/verify-email',
          environment: 'production'
        }),
          logout: async () => {}
        }),
        ['/verify-email?returnTo=%2Fmy-assistant']
      );
      assert(verifyScreenHtml.includes('Thibitisha Barua Pepe Yako'));
      assert(verifyScreenHtml.includes('legacy.farmer@ufugaji.tz'));
    } finally {
      setAuthenticatedUserVerificationDepsForTesting(null);
      clearDaktariSecurityLogsAndRateLimits();
    }
  }
);

registerTest(
  'UNIT_COMPONENT',
  '15. User.role remains unchanged across verification and AuthContext never mutates role',
  () => {
    const authCtxSrc = readWorkspaceFile('src/context/AuthContext.tsx');
    const verifyEmailSrc = readWorkspaceFile('src/pages/VerifyEmail.tsx');
    const emailVerifSvcSrc = readWorkspaceFile('src/services/emailVerificationService.ts');

    // Verify neither emailVerificationService nor VerifyEmail writes to Firestore or mutates role
    assert(!emailVerifSvcSrc.includes('updateDoc'), 'emailVerificationService must never update Firestore');
    assert(!emailVerifSvcSrc.includes('setDoc'), 'emailVerificationService must never write Firestore');
    assert(!verifyEmailSrc.includes('updateUserRole'), 'VerifyEmail must never call updateUserRole');
    assert(!verifyEmailSrc.includes("role: 'admin'"), 'VerifyEmail must never reference admin role');

    // Signup still initializes farmer role and never writes emailVerified: true
    assert(authCtxSrc.includes("role: 'farmer'"), 'New users remain role: farmer');
    assert(
      !authCtxSrc.includes('emailVerified: true'),
      'AuthContext must never manually set emailVerified: true'
    );
  }
);

registerTest(
  'UNIT_COMPONENT',
  '16. Public browsing remains functional (Daktari public directory & public auth routes unblocked)',
  () => {
    const appSrc = readWorkspaceFile('src/App.tsx');
    const daktariSrc = readWorkspaceFile('src/pages/Daktari.tsx');

    // Public directory routes in App.tsx are accessible without ProtectedRoute wrapper
    assert(appSrc.includes('<Route path="/daktari" element={<Daktari />} />'));
    assert(appSrc.includes('<Route path="/daktari-mtaani-kwako" element={<Daktari />} />'));
    assert(appSrc.includes('<Route path="/madaktari" element={<Daktari />} />'));
    assert(appSrc.includes('<Route path="/login" element={<Login />} />'));
    assert(appSrc.includes('<Route path="/signup" element={<Signup />} />'));
    assert(appSrc.includes('<Route path="/verify-email" element={<VerifyEmail />} />'));

    // Daktari.tsx uses authoritative emailVerified/isAdmin so unverified/guest users can browse without admin/linking UI
    assert(daktariSrc.includes('const canShowVerifiedUserActions = Boolean(currentUser && hasFirebaseSession && emailVerified);'));

    // Public API endpoints in server.ts remain unauthenticated
    const serverSrc = readWorkspaceFile('server.ts');
    assert(serverSrc.includes("app.get('/api/daktari/professionals'"));
    assert(serverSrc.includes("app.get('/api/daktari/professionals/:professionalId'"));
  }
);

registerTest(
  'UNIT_COMPONENT',
  '17. Safe returnTo navigation works after successful verification and blocks open redirects & loops',
  () => {
    // Valid internal paths preserved
    const targetAdmin = buildVerifyEmailTarget({ pathname: '/admin', search: '?tab=admins' });
    assert.equal(targetAdmin.to, '/verify-email?returnTo=%2Fadmin%3Ftab%3Dadmins');
    assert.equal(targetAdmin.state.returnTo, '/admin?tab=admins');

    const resolvedAdmin = resolveSafeReturnTo({
      search: '?returnTo=%2Fadmin%3Ftab%3Dadmins',
      fallback: '/'
    });
    assert.equal(resolvedAdmin, '/admin?tab=admins');

    // Loop prevention: /verify-email, /login, /signup all fall back safely to '/'
    assert.equal(sanitizeInternalReturnTo('/verify-email'), '/');
    assert.equal(sanitizeInternalReturnTo('/verify-email?returnTo=/admin'), '/');
    assert.equal(sanitizeInternalReturnTo('/login'), '/');
    assert.equal(sanitizeInternalReturnTo('/signup'), '/');

    // Open-redirect protection: external URLs, protocol-relative, javascript:, backslashes rejected
    assert.equal(sanitizeInternalReturnTo('https://evil.example/phish'), '/');
    assert.equal(sanitizeInternalReturnTo('//evil.example/phish'), '/');
    assert.equal(sanitizeInternalReturnTo('javascript:alert(1)'), '/');
    assert.equal(sanitizeInternalReturnTo('/\\evil.example'), '/');
  }
);

registerTest(
  'MOCK_FIREBASE_API_INTEGRATION',
  '18. Legacy local-only Admin sessions cannot bypass email verification (frontend & backend)',
  async () => {
    clearDaktariSecurityLogsAndRateLimits();

    // Frontend: ProtectedRouteView rejects local-only session (hasFirebaseSession: false)
    const protectedHtml = renderWithMemoryRouter(
      React.createElement(
        Routes,
        null,
        React.createElement(Route, {
          path: '/profile',
          element: React.createElement(
            ProtectedRouteView,
            {
              loading: false,
              firebaseAuthReady: true,
              hasFirebaseSession: false,
              emailVerified: false
            },
            React.createElement('div', null, 'PROTECTED_CONTENT')
          )
        })
      ),
      ['/profile']
    );
    assert(!protectedHtml.includes('PROTECTED_CONTENT'));
    const localSessionDecision = resolveProtectedRouteDecision({
      loading: false,
      firebaseAuthReady: true,
      hasFirebaseSession: false,
      emailVerified: false,
      location: { pathname: '/profile' }
    });
    assert.equal(localSessionDecision.action, 'REDIRECT');
    if (localSessionDecision.action === 'REDIRECT') {
      assert(
        localSessionDecision.to.startsWith('/login?'),
        'Local-only session must be redirected to genuine Firebase /login'
      );
      assert(localSessionDecision.to.includes('reason=firebase_auth_required'));
    }

    // Frontend: AdminRouteView rejects local-only session
    const adminHtml = renderWithMemoryRouter(
      React.createElement(
        AdminRouteView,
        {
          loading: false,
          firebaseAuthReady: true,
          adminStatusReady: true,
          hasFirebaseSession: false,
          emailVerified: false,
          isAdmin: true
        },
        React.createElement('div', null, 'ADMIN_SECRET')
      ),
      ['/admin']
    );
    assert(!adminHtml.includes('ADMIN_SECRET'));
    assert(adminHtml.includes('data-testid="admin-route-sign-in-required"'));

    // Backend: mock local admin token rejected with HTTP 401
    const mockAdminCheck = await verifyDaktariAdminRequest({
      headers: {
        authorization: 'Bearer admin_mock_token_legacy_12345',
        'x-is-admin': 'true',
        'x-email-verified': 'true'
      },
      clientIp: '127.0.0.1',
      nodeEnv: 'test'
    });
    assert.equal(mockAdminCheck.authorized, false);
    assert.equal(mockAdminCheck.statusCode, 401);

    // Static check: AuthContext removes legacy localStorage ufugaji_admin_session & never stores tokens/verification flags in storage
    const authCtxSrc = readWorkspaceFile('src/context/AuthContext.tsx');
    assert(authCtxSrc.includes("localStorage.removeItem('ufugaji_admin_session')"));
    assert(!authCtxSrc.includes('ufugaji_email_verified'));
    assert(!authCtxSrc.includes('sessionStorage.setItem'));
  }
);

// ============================================================================
// RUNNER
// ============================================================================

async function run() {
  console.log('========================================================================');
  console.log('UFUGAJI UPDATE — EMAIL VERIFICATION & ACCOUNT ACTIVATION TEST SUITE (18)');
  console.log('========================================================================');

  let unitPassed = 0;
  let unitFailed = 0;
  let integrationPassed = 0;
  let integrationFailed = 0;

  for (const t of tests) {
    try {
      await t.fn();
      if (t.category === 'UNIT_COMPONENT') unitPassed++;
      else integrationPassed++;
      console.log(`  PASS [${t.category}] ${t.name}`);
    } catch (err: any) {
      if (t.category === 'UNIT_COMPONENT') unitFailed++;
      else integrationFailed++;
      console.error(`  FAIL [${t.category}] ${t.name}`);
      console.error(`       -> ${err?.message || err}`);
    }
  }

  console.log('------------------------------------------------------------------------');
  console.log(`Category A — Unit & Component Tests           : ${unitPassed} passed, ${unitFailed} failed`);
  console.log(
    `Category B — Mock Firebase / API Integration  : ${integrationPassed} passed, ${integrationFailed} failed`
  );
  console.log('Category C — Firebase Emulator Tests          : 0 executed (NOT EXECUTED)');
  console.log('Category D — Live Firebase / Email Delivery   : 0 executed (NOT EXECUTED)');
  console.log(
    `TOTAL EXECUTED                                : ${unitPassed + integrationPassed} passed, ${unitFailed + integrationFailed} failed`
  );
  console.log('------------------------------------------------------------------------');

  if (unitFailed + integrationFailed > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
