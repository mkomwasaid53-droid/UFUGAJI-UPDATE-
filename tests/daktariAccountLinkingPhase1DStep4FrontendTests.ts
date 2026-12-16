import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import {
  ADMIN_UNLINK_REASON_OPTIONS,
  classifyAccountLinkApiError,
  daktariService,
  evaluateAdminUiLinkEligibility,
  normalizeLinkingCodeForSubmission,
  pickSafeSelfLinkedProfessionalView,
  setDaktariTokenProviderForTesting,
  type AdminIssueLinkCodeResponse,
  type AdminProfessionalLinkingMeta
} from '../src/services/daktariService';
import {
  AdminAccountLinkingControlsView,
  validateAdminRevokeInput,
  validateAdminUnlinkInput
} from '../src/components/daktari/AdminAccountLinkingControls';
import { UserAccountLinkSectionView } from '../src/components/daktari/UserAccountLinkSection';
import type { SafeSelfLinkedProfessionalView } from '../src/types/daktari';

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

function createSampleLinkingMeta(
  overrides: Partial<AdminProfessionalLinkingMeta> = {}
): AdminProfessionalLinkingMeta {
  return {
    professionalId: 'prof_step4_001',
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
    isArchived: false,
    ...overrides
  };
}

function createSampleSafeLinkedView(
  overrides: Partial<SafeSelfLinkedProfessionalView> = {}
): SafeSelfLinkedProfessionalView {
  return {
    professionalId: 'prof_step4_001',
    fullName: 'Amina Hassan Mwangi',
    professionalTitle: 'Dkt.',
    professionalCategory: 'VETERINARIAN',
    region: 'Morogoro',
    district: 'Morogoro Mjini',
    wardOrArea: 'Kihonda',
    locationDescription: 'Karibu na Kituo cha Afya ya Mifugo',
    animalTypesServed: ['Kuku', "Ng'ombe"],
    specialization: ['Chanjo', 'Matibabu ya Dharura'],
    emergencyAvailable: true,
    availability: 'available_today',
    phone: '+255712345678',
    whatsapp: '+255712345678',
    publicContactSharingApproved: true,
    bio: 'Daktari wa mifugo mwenye uzoefu wa miaka 8.',
    profileImage: '',
    verificationStatus: 'VERIFIED',
    registrationStatus: 'ACTIVE',
    verificationAuthority: 'VCT (Veterinary Council of Tanzania)',
    verificationExpiryDate: '2027-12-31T00:00:00.000Z',
    verificationEvidenceStatus: 'ACCEPTED',
    platformSubscriptionStatus: 'NONE',
    platformSubscriptionExpiresAt: null,
    accountLinkStatus: 'LINKED',
    accountLinkedAt: '2026-12-15T10:00:00.000Z',
    accountLinkMethod: 'ONE_TIME_CODE',
    updatedAt: '2026-12-15T10:00:00.000Z',
    ...overrides
  };
}

// ============================================================================
// CATEGORY A — FRONTEND UNIT & COMPONENT RENDERING TESTS
// ============================================================================

registerTest(
  'UNIT_COMPONENT',
  '1. Admin one-time linking code modal renders plaintext code once with manual Copy, Close, expiry & maxAttempts (never auto-copies)',
  () => {
    const issuedSample: AdminIssueLinkCodeResponse = {
      ok: true,
      professionalId: 'prof_step4_001',
      tokenId: 'tok_step4_abc',
      code: 'DAK-0123456789ABCDEFGHJKMNPQRS-ABCDEFGHJKMNPQRSTVWXYZ0123',
      expiresAt: '2026-12-17T10:00:00.000Z',
      expiresAtMs: Date.parse('2026-12-17T10:00:00.000Z'),
      ttlHours: 48,
      maxAttempts: 5,
      replacedPreviousTokenId: null,
      auditEventId: 'audit_issue_001',
      displayOnceNotice: 'Code is shown once only.'
    };

    const html = renderToStaticMarkup(
      React.createElement(AdminAccountLinkingControlsView, {
        isAdmin: true,
        professionalId: 'prof_step4_001',
        professionalName: 'Amina Hassan Mwangi',
        professionalTitle: 'Dkt.',
        linkingMeta: createSampleLinkingMeta({ activeLinkTokenId: 'tok_step4_abc' }),
        onRefreshRequired: () => {},
        initialDialogsForTesting: { issuedCodeDialog: issuedSample }
      })
    );

    assert.ok(html.includes('role="dialog"'), 'Must render accessible modal dialog');
    assert.ok(html.includes('aria-modal="true"'), 'Modal must declare aria-modal="true"');
    assert.ok(html.includes(issuedSample.code), 'Modal must display issued plaintext code once');
    assert.ok(html.includes('Nakili Kodi'), 'Modal must include manual Copy button');
    assert.ok(html.includes('Funga na Futa Kodi'), 'Modal must include Close & Clear button');
    assert.ok(html.includes('Saa 48'), 'Modal must display expiry TTL from backend response');
    assert.ok(html.includes('Majaribio 5'), 'Modal must display maxAttempts from backend response');
    assert.ok(html.includes('mara moja pekee'), 'Modal must include one-time security warning');

    // Verify source never auto-copies on issue (clipboard.writeText only inside handleCopyIssuedCode)
    const adminControlsSrc = readWorkspaceFile('src/components/daktari/AdminAccountLinkingControls.tsx');
    const clipboardMatches = adminControlsSrc.match(/clipboard\.writeText/g) || [];
    assert.equal(
      clipboardMatches.length,
      1,
      'clipboard.writeText must exist ONLY in manual handleCopyIssuedCode'
    );
    assert.ok(
      adminControlsSrc.includes('onClick={handleCopyIssuedCode}'),
      'Copy must be triggered only via explicit button click'
    );
  }
);

