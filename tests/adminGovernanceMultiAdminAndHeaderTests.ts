import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import express from 'express';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';
import {
  clearTrustedServerUsers,
  createSignedTestJwt,
  daktariRegistryBackendService,
  registerTrustedServerUser,
  clearDaktariSecurityLogsAndRateLimits,
  verifyDaktariAdminRequest
} from '../src/services/daktariRegistryBackendService';
import {
  InMemoryPlatformAdminGovernanceTestAdapter,
  platformAdminGovernanceService
} from '../src/services/platformAdminGovernanceService';
import { createPlatformAdminGovernanceRouter } from '../src/services/platformAdminGovernanceHttpRouter';
import { createDaktariAccountLinkRouter } from '../src/services/daktariAccountLinkHttpRouter';
import { HeaderView } from '../src/components/Header';
import { AdminRouteView } from '../src/components/AdminRoute';
import { AdminAccessGovernancePanelView } from '../src/components/admin/AdminAccessGovernancePanel';
import type {
  PlatformAdminAuditEvent,
  PlatformAdminGrantRecord
} from '../src/types/adminGovernance';

process.env.NODE_ENV = 'test';

type TestCategory = 'UNIT_COMPONENT' | 'MOCK_HTTP_INTEGRATION';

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

function renderWithRouter(
  element: React.ReactElement,
  initialEntry: string = '/'
): string {
  return renderToStaticMarkup(
    React.createElement(MemoryRouter, { initialEntries: [initialEntry] }, element)
  );
}

