/**
 * Ufugaji Update — Admin Governance Corrective
 * Express HTTP Router for Multi-Admin Governance (`/api/admin/governance/*`)
 *
 * Endpoints:
 * - GET  /api/admin/governance/me                    (Any authenticated Firebase user -> server-authoritative admin status)
 * - GET  /api/admin/governance/grants                (Verified Admin -> lists all Admin grants)
 * - POST /api/admin/governance/grants                (Verified SUPER_ADMIN -> grants Admin/Super Admin to existing Firebase UID)
 * - POST /api/admin/governance/grants/:targetUid/revoke (Verified SUPER_ADMIN -> revokes Admin with required reason)
 * - POST /api/admin/governance/grants/:targetUid/level  (Verified SUPER_ADMIN -> updates Admin level safely)
 * - GET  /api/admin/governance/audits                (Verified Admin -> append-only grant/revocation history)
 *
 * Security Invariants:
 * - Every endpoint enforces genuine Firebase Bearer ID token verification (HTTP 401 if missing/invalid/mock/revoked).
 * - Non-admin authenticated users receive HTTP 403 on all `/grants` and `/audits` routes.
 * - Only `SUPER_ADMIN` can mutate grants; self-grant/self-revoke/self-demotion are strictly rejected (HTTP 403).
 * - Last active `SUPER_ADMIN` can never be revoked or demoted (HTTP 409 `LAST_SUPER_ADMIN_PROTECTED`).
 * - Never mutates `/users/{uid}` or `User.role`.
 * - Sets `Cache-Control: no-store` on every response.
 */

import express from 'express';
import {
  checkAdminMutationRateLimit,
  generateRequestId,
  resolveAuthenticatedPlatformAdminStatus,
  verifyDaktariAdminRequest,
  type DaktariAdminAuthResult
} from './daktariRegistryBackendService';
import { resolveTrustedClientIp } from './daktariAccountLinkRateLimiter';
import {
  PlatformAdminGovernanceError,
  platformAdminGovernanceService,
  type PlatformAdminGovernanceService
} from './platformAdminGovernanceService';

export interface PlatformAdminGovernanceRouterOptions {
  governanceService?: PlatformAdminGovernanceService;
  getNowMs?: () => number;
  getNodeEnv?: () => string;
}

function setNoStoreHeaders(res: express.Response): void {
  res.setHeader('Cache-Control', 'no-cache, no-store, must-revalidate');
  res.setHeader('Pragma', 'no-cache');
}

function sendGovernanceError(res: express.Response, err: unknown, requestId: string): void {
  if (err instanceof PlatformAdminGovernanceError) {
    res.status(err.statusCode).json({
      ok: false,
      httpStatus: err.statusCode,
      code: err.code,
      errorCode: err.code,
      error: err.message,
      requestId
    });
    return;
  }

  res.status(500).json({
    ok: false,
    httpStatus: 500,
    code: 'INTERNAL_SERVER_ERROR',
    errorCode: 'INTERNAL_SERVER_ERROR',
    error: 'Hitilafu ya ndani ya seva imetokea kwenye usimamizi wa wasimamizi.',
    requestId
  });
}

