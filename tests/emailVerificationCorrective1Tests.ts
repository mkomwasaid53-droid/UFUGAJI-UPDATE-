/**
 * Ufugaji Update — Email Verification Corrective 1 Test Suite (12 Required Tests)
 *
 * Covers:
 * - App domain clarification (`https://app.ufugajiupdate.co.tz` vs forbidden `https://ufugajiupdate.co.tz`)
 * - ActionCodeSettings passed to built-in Firebase `sendEmailVerification()`
 * - Safe return flow (`user.reload()` -> `emailVerified` -> `getIdToken(true)` -> sanitized `returnTo`)
 * - Cross-device / no-session sign-in recovery & unrelated-account isolation
 * - Existing resend cooldown, error handling, routing, Admin & account-linking enforcement
 *
 * Explicitly separates:
 * - Category A: Unit & Component Tests
 * - Category B: Mock Firebase / API Integration Tests
 * - Category C: Firebase Emulator Tests (NOT EXECUTED)
 * - Category D: Live Firebase / Real Email Delivery Tests (NOT EXECUTED)
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import type { ActionCodeSettings } from 'firebase/auth';
import {
  CANONICAL_PRODUCTION_APP_ORIGIN,
  CANONICAL_PRODUCTION_VERIFY_EMAIL_URL,
  EMAIL_VERIFICATION_RESEND_COOLDOWN_SECONDS,
  buildEmailVerificationActionCodeSettings,
  calculateResendCooldownRemainingSeconds,
  checkFirebaseVerificationStatus,
  classifyFirebaseEmailVerificationError,
  isForbiddenCompanyProfileHost,
  sendFirebaseVerificationEmail,
  type FirebaseAuthUserLike
} from '../src/services/emailVerificationService';
import {
  VerifyEmailView,
  resolveVerifyEmailRouteDecision,
  runVerificationReturnReloadCheck,
  shouldAutoReloadOnVerifyEmailReturn
} from '../src/pages/VerifyEmail';
import { resolveProtectedRouteDecision } from '../src/components/ProtectedRoute';
import { AdminRouteView } from '../src/components/AdminRoute';
import {
  resolveSafeReturnTo,
  sanitizeInternalReturnTo
} from '../src/utils/authRedirectUtils';
import {
  clearDaktariSecurityLogsAndRateLimits,
  clearTrustedServerUsers,
  createSignedTestJwt,
  setAuthenticatedUserAuthLookupForTesting,
  setAuthenticatedUserFirestoreReaderForTesting,
  setTestOnlyIdTokenVerifier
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
  return renderToStaticMarkup(React.createElement(MemoryRouter, { initialEntries }, element));
}

async function httpRequest(
  baseUrl: string,
  method: string,
  urlPath: string,
  options?: { headers?: Record<string, string>; body?: unknown }
): Promise<{ status: number; body: any }> {
  return new Promise((resolve, reject) => {
    const parsed = new URL(urlPath, baseUrl);
    const payload = options?.body !== undefined ? JSON.stringify(options.body) : undefined;
    const reqHeaders: Record<string, string> = { ...(options?.headers || {}) };
    if (payload !== undefined) {
      reqHeaders['Content-Type'] = 'application/json';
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
        res.on('data', (c) => chunks.push(Buffer.from(c)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let json: any = null;
          try {
            json = text ? JSON.parse(text) : null;
          } catch {
            json = text;
          }
          resolve({ status: res.statusCode || 0, body: json });
        });
      }
    );
    req.on('error', reject);
    if (payload !== undefined) req.write(payload);
    req.end();
  });
}

// ============================================================================
// ALL 12 REQUIRED TESTS FOR EMAIL VERIFICATION CORRECTIVE 1
// ============================================================================

registerTest(
  'UNIT_COMPONENT',
  '1. sendEmailVerification() receives the correct ActionCodeSettings (url + handleCodeInApp: false)',
  async () => {
    let capturedUser: any = null;
    let capturedSettings: ActionCodeSettings | undefined;

    const mockUser: FirebaseAuthUserLike = {
      uid: 'uid_c1_test_01',
      email: 'mfugaji1@ufugajiupdate.co.tz',
      emailVerified: false,
      reload: async () => {},
      getIdToken: async () => 'tok'
    };

    const res = await sendFirebaseVerificationEmail(mockUser, {
      runtimeOrigin: CANONICAL_PRODUCTION_APP_ORIGIN,
      configuredAppOrigin: null,
      returnTo: '/profile',
      sendFn: async (u, settings) => {
        capturedUser = u;
        capturedSettings = settings;
      },
      nowMs: () => 1_760_000_000_000
    });

    assert.equal(res.ok, true);
    assert.equal(capturedUser, mockUser);
    assert(capturedSettings, 'ActionCodeSettings MUST be passed to sendEmailVerification()');
    assert.equal(
      capturedSettings?.url,
      'https://app.ufugajiupdate.co.tz/verify-email?returnTo=%2Fprofile'
    );
    assert.equal(capturedSettings?.handleCodeInApp, false);

    // Ensure firebaseSendEmailVerification in source code forwards settings argument
    const svcSrc = readWorkspaceFile('src/services/emailVerificationService.ts');
    assert(
      svcSrc.includes('firebaseSendEmailVerification(u, settings)'),
      'Must pass ActionCodeSettings directly to Firebase SDK sendEmailVerification()'
    );
  }
);

registerTest(
  'UNIT_COMPONENT',
  '2. Production continue URL uses canonical https://app.ufugajiupdate.co.tz/verify-email (and preview falls back safely without authorizing arbitrary preview hosts)',
  () => {
    // Production origin
    const prod = buildEmailVerificationActionCodeSettings({
      runtimeOrigin: 'https://app.ufugajiupdate.co.tz',
      configuredAppOrigin: null
    });
    assert.equal(prod.continueUrl, CANONICAL_PRODUCTION_VERIFY_EMAIL_URL);
    assert.equal(prod.actionCodeSettings.url, 'https://app.ufugajiupdate.co.tz/verify-email');
    assert.equal(prod.actionCodeSettings.handleCodeInApp, false);
    assert.equal(prod.environment, 'production');
    assert.equal(prod.usedFallbackToProduction, false);

    // Local development (authorized in Firebase Console)
    const local = buildEmailVerificationActionCodeSettings({
      runtimeOrigin: 'http://localhost:3000',
      configuredAppOrigin: null
    });
    assert.equal(local.continueUrl, 'http://localhost:3000/verify-email');
    assert.equal(local.environment, 'local_dev');

    // Authorized Firebase Hosting origin
    const fbHosting = buildEmailVerificationActionCodeSettings({
      runtimeOrigin: 'https://ufugaji-update.web.app',
      configuredAppOrigin: null
    });
    assert.equal(fbHosting.continueUrl, 'https://ufugaji-update.web.app/verify-email');
    assert.equal(fbHosting.environment, 'firebase_hosting');

    // Unauthorized Cloud Run preview host -> does NOT silently pass unauthorized host or pretend it is production
    const preview = buildEmailVerificationActionCodeSettings({
      runtimeOrigin: 'https://ais-dev-example.europe-west1.run.app',
      configuredAppOrigin: null
    });
    assert.equal(preview.continueUrl, 'https://app.ufugajiupdate.co.tz/verify-email');
    assert.equal(preview.environment, 'preview_fallback_to_production');
    assert.equal(preview.usedFallbackToProduction, true);
  }
);

registerTest(
  'UNIT_COMPONENT',
  '3. Company profile domain (ufugajiupdate.co.tz / www.ufugajiupdate.co.tz) is NEVER used as verification destination',
  () => {
    assert.equal(isForbiddenCompanyProfileHost('ufugajiupdate.co.tz'), true);
    assert.equal(isForbiddenCompanyProfileHost('www.ufugajiupdate.co.tz'), true);
    assert.equal(isForbiddenCompanyProfileHost('app.ufugajiupdate.co.tz'), false);

    // Even if runtimeOrigin OR configuredAppOrigin is mistakenly set to the company profile website
    const fromCompanyRuntime = buildEmailVerificationActionCodeSettings({
      runtimeOrigin: 'https://ufugajiupdate.co.tz',
      configuredAppOrigin: null
    });
    assert.equal(fromCompanyRuntime.continueUrl, 'https://app.ufugajiupdate.co.tz/verify-email');
    assert(!fromCompanyRuntime.continueUrl.startsWith('https://ufugajiupdate.co.tz'));

    const fromCompanyConfigured = buildEmailVerificationActionCodeSettings({
      runtimeOrigin: 'https://www.ufugajiupdate.co.tz',
      configuredAppOrigin: 'https://ufugajiupdate.co.tz'
    });
    assert.equal(fromCompanyConfigured.continueUrl, 'https://app.ufugajiupdate.co.tz/verify-email');
    assert(!fromCompanyConfigured.continueUrl.includes('://ufugajiupdate.co.tz'));
    assert(!fromCompanyConfigured.continueUrl.includes('://www.ufugajiupdate.co.tz'));
  }
);

registerTest(
  'UNIT_COMPONENT',
  '4. Existing verification screen remains functional with Swahili heading, email badge, and action controls',
  () => {
    const html = renderWithMemoryRouter(
      React.createElement(VerifyEmailView, {
        loading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: true,
        emailVerified: false,
        userEmail: 'mfugaji@app.test',
        checkEmailVerification: async () => ({ ok: true, verified: false, tokenRefreshed: false }),
        resendVerificationEmail: async () => ({
          ok: true,
          acceptedAtMs: Date.now(),
          continueUrl: CANONICAL_PRODUCTION_VERIFY_EMAIL_URL,
          environment: 'production'
        }),
        logout: async () => {}
      }),
      ['/verify-email']
    );

    assert(html.includes('Thibitisha Barua Pepe Yako'));
    assert(html.includes('mfugaji@app.test'));
    assert(html.includes('id="verify-email-check-btn"'));
    assert(html.includes('id="verify-email-resend-btn"'));
    assert(html.includes('id="verify-email-signout-btn"'));
    assert(html.includes('id="verify-email-public-daktari-link"'));
  }
);

registerTest(
  'UNIT_COMPONENT',
  '5. Returning from email verification triggers reload() (and does not auto-reload immediately on fresh signup navigation)',
  async () => {
    // Fresh signup navigation (verificationJustSent: true) -> do NOT wastefully reload immediately
    assert.equal(
      shouldAutoReloadOnVerifyEmailReturn({
        loading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: true,
        emailVerified: false,
        verificationJustSent: true
      }),
      false
    );

    // Returning from Firebase hosted email verification link (location.state is null -> verificationJustSent: false) -> MUST trigger reload()
    assert.equal(
      shouldAutoReloadOnVerifyEmailReturn({
        loading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: true,
        emailVerified: false,
        verificationJustSent: false
      }),
      true
    );

    // Returning orchestrator executes user.reload() and navigates only once verified
    let reloadCalls = 0;
    let navigatedTo: string | null = null;
    const mockReturningUser: FirebaseAuthUserLike = {
      uid: 'uid_returning_05',
      email: 'returning@ufugaji.tz',
      emailVerified: false,
      reload: async () => {
        reloadCalls++;
        mockReturningUser.emailVerified = true;
      },
      getIdToken: async () => 'refreshed_jwt_05'
    };

    const result = await runVerificationReturnReloadCheck({
      checkEmailVerification: () => checkFirebaseVerificationStatus(mockReturningUser),
      rawReturnTo: '/my-assistant',
      onNavigateVerified: (dest) => {
        navigatedTo = dest;
      }
    });

    assert.equal(reloadCalls, 1, 'Returning to /verify-email MUST trigger user.reload()');
    assert.equal(result.ok, true);
    assert.equal(result.verified, true);
    assert.equal(navigatedTo, '/my-assistant');
  }
);

registerTest(
  'UNIT_COMPONENT',
  '6. Successful verification triggers getIdToken(true) and AuthContext refreshes Admin status',
  async () => {
    const tokenForceFlags: Array<boolean | undefined> = [];
    const mockUser: FirebaseAuthUserLike = {
      uid: 'uid_token_refresh_06',
      email: 'verified06@ufugaji.tz',
      emailVerified: false,
      reload: async () => {
        mockUser.emailVerified = true;
      },
      getIdToken: async (forceRefresh) => {
        tokenForceFlags.push(forceRefresh);
        return 'fresh_verified_token_06';
      }
    };

    const checkRes = await checkFirebaseVerificationStatus(mockUser);
    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.verified, true);
    assert.equal(checkRes.tokenRefreshed, true);
    assert.deepEqual(tokenForceFlags, [true]);

    // Verify AuthContext.checkEmailVerification calls verifyServerAdminStatus(refreshedUser) after reload+token refresh
    const authCtxSrc = readWorkspaceFile('src/context/AuthContext.tsx');
    assert(
      authCtxSrc.includes('verifyServerAdminStatus(refreshedUser)'),
      'AuthContext must refresh authoritative Admin status after successful verification'
    );
  }
);

registerTest(
  'UNIT_COMPONENT',
  '7. Safe internal returnTo is preserved across ActionCodeSettings and post-verification return',
  async () => {
    const settings = buildEmailVerificationActionCodeSettings({
      runtimeOrigin: 'https://app.ufugajiupdate.co.tz',
      configuredAppOrigin: null,
      returnTo: '/admin?tab=doctors'
    });
    assert.equal(
      settings.continueUrl,
      'https://app.ufugajiupdate.co.tz/verify-email?returnTo=%2Fadmin%3Ftab%3Ddoctors'
    );

    const parsedUrl = new URL(settings.continueUrl);
    const resolved = resolveSafeReturnTo({ search: parsedUrl.search, fallback: '/' });
    assert.equal(resolved, '/admin?tab=doctors');

    let finalDest: string | null = null;
    await runVerificationReturnReloadCheck({
      checkEmailVerification: async () => ({ ok: true, verified: true, tokenRefreshed: true }),
      rawReturnTo: resolved,
      onNavigateVerified: (d) => {
        finalDest = d;
      }
    });
    assert.equal(finalDest, '/admin?tab=doctors');
  }
);

registerTest(
  'UNIT_COMPONENT',
  '8. External, protocol-relative, company-domain, and auth-loop return URLs are rejected',
  async () => {
    const maliciousInputs = [
      'https://evil.example/steal',
      'https://ufugajiupdate.co.tz/company',
      'http://app.ufugajiupdate.co.tz/admin',
      '//evil.example/phish',
      '/\\evil.example/phish',
      'javascript:alert(1)',
      '/verify-email?returnTo=/admin',
      '/login',
      '/signup'
    ];

    for (const bad of maliciousInputs) {
      assert.equal(sanitizeInternalReturnTo(bad, '/'), '/', `Must reject unsafe returnTo: ${bad}`);

      const built = buildEmailVerificationActionCodeSettings({
        runtimeOrigin: 'https://app.ufugajiupdate.co.tz',
        configuredAppOrigin: null,
        returnTo: bad
      });
      assert.equal(
        built.continueUrl,
        'https://app.ufugajiupdate.co.tz/verify-email',
        `ActionCodeSettings must drop unsafe returnTo: ${bad}`
      );
    }

    // Even if passed straight into runVerificationReturnReloadCheck, external destination falls back to '/'
    let navTarget: string | null = null;
    await runVerificationReturnReloadCheck({
      checkEmailVerification: async () => ({ ok: true, verified: true, tokenRefreshed: true }),
      rawReturnTo: 'https://evil.example/redirect',
      onNavigateVerified: (d) => {
        navTarget = d;
      }
    });
    assert.equal(navTarget, '/');
  }
);

registerTest(
  'UNIT_COMPONENT',
  '9. Opening verification link without an authenticated session shows safe sign-in recovery and NEVER activates an unrelated signed-in account',
  async () => {
    // Case A: Opened on another browser/device with NO active Firebase session
    const decision = resolveVerifyEmailRouteDecision({
      loading: false,
      firebaseAuthReady: true,
      hasFirebaseSession: false,
      emailVerified: false,
      location: { search: '?returnTo=%2Fprofile&emailVerified=true&verified=1' }
    });
    assert.equal(decision.action, 'RENDER_SIGN_IN_RECOVERY');
    if (decision.action === 'RENDER_SIGN_IN_RECOVERY') {
      assert.equal(decision.safeReturnTo, '/profile');
      assert(decision.loginTarget.to.includes('/login?'));
      assert(decision.loginTarget.to.includes('returnTo=%2Fprofile'));
    }

    const recoveryHtml = renderWithMemoryRouter(
      React.createElement(VerifyEmailView, {
        loading: false,
        firebaseAuthReady: true,
        hasFirebaseSession: false,
        emailVerified: false,
        userEmail: null,
        checkEmailVerification: async () => ({ ok: true, verified: false, tokenRefreshed: false }),
        resendVerificationEmail: async () => ({
          ok: true,
          acceptedAtMs: Date.now(),
          continueUrl: CANONICAL_PRODUCTION_VERIFY_EMAIL_URL,
          environment: 'production'
        }),
        logout: async () => {}
      }),
      ['/verify-email?returnTo=%2Fprofile&emailVerified=true']
    );

    assert(recoveryHtml.includes('data-testid="verify-email-no-session-recovery"'));
    assert(recoveryHtml.includes('Ingia Kukamilisha Uthibitisho wa Barua Pepe'));
    assert(recoveryHtml.includes('id="verify-email-recovery-login-link"'));

    // Case B: An unrelated unverified user (User B) is signed in on this browser when User A's verification link returns.
    // user.reload() checks ONLY User B's actual Firebase state (still false) -> User B is NOT activated and NOT navigated!
    let unrelatedNavigated = false;
    let unrelatedTokenRefreshed = false;
    const unrelatedUserB: FirebaseAuthUserLike = {
      uid: 'uid_unrelated_user_b',
      email: 'userB@ufugaji.tz',
      emailVerified: false,
      reload: async () => {
        // User B is STILL unverified on Firebase servers even though User A clicked their link
        unrelatedUserB.emailVerified = false;
      },
      getIdToken: async () => {
        unrelatedTokenRefreshed = true;
        return 'should_not_run';
      }
    };

    const unrelatedRes = await runVerificationReturnReloadCheck({
      checkEmailVerification: () => checkFirebaseVerificationStatus(unrelatedUserB),
      rawReturnTo: '/profile',
      onNavigateVerified: () => {
        unrelatedNavigated = true;
      }
    });
    assert.equal(unrelatedRes.ok, true);
    assert.equal(unrelatedRes.verified, false);
    assert.equal(unrelatedTokenRefreshed, false);
    assert.equal(unrelatedNavigated, false, 'Unrelated signed-in account MUST NOT be activated');

    // Static check: no action codes, passwords, or ID tokens written to localStorage/sessionStorage
    const verifyEmailSrc = readWorkspaceFile('src/pages/VerifyEmail.tsx');
    const svcSrc = readWorkspaceFile('src/services/emailVerificationService.ts');
    const storageCallPattern = /\b(?:localStorage|sessionStorage)\s*\.\s*(?:getItem|setItem|removeItem|clear)\b/;
    assert(!storageCallPattern.test(verifyEmailSrc));
    assert(!storageCallPattern.test(svcSrc));
  }
);

registerTest(
  'UNIT_COMPONENT',
  '10. Existing resend cooldown and Firebase error handling (too-many-requests, network, unauthorized-continue-uri) remain intact',
  async () => {
    const t0 = 1_760_000_000_000;
    assert.equal(
      calculateResendCooldownRemainingSeconds(t0, t0),
      EMAIL_VERIFICATION_RESEND_COOLDOWN_SECONDS
    );
    assert.equal(calculateResendCooldownRemainingSeconds(t0, t0 + 30_000), 30);
    assert.equal(calculateResendCooldownRemainingSeconds(t0, t0 + 60_000), 0);

    const rateErr = classifyFirebaseEmailVerificationError({ code: 'auth/too-many-requests' });
    assert.equal(rateErr.isRateLimited, true);
    assert(rateErr.messageSw.includes('mara nyingi sana'));

    const netErr = classifyFirebaseEmailVerificationError({ code: 'auth/network-request-failed' });
    assert.equal(netErr.isNetworkError, true);

    const uriErr = classifyFirebaseEmailVerificationError({
      code: 'auth/unauthorized-continue-uri'
    });
    assert.equal(uriErr.code, 'auth/unauthorized-continue-uri');
    assert(uriErr.messageSw.includes('haijaidhinishwa') || uriErr.messageSw.includes('haujaidhinishwa'));

    // Resend button remains disabled during active cooldown
    const html = renderWithMemoryRouter(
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
          continueUrl: CANONICAL_PRODUCTION_VERIFY_EMAIL_URL,
          environment: 'production'
        }),
        logout: async () => {},
        cooldownSeconds: 60
      }),
      [{ pathname: '/verify-email', state: { verificationSent: true } }]
    );
    assert(html.includes('Tuma Tena Baada ya Sekunde 60'));
    assert(/id="verify-email-resend-btn"[^>]*disabled=""/.test(html));
  }
);

registerTest(
  'UNIT_COMPONENT',
  '11. Existing verified and unverified account routing remains unchanged (ProtectedRoute & VerifyEmail)',
  () => {
    // Verified user allowed on protected route
    const allowDecision = resolveProtectedRouteDecision({
      loading: false,
      firebaseAuthReady: true,
      hasFirebaseSession: true,
      emailVerified: true,
      location: { pathname: '/profile' }
    });
    assert.equal(allowDecision.action, 'ALLOW');

    // Unverified user routed to /verify-email with preserved returnTo
    const gateDecision = resolveProtectedRouteDecision({
      loading: false,
      firebaseAuthReady: true,
      hasFirebaseSession: true,
      emailVerified: false,
      location: { pathname: '/profile', search: '?section=farm' }
    });
    assert.equal(gateDecision.action, 'REDIRECT');
    if (gateDecision.action === 'REDIRECT') {
      assert.equal(gateDecision.to, '/verify-email?returnTo=%2Fprofile%3Fsection%3Dfarm');
    }

    // Already verified user visiting /verify-email redirects straight to safe returnTo
    const verifiedVerifyPageDecision = resolveVerifyEmailRouteDecision({
      loading: false,
      firebaseAuthReady: true,
      hasFirebaseSession: true,
      emailVerified: true,
      location: { search: '?returnTo=%2Fprofile' }
    });
    assert.equal(verifiedVerifyPageDecision.action, 'REDIRECT');
    if (verifiedVerifyPageDecision.action === 'REDIRECT') {
      assert.equal(verifiedVerifyPageDecision.to, '/profile');
    }
  }
);

registerTest(
  'MOCK_FIREBASE_API_INTEGRATION',
  '12. Existing Admin and account-linking verification enforcement remains intact (UI + HTTP 403 EMAIL_VERIFICATION_REQUIRED)',
  async () => {
    clearDaktariSecurityLogsAndRateLimits();
    clearTrustedServerUsers();

    // AdminRouteView blocks unverified user
    const adminHtml = renderWithMemoryRouter(
      React.createElement(
        AdminRouteView,
        {
          loading: false,
          firebaseAuthReady: true,
          adminStatusReady: true,
          hasFirebaseSession: true,
          emailVerified: false,
          isAdmin: true,
          userEmail: 'unverified.admin@ufugaji.tz',
          role: 'farmer'
        },
        React.createElement('div', null, 'SECRET_ADMIN_CONTENT')
      ),
      ['/admin']
    );
    assert(!adminHtml.includes('SECRET_ADMIN_CONTENT'));
    assert(adminHtml.includes('data-testid="admin-route-email-unverified"'));

    // Backend Admin Governance rejects unverified Admin token with HTTP 403 EMAIL_VERIFICATION_REQUIRED
    const govAdapter = new InMemoryPlatformAdminGovernanceTestAdapter();
    platformAdminGovernanceService.setPersistenceAdapter(govAdapter);

    const unverifiedUid = 'uid_c1_unverified_admin';
    const unverifiedToken = createSignedTestJwt({
      uid: unverifiedUid,
      sub: unverifiedUid,
      email: 'mkomwasaid53@gmail.com',
      email_verified: false
    });

    // Backend Account Linking rejects unverified user with HTTP 403 EMAIL_VERIFICATION_REQUIRED
    const mockDb = {
      doc: (p: string) => ({
        id: p.split('/').pop() || '',
        path: p,
        get: async () => ({ exists: false, id: '', data: () => undefined })
      }),
      collection: () => ({
        doc: (id: string) => ({
          id,
          path: id,
          get: async () => ({ exists: false, id, data: () => undefined })
        }),
        get: async () => ({ empty: true, size: 0, docs: [] })
      }),
      runTransaction: async (fn: any) => fn({ get: async () => ({ exists: false, data: () => undefined }) })
    };
    const linkAdapter = new DaktariFirestoreAdminPersistenceAdapter({
      firestore: mockDb as any,
      mode: 'INJECTED_CLIENT',
      projectId: 'ufugaji-update-test'
    });

    setTestOnlyIdTokenVerifier(async () => ({
      uid: unverifiedUid,
      sub: unverifiedUid,
      email: 'unverified@ufugaji.tz',
      email_verified: false,
      auth_time: Math.floor(Date.now() / 1000)
    }));
    setAuthenticatedUserAuthLookupForTesting(async (uid) => ({
      uid,
      email: 'unverified@ufugaji.tz',
      emailVerified: false,
      disabled: false
    }));
    setAuthenticatedUserFirestoreReaderForTesting(async (uid) => ({
      uid,
      email: 'unverified@ufugaji.tz',
      role: 'farmer',
      disabled: false,
      isSuspended: false
    }));

    const app = express();
    app.use(express.json());
    app.use('/api/admin/governance', createPlatformAdminGovernanceRouter());
    app.use(createDaktariAccountLinkRouter({ getAdapter: () => linkAdapter, nodeEnv: 'test' }));
    const server = app.listen(0);
    const addr = server.address() as any;
    const baseUrl = `http://127.0.0.1:${addr.port}`;

    try {
      const govRes = await httpRequest(baseUrl, 'GET', '/api/admin/governance/grants', {
        headers: { Authorization: `Bearer ${unverifiedToken}` }
      });
      assert.equal(govRes.status, 403);
      assert.equal(govRes.body.code, 'EMAIL_VERIFICATION_REQUIRED');

      const linkRes = await httpRequest(baseUrl, 'GET', '/api/daktari/me/professional', {
        headers: { Authorization: 'Bearer unverified_user_tok' }
      });
      assert.equal(linkRes.status, 403);
      assert.equal(linkRes.body.errorCode, 'EMAIL_VERIFICATION_REQUIRED');
    } finally {
      server.close();
      platformAdminGovernanceService.setPersistenceAdapter(null);
      setTestOnlyIdTokenVerifier(null);
      setAuthenticatedUserAuthLookupForTesting(null);
      setAuthenticatedUserFirestoreReaderForTesting(null);
      clearTrustedServerUsers();
      clearDaktariSecurityLogsAndRateLimits();
    }
  }
);

// ============================================================================
// RUNNER
// ============================================================================

async function run() {
  console.log('========================================================================');
  console.log('UFUGAJI UPDATE — EMAIL VERIFICATION CORRECTIVE 1 TEST SUITE (12)');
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
  console.log(`Category B — Mock Firebase / API Integration  : ${integrationPassed} passed, ${integrationFailed} failed`);
  console.log('Category C — Firebase Emulator Tests          : 0 executed (NOT EXECUTED)');
  console.log('Category D — Live Firebase / Email Delivery   : 0 executed (NOT EXECUTED)');
  console.log(`TOTAL EXECUTED                                : ${unitPassed + integrationPassed} passed, ${unitFailed + integrationFailed} failed`);
  console.log('------------------------------------------------------------------------');

  if (unitFailed > 0 || integrationFailed > 0) {
    process.exit(1);
  }
}

run().catch((err) => {
  console.error('Fatal test suite error:', err);
  process.exit(1);
});