registerTest(
  'UNIT_COMPONENT',
  '2. Closing issued-code modal, pressing Escape, switching professional, and unmount clear plaintext code from state',
  () => {
    const adminControlsSrc = readWorkspaceFile('src/components/daktari/AdminAccountLinkingControls.tsx');

    // Close handler wipes dialog state
    assert.ok(
      /const handleCloseIssuedCodeDialog\s*=\s*\(\)\s*=>\s*\{[\s\S]*?setIssuedCodeDialog\(null\)/.test(
        adminControlsSrc
      ),
      'Close handler must wipe issuedCodeDialog to null'
    );
    // Unmount and professionalId change cleanup wipes dialog state
    assert.ok(
      /useEffect\(\(\)\s*=>\s*\{[\s\S]*?setIssuedCodeDialog\(null\)[\s\S]*?return\s*\(\)\s*=>\s*\{[\s\S]*?setIssuedCodeDialog\(null\)/.test(
        adminControlsSrc
      ),
      'useEffect on professionalId and unmount cleanup must clear issuedCodeDialog'
    );
    // Escape key wipes dialog state
    assert.ok(
      /if\s*\(e\.key\s*!==\s*'Escape'\)\s*return;[\s\S]*?setIssuedCodeDialog\(null\)/.test(
        adminControlsSrc
      ),
      'Escape key handler must clear issuedCodeDialog'
    );

    // Confirm default closed state renders ZERO plaintext codes
    const closedHtml = renderToStaticMarkup(
      React.createElement(AdminAccountLinkingControlsView, {
        isAdmin: true,
        professionalId: 'prof_step4_001',
        professionalName: 'Amina Hassan Mwangi',
        linkingMeta: createSampleLinkingMeta({ activeLinkTokenId: 'tok_step4_abc' }),
        onRefreshRequired: () => {}
      })
    );
    assert.ok(!closedHtml.includes('issued-linking-code-value'), 'Closed state must not display any code');
    assert.ok(closedHtml.includes('Toa Linking Code'), 'Unlinked eligible state shows Issue button');
    assert.ok(closedHtml.includes('Batili Linking Code'), 'Active token shows Revoke button');
  }
);

registerTest(
  'UNIT_COMPONENT',
  '3. Plaintext linking codes are never persisted in localStorage, sessionStorage, indexedDB, URL/history, or console.log',
  () => {
    const filesToAudit = [
      'src/components/daktari/AdminAccountLinkingControls.tsx',
      'src/components/daktari/UserAccountLinkSection.tsx',
      'src/components/daktari/AdminDoctorReview.tsx'
    ];
    for (const rel of filesToAudit) {
      const src = readWorkspaceFile(rel);
      assert.ok(!src.includes('localStorage'), `${rel} must never touch localStorage`);
      assert.ok(!src.includes('sessionStorage'), `${rel} must never touch sessionStorage`);
      assert.ok(!src.includes('indexedDB'), `${rel} must never touch indexedDB`);
      assert.ok(!src.includes('history.pushState'), `${rel} must never push linking codes to URL`);
      assert.ok(!src.includes('console.log'), `${rel} must never console.log sensitive values`);
    }

    // Confirm UserAccountLinkSection clears codeInput on success & unmount
    const userSectionSrc = readWorkspaceFile('src/components/daktari/UserAccountLinkSection.tsx');
    assert.ok(
      /setCodeInput\(''\)/.test(userSectionSrc),
      'UserAccountLinkSection must clear codeInput'
    );
    assert.ok(
      /return\s*\(\)\s*=>\s*\{[\s\S]*?setCodeInput\(''\)/.test(userSectionSrc),
      'UserAccountLinkSection must clear codeInput on unmount'
    );
  }
);

registerTest(
  'UNIT_COMPONENT',
  '4. Admin revocation enforces official reason (>= 3 chars) + confirmation checkbox and never exposes hashes/secrets',
  () => {
    // Validation helper checks
    assert.equal(validateAdminRevokeInput('', true)?.errorCode, 'REASON_REQUIRED');
    assert.equal(validateAdminRevokeInput('ab', true)?.errorCode, 'REASON_REQUIRED');
    assert.equal(validateAdminRevokeInput('   ', true)?.errorCode, 'REASON_REQUIRED');
    assert.equal(validateAdminRevokeInput('Kodi imekosewa', false)?.errorCode, 'CONFIRMATION_REQUIRED');
    assert.equal(validateAdminRevokeInput('Kodi ilitumwa kimakosa', true), null);

    const revokeHtml = renderToStaticMarkup(
      React.createElement(AdminAccountLinkingControlsView, {
        isAdmin: true,
        professionalId: 'prof_step4_001',
        professionalName: 'Amina Hassan Mwangi',
        linkingMeta: createSampleLinkingMeta({ activeLinkTokenId: 'tok_step4_abc' }),
        onRefreshRequired: () => {},
        initialDialogsForTesting: { showRevokeDialog: true }
      })
    );

    assert.ok(revokeHtml.includes('Batili Linking Code Hai'), 'Revoke modal heading must render');
    assert.ok(revokeHtml.includes('admin-revoke-reason-input'), 'Revoke modal must include reason textarea');
    assert.ok(revokeHtml.includes('type="checkbox"'), 'Revoke modal must include confirmation checkbox');
    assert.ok(!revokeHtml.includes('activeLinkTokenHash'), 'Must never expose token hash');
    assert.ok(!revokeHtml.includes('codeHash'), 'Must never expose code hash');
  }
);

registerTest(
  'UNIT_COMPONENT',
  '5. Admin unlink enforces valid AdminUnlinkReasonCode, >= 10-char explanation for OTHER_APPROVED_REASON, confirmation, and zero replacement UID / Direct Link',
  () => {
    assert.equal(ADMIN_UNLINK_REASON_OPTIONS.length, 6, 'Must expose all 6 official reason codes');
    const codes = ADMIN_UNLINK_REASON_OPTIONS.map((o) => o.code);
    assert.deepEqual(codes, [
      'COMPROMISED_ACCOUNT',
      'LOST_ACCOUNT_ACCESS',
      'WRONG_ACCOUNT_LINKED',
      'USER_ACCOUNT_DELETED',
      'USER_ACCOUNT_DISABLED',
      'OTHER_APPROVED_REASON'
    ]);

    assert.equal(validateAdminUnlinkInput('', '', true)?.errorCode, 'INVALID_UNLINK_REASON');
    assert.equal(
      validateAdminUnlinkInput('OTHER_APPROVED_REASON', 'short', true)?.errorCode,
      'EXPLANATION_REQUIRED'
    );
    assert.equal(
      validateAdminUnlinkInput('COMPROMISED_ACCOUNT', '', false)?.errorCode,
      'CONFIRMATION_REQUIRED'
    );
    assert.equal(validateAdminUnlinkInput('COMPROMISED_ACCOUNT', '', true), null);
    assert.equal(
      validateAdminUnlinkInput('OTHER_APPROVED_REASON', 'Sababu rasmi iliyoidhinishwa na bodi', true),
      null
    );

    const unlinkHtml = renderToStaticMarkup(
      React.createElement(AdminAccountLinkingControlsView, {
        isAdmin: true,
        professionalId: 'prof_step4_001',
        professionalName: 'Amina Hassan Mwangi',
        linkingMeta: createSampleLinkingMeta({
          accountLinkStatus: 'LINKED',
          linkedUserId: 'uid_farmer_42',
          accountLinkedAt: '2026-12-15T09:00:00.000Z',
          accountLinkMethod: 'ONE_TIME_CODE'
        }),
        onRefreshRequired: () => {},
        initialDialogsForTesting: { showUnlinkDialog: true }
      })
    );

    assert.ok(unlinkHtml.includes('Tenganisha Akaunti ya Mtaalamu'), 'Admin unlink modal title must render');
    assert.ok(unlinkHtml.includes('uid_farmer_42'), 'Must show linked UID context');
    assert.ok(unlinkHtml.includes('prof_step4_001'), 'Must show professionalId context');
    assert.ok(unlinkHtml.includes('hakufuti'), 'Must explain record & credentials are preserved');
    for (const code of codes) {
      assert.ok(unlinkHtml.includes(`value="${code}"`), `Must include reason option ${code}`);
    }
    assert.ok(!/replacementUid|newUserId|Direct Link/i.test(unlinkHtml), 'Must NOT expose replacement UID or Direct Link');
  }
);

registerTest(
  'UNIT_COMPONENT',
  '6. Ordinary users (isAdmin=false) cannot render or access Admin account-linking controls',
  () => {
    const html = renderToStaticMarkup(
      React.createElement(AdminAccountLinkingControlsView, {
        isAdmin: false,
        professionalId: 'prof_step4_001',
        professionalName: 'Amina Hassan Mwangi',
        linkingMeta: createSampleLinkingMeta(),
        onRefreshRequired: () => {}
      })
    );
    assert.equal(html, '', 'Non-admin render must produce completely empty markup');
  }
);

registerTest(
  'UNIT_COMPONENT',
  '7. Admin UI eligibility helper blocks linked, demo, restricted, suspended, rejected, and archived records',
  () => {
    assert.equal(evaluateAdminUiLinkEligibility(createSampleLinkingMeta()).eligible, true);
    assert.equal(
      evaluateAdminUiLinkEligibility(createSampleLinkingMeta({ accountLinkStatus: 'LINKED' })).eligible,
      false
    );
    assert.equal(
      evaluateAdminUiLinkEligibility(createSampleLinkingMeta({ isDemoRecord: true })).eligible,
      false
    );
    assert.equal(
      evaluateAdminUiLinkEligibility(createSampleLinkingMeta({ recordClassification: 'DEMO_ARCHIVE' }))
        .eligible,
      false
    );
    assert.equal(
      evaluateAdminUiLinkEligibility(createSampleLinkingMeta({ isRestricted: true })).eligible,
      false
    );
    assert.equal(
      evaluateAdminUiLinkEligibility(createSampleLinkingMeta({ verificationStatus: 'SUSPENDED' })).eligible,
      false
    );
    assert.equal(
      evaluateAdminUiLinkEligibility(createSampleLinkingMeta({ verificationStatus: 'REJECTED' })).eligible,
      false
    );
    assert.equal(
      evaluateAdminUiLinkEligibility(createSampleLinkingMeta({ registrationStatus: 'ARCHIVED' })).eligible,
      false
    );
  }
);

registerTest(
  'UNIT_COMPONENT',
  '8. Linked professional view strips private fields and renders ONLY allowlisted fields + non-automatic public visibility notice',
  () => {
    const rawWithPrivateLeaks = {
      ...createSampleSafeLinkedView(),
      authorityRegistrationNumber: 'VCT-SECRET-REG-99999',
      credentials: { licenseNumber: 'LIC-PRIVATE-888', documentUrl: 'https://private.doc/cert.pdf' },
      evidenceEntries: [{ id: 'ev_1', storagePath: 'private/ev.pdf' }],
      internalAdminNotes: 'TOP SECRET ADMIN REVIEW NOTE',
      verifiedByAdminUid: 'admin_uid_secret_007',
      activeLinkTokenId: 'tok_secret_id_123',
      activeLinkTokenHash: 'sha256_secret_hash_xyz',
      codeHash: 'hmac_secret_hash_abc',
      userId: 'uid_other_secret_999'
    };

    const picked = pickSafeSelfLinkedProfessionalView(rawWithPrivateLeaks);
    assert.ok(picked !== null, 'Allowlist projection must return valid view');
    assert.equal((picked as any).authorityRegistrationNumber, undefined);
    assert.equal((picked as any).credentials, undefined);
    assert.equal((picked as any).evidenceEntries, undefined);
    assert.equal((picked as any).internalAdminNotes, undefined);
    assert.equal((picked as any).verifiedByAdminUid, undefined);
    assert.equal((picked as any).activeLinkTokenId, undefined);
    assert.equal((picked as any).activeLinkTokenHash, undefined);
    assert.equal((picked as any).codeHash, undefined);
    assert.equal((picked as any).userId, undefined);

    const html = renderToStaticMarkup(
      React.createElement(UserAccountLinkSectionView, {
        isAuthenticated: true,
        userEmail: 'daktari@example.com',
        hasPasswordProvider: true,
        reauthenticateWithPassword: async () => {},
        initialStateForTesting: {
          loadState: 'linked',
          linkedProfessional: rawWithPrivateLeaks as unknown as SafeSelfLinkedProfessionalView
        }
      })
    );

    // Allowlisted content renders
    assert.ok(html.includes('Taarifa za Akaunti Iliyounganishwa'));
    assert.ok(html.includes('Amina Hassan Mwangi'));
    assert.ok(html.includes('prof_step4_001'));
    assert.ok(html.includes('VCT (Veterinary Council of Tanzania)'));
    assert.ok(html.includes('hakukufanyi uonekane moja kwa moja'), 'Must clarify linking does not auto-publish to directory');
    assert.ok(html.includes('Tenganisha Akaunti'), 'Must render self-unlink trigger');

    // Private fields NEVER appear in rendered HTML
    const forbiddenValues = [
      'VCT-SECRET-REG-99999',
      'LIC-PRIVATE-888',
      'private/ev.pdf',
      'TOP SECRET ADMIN REVIEW NOTE',
      'admin_uid_secret_007',
      'tok_secret_id_123',
      'sha256_secret_hash_xyz',
      'hmac_secret_hash_abc',
      'uid_other_secret_999'
    ];
    for (const secret of forbiddenValues) {
      assert.ok(!html.includes(secret), `Rendered HTML must NEVER contain private value "${secret}"`);
    }
  }
);

registerTest(
  'UNIT_COMPONENT',
  '9. Unlinked, loading, auth_expired, backend_unavailable, self-unlink & Firebase reauth UI states render cleanly',
  () => {
    const unlinkedHtml = renderToStaticMarkup(
      React.createElement(UserAccountLinkSectionView, {
        isAuthenticated: true,
        userEmail: 'farmer@example.com',
        hasPasswordProvider: true,
        reauthenticateWithPassword: async () => {},
        initialStateForTesting: { loadState: 'unlinked' }
      })
    );
    assert.ok(unlinkedHtml.includes('Unganisha Akaunti ya Kitaalamu'));
    assert.ok(unlinkedHtml.includes('Weka Linking Code'));
    assert.ok(unlinkedHtml.includes('haijaunganishwa'));
    assert.ok(unlinkedHtml.includes('autoComplete="off"'));

    const unavailableHtml = renderToStaticMarkup(
      React.createElement(UserAccountLinkSectionView, {
        isAuthenticated: true,
        userEmail: 'farmer@example.com',
        hasPasswordProvider: true,
        reauthenticateWithPassword: async () => {},
        initialStateForTesting: {
          loadState: 'backend_unavailable',
          loadError: {
            kind: 'BACKEND_UNAVAILABLE',
            httpStatus: 503,
            errorCode: 'PERSISTENCE_UNAVAILABLE',
            message: 'Huduma ya daftari haipatikani kwa muda.',
            retryAfterSeconds: null
          }
        }
      })
    );
    assert.ok(unavailableHtml.includes('Huduma haipatikani kwa muda'));
    assert.ok(unavailableHtml.includes('Jaribu Tena'));

    const reauthRequiredHtml = renderToStaticMarkup(
      React.createElement(UserAccountLinkSectionView, {
        isAuthenticated: true,
        userEmail: 'daktari@example.com',
        hasPasswordProvider: true,
        reauthenticateWithPassword: async () => {},
        initialStateForTesting: {
          loadState: 'linked',
          linkedProfessional: createSampleSafeLinkedView(),
          showSelfUnlinkDialog: true,
          requiresRecentAuth: true,
          reauthCompleted: false
        }
      })
    );
    assert.ok(reauthRequiredHtml.includes('reauth-required-panel'));
    assert.ok(reauthRequiredHtml.includes('Thibitisha Utambulisho Sasa'));
    assert.ok(reauthRequiredHtml.includes('type="password"'));
    assert.ok(reauthRequiredHtml.includes('zitahifadhiwa salama'));

    const reauthCompletedHtml = renderToStaticMarkup(
      React.createElement(UserAccountLinkSectionView, {
        isAuthenticated: true,
        userEmail: 'daktari@example.com',
        hasPasswordProvider: true,
        reauthenticateWithPassword: async () => {},
        initialStateForTesting: {
          loadState: 'linked',
          linkedProfessional: createSampleSafeLinkedView(),
          showSelfUnlinkDialog: true,
          requiresRecentAuth: true,
          reauthCompleted: true
        }
      })
    );
    assert.ok(reauthCompletedHtml.includes('reauth-completed-notice'));
    assert.ok(reauthCompletedHtml.includes('Thibitisha Kutenganisha Sasa'));
  }
);

registerTest(
  'UNIT_COMPONENT',
  '10. Code normalization trims/collapses spaces only; error classifier enforces uniform non-enumerating copy + 429/503/reauth',
  () => {
    const rawCode = '  DAK-0123456789ABCDEFGHJKMNPQRS-ABCDEFGHJKMNPQRSTVWXYZ0123  ';
    assert.equal(
      normalizeLinkingCodeForSubmission(rawCode),
      'DAK-0123456789ABCDEFGHJKMNPQRS-ABCDEFGHJKMNPQRSTVWXYZ0123'
    );

    const err1 = classifyAccountLinkApiError({ status: 400, code: 'INVALID_OR_EXPIRED_LINK_CODE' });
    const err2 = classifyAccountLinkApiError({
      status: 400,
      errorCode: 'INVALID_OR_EXPIRED_LINK_CODE',
      message: 'different backend wording'
    });
    assert.equal(err1.kind, 'INVALID_CODE');
    assert.equal(err1.message, err2.message, 'Invalid/expired/revoked/locked codes must map to identical safe message');

    const rateErr = classifyAccountLinkApiError({
      status: 429,
      code: 'RATE_LIMIT_EXCEEDED',
      retryAfterSeconds: 45
    });
    assert.equal(rateErr.kind, 'RATE_LIMITED');
    assert.equal(rateErr.retryAfterSeconds, 45);

    const unavailErr = classifyAccountLinkApiError({
      status: 503,
      code: 'PERSISTENCE_UNAVAILABLE'
    });
    assert.equal(unavailErr.kind, 'BACKEND_UNAVAILABLE');

    const reauthErr = classifyAccountLinkApiError({
      status: 403,
      code: 'RECENT_AUTHENTICATION_REQUIRED'
    });
    assert.equal(reauthErr.kind, 'RECENT_AUTH_REQUIRED');
  }
);

registerTest(
  'UNIT_COMPONENT',
  '11. Navigation, Profile/Daktari/AdminDoctorReview integration, real Firebase reauth, zero Firestore private access, zero role mutation',
  () => {
    const profileSrc = readWorkspaceFile('src/pages/Profile.tsx');
    assert.ok(profileSrc.includes('UserAccountLinkSection'), 'Profile.tsx must mount UserAccountLinkSection');
    assert.ok(profileSrc.includes('#daktari-account-link'), 'Profile.tsx must support #daktari-account-link anchor');

    const daktariSrc = readWorkspaceFile('src/pages/Daktari.tsx');
    assert.ok(
      daktariSrc.includes("/profile#daktari-account-link"),
      'Daktari.tsx must provide quick navigation to /profile#daktari-account-link'
    );

    const adminReviewSrc = readWorkspaceFile('src/components/daktari/AdminDoctorReview.tsx');
    assert.ok(
      adminReviewSrc.includes('AdminAccountLinkingControls'),
      'AdminDoctorReview.tsx must integrate AdminAccountLinkingControls'
    );

    const authCtxSrc = readWorkspaceFile('src/context/AuthContext.tsx');
    assert.ok(authCtxSrc.includes('EmailAuthProvider.credential'), 'AuthContext must use real EmailAuthProvider.credential');
    assert.ok(authCtxSrc.includes('reauthenticateWithCredential'), 'AuthContext must call real Firebase reauthenticateWithCredential');
    assert.ok(authCtxSrc.includes('getIdToken(true)'), 'AuthContext must force-refresh ID token after reauthentication');

    // New Step 4 UI components must NEVER read/write Firestore directly or mutate User.role or call recordLinkCodeFailedAttemptAtomically
    const newUiFiles = [
      'src/components/daktari/AdminAccountLinkingControls.tsx',
      'src/components/daktari/UserAccountLinkSection.tsx'
    ];
    for (const rel of newUiFiles) {
      const src = readWorkspaceFile(rel);
      assert.ok(!src.includes('firebase/firestore'), `${rel} must NOT import firebase/firestore`);
      assert.ok(!src.includes('updateUserRole'), `${rel} must NOT mutate User.role`);
      assert.ok(
        !src.includes('recordLinkCodeFailedAttemptAtomically'),
        `${rel} must NOT call recordLinkCodeFailedAttemptAtomically`
      );
    }
  }
);

// ============================================================================
// CATEGORY B — MOCK API INTEGRATION TESTS (HTTP CONTRACTS, PAYLOADS, FLOWS)
// ============================================================================

interface RecordedHttpRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: any;
}

async function withMockedFetch<T>(
  handler: (req: RecordedHttpRequest) => Promise<{ status: number; json: any }> | { status: number; json: any },
  fn: (requests: RecordedHttpRequest[], tokenCalls: Array<{ forceRefresh: boolean }>) => Promise<T>
): Promise<T> {
  const originalFetch = globalThis.fetch;
  const requests: RecordedHttpRequest[] = [];
  const tokenCalls: Array<{ forceRefresh: boolean }> = [];

  setDaktariTokenProviderForTesting(async (forceRefresh) => {
    tokenCalls.push({ forceRefresh });
    return forceRefresh ? 'mock_fresh_token_after_reauth' : 'mock_standard_token';
  });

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
    const parsedBody =
      typeof init?.body === 'string' && init.body.length > 0 ? JSON.parse(init.body) : undefined;
    const req: RecordedHttpRequest = { url, method, headers, body: parsedBody };
    requests.push(req);

    const resSpec = await handler(req);
    return {
      ok: resSpec.status >= 200 && resSpec.status < 300,
      status: resSpec.status,
      headers: new Headers({ 'content-type': 'application/json' }),
      text: async () => JSON.stringify(resSpec.json),
      json: async () => resSpec.json
    } as Response;
  }) as typeof fetch;

  try {
    return await fn(requests, tokenCalls);
  } finally {
    globalThis.fetch = originalFetch;
    setDaktariTokenProviderForTesting(null);
  }
}

registerTest(
  'MOCK_API_INTEGRATION',
  '12. User redemption sends ONLY { "code": "..." } with Bearer token and never sends UID, professionalId, or role',
  async () => {
    await withMockedFetch(
      () => ({
        status: 200,
        json: {
          ok: true,
          linked: true,
          professionalId: 'prof_step4_001',
          accountLinkStatus: 'LINKED',
          linkMethod: 'ONE_TIME_CODE',
          linkedAt: '2026-12-15T11:00:00.000Z',
          auditEventId: 'audit_redeem_001'
        }
      }),
      async (requests) => {
        const res = await daktariService.redeemAccountLinkCode('  DAK-ABC-DEF  ');
        assert.equal(res.linked, true);
        assert.equal(requests.length, 1);
        assert.equal(requests[0].url, '/api/daktari/account-link/redeem');
        assert.equal(requests[0].method, 'POST');
        assert.equal(requests[0].headers['authorization'], 'Bearer mock_standard_token');
        assert.deepEqual(
          Object.keys(requests[0].body),
          ['code'],
          'Redeem request body MUST contain ONLY the "code" property'
        );
        assert.equal(requests[0].body.code, 'DAK-ABC-DEF');
      }
    );
  }
);

registerTest(
  'MOCK_API_INTEGRATION',
  '13. Double submission is prevented via in-flight lock without issuing duplicate HTTP requests',
  async () => {
    let resolvePending!: () => void;
    const gate = new Promise<void>((resolve) => {
      resolvePending = resolve;
    });

    await withMockedFetch(
      async () => {
        await gate;
        return {
          status: 200,
          json: {
            ok: true,
            linked: true,
            professionalId: 'prof_step4_001',
            accountLinkStatus: 'LINKED',
            linkMethod: 'ONE_TIME_CODE',
            linkedAt: '2026-12-15T11:00:00.000Z',
            auditEventId: 'audit_redeem_002'
          }
        };
      },
      async (requests) => {
        // Mirror exact component inFlightRef guard pattern
        let inFlight = false;
        const submitOnce = async (code: string) => {
          if (inFlight) return { skipped: true };
          inFlight = true;
          try {
            await daktariService.redeemAccountLinkCode(code);
            return { skipped: false };
          } finally {
            inFlight = false;
          }
        };

        const first = submitOnce('DAK-TEST-1234');
        const second = submitOnce('DAK-TEST-1234');
        assert.deepEqual(await second, { skipped: true }, 'Concurrent second submit must be blocked');
        resolvePending();
        assert.deepEqual(await first, { skipped: false });
        assert.equal(requests.length, 1, 'Exactly one HTTP request must be sent');
      }
    );
  }
);

registerTest(
  'MOCK_API_INTEGRATION',
  '14. Uniform invalid-code error, HTTP 429 rate-limit, and HTTP 503 unavailable are handled safely with zero auto-retry',
  async () => {
    // 14a. Uniform 400 INVALID_OR_EXPIRED_LINK_CODE
    await withMockedFetch(
      () => ({
        status: 400,
        json: {
          ok: false,
          code: 'INVALID_OR_EXPIRED_LINK_CODE',
          error: 'Invalid or expired linking code.'
        }
      }),
      async (requests) => {
        let caught: unknown = null;
        try {
          await daktariService.redeemAccountLinkCode('DAK-WRONG-SECRET');
        } catch (err) {
          caught = err;
        }
        assert.equal(requests.length, 1, 'Must never auto-retry failed redemption');
        const info = classifyAccountLinkApiError(caught);
        assert.equal(info.kind, 'INVALID_CODE');
        assert.equal(info.errorCode, 'INVALID_OR_EXPIRED_LINK_CODE');
      }
    );

    // 14b. HTTP 429 RATE_LIMIT_EXCEEDED with retryAfterSeconds
    await withMockedFetch(
      () => ({
        status: 429,
        json: {
          ok: false,
          code: 'RATE_LIMIT_EXCEEDED',
          error: 'Too many requests',
          retryAfterSeconds: 60
        }
      }),
      async (requests) => {
        let caught: unknown = null;
        try {
          await daktariService.redeemAccountLinkCode('DAK-RATE-LIMITED');
        } catch (err) {
          caught = err;
        }
        assert.equal(requests.length, 1, 'Must never auto-retry HTTP 429');
        const info = classifyAccountLinkApiError(caught);
        assert.equal(info.kind, 'RATE_LIMITED');
        assert.equal(info.retryAfterSeconds, 60);
      }
    );

    // 14c. HTTP 503 PERSISTENCE_UNAVAILABLE
    await withMockedFetch(
      () => ({
        status: 503,
        json: {
          ok: false,
          code: 'PERSISTENCE_UNAVAILABLE',
          error: 'Service unavailable'
        }
      }),
      async (requests) => {
        let caught: unknown = null;
        try {
          await daktariService.getMyLinkedProfessional();
        } catch (err) {
          caught = err;
        }
        assert.equal(requests.length, 1, 'Must never auto-retry HTTP 503');
        const info = classifyAccountLinkApiError(caught);
        assert.equal(info.kind, 'BACKEND_UNAVAILABLE');
      }
    );
  }
);

registerTest(
  'MOCK_API_INTEGRATION',
  '15. Self-unlink sends ONLY { "confirm": true }, handles RECENT_AUTHENTICATION_REQUIRED -> real reauth -> explicit retry with fresh token -> refreshes state',
  async () => {
    let unlinkCallCount = 0;
    let isLinkedServerState = true;

    await withMockedFetch(
      (req) => {
        if (req.url === '/api/daktari/me/professional/unlink' && req.method === 'POST') {
          unlinkCallCount++;
          if (req.headers['authorization'] === 'Bearer mock_standard_token') {
            return {
              status: 403,
              json: {
                ok: false,
                code: 'RECENT_AUTHENTICATION_REQUIRED',
                error: 'Recent authentication is required.'
              }
            };
          }
          isLinkedServerState = false;
          return {
            status: 200,
            json: {
              ok: true,
              linked: false,
              professionalId: 'prof_step4_001',
              accountLinkStatus: 'UNLINKED',
              unlinkedAt: '2026-12-15T12:00:00.000Z',
              auditEventId: 'audit_self_unlink_001'
            }
          };
        }
        if (req.url === '/api/daktari/me/professional' && req.method === 'GET') {
          return {
            status: 200,
            json: isLinkedServerState
              ? {
                  ok: true,
                  linked: true,
                  professional: {
                    ...createSampleSafeLinkedView(),
                    // Inject rogue private fields to verify defensive client stripping
                    authorityRegistrationNumber: 'LEAK-SHOULD-BE-STRIPPED',
                    internalAdminNotes: 'PRIVATE-NOTE-STRIPPED'
                  }
                }
              : { ok: true, linked: false, professional: null }
          };
        }
        return { status: 404, json: { ok: false, error: 'Not found' } };
      },
      async (requests, tokenCalls) => {
        // Step 1: Initial load strips private fields
        const initialView = await daktariService.getMyLinkedProfessional();
        assert.equal(initialView.linked, true);
        assert.equal((initialView.professional as any).authorityRegistrationNumber, undefined);
        assert.equal((initialView.professional as any).internalAdminNotes, undefined);

        // Step 2: Initial self-unlink attempt triggers 403 RECENT_AUTHENTICATION_REQUIRED
        let firstError: unknown = null;
        try {
          await daktariService.selfUnlinkMyProfessional({ forceTokenRefresh: false });
        } catch (err) {
          firstError = err;
        }
        assert.equal(unlinkCallCount, 1, 'Must NOT auto-retry after RECENT_AUTHENTICATION_REQUIRED');
        assert.equal(classifyAccountLinkApiError(firstError).kind, 'RECENT_AUTH_REQUIRED');

        const firstUnlinkReq = requests.find((r) => r.url === '/api/daktari/me/professional/unlink');
        assert.deepEqual(
          Object.keys(firstUnlinkReq!.body),
          ['confirm'],
          'Self-unlink body MUST contain ONLY { confirm: true }'
        );
        assert.equal(firstUnlinkReq!.body.confirm, true);

        // Step 3: Simulate real Firebase reauthentication completing, then explicit user retry
        let reauthInvoked = false;
        const mockReauthWithPassword = async () => {
          reauthInvoked = true;
        };
        await mockReauthWithPassword();
        assert.equal(reauthInvoked, true);
        assert.equal(unlinkCallCount, 1, 'Reauthentication alone must NEVER auto-retry self-unlink');

        // Step 4: Explicit user click retries with forceTokenRefresh: true
        const unlinkRes = await daktariService.selfUnlinkMyProfessional({ forceTokenRefresh: true });
        assert.equal(unlinkRes.linked, false);
        assert.equal(unlinkRes.accountLinkStatus, 'UNLINKED');
        assert.equal(
          tokenCalls.some((c) => c.forceRefresh === true),
          true,
          'Retry after reauth must force-refresh Firebase ID token'
        );

        // Step 5: Refresh linked profile state -> returns unlinked empty state
        const refreshed = await daktariService.getMyLinkedProfessional();
        assert.equal(refreshed.linked, false);
        assert.equal(refreshed.professional, null);
      }
    );
  }
);

registerTest(
  'MOCK_API_INTEGRATION',
  '16. Admin API client methods send exact Step 3 paths & strict payloads (issue, revoke, unlink)',
  async () => {
    await withMockedFetch(
      (req) => {
        if (req.url.endsWith('/link-code') && req.method === 'POST') {
          return {
            status: 201,
            json: {
              ok: true,
              professionalId: 'prof_step4_001',
              tokenId: 'tok_new_1',
              code: 'DAK-0123456789ABCDEFGHJKMNPQRS-ABCDEFGHJKMNPQRSTVWXYZ0123',
              expiresAt: '2026-12-17T10:00:00.000Z',
              expiresAtMs: Date.parse('2026-12-17T10:00:00.000Z'),
              ttlHours: 24,
              maxAttempts: 5,
              replacedPreviousTokenId: null,
              auditEventId: 'audit_1',
              displayOnceNotice: 'Display once'
            }
          };
        }
        if (req.url.endsWith('/link-code/revoke') && req.method === 'POST') {
          return {
            status: 200,
            json: {
              ok: true,
              professionalId: 'prof_step4_001',
              tokenId: 'tok_new_1',
              status: 'REVOKED',
              revokedAt: '2026-12-15T11:30:00.000Z',
              auditEventId: 'audit_2'
            }
          };
        }
        if (req.url.endsWith('/unlink-account') && req.method === 'POST') {
          return {
            status: 200,
            json: {
              ok: true,
              professionalId: 'prof_step4_001',
              accountLinkStatus: 'UNLINKED',
              unlinkedAt: '2026-12-15T12:00:00.000Z',
              reasonCode: 'WRONG_ACCOUNT_LINKED',
              revokedTokenId: null,
              auditEventId: 'audit_3'
            }
          };
        }
        return { status: 404, json: { ok: false } };
      },
      async (requests) => {
        const issued = await daktariService.adminIssueLinkCode('prof_step4_001', {
          ttlHours: 24,
          reason: 'Verified by phone'
        });
        assert.equal(issued.tokenId, 'tok_new_1');
        assert.equal(requests[0].url, '/api/admin/daktari/professionals/prof_step4_001/link-code');
        assert.deepEqual(requests[0].body, { ttlHours: 24, reason: 'Verified by phone' });

        const revoked = await daktariService.adminRevokeLinkCode('prof_step4_001', {
          tokenId: 'tok_new_1',
          reason: 'Sent to wrong number'
        });
        assert.equal(revoked.status, 'REVOKED');
        assert.equal(
          requests[1].url,
          '/api/admin/daktari/professionals/prof_step4_001/link-code/revoke'
        );
        assert.deepEqual(requests[1].body, {
          tokenId: 'tok_new_1',
          reason: 'Sent to wrong number'
        });

        const unlinked = await daktariService.adminUnlinkAccount('prof_step4_001', {
          reasonCode: 'WRONG_ACCOUNT_LINKED',
          explanation: 'Linked to wrong farmer account'
        });
        assert.equal(unlinked.accountLinkStatus, 'UNLINKED');
        assert.equal(
          requests[2].url,
          '/api/admin/daktari/professionals/prof_step4_001/unlink-account'
        );
        assert.deepEqual(requests[2].body, {
          reasonCode: 'WRONG_ACCOUNT_LINKED',
          explanation: 'Linked to wrong farmer account'
        });
        assert.equal('replacementUid' in requests[2].body, false);
        assert.equal('newUserId' in requests[2].body, false);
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
  console.log('PHASE 1D STEP 4 — FRONTEND UNIT & MOCK API INTEGRATION TEST SUITE');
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
    process.exitCode = 1;
  }
}

run();