export function createPlatformAdminGovernanceRouter(
  options: PlatformAdminGovernanceRouterOptions = {}
): express.Router {
  const router = express.Router();
  const service = options.governanceService ?? platformAdminGovernanceService;
  const getNowMs = options.getNowMs ?? (() => Date.now());
  const getNodeEnv = options.getNodeEnv ?? (() => process.env.NODE_ENV || 'production');

  const requireVerifiedAdmin = async (
    req: express.Request,
    res: express.Response,
    next: express.NextFunction
  ) => {
    setNoStoreHeaders(res);
    const requestId = generateRequestId();
    res.locals.adminGovernanceRequestId = requestId;

    const authResult: DaktariAdminAuthResult = await verifyDaktariAdminRequest({
      headers: req.headers as Record<string, any>,
      body: req.body as Record<string, any>,
      clientIp: resolveTrustedClientIp(req),
      requestId,
      action: `${req.method} ${req.originalUrl}`,
      nowMs: getNowMs(),
      nodeEnv: getNodeEnv()
    });

    if (!authResult.authorized || !authResult.actorAdminUid) {
      res.status(authResult.statusCode).json({
        ok: false,
        httpStatus: authResult.statusCode,
        code: authResult.code,
        errorCode: authResult.code,
        error: authResult.error || 'Ruhusa imekataliwa.',
        requestId
      });
      return;
    }

    if (['POST', 'PATCH', 'PUT', 'DELETE'].includes(req.method.toUpperCase())) {
      const rateLimit = checkAdminMutationRateLimit(authResult.actorAdminUid, getNowMs());
      if (!rateLimit.allowed) {
        res.status(429).json({
          ok: false,
          httpStatus: 429,
          code: 'RATE_LIMIT_EXCEEDED',
          errorCode: 'RATE_LIMIT_EXCEEDED',
          error: 'Maombi mengi ya mabadiliko kwa wakati mmoja. Tafadhali subiri kidogo.',
          retryAfterSeconds: rateLimit.retryAfterSeconds,
          requestId
        });
        return;
      }
    }

    res.locals.adminGovernanceAuth = authResult;
    next();
  };

  // 1. Authenticated user's own server-authoritative Admin status
  router.get('/me', async (req, res) => {
    setNoStoreHeaders(res);
    const requestId = generateRequestId();

    const result = await resolveAuthenticatedPlatformAdminStatus({
      headers: req.headers as Record<string, any>,
      clientIp: resolveTrustedClientIp(req),
      requestId,
      nowMs: getNowMs(),
      nodeEnv: getNodeEnv()
    });

    if (result.authenticated === false) {
      const failed = result as {
        authenticated: false;
        statusCode: 401 | 429 | 503;
        code: string;
        error: string;
      };
      return res.status(failed.statusCode).json({
        ok: false,
        authenticated: false,
        httpStatus: failed.statusCode,
        code: failed.code,
        errorCode: failed.code,
        error: failed.error,
        requestId
      });
    }

    return res.status(200).json({
      ok: true,
      authenticated: true,
      uid: result.uid,
      email: result.email,
      emailVerified: result.emailVerified === true,
      isAdmin: result.isAdmin,
      isSuperAdmin: result.isSuperAdmin,
      adminLevel: result.adminLevel,
      authSource: result.authSource,
      requestId
    });
  });

  // 2. List all authorized & revoked Admin grants (Verified Admin only)
  router.get('/grants', requireVerifiedAdmin, async (_req, res) => {
    const requestId = res.locals.adminGovernanceRequestId || generateRequestId();
    const auth: DaktariAdminAuthResult = res.locals.adminGovernanceAuth;

    try {
      const { grants, activeSuperAdminCount } = await service.listGrants({
        ensureActorBootstrapSuperAdmin:
          auth.authSource === 'BOOTSTRAP_PRIMARY' && auth.actorAdminUid && auth.actorEmail
            ? { uid: auth.actorAdminUid, email: auth.actorEmail }
            : null
      });
      return res.status(200).json({
        ok: true,
        actorUid: auth.actorAdminUid,
        actorAdminLevel: auth.adminLevel || 'ADMIN',
        actorIsSuperAdmin: Boolean(auth.isSuperAdmin),
        activeSuperAdminCount,
        grants,
        requestId
      });
    } catch (err) {
      return sendGovernanceError(res, err, requestId);
    }
  });

  // 3. Grant Admin access to an existing authenticated Firebase Auth UID (SUPER_ADMIN only)
  router.post('/grants', requireVerifiedAdmin, async (req, res) => {
    const requestId = res.locals.adminGovernanceRequestId || generateRequestId();
    const auth: DaktariAdminAuthResult = res.locals.adminGovernanceAuth;
    const body = req.body && typeof req.body === 'object' ? req.body : {};

    try {
      const mutation = await service.grantAdminAccess({
        targetUid: body.targetUid,
        adminLevel: body.adminLevel,
        targetEmail: body.targetEmail ?? body.email ?? null,
        targetDisplayName: body.targetDisplayName ?? body.displayName ?? null,
        reason: body.reason,
        actorUid: auth.actorAdminUid!,
        actorEmail: auth.actorEmail ?? null,
        actorIsSuperAdmin: Boolean(auth.isSuperAdmin),
        actorIsBootstrapPrimary: auth.authSource === 'BOOTSTRAP_PRIMARY',
        nowIso: new Date(getNowMs()).toISOString()
      });

      return res.status(201).json({
        ok: true,
        grant: mutation.grant,
        auditEvent: mutation.auditEvent,
        activeSuperAdminCount: mutation.activeSuperAdminCount,
        requestId
      });
    } catch (err) {
      return sendGovernanceError(res, err, requestId);
    }
  });

  // 4. Revoke Admin access with mandatory reason (SUPER_ADMIN only; protects last active SUPER_ADMIN)
  router.post('/grants/:targetUid/revoke', requireVerifiedAdmin, async (req, res) => {
    const requestId = res.locals.adminGovernanceRequestId || generateRequestId();
    const auth: DaktariAdminAuthResult = res.locals.adminGovernanceAuth;
    const body = req.body && typeof req.body === 'object' ? req.body : {};

    try {
      const mutation = await service.revokeAdminAccess({
        targetUid: req.params.targetUid,
        reason: body.reason,
        actorUid: auth.actorAdminUid!,
        actorEmail: auth.actorEmail ?? null,
        actorIsSuperAdmin: Boolean(auth.isSuperAdmin),
        actorIsBootstrapPrimary: auth.authSource === 'BOOTSTRAP_PRIMARY',
        nowIso: new Date(getNowMs()).toISOString()
      });

      return res.status(200).json({
        ok: true,
        grant: mutation.grant,
        auditEvent: mutation.auditEvent,
        activeSuperAdminCount: mutation.activeSuperAdminCount,
        requestId
      });
    } catch (err) {
      return sendGovernanceError(res, err, requestId);
    }
  });

  // 5. Update Admin level (SUPER_ADMIN only; protects last active SUPER_ADMIN from demotion)
  router.post('/grants/:targetUid/level', requireVerifiedAdmin, async (req, res) => {
    const requestId = res.locals.adminGovernanceRequestId || generateRequestId();
    const auth: DaktariAdminAuthResult = res.locals.adminGovernanceAuth;
    const body = req.body && typeof req.body === 'object' ? req.body : {};

    try {
      const mutation = await service.updateAdminLevel({
        targetUid: req.params.targetUid,
        newAdminLevel: body.adminLevel,
        reason: body.reason,
        actorUid: auth.actorAdminUid!,
        actorEmail: auth.actorEmail ?? null,
        actorIsSuperAdmin: Boolean(auth.isSuperAdmin),
        actorIsBootstrapPrimary: auth.authSource === 'BOOTSTRAP_PRIMARY',
        nowIso: new Date(getNowMs()).toISOString()
      });

      return res.status(200).json({
        ok: true,
        grant: mutation.grant,
        auditEvent: mutation.auditEvent,
        activeSuperAdminCount: mutation.activeSuperAdminCount,
        requestId
      });
    } catch (err) {
      return sendGovernanceError(res, err, requestId);
    }
  });

  // 6. List append-only Admin governance audit history (Verified Admin only)
  router.get('/audits', requireVerifiedAdmin, async (req, res) => {
    const requestId = res.locals.adminGovernanceRequestId || generateRequestId();
    const rawLimit = Number(req.query.limit);
    const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(200, rawLimit) : 50;

    try {
      const audits = await service.listAudits(limit);
      return res.status(200).json({
        ok: true,
        audits,
        requestId
      });
    } catch (err) {
      return sendGovernanceError(res, err, requestId);
    }
  });

  return router;
}