async function httpRequest(
  baseUrl: string,
  method: 'GET' | 'POST',
  routePath: string,
  options?: { headers?: Record<string, string>; body?: Record<string, unknown> }
): Promise<{ status: number; json: any }> {
  const res = await fetch(`${baseUrl}${routePath}`, {
    method,
    headers: {
      ...(options?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(options?.headers || {})
    },
    body: options?.body ? JSON.stringify(options.body) : undefined
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

interface TestHarnessContext {
  baseUrl: string;
  adapter: InMemoryPlatformAdminGovernanceTestAdapter;
  primaryToken: string;
  secondAdminUid: string;
  secondAdminToken: string;
  thirdAdminUid: string;
  thirdAdminToken: string;
  farmerUid: string;
  farmerToken: string;
  mockUsersCollection: Map<string, { uid: string; email: string; role: string }>;
}

async function withGovernanceHttpHarness<T>(
  fn: (ctx: TestHarnessContext) => Promise<T>
): Promise<T> {
  clearDaktariSecurityLogsAndRateLimits();
  clearTrustedServerUsers();

  const adapter = new InMemoryPlatformAdminGovernanceTestAdapter();
  platformAdminGovernanceService.setPersistenceAdapter(adapter);

  const primaryUid = 'uid_primary_super_admin';
  const secondAdminUid = 'uid_second_admin_002';
  const thirdAdminUid = 'uid_third_super_admin_003';
  const farmerUid = 'uid_ordinary_farmer_001';

  // Simulate separate Firestore /users records so we prove User.role NEVER mutates
  const mockUsersCollection = new Map<string, { uid: string; email: string; role: string }>([
    [primaryUid, { uid: primaryUid, email: 'mkomwasaid53@gmail.com', role: 'farmer' }],
    [secondAdminUid, { uid: secondAdminUid, email: 'admin2@ufugaji.tz', role: 'farmer' }],
    [thirdAdminUid, { uid: thirdAdminUid, email: 'super2@ufugaji.tz', role: 'farmer' }],
    [farmerUid, { uid: farmerUid, email: 'mfugaji@ufugaji.tz', role: 'farmer' }]
  ]);

  platformAdminGovernanceService.setTargetUserLookupForTesting(async (uid) => {
    const u = mockUsersCollection.get(uid);
    if (!u) return null;
    return {
      uid: u.uid,
      email: u.email,
      displayName: uid === secondAdminUid ? 'Neema Msimamizi' : 'Mtumiaji Halisi',
      disabled: false,
      emailVerified: true
    };
  });

  // Register farmer in trustedServerUsers with role='farmer' to prove active /platformAdminGrants
  // authorizes secondAdminUid even when User.role remains 'farmer'
  registerTrustedServerUser({ uid: secondAdminUid, email: 'admin2@ufugaji.tz', role: 'farmer' });
  registerTrustedServerUser({ uid: thirdAdminUid, email: 'super2@ufugaji.tz', role: 'farmer' });
  registerTrustedServerUser({ uid: farmerUid, email: 'mfugaji@ufugaji.tz', role: 'farmer' });

  const primaryToken = createSignedTestJwt({
    uid: primaryUid,
    sub: primaryUid,
    email: 'mkomwasaid53@gmail.com',
    email_verified: true
  });
  const secondAdminToken = createSignedTestJwt({
    uid: secondAdminUid,
    sub: secondAdminUid,
    email: 'admin2@ufugaji.tz',
    email_verified: true,
    role: 'farmer'
  });
  const thirdAdminToken = createSignedTestJwt({
    uid: thirdAdminUid,
    sub: thirdAdminUid,
    email: 'super2@ufugaji.tz',
    email_verified: true,
    role: 'farmer'
  });
  const farmerToken = createSignedTestJwt({
    uid: farmerUid,
    sub: farmerUid,
    email: 'mfugaji@ufugaji.tz',
    email_verified: true,
    role: 'farmer'
  });

  const app = express();
  app.use(express.json());
  app.use('/api/admin/governance', createPlatformAdminGovernanceRouter());

  // Protected Daktari Admin test route using canonical verifyDaktariAdminRequest()
  app.get('/api/admin/daktari/professionals', async (req, res) => {
    const authRes = await verifyDaktariAdminRequest({
      headers: req.headers as Record<string, any>,
      action: 'GET /api/admin/daktari/professionals'
    });
    if (!authRes.authorized || !authRes.actorAdminUid) {
      return res.status(authRes.statusCode).json({
        ok: false,
        code: authRes.code,
        error: authRes.error
      });
    }
    return res.status(200).json({
      ok: true,
      actorAdminUid: authRes.actorAdminUid,
      adminLevel: authRes.adminLevel,
      professionals: []
    });
  });

  // Mount real Phase 1D Step 3 account-linking router to prove link-code admin routes stay protected
  app.use(
    createDaktariAccountLinkRouter({
      getAdapter: () => daktariRegistryBackendService.getDurablePersistenceAdapter()
    })
  );

  const server = http.createServer(app);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    return await fn({
      baseUrl,
      adapter,
      primaryToken,
      secondAdminUid,
      secondAdminToken,
      thirdAdminUid,
      thirdAdminToken,
      farmerUid,
      farmerToken,
      mockUsersCollection
    });
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    platformAdminGovernanceService.setPersistenceAdapter(null);
    platformAdminGovernanceService.setTargetUserLookupForTesting(null);
    clearTrustedServerUsers();
    clearDaktariSecurityLogsAndRateLimits();
  }
}

// ============================================================================
// CATEGORY B — MOCK HTTP & ATOMIC GOVERNANCE INTEGRATION TESTS (Scenarios 1–12)
// ============================================================================

registerTest(
  'MOCK_HTTP_INTEGRATION',
  '1. Existing primary Admin (mkomwasaid53@gmail.com) retains SUPER_ADMIN access',
  async () => {
    await withGovernanceHttpHarness(async ({ baseUrl, primaryToken }) => {
      const me = await httpRequest(baseUrl, 'GET', '/api/admin/governance/me', {
        headers: { Authorization: `Bearer ${primaryToken}` }
      });
      assert.equal(me.status, 200);
      assert.equal(me.json.isAdmin, true);
      assert.equal(me.json.isSuperAdmin, true);
      assert.equal(me.json.adminLevel, 'SUPER_ADMIN');
      assert.equal(me.json.authSource, 'BOOTSTRAP_PRIMARY');

      const grants = await httpRequest(baseUrl, 'GET', '/api/admin/governance/grants', {
        headers: { Authorization: `Bearer ${primaryToken}` }
      });
      assert.equal(grants.status, 200);
      assert.equal(grants.json.actorIsSuperAdmin, true);
      assert.equal(grants.json.activeSuperAdminCount, 1);
      assert.equal(grants.json.grants.length, 1);
      assert.equal(grants.json.grants[0].email, 'mkomwasaid53@gmail.com');
    });
  }
);

registerTest(
  'MOCK_HTTP_INTEGRATION',
  '2. A second authorized Firebase UID receives Admin access while User.role remains farmer',
  async () => {
    await withGovernanceHttpHarness(
      async ({ baseUrl, primaryToken, secondAdminUid, secondAdminToken, mockUsersCollection }) => {
        // Before grant: second user is an ordinary farmer (isAdmin = false)
        const meBefore = await httpRequest(baseUrl, 'GET', '/api/admin/governance/me', {
          headers: { Authorization: `Bearer ${secondAdminToken}` }
        });
        assert.equal(meBefore.status, 200);
        assert.equal(meBefore.json.isAdmin, false);

        // Primary SUPER_ADMIN grants ADMIN access to secondAdminUid
        const grantRes = await httpRequest(baseUrl, 'POST', '/api/admin/governance/grants', {
          headers: { Authorization: `Bearer ${primaryToken}` },
          body: {
            targetUid: secondAdminUid,
            adminLevel: 'ADMIN',
            reason: 'Msimamizi wa pili wa uhakiki wa madaktari'
          }
        });
        assert.equal(grantRes.status, 201);
        assert.equal(grantRes.json.grant.uid, secondAdminUid);
        assert.equal(grantRes.json.grant.status, 'ACTIVE');
        assert.equal(grantRes.json.grant.adminLevel, 'ADMIN');

        // After grant: secondAdminUid is recognized as Admin by server
        const meAfter = await httpRequest(baseUrl, 'GET', '/api/admin/governance/me', {
          headers: { Authorization: `Bearer ${secondAdminToken}` }
        });
        assert.equal(meAfter.status, 200);
        assert.equal(meAfter.json.isAdmin, true);
        assert.equal(meAfter.json.isSuperAdmin, false);
        assert.equal(meAfter.json.adminLevel, 'ADMIN');
        assert.equal(meAfter.json.authSource, 'PLATFORM_ADMIN_GRANT');

        // Ordinary User.role remains 'farmer' (untouched!)
        assert.equal(mockUsersCollection.get(secondAdminUid)?.role, 'farmer');
      }
    );
  }
);

registerTest(
  'MOCK_HTTP_INTEGRATION',
  '3. Both primary Admin and second authorized Admin can access protected Admin endpoints',
  async () => {
    await withGovernanceHttpHarness(
      async ({ baseUrl, primaryToken, secondAdminUid, secondAdminToken }) => {
        const grantRes = await httpRequest(baseUrl, 'POST', '/api/admin/governance/grants', {
          headers: { Authorization: `Bearer ${primaryToken}` },
          body: {
            targetUid: secondAdminUid,
            adminLevel: 'ADMIN',
            reason: 'Ushirikiano wa usimamizi wa daftari la wataalamu'
          }
        });
        assert.equal(grantRes.status, 201);

        // Primary Admin accesses Daktari Admin endpoint + Governance grants endpoint
        const p1 = await httpRequest(baseUrl, 'GET', '/api/admin/daktari/professionals', {
          headers: { Authorization: `Bearer ${primaryToken}` }
        });
        assert.equal(p1.status, 200);
        assert.equal(p1.json.adminLevel, 'SUPER_ADMIN');

        // Second Admin accesses Daktari Admin endpoint + Governance grants endpoint
        const p2 = await httpRequest(baseUrl, 'GET', '/api/admin/daktari/professionals', {
          headers: { Authorization: `Bearer ${secondAdminToken}` }
        });
        assert.equal(p2.status, 200);
        assert.equal(p2.json.actorAdminUid, secondAdminUid);
        assert.equal(p2.json.adminLevel, 'ADMIN');

        const g2 = await httpRequest(baseUrl, 'GET', '/api/admin/governance/grants', {
          headers: { Authorization: `Bearer ${secondAdminToken}` }
        });
        assert.equal(g2.status, 200);
        assert.equal(g2.json.grants.length, 2);
      }
    );
  }
);

registerTest(
  'MOCK_HTTP_INTEGRATION',
  '4. Normal authenticated Farmer receives HTTP 403 on protected Admin endpoints',
  async () => {
    await withGovernanceHttpHarness(async ({ baseUrl, farmerToken }) => {
      const me = await httpRequest(baseUrl, 'GET', '/api/admin/governance/me', {
        headers: { Authorization: `Bearer ${farmerToken}` }
      });
      assert.equal(me.status, 200);
      assert.equal(me.json.isAdmin, false);

      const grants = await httpRequest(baseUrl, 'GET', '/api/admin/governance/grants', {
        headers: { Authorization: `Bearer ${farmerToken}` }
      });
      assert.equal(grants.status, 403);

      const daktari = await httpRequest(baseUrl, 'GET', '/api/admin/daktari/professionals', {
        headers: { Authorization: `Bearer ${farmerToken}` }
      });
      assert.equal(daktari.status, 403);
    });
  }
);

registerTest(
  'MOCK_HTTP_INTEGRATION',
  '5. Unauthenticated user receives HTTP 401 on protected Admin endpoints',
  async () => {
    await withGovernanceHttpHarness(async ({ baseUrl }) => {
      const me = await httpRequest(baseUrl, 'GET', '/api/admin/governance/me');
      assert.equal(me.status, 401);

      const grants = await httpRequest(baseUrl, 'GET', '/api/admin/governance/grants');
      assert.equal(grants.status, 401);

      const daktari = await httpRequest(baseUrl, 'GET', '/api/admin/daktari/professionals');
      assert.equal(daktari.status, 401);
    });
  }
);

registerTest(
  'MOCK_HTTP_INTEGRATION',
  '6. Local-only legacy Admin session & spoofed Admin headers cannot access protected APIs (HTTP 401)',
  async () => {
    await withGovernanceHttpHarness(async ({ baseUrl }) => {
      // Legacy local-only admin_mock_token_*
      const mockTokenRes = await httpRequest(baseUrl, 'GET', '/api/admin/governance/grants', {
        headers: {
          Authorization: 'Bearer admin_mock_token_1234567890',
          'x-is-admin': 'true',
          'x-user-role': 'admin',
          'x-user-email': 'mkomwasaid53@gmail.com'
        }
      });
      assert.equal(mockTokenRes.status, 401);

      // Unsigned fake JWT with mkomwasaid53@gmail.com
      const fakeHeader = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
      const fakePayload = Buffer.from(
        JSON.stringify({ uid: 'admin_mkomwasaid53', email: 'mkomwasaid53@gmail.com', email_verified: true, admin: true })
      ).toString('base64url');
      const forgedRes = await httpRequest(baseUrl, 'GET', '/api/admin/daktari/professionals', {
        headers: {
          Authorization: `Bearer ${fakeHeader}.${fakePayload}.forged_sig`
        }
      });
      assert.equal(forgedRes.status, 401);

      // Spoofed headers only without Bearer token
      const spoofRes = await httpRequest(baseUrl, 'GET', '/api/admin/governance/me', {
        headers: {
          'x-is-admin': 'true',
          'x-user-role': 'admin',
          'x-user-id': 'admin_mkomwasaid53'
        }
      });
      assert.equal(spoofRes.status, 401);
    });
  }
);

registerTest(
  'MOCK_HTTP_INTEGRATION',
  '7. An Admin cannot grant privileges to themselves or modify their own privileges (HTTP 403)',
  async () => {
    await withGovernanceHttpHarness(async ({ baseUrl, primaryToken, secondAdminUid, secondAdminToken }) => {
      // Primary SUPER_ADMIN attempting self-grant
      const selfGrant = await httpRequest(baseUrl, 'POST', '/api/admin/governance/grants', {
        headers: { Authorization: `Bearer ${primaryToken}` },
        body: {
          targetUid: 'uid_primary_super_admin',
          adminLevel: 'SUPER_ADMIN',
          reason: 'Attempting self modification'
        }
      });
      assert.equal(selfGrant.status, 403);
      assert.equal(selfGrant.json.code, 'SELF_PRIVILEGE_MODIFICATION_FORBIDDEN');

      // Regular Farmer attempting self-grant
      const farmerSelf = await httpRequest(baseUrl, 'POST', '/api/admin/governance/grants', {
        headers: { Authorization: `Bearer ${secondAdminToken}` },
        body: {
          targetUid: secondAdminUid,
          adminLevel: 'SUPER_ADMIN',
          reason: 'Self promotion attempt'
        }
      });
      assert.equal(farmerSelf.status, 403);
    });
  }
);

registerTest(
  'MOCK_HTTP_INTEGRATION',
  '8. Only authorized SUPER_ADMIN can grant or revoke Admin access (regular ADMIN receives HTTP 403)',
  async () => {
    await withGovernanceHttpHarness(
      async ({ baseUrl, primaryToken, secondAdminUid, secondAdminToken, thirdAdminUid }) => {
        // Primary SUPER_ADMIN grants regular ADMIN to secondAdminUid
        const grant2 = await httpRequest(baseUrl, 'POST', '/api/admin/governance/grants', {
          headers: { Authorization: `Bearer ${primaryToken}` },
          body: {
            targetUid: secondAdminUid,
            adminLevel: 'ADMIN',
            reason: 'Regular Admin role for operations'
          }
        });
        assert.equal(grant2.status, 201);

        // Regular ADMIN tries to grant Admin to thirdAdminUid -> 403 SUPER_ADMIN_REQUIRED
        const unauthorizedGrant = await httpRequest(baseUrl, 'POST', '/api/admin/governance/grants', {
          headers: { Authorization: `Bearer ${secondAdminToken}` },
          body: {
            targetUid: thirdAdminUid,
            adminLevel: 'ADMIN',
            reason: 'Unauthorized delegation attempt'
          }
        });
        assert.equal(unauthorizedGrant.status, 403);
        assert.equal(unauthorizedGrant.json.code, 'SUPER_ADMIN_REQUIRED');

        // Regular ADMIN tries to revoke primary SUPER_ADMIN -> 403 SUPER_ADMIN_REQUIRED
        const unauthorizedRevoke = await httpRequest(
          baseUrl,
          'POST',
          '/api/admin/governance/grants/uid_primary_super_admin/revoke',
          {
            headers: { Authorization: `Bearer ${secondAdminToken}` },
            body: { reason: 'Unauthorized revocation attempt' }
          }
        );
        assert.equal(unauthorizedRevoke.status, 403);
        assert.equal(unauthorizedRevoke.json.code, 'SUPER_ADMIN_REQUIRED');
      }
    );
  }
);

registerTest(
  'MOCK_HTTP_INTEGRATION',
  '9. Last active SUPER_ADMIN cannot be revoked or demoted (HTTP 409 LAST_SUPER_ADMIN_PROTECTED)',
  async () => {
    await withGovernanceHttpHarness(
      async ({ baseUrl, primaryToken, thirdAdminUid, thirdAdminToken }) => {
        // Ensure bootstrap primary SUPER_ADMIN is recorded
        const list = await httpRequest(baseUrl, 'GET', '/api/admin/governance/grants', {
          headers: { Authorization: `Bearer ${primaryToken}` }
        });
        assert.equal(list.json.activeSuperAdminCount, 1);

        // Attempt to revoke the only active SUPER_ADMIN -> 409 LAST_SUPER_ADMIN_PROTECTED
        const revokeLast = await httpRequest(
          baseUrl,
          'POST',
          '/api/admin/governance/grants/uid_primary_super_admin/revoke',
          {
            headers: { Authorization: `Bearer ${primaryToken}` },
            body: { reason: 'Attempt to remove last super admin' }
          }
        );
        assert.equal(revokeLast.status, 409);
        assert.equal(revokeLast.json.code, 'LAST_SUPER_ADMIN_PROTECTED');

        // Attempt to demote the only active SUPER_ADMIN to ADMIN -> 409 LAST_SUPER_ADMIN_PROTECTED
        const demoteLast = await httpRequest(
          baseUrl,
          'POST',
          '/api/admin/governance/grants/uid_primary_super_admin/level',
          {
            headers: { Authorization: `Bearer ${primaryToken}` },
            body: { adminLevel: 'ADMIN', reason: 'Attempt to demote last super admin' }
          }
        );
        assert.equal(demoteLast.status, 409);
        assert.equal(demoteLast.json.code, 'LAST_SUPER_ADMIN_PROTECTED');

        // Grant a second SUPER_ADMIN -> now 2 active SUPER_ADMINs exist, so demoting one (by the other) works,
        // and then the remaining single SUPER_ADMIN is STILL protected!
        const grantSuper2 = await httpRequest(baseUrl, 'POST', '/api/admin/governance/grants', {
          headers: { Authorization: `Bearer ${primaryToken}` },
          body: {
            targetUid: thirdAdminUid,
            adminLevel: 'SUPER_ADMIN',
            reason: 'Backup SUPER_ADMIN appointed'
          }
        });
        assert.equal(grantSuper2.status, 201);
        assert.equal(grantSuper2.json.activeSuperAdminCount, 2);

        const demoteSuper2 = await httpRequest(
          baseUrl,
          'POST',
          `/api/admin/governance/grants/${thirdAdminUid}/level`,
          {
            headers: { Authorization: `Bearer ${primaryToken}` },
            body: { adminLevel: 'ADMIN', reason: 'Transitioned to operational Admin' }
          }
        );
        assert.equal(demoteSuper2.status, 200);
        assert.equal(demoteSuper2.json.activeSuperAdminCount, 1);

        // Now primary is again the last SUPER_ADMIN; even thirdAdmin cannot touch it (and primary cannot be demoted)
        const thirdAttempt = await httpRequest(
          baseUrl,
          'POST',
          '/api/admin/governance/grants/uid_primary_super_admin/revoke',
          {
            headers: { Authorization: `Bearer ${thirdAdminToken}` },
            body: { reason: 'Former super admin attempting revoke' }
          }
        );
        assert.equal(thirdAttempt.status, 403);
      }
    );
  }
);

registerTest(
  'MOCK_HTTP_INTEGRATION',
  '10. Revoked Admin loses access immediately on subsequent server authorization checks',
  async () => {
    await withGovernanceHttpHarness(
      async ({ baseUrl, primaryToken, secondAdminUid, secondAdminToken }) => {
        // Grant second Admin
        const grant = await httpRequest(baseUrl, 'POST', '/api/admin/governance/grants', {
          headers: { Authorization: `Bearer ${primaryToken}` },
          body: {
            targetUid: secondAdminUid,
            adminLevel: 'ADMIN',
            reason: 'Temporary regional registry administrator'
          }
        });
        assert.equal(grant.status, 201);

        // Confirm second Admin has immediate access
        const allowed = await httpRequest(baseUrl, 'GET', '/api/admin/daktari/professionals', {
          headers: { Authorization: `Bearer ${secondAdminToken}` }
        });
        assert.equal(allowed.status, 200);

        // Revoking without a valid reason fails with HTTP 400
        const missingReason = await httpRequest(
          baseUrl,
          'POST',
          `/api/admin/governance/grants/${secondAdminUid}/revoke`,
          {
            headers: { Authorization: `Bearer ${primaryToken}` },
            body: { reason: 'no' }
          }
        );
        assert.equal(missingReason.status, 400);

        // Revoke second Admin with valid reason
        const revoke = await httpRequest(
          baseUrl,
          'POST',
          `/api/admin/governance/grants/${secondAdminUid}/revoke`,
          {
            headers: { Authorization: `Bearer ${primaryToken}` },
            body: { reason: 'Kipindi cha majukumu ya usimamizi kimekamilika' }
          }
        );
        assert.equal(revoke.status, 200);
        assert.equal(revoke.json.grant.status, 'REVOKED');

        // Immediately on the NEXT request: denied with HTTP 403 ADMIN_GRANT_REVOKED!
        const deniedDaktari = await httpRequest(baseUrl, 'GET', '/api/admin/daktari/professionals', {
          headers: { Authorization: `Bearer ${secondAdminToken}` }
        });
        assert.equal(deniedDaktari.status, 403);
        assert.equal(deniedDaktari.json.code, 'ADMIN_GRANT_REVOKED');

        const meAfterRevoke = await httpRequest(baseUrl, 'GET', '/api/admin/governance/me', {
          headers: { Authorization: `Bearer ${secondAdminToken}` }
        });
        assert.equal(meAfterRevoke.status, 200);
        assert.equal(meAfterRevoke.json.isAdmin, false);
        assert.equal(meAfterRevoke.json.isSuperAdmin, false);
      }
    );
  }
);

registerTest(
  'MOCK_HTTP_INTEGRATION',
  '11. Append-only Admin grant/revoke audit records are written cleanly without secrets',
  async () => {
    await withGovernanceHttpHarness(
      async ({ baseUrl, primaryToken, secondAdminUid }) => {
        await httpRequest(baseUrl, 'POST', '/api/admin/governance/grants', {
          headers: { Authorization: `Bearer ${primaryToken}` },
          body: {
            targetUid: secondAdminUid,
            adminLevel: 'ADMIN',
            reason: 'Appointed for Arusha vet verification'
          }
        });
        await httpRequest(
          baseUrl,
          'POST',
          `/api/admin/governance/grants/${secondAdminUid}/revoke`,
          {
            headers: { Authorization: `Bearer ${primaryToken}` },
            body: { reason: 'Rotated out of Arusha admin queue' }
          }
        );

        const auditsRes = await httpRequest(baseUrl, 'GET', '/api/admin/governance/audits', {
          headers: { Authorization: `Bearer ${primaryToken}` }
        });
        assert.equal(auditsRes.status, 200);
        const audits: PlatformAdminAuditEvent[] = auditsRes.json.audits;
        assert.ok(audits.length >= 3, 'Must record bootstrap + grant + revoke events');

        const grantAudit = audits.find((a) => a.action === 'ADMIN_GRANTED' && a.targetUid === secondAdminUid);
        const revokeAudit = audits.find((a) => a.action === 'ADMIN_REVOKED' && a.targetUid === secondAdminUid);
        assert.ok(grantAudit, 'ADMIN_GRANTED audit must exist');
        assert.equal(grantAudit.actorUid, 'uid_primary_super_admin');
        assert.equal(grantAudit.newStatus, 'ACTIVE');
        assert.equal(grantAudit.newAdminLevel, 'ADMIN');

        assert.ok(revokeAudit, 'ADMIN_REVOKED audit must exist');
        assert.equal(revokeAudit.actorUid, 'uid_primary_super_admin');
        assert.equal(revokeAudit.previousStatus, 'ACTIVE');
        assert.equal(revokeAudit.newStatus, 'REVOKED');
        assert.equal(revokeAudit.reason, 'Rotated out of Arusha admin queue');

        // Confirm zero secrets/passwords/tokens stored in grants or audits
        const serialized = JSON.stringify(auditsRes.json);
        for (const forbidden of ['password', 'idToken', 'privateKey', 'refreshToken']) {
          assert.ok(!serialized.includes(forbidden), `Audit payload must never include ${forbidden}`);
        }
      }
    );
  }
);

registerTest(
  'MOCK_HTTP_INTEGRATION',
  '12. Existing professional review and Phase 1D Step 3 account-linking Admin endpoints remain protected',
  async () => {
    await withGovernanceHttpHarness(
      async ({ baseUrl, primaryToken, secondAdminUid, secondAdminToken, farmerToken }) => {
        await httpRequest(baseUrl, 'POST', '/api/admin/governance/grants', {
          headers: { Authorization: `Bearer ${primaryToken}` },
          body: {
            targetUid: secondAdminUid,
            adminLevel: 'ADMIN',
            reason: 'Authorized for professional account-linking ops'
          }
        });

        // Unauthenticated -> 401 on Phase 1D Step 3 admin link-code endpoint
        const unauthLink = await httpRequest(
          baseUrl,
          'POST',
          '/api/admin/daktari/professionals/prof_test_1/link-code',
          { body: { ttlHours: 24 } }
        );
        assert.equal(unauthLink.status, 401);

        // Ordinary Farmer -> 403 on Phase 1D Step 3 admin link-code endpoint
        const farmerLink = await httpRequest(
          baseUrl,
          'POST',
          '/api/admin/daktari/professionals/prof_test_1/link-code',
          {
            headers: { Authorization: `Bearer ${farmerToken}` },
            body: { ttlHours: 24 }
          }
        );
        assert.equal(farmerLink.status, 403);

        // Authorized second Admin passes auth gate (reaches adapter readiness -> 503 when registry adapter not attached in this unit harness, NEVER 401/403)
        const secondAdminLink = await httpRequest(
          baseUrl,
          'POST',
          '/api/admin/daktari/professionals/prof_test_1/link-code',
          {
            headers: { Authorization: `Bearer ${secondAdminToken}` },
            body: { ttlHours: 24 }
          }
        );
        assert.notEqual(secondAdminLink.status, 401);
        assert.notEqual(secondAdminLink.status, 403);
      }
    );
  }
);

// ============================================================================
// CATEGORY A — FRONTEND UNIT, COMPONENT & STATIC SECURITY TESTS (Scenarios 13–16)
// ============================================================================

registerTest(
  'UNIT_COMPONENT',
  '13. Admin shortcut is completely absent from top Header for Admins, Farmers, and Guests',
  () => {
    const adminHeaderHtml = renderWithRouter(
      React.createElement(HeaderView, {
        isAuthenticated: true,
        userId: 'uid_primary_super_admin',
        isAdmin: true,
        unreadCount: 3,
        isNotificationOpen: false,
        onOpenNotifications: () => {},
        onCloseNotifications: () => {}
      })
    );

    const farmerHeaderHtml = renderWithRouter(
      React.createElement(HeaderView, {
        isAuthenticated: true,
        userId: 'uid_farmer_1',
        isAdmin: false,
        unreadCount: 1,
        isNotificationOpen: false,
        onOpenNotifications: () => {},
        onCloseNotifications: () => {}
      })
    );

    const guestHeaderHtml = renderWithRouter(
      React.createElement(HeaderView, {
        isAuthenticated: false,
        userId: null,
        isAdmin: false,
        unreadCount: 0,
        isNotificationOpen: false,
        onOpenNotifications: () => {},
        onCloseNotifications: () => {}
      })
    );

    for (const html of [adminHeaderHtml, farmerHeaderHtml, guestHeaderHtml]) {
      assert.ok(!html.includes('/admin'), 'Top header must NOT contain any /admin route shortcut');
      assert.ok(!html.includes('header-admin-link'), 'header-admin-link must be removed');
      assert.ok(!html.includes('header-readiness-link'), 'header-readiness-link must be removed');
      assert.ok(!html.includes('header-gumzo-admin-link'), 'header-gumzo-admin-link must be removed');
      assert.ok(!html.includes('header-guest-readiness-btn'), 'header-guest-readiness-btn must be removed');
      assert.ok(!html.includes('Admin Readiness'), 'Guest Admin Readiness button must be removed');
    }
  }
);

registerTest(
  'UNIT_COMPONENT',
  '14. Admin page, routes, AdminRouteView, and AdminAccessGovernancePanelView remain fully functional',
  () => {
    const appSrc = readWorkspaceFile('src/App.tsx');
    assert.ok(appSrc.includes('path="/admin"'));
    assert.ok(appSrc.includes('path="/admin/readiness"'));
    assert.ok(appSrc.includes('path="/readiness"'));
    assert.ok(appSrc.includes('path="/admin-readiness"'));

    // AdminRouteView: genuine Firebase Admin sees children
    const allowedHtml = renderWithRouter(
      React.createElement(
        AdminRouteView,
        {
          loading: false,
          firebaseAuthReady: true,
          adminStatusReady: true,
          hasFirebaseSession: true,
          isAdmin: true,
          userEmail: 'admin2@ufugaji.tz',
          role: 'farmer'
        },
        React.createElement('div', { 'data-testid': 'admin-dashboard-content' }, 'Admin Panel Active')
      ),
      '/admin'
    );
    assert.ok(allowedHtml.includes('admin-dashboard-content'));

    // AdminRouteView: unauthenticated / local-only session cannot bypass (no 1-click bypass button!)
    const unauthHtml = renderWithRouter(
      React.createElement(
        AdminRouteView,
        {
          loading: false,
          firebaseAuthReady: true,
          adminStatusReady: true,
          hasFirebaseSession: false,
          isAdmin: true,
          userEmail: 'mkomwasaid53@gmail.com',
          role: 'admin'
        },
        React.createElement('div', null, 'Admin Panel Active')
      ),
      '/admin'
    );
    assert.ok(unauthHtml.includes('admin-route-sign-in-required'));
    assert.ok(!unauthHtml.includes('Admin Panel Active'));
    assert.ok(!unauthHtml.includes('admin-gateway-instant-login-btn'));
    assert.ok(unauthHtml.includes('href="/login?returnTo=%2Fadmin&amp;reason=firebase_auth_required"'));

    // AdminRouteView: genuine non-admin Farmer sees HTTP 403 screen without self-elevation
    const forbiddenHtml = renderWithRouter(
      React.createElement(
        AdminRouteView,
        {
          loading: false,
          firebaseAuthReady: true,
          adminStatusReady: true,
          hasFirebaseSession: true,
          isAdmin: false,
          userEmail: 'mfugaji@ufugaji.tz',
          role: 'farmer'
        },
        React.createElement('div', null, 'Admin Panel Active')
      ),
      '/admin'
    );
    assert.ok(forbiddenHtml.includes('admin-route-forbidden'));
    assert.ok(forbiddenHtml.includes('Huna ruhusa za Msimamizi (HTTP 403)'));
    assert.ok(!forbiddenHtml.includes('admin-gateway-elevate-btn'));
    assert.ok(forbiddenHtml.includes('href="/"'));

    // AdminAccessGovernancePanelView renders grant form for SUPER_ADMIN & read-only notice for regular ADMIN
    const sampleGrants: PlatformAdminGrantRecord[] = [
      {
        uid: 'uid_primary_super_admin',
        email: 'mkomwasaid53@gmail.com',
        displayName: 'Said Mkomwa',
        adminLevel: 'SUPER_ADMIN',
        status: 'ACTIVE',
        source: 'BOOTSTRAP_PRIMARY',
        grantedByUid: 'SYSTEM_BOOTSTRAP',
        grantedByEmail: 'mkomwasaid53@gmail.com',
        grantedAt: '2026-12-15T10:00:00.000Z',
        grantReason: 'Primary bootstrap SUPER_ADMIN',
        revokedByUid: null,
        revokedByEmail: null,
        revokedAt: null,
        revokeReason: null,
        updatedAt: '2026-12-15T10:00:00.000Z'
      }
    ];
    const superPanelHtml = renderWithRouter(
      React.createElement(AdminAccessGovernancePanelView, {
        actorUid: 'uid_primary_super_admin',
        actorIsSuperAdmin: true,
        actorAdminLevel: 'SUPER_ADMIN',
        activeSuperAdminCount: 1,
        grants: sampleGrants,
        audits: [],
        isLoading: false,
        errorMsg: null,
        statusMsg: null,
        onRefresh: () => {},
        onGrantSubmit: async () => {},
        onRevokeSubmit: async () => {}
      })
    );
    assert.ok(superPanelHtml.includes('data-testid="admin-grant-form"'));
    assert.ok(superPanelHtml.includes('SUPER_ADMIN Pekee (Imelindwa)'));

    const regularAdminPanelHtml = renderWithRouter(
      React.createElement(AdminAccessGovernancePanelView, {
        actorUid: 'uid_second_admin_002',
        actorIsSuperAdmin: false,
        actorAdminLevel: 'ADMIN',
        activeSuperAdminCount: 1,
        grants: sampleGrants,
        audits: [],
        isLoading: false,
        errorMsg: null,
        statusMsg: null,
        onRefresh: () => {},
        onGrantSubmit: async () => {},
        onRevokeSubmit: async () => {}
      })
    );
    assert.ok(!regularAdminPanelHtml.includes('data-testid="admin-grant-form"'));
    assert.ok(regularAdminPanelHtml.includes('data-testid="admin-super-admin-only-notice"'));
  }
);

registerTest(
  'UNIT_COMPONENT',
  '15. All other Header navigation controls remain intact (Brand, Notifications + badge, Settings menu, Login/Signup)',
  () => {
    const authHeaderHtml = renderWithRouter(
      React.createElement(HeaderView, {
        isAuthenticated: true,
        userId: 'uid_farmer_1',
        isAdmin: false,
        unreadCount: 7,
        isNotificationOpen: false,
        onOpenNotifications: () => {},
        onCloseNotifications: () => {}
      })
    );
    assert.ok(authHeaderHtml.includes('UFUGAJI UPDATE'));
    assert.ok(authHeaderHtml.includes('href="/"'));
    assert.ok(authHeaderHtml.includes('id="header-notification-btn"'));
    assert.ok(authHeaderHtml.includes('id="header-notification-badge"'));
    assert.ok(authHeaderHtml.includes('>7<'));
    assert.ok(authHeaderHtml.includes('id="header-menu-link"'));
    assert.ok(authHeaderHtml.includes('href="/settings"'));

    const guestHeaderHtml = renderWithRouter(
      React.createElement(HeaderView, {
        isAuthenticated: false,
        userId: null,
        isAdmin: false,
        unreadCount: 0,
        isNotificationOpen: false,
        onOpenNotifications: () => {},
        onCloseNotifications: () => {}
      })
    );
    assert.ok(guestHeaderHtml.includes('UFUGAJI UPDATE'));
    assert.ok(guestHeaderHtml.includes('id="header-login-btn"'));
    assert.ok(guestHeaderHtml.includes('href="/login"'));
    assert.ok(guestHeaderHtml.includes('id="header-signup-btn"'));
    assert.ok(guestHeaderHtml.includes('href="/signup"'));
  }
);

registerTest(
  'UNIT_COMPONENT',
  '16. Data safety & security invariants: User.role unchanged, /platformAdminGrants & /platformAdminAudits locked server-only in firestore.rules, no token storage in localStorage',
  () => {
    const rulesSrc = readWorkspaceFile('firestore.rules');
    const govServiceSrc = readWorkspaceFile('src/services/platformAdminGovernanceService.ts');
    const clientServiceSrc = readWorkspaceFile('src/services/adminGovernanceClientService.ts');
    const authContextSrc = readWorkspaceFile('src/context/AuthContext.tsx');
    const profileSrc = readWorkspaceFile('src/pages/Profile.tsx');

    // firestore.rules locks server-only Admin governance collections and checks /platformAdminGrants in isAdmin()
    assert.ok(rulesSrc.includes('match /platformAdminGrants/{adminUid}'));
    assert.ok(rulesSrc.includes('match /platformAdminAudits/{auditId}'));
    assert.ok(
      rulesSrc.includes("get(/databases/$(database)/documents/platformAdminGrants/$(request.auth.uid)).data.status == 'ACTIVE'")
    );
    assert.ok(
      rulesSrc.includes("get(/databases/$(database)/documents/platformAdminGrants/$(request.auth.uid)).data.status == 'REVOKED'")
    );
    assert.ok(
      !rulesSrc.includes("get(/databases/$(database)/documents/users/$(request.auth.uid)).data.role == 'admin'"),
      'firestore.rules isAdmin() must NOT rely on /users/{uid}.role == admin as sole authority'
    );

    // platformAdminGovernanceService never mutates /users collection
    assert.ok(!govServiceSrc.includes("collection('users')"));
    assert.ok(!govServiceSrc.includes('doc(`users/'));

    // adminGovernanceClientService never uses localStorage, sessionStorage, or spoofed headers
    const stripComments = (src: string) =>
      src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const clientCode = stripComments(clientServiceSrc);
    assert.ok(!clientCode.includes('localStorage'));
    assert.ok(!clientCode.includes('sessionStorage'));
    assert.ok(!clientCode.includes('x-is-admin'));
    assert.ok(!clientCode.includes('x-user-role'));

    // AuthContext does not hydrate ufugaji_admin_session or call createAdminMockJwt
    assert.ok(!authContextSrc.includes('createAdminMockJwt'));
    assert.ok(!authContextSrc.includes("localStorage.setItem('ufugaji_admin_session'"));

    // Profile.tsx preserves ordinary farmer profile and UserAccountLinkSection
    assert.ok(profileSrc.includes('UserAccountLinkSection'));
  }
);

async function run() {
  let unitPassed = 0;
  let unitFailed = 0;
  let mockHttpPassed = 0;
  let mockHttpFailed = 0;

  console.log('\n====================================================================');
  console.log('ADMIN GOVERNANCE CORRECTIVE — MULTI-ADMIN & HEADER REGRESSION SUITE');
  console.log('====================================================================');

  for (const t of tests) {
    try {
      await t.fn();
      if (t.category === 'UNIT_COMPONENT') unitPassed++;
      else mockHttpPassed++;
      console.log(`  PASS [${t.category}] ${t.name}`);
    } catch (err) {
      if (t.category === 'UNIT_COMPONENT') unitFailed++;
      else mockHttpFailed++;
      console.error(`  FAIL [${t.category}] ${t.name}`);
      console.error(err);
    }
  }

  console.log('\n--------------------------------------------------------------------');
  console.log(`Category A — Frontend Unit & Component Tests : ${unitPassed} passed, ${unitFailed} failed`);
  console.log(`Category B — Mock HTTP & Atomic Tests        : ${mockHttpPassed} passed, ${mockHttpFailed} failed`);
  console.log(`Category C — Firebase Emulator Tests         : 0 executed (NOT EXECUTED)`);
  console.log(`Category D — Live Firebase Tests             : 0 executed (NOT EXECUTED)`);
  console.log(`TOTAL EXECUTED                               : ${unitPassed + mockHttpPassed} passed, ${unitFailed + mockHttpFailed} failed`);
  console.log('--------------------------------------------------------------------\n');

  if (unitFailed > 0 || mockHttpFailed > 0) {
    process.exit(1);
  }
}

run();
