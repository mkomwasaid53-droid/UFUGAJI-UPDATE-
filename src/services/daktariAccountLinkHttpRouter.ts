/**
 * Ufugaji Update — Daktari Mtaani Kwako V2.1
 * Phase 1D — Step 3: Backend HTTP Endpoints, Authentication, Rate Limiting & Security
 *
 * Exposes the 6 server-authoritative account-linking HTTP endpoints:
 *
 * Admin Endpoints (verified via `verifyDaktariAdminRequest()`):
 * - POST /api/admin/daktari/professionals/:professionalId/link-code
 * - POST /api/admin/daktari/professionals/:professionalId/link-code/revoke
 * - POST /api/admin/daktari/professionals/:professionalId/unlink-account
 *
 * Authenticated User Endpoints (verified via `verifyAuthenticatedFirebaseUser()`):
 * - POST /api/daktari/account-link/redeem
 * - GET  /api/daktari/me/professional
 * - POST /api/daktari/me/professional/unlink
 *
 * Security invariants enforced:
 * 1. Firebase Auth UID and `professionalId` remain strictly separate; `User.role` is never modified.
 * 2. Zero Admin Direct Link; zero public professional self-registration.
 * 3. Every user-submitted code goes EXCLUSIVELY through `redeemLinkCodeAtomically()`
 *    (`recordLinkCodeFailedAttemptAtomically()` is never exposed or called by HTTP endpoints).
 * 4. Uniform generic 400 response for malformed, unknown, wrong-secret, expired, revoked,
 *    consumed, locked, and stale codes (zero enumeration).
 * 5. Self-unlink enforces verified Firebase token `auth_time` <= 300 seconds and `{ confirm: true }`.
 * 6. Shared Firestore-backed distributed fixed-window rate limits (fail-closed 503 if unavailable;
 *    no in-memory fallback; no production bypass; HMAC-hashed IP/UID buckets; trusted-proxy IP only).
 * 7. `Cache-Control: no-store, max-age=0` and `Pragma: no-cache` on all account-link responses.
 * 8. Zero raw codes, secrets, hashes, Bearer tokens, or private credentials logged or leaked.
 */

import crypto from 'node:crypto';
import express from 'express';
import {
  DaktariLinkCryptoError,
  generateAccountLinkingCode,
  isValidLinkingTokenSelector,
  parseAndHashLinkingCode,
  type LinkingCodePepperOptions
} from './daktariAccountLinkCrypto';
import {
  consumeDistributedAccountLinkRateLimit,
  resolveTrustedClientIp
} from './daktariAccountLinkRateLimiter';
import {
  generateRequestId,
  logDaktariSecurityEvent,
  verifyAuthenticatedFirebaseUser,
  verifyDaktariAdminRequest,
  type DaktariAuthenticatedUserResult
} from './daktariRegistryBackendService';
import {
  normalizeProfessionalLinkingMetadata
} from './daktariRegistryPersistenceFoundation';
import {
  getProfessionalCategoryLabelSw
} from './daktariRegistryFoundation';
import type {
  AccountLinkRateLimitScope,
  AdminUnlinkReasonCode,
  DurableDaktariRegistryPersistenceContract,
  ProfessionalAccountLinkDocument,
  ProfessionalRegistryRecord,
  SafeSelfLinkedProfessionalView
} from '../types/daktari';

const VALID_DOC_ID_REGEX = /^[a-zA-Z0-9_-]{3,128}$/;

export const SELF_UNLINK_MAX_AUTH_AGE_SECONDS = 300 as const;

export const ADMIN_UNLINK_REASON_CODES: readonly AdminUnlinkReasonCode[] = Object.freeze([
  'COMPROMISED_ACCOUNT',
  'LOST_ACCOUNT_ACCESS',
  'WRONG_ACCOUNT_LINKED',
  'USER_ACCOUNT_DELETED',
  'USER_ACCOUNT_DISABLED',
  'OTHER_APPROVED_REASON'
] as const);

const ADMIN_UNLINK_REASON_CODE_SET = new Set<string>(ADMIN_UNLINK_REASON_CODES);

const GENERIC_INVALID_CODE_MESSAGE = 'Kodi ya kuunganisha si sahihi au muda wake umeisha.';

export const SELF_LINKED_PROFESSIONAL_ALLOWED_FIELDS: readonly (keyof SafeSelfLinkedProfessionalView)[] =
  Object.freeze([
    'professionalId',
    'fullName',
    'professionalTitle',
    'professionalCategory',
    'region',
    'district',
    'wardOrArea',
    'locationDescription',
    'animalTypesServed',
    'specialization',
    'emergencyAvailable',
    'availability',
    'phone',
    'whatsapp',
    'publicContactSharingApproved',
    'bio',
    'profileImage',
    'verificationStatus',
    'registrationStatus',
    'verificationAuthority',
    'verificationExpiryDate',
    'verificationEvidenceStatus',
    'platformSubscriptionStatus',
    'platformSubscriptionExpiresAt',
    'accountLinkStatus',
    'accountLinkedAt',
    'accountLinkMethod',
    'updatedAt'
  ] as const);

export interface DaktariAccountLinkHttpRouterOptions {
  /** Resolves the live authoritative Firestore Admin persistence adapter. */
  getAdapter: () => DurableDaktariRegistryPersistenceContract | null;
  /** Optional server-side clock provider for deterministic tests; defaults to `Date.now`. */
  nowMs?: () => number;
  /** Optional pepper env override for isolated server tests; defaults to `process.env`. */
  pepperOptions?: LinkingCodePepperOptions;
  /** Optional NODE_ENV override for isolated server tests; defaults to `process.env.NODE_ENV || 'production'`. */
  nodeEnv?: string;
}

function setNoStoreSecurityHeaders(res: express.Response): void {
  res.setHeader('Cache-Control', 'no-store, max-age=0');
  res.setHeader('Pragma', 'no-cache');
  res.setHeader('X-Content-Type-Options', 'nosniff');
}

function generateLinkAuditEventId(prefix: string): string {
  return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function findUnexpectedBodyKeys(
  body: Record<string, unknown>,
  allowedKeys: readonly string[]
): string[] {
  const allowed = new Set(allowedKeys);
  return Object.keys(body).filter((key) => !allowed.has(key));
}

/**
 * Builds the strictly allowlisted self-view for `GET /api/daktari/me/professional`.
 * Never exposes private credentials, registration numbers, admin notes, verifiedByAdminUid,
 * raw tokens, codeHash, activeLinkTokenId, activeLinkTokenHash, unique keys, or other users' data.
 */
export function buildSafeSelfLinkedProfessionalView(
  prof: ProfessionalRegistryRecord,
  linkDoc: ProfessionalAccountLinkDocument
): SafeSelfLinkedProfessionalView {
  return {
    professionalId: prof.professionalId,
    fullName: typeof prof.fullName === 'string' ? prof.fullName : '',
    professionalTitle:
      typeof prof.professionalTitle === 'string' && prof.professionalTitle.trim()
        ? prof.professionalTitle.trim()
        : getProfessionalCategoryLabelSw(prof.professionalCategory),
    professionalCategory: prof.professionalCategory,
    region: typeof prof.region === 'string' ? prof.region : '',
    district: typeof prof.district === 'string' ? prof.district : '',
    wardOrArea: typeof prof.wardOrArea === 'string' ? prof.wardOrArea : '',
    locationDescription:
      typeof prof.locationDescription === 'string' ? prof.locationDescription : '',
    animalTypesServed: Array.isArray(prof.animalTypesServed) ? [...prof.animalTypesServed] : [],
    specialization: Array.isArray(prof.specialization) ? [...prof.specialization] : [],
    emergencyAvailable: Boolean(prof.emergencyAvailable),
    availability: typeof prof.availability === 'string' ? prof.availability : 'available_today',
    phone: typeof prof.phone === 'string' ? prof.phone : '',
    whatsapp: typeof prof.whatsapp === 'string' ? prof.whatsapp : '',
    publicContactSharingApproved: prof.publicContactSharingApproved !== false,
    bio: typeof prof.bio === 'string' ? prof.bio : '',
    profileImage: typeof prof.profileImage === 'string' ? prof.profileImage : '',
    verificationStatus: prof.verificationStatus,
    registrationStatus: prof.registrationStatus,
    verificationAuthority: prof.verificationAuthority ?? null,
    verificationExpiryDate: prof.verificationExpiryDate ?? null,
    verificationEvidenceStatus: prof.verificationEvidenceStatus,
    platformSubscriptionStatus: prof.platformSubscriptionStatus ?? 'NONE',
    platformSubscriptionExpiresAt: prof.platformSubscriptionExpiresAt ?? null,
    accountLinkStatus: 'LINKED',
    accountLinkedAt: prof.accountLinkedAt ?? linkDoc.linkedAt ?? null,
    accountLinkMethod: prof.accountLinkMethod ?? linkDoc.linkMethod ?? 'ONE_TIME_CODE',
    updatedAt: prof.updatedAt
  };
}

/**
 * Creates the Express router exposing all Phase 1D Step 3 account-linking HTTP endpoints.
 */
export function createDaktariAccountLinkRouter(
  options: DaktariAccountLinkHttpRouterOptions
): express.Router {
  const router = express.Router();
  const getNowMs = options.nowMs ?? (() => Date.now());
  const getNodeEnv = () => options.nodeEnv ?? process.env.NODE_ENV ?? 'production';

  const getReadyAdapter = (): DurableDaktariRegistryPersistenceContract | null => {
    const adapter = options.getAdapter();
    if (!adapter || !adapter.isReady()) {
      return null;
    }
    return adapter;
  };

  const enforceDistributedRateLimit = async (params: {
    res: express.Response;
    requestId: string;
    action: string;
    scope: AccountLinkRateLimitScope;
    rawSubject: string;
    actorAdminUid?: string | null;
    professionalId?: string | null;
  }): Promise<boolean> => {
    const rl = await consumeDistributedAccountLinkRateLimit({
      adapter: getReadyAdapter(),
      scope: params.scope,
      rawSubject: params.rawSubject,
      nowMs: getNowMs(),
      pepperOptions: options.pepperOptions
    });

    if (rl.ok === false) {
      logDaktariSecurityEvent({
        requestId: params.requestId,
        action: params.action,
        professionalId: params.professionalId ?? null,
        actorAdminUid: params.actorAdminUid ?? null,
        outcome: 'ERROR',
        reasonCode: rl.errorCode,
        safeSummary: `Distributed rate-limit check failed closed (${params.scope}).`
      });
      params.res.status(rl.httpStatus).json({
        ok: false,
        httpStatus: rl.httpStatus,
        errorCode: rl.errorCode,
        code: rl.errorCode,
        error: rl.message,
        requestId: params.requestId
      });
      return false;
    }

    if (!rl.allowed) {
      params.res.setHeader('Retry-After', String(rl.retryAfterSeconds));
      logDaktariSecurityEvent({
        requestId: params.requestId,
        action: params.action,
        professionalId: params.professionalId ?? null,
        actorAdminUid: params.actorAdminUid ?? null,
        outcome: 'RATE_LIMITED_429',
        reasonCode: `RATE_LIMIT_EXCEEDED_${params.scope}`,
        safeSummary: `Distributed rate limit exceeded for scope ${params.scope}.`
      });
      params.res.status(429).json({
        ok: false,
        httpStatus: 429,
        errorCode: 'RATE_LIMIT_EXCEEDED',
        code: 'RATE_LIMIT_EXCEEDED',
        error: 'Umezidi kikomo cha maombi. Tafadhali subiri kidogo kabla ya kujaribu tena.',
        retryAfterSeconds: rl.retryAfterSeconds,
        requestId: params.requestId
      });
      return false;
    }

    return true;
  };

  /**
   * Dedicated Admin Authorization Middleware for `/api/admin/daktari/professionals/:professionalId/...`
   * Reuses `verifyDaktariAdminRequest()` (and seamlessly respects `res.locals.daktariAdminUid`
   * when already verified by server.ts's parent `/api/admin/daktari` middleware).
   */
  const requireVerifiedAdmin: express.RequestHandler = async (req, res, next) => {
    setNoStoreSecurityHeaders(res);
    const requestId =
      typeof res.locals.daktariRequestId === 'string' && res.locals.daktariRequestId
        ? res.locals.daktariRequestId
        : generateRequestId();
    res.locals.daktariRequestId = requestId;

    if (typeof res.locals.daktariAdminUid === 'string' && res.locals.daktariAdminUid.trim()) {
      return next();
    }

    const authResult = await verifyDaktariAdminRequest({
      headers: req.headers as Record<string, any>,
      body: req.body as Record<string, any>,
      clientIp: resolveTrustedClientIp(req),
      requestId,
      action: `${req.method} ${req.originalUrl}`,
      nowMs: getNowMs(),
      nodeEnv: getNodeEnv()
    });

    if (!authResult.authorized || !authResult.actorAdminUid) {
      return res.status(authResult.statusCode).json({
        ok: false,
        httpStatus: authResult.statusCode,
        errorCode: authResult.code,
        code: authResult.code,
        error: authResult.error || 'Ruhusa imekataliwa.',
        requestId
      });
    }

    res.locals.daktariAdminUid = authResult.actorAdminUid;
    return next();
  };

  /**
   * Dedicated Ordinary Authenticated User Middleware using `verifyAuthenticatedFirebaseUser()`.
   * Strictly accepts Bearer Firebase ID tokens only, verifies revocation, checks Firebase Auth
   * account and `/users/{uid}` status, ignores spoofed headers/body/query UID or role fields,
   * and fails closed on Auth/Firestore outage.
   */
  const requireAuthenticatedUser: express.RequestHandler = async (req, res, next) => {
    setNoStoreSecurityHeaders(res);
    const requestId = generateRequestId();
    res.locals.daktariRequestId = requestId;

    const authResult: DaktariAuthenticatedUserResult = await verifyAuthenticatedFirebaseUser({
      headers: req.headers as Record<string, any>,
      clientIp: resolveTrustedClientIp(req),
      requestId,
      action: `${req.method} ${req.originalUrl}`,
      nowMs: getNowMs(),
      nodeEnv: getNodeEnv()
    });

    if (!authResult.authenticated || !authResult.uid) {
      return res.status(authResult.statusCode).json({
        ok: false,
        httpStatus: authResult.statusCode,
        errorCode: authResult.code,
        code: authResult.code,
        error: authResult.error || 'Uthibitisho wa mtumiaji unahitajika.',
        requestId
      });
    }

    if (authResult.emailVerified !== true) {
      logDaktariSecurityEvent({
        requestId,
        action: `${req.method} ${req.originalUrl}`,
        outcome: 'DENIED_403',
        reasonCode: 'EMAIL_VERIFICATION_REQUIRED',
        safeSummary: 'Authenticated user with unverified email denied account-linking access.'
      });
      return res.status(403).json({
        ok: false,
        httpStatus: 403,
        errorCode: 'EMAIL_VERIFICATION_REQUIRED',
        code: 'EMAIL_VERIFICATION_REQUIRED',
        error:
          'Tafadhali thibitisha barua pepe yako kwanza kabla ya kuunganisha au kusimamia wasifu wa kitaalamu.',
        requestId
      });
    }

    res.locals.daktariAuthenticatedUser = {
      uid: authResult.uid,
      email: authResult.email ?? null,
      emailVerified: true,
      role: authResult.role || 'farmer',
      authTimeSeconds:
        typeof authResult.authTimeSeconds === 'number' ? authResult.authTimeSeconds : null
    };
    return next();
  };

  // ==========================================================================
  // 3A. ADMIN: ISSUE LINKING CODE
  // POST /api/admin/daktari/professionals/:professionalId/link-code
  // ==========================================================================
  router.post(
    '/api/admin/daktari/professionals/:professionalId/link-code',
    requireVerifiedAdmin,
    async (req, res) => {
      const action = 'ADMIN_ISSUE_LINK_CODE';
      const requestId = res.locals.daktariRequestId as string;
      const actorAdminUid = res.locals.daktariAdminUid as string;
      const professionalId =
        typeof req.params.professionalId === 'string' ? req.params.professionalId.trim() : '';

      if (!VALID_DOC_ID_REGEX.test(professionalId)) {
        return res.status(400).json({
          ok: false,
          httpStatus: 400,
          errorCode: 'INVALID_PROFESSIONAL_ID',
          code: 'INVALID_PROFESSIONAL_ID',
          error: 'professionalId si sahihi.',
          requestId
        });
      }

      // Distributed admin issuance rate limit (10 / 15 minutes)
      const rateAllowed = await enforceDistributedRateLimit({
        res,
        requestId,
        action,
        scope: 'ADMIN_ISSUE_CODE',
        rawSubject: actorAdminUid,
        actorAdminUid,
        professionalId
      });
      if (!rateAllowed) return;

      const body = req.body === undefined || req.body === null ? {} : req.body;
      if (!isPlainObject(body)) {
        return res.status(400).json({
          ok: false,
          httpStatus: 400,
          errorCode: 'INVALID_PAYLOAD',
          code: 'INVALID_PAYLOAD',
          error: 'Muundo wa ombi (JSON object) si sahihi.',
          requestId
        });
      }

      const unexpectedKeys = findUnexpectedBodyKeys(body, ['ttlHours', 'reason']);
      if (unexpectedKeys.length > 0) {
        return res.status(400).json({
          ok: false,
          httpStatus: 400,
          errorCode: 'INVALID_PAYLOAD',
          code: 'INVALID_PAYLOAD',
          error: 'Taarifa zisizoruhusiwa kwenye ombi zimekataliwa.',
          requestId
        });
      }

      let ttlHours: number | undefined = undefined;
      if (body.ttlHours !== undefined && body.ttlHours !== null) {
        if (typeof body.ttlHours !== 'number' || !Number.isFinite(body.ttlHours)) {
          return res.status(400).json({
            ok: false,
            httpStatus: 400,
            errorCode: 'INVALID_LINKING_CODE_TTL',
            code: 'INVALID_LINKING_CODE_TTL',
            error: 'Muda wa uhalali wa kodi (ttlHours) lazima uwe namba kati ya saa 1 na saa 72.',
            requestId
          });
        }
        ttlHours = body.ttlHours;
      }

      let reason = 'Msimamizi ametoa kodi ya mara moja ya kuunganisha akaunti ya mtaalamu.';
      if (body.reason !== undefined && body.reason !== null) {
        if (typeof body.reason !== 'string' || !body.reason.trim() || body.reason.trim().length > 300) {
          return res.status(400).json({
            ok: false,
            httpStatus: 400,
            errorCode: 'INVALID_PAYLOAD',
            code: 'INVALID_PAYLOAD',
            error: 'Sababu (reason) lazima iwe maandishi sahihi yasiyozidi herufi 300.',
            requestId
          });
        }
        reason = body.reason.trim();
      }

      const adapter = getReadyAdapter();
      if (!adapter || typeof adapter.issueLinkCodeAtomically !== 'function') {
        return res.status(503).json({
          ok: false,
          httpStatus: 503,
          errorCode: 'PERSISTENCE_UNAVAILABLE',
          code: 'PERSISTENCE_UNAVAILABLE',
          error: 'Huduma ya hifadhidata ya daftari haipatikani kwa sasa (Fail-Closed).',
          requestId
        });
      }

      const nowMs = getNowMs();
      let bundle: ReturnType<typeof generateAccountLinkingCode>;
      try {
        bundle = generateAccountLinkingCode({
          ttlHours,
          nowMs,
          pepperOptions: options.pepperOptions
        });
      } catch (err: any) {
        if (err instanceof DaktariLinkCryptoError) {
          const status = err.code === 'INVALID_LINKING_CODE_TTL' ? 400 : 503;
          const code =
            err.code === 'INVALID_LINKING_CODE_TTL'
              ? 'INVALID_LINKING_CODE_TTL'
              : 'PERSISTENCE_UNAVAILABLE';
          return res.status(status).json({
            ok: false,
            httpStatus: status,
            errorCode: code,
            code,
            error:
              status === 400
                ? err.message
                : 'Usanidi wa usalama wa seva wa kutoa kodi haujakamilika (Fail-Closed).',
            requestId
          });
        }
        return res.status(503).json({
          ok: false,
          httpStatus: 503,
          errorCode: 'PERSISTENCE_UNAVAILABLE',
          code: 'PERSISTENCE_UNAVAILABLE',
          error: 'Imeshindwa kutengeneza kodi ya kuunganisha kwa usalama.',
          requestId
        });
      }

      const auditEventId = generateLinkAuditEventId('aud_link_issue');
      const result = await adapter.issueLinkCodeAtomically({
        professionalId,
        actorAdminUid,
        tokenId: bundle.tokenId,
        codeHash: bundle.codeHash,
        issuedAt: bundle.issuedAt,
        expiresAt: bundle.expiresAt,
        expiresAtMs: bundle.expiresAtMs,
        maxAttempts: bundle.maxAttempts,
        auditEventId,
        reason,
        nowMs
      });

      if (result.ok === false) {
        logDaktariSecurityEvent({
          requestId,
          action,
          professionalId,
          actorAdminUid,
          outcome: result.httpStatus >= 500 ? 'ERROR' : 'VALIDATION_FAILED_400',
          reasonCode: result.errorCode,
          safeSummary: `Issue linking code rejected (${result.errorCode}).`
        });
        return res.status(result.httpStatus).json({
          ok: false,
          httpStatus: result.httpStatus,
          errorCode: result.errorCode,
          code: result.errorCode,
          error: result.message,
          requestId
        });
      }

      logDaktariSecurityEvent({
        requestId,
        action,
        professionalId,
        actorAdminUid,
        outcome: 'SUCCESS',
        reasonCode: 'ACCOUNT_LINK_CODE_ISSUED',
        safeSummary: `Issued one-time linking token ${result.tokenId} for ${professionalId} (expires ${result.expiresAt}).`
      });

      // Return plaintext code ONCE ONLY; never return codeHash, normalizedSecret, or token internals
      return res.status(201).json({
        ok: true,
        professionalId: result.professionalId,
        tokenId: result.tokenId,
        code: bundle.rawCode,
        expiresAt: result.expiresAt,
        expiresAtMs: result.expiresAtMs,
        ttlHours: bundle.ttlHours,
        maxAttempts: bundle.maxAttempts,
        replacedPreviousTokenId: result.replacedPreviousTokenId,
        auditEventId: result.auditEventId,
        displayOnceNotice:
          'Kodi hii inaonyeshwa mara moja pekee. Mkabidhi mtaalamu kupitia njia salama.'
      });
    }
  );

  // ==========================================================================
  // 3B. ADMIN: REVOKE LINKING CODE
  // POST /api/admin/daktari/professionals/:professionalId/link-code/revoke
  // ==========================================================================
  router.post(
    '/api/admin/daktari/professionals/:professionalId/link-code/revoke',
    requireVerifiedAdmin,
    async (req, res) => {
      const action = 'ADMIN_REVOKE_LINK_CODE';
      const requestId = res.locals.daktariRequestId as string;
      const actorAdminUid = res.locals.daktariAdminUid as string;
      const professionalId =
        typeof req.params.professionalId === 'string' ? req.params.professionalId.trim() : '';

      if (!VALID_DOC_ID_REGEX.test(professionalId)) {
        return res.status(400).json({
          ok: false,
          httpStatus: 400,
          errorCode: 'INVALID_PROFESSIONAL_ID',
          code: 'INVALID_PROFESSIONAL_ID',
          error: 'professionalId si sahihi.',
          requestId
        });
      }

      // Distributed admin revocation rate limit (20 / 15 minutes)
      const rateAllowed = await enforceDistributedRateLimit({
        res,
        requestId,
        action,
        scope: 'ADMIN_REVOKE_CODE',
        rawSubject: actorAdminUid,
        actorAdminUid,
        professionalId
      });
      if (!rateAllowed) return;

      const body = req.body;
      if (!isPlainObject(body)) {
        return res.status(400).json({
          ok: false,
          httpStatus: 400,
          errorCode: 'INVALID_PAYLOAD',
          code: 'INVALID_PAYLOAD',
          error: 'Muundo wa ombi la kubatilisha kodi si sahihi.',
          requestId
        });
      }

      const unexpectedKeys = findUnexpectedBodyKeys(body, ['tokenId', 'reason']);
      if (unexpectedKeys.length > 0) {
        return res.status(400).json({
          ok: false,
          httpStatus: 400,
          errorCode: 'INVALID_PAYLOAD',
          code: 'INVALID_PAYLOAD',
          error: 'Taarifa zisizoruhusiwa kwenye ombi la kubatilisha kodi zimekataliwa.',
          requestId
        });
      }

      const tokenId = typeof body.tokenId === 'string' ? body.tokenId.trim() : '';
      const reason = typeof body.reason === 'string' ? body.reason.trim() : '';

      if (!isValidLinkingTokenSelector(tokenId)) {
        return res.status(400).json({
          ok: false,
          httpStatus: 400,
          errorCode: 'INVALID_TOKEN_ID',
          code: 'INVALID_TOKEN_ID',
          error: 'tokenId sahihi inahitajika ili kubatilisha kodi ya kuunganisha.',
          requestId
        });
      }

      if (!reason || reason.length < 3 || reason.length > 300) {
        return res.status(400).json({
          ok: false,
          httpStatus: 400,
          errorCode: 'REASON_REQUIRED',
          code: 'REASON_REQUIRED',
          error: 'Sababu rasmi ya kubatilisha kodi (angalau herufi 3) inahitajika.',
          requestId
        });
      }

      const adapter = getReadyAdapter();
      if (!adapter || typeof adapter.revokeLinkCodeAtomically !== 'function') {
        return res.status(503).json({
          ok: false,
          httpStatus: 503,
          errorCode: 'PERSISTENCE_UNAVAILABLE',
          code: 'PERSISTENCE_UNAVAILABLE',
          error: 'Huduma ya hifadhidata ya daftari haipatikani kwa sasa (Fail-Closed).',
          requestId
        });
      }

      const auditEventId = generateLinkAuditEventId('aud_link_revoke');
      const result = await adapter.revokeLinkCodeAtomically({
        professionalId,
        tokenId,
        actorType: 'ADMIN',
        actorAdminUid,
        actorUid: actorAdminUid,
        reason,
        auditEventId,
        nowMs: getNowMs()
      });

      if (result.ok === false) {
        logDaktariSecurityEvent({
          requestId,
          action,
          professionalId,
          actorAdminUid,
          outcome: result.httpStatus >= 500 ? 'ERROR' : 'VALIDATION_FAILED_400',
          reasonCode: result.errorCode,
          safeSummary: `Revoke linking code rejected (${result.errorCode}).`
        });
        return res.status(result.httpStatus).json({
          ok: false,
          httpStatus: result.httpStatus,
          errorCode: result.errorCode,
          code: result.errorCode,
          error: result.message,
          requestId
        });
      }

      logDaktariSecurityEvent({
        requestId,
        action,
        professionalId,
        actorAdminUid,
        outcome: 'SUCCESS',
        reasonCode: 'ACCOUNT_LINK_CODE_REVOKED',
        safeSummary: `Revoked linking token ${result.tokenId} for ${professionalId}.`
      });

      return res.status(200).json({
        ok: true,
        professionalId: result.professionalId,
        tokenId: result.tokenId,
        status: 'REVOKED',
        revokedAt: result.committedAt,
        auditEventId: result.auditEventId
      });
    }
  );

  // ==========================================================================
  // 3C. ADMIN: UNLINK ACCOUNT
  // POST /api/admin/daktari/professionals/:professionalId/unlink-account
  // ==========================================================================
  router.post(
    '/api/admin/daktari/professionals/:professionalId/unlink-account',
    requireVerifiedAdmin,
    async (req, res) => {
      const action = 'ADMIN_UNLINK_ACCOUNT';
      const requestId = res.locals.daktariRequestId as string;
      const actorAdminUid = res.locals.daktariAdminUid as string;
      const professionalId =
        typeof req.params.professionalId === 'string' ? req.params.professionalId.trim() : '';

      if (!VALID_DOC_ID_REGEX.test(professionalId)) {
        return res.status(400).json({
          ok: false,
          httpStatus: 400,
          errorCode: 'INVALID_PROFESSIONAL_ID',
          code: 'INVALID_PROFESSIONAL_ID',
          error: 'professionalId si sahihi.',
          requestId
        });
      }

      // Distributed admin unlink rate limit (20 / 15 minutes)
      const rateAllowed = await enforceDistributedRateLimit({
        res,
        requestId,
        action,
        scope: 'ADMIN_UNLINK_ACCOUNT',
        rawSubject: actorAdminUid,
        actorAdminUid,
        professionalId
      });
      if (!rateAllowed) return;

      const body = req.body;
      if (!isPlainObject(body)) {
        return res.status(400).json({
          ok: false,
          httpStatus: 400,
          errorCode: 'INVALID_PAYLOAD',
          code: 'INVALID_PAYLOAD',
          error: 'Muundo wa ombi la kutenganisha akaunti si sahihi.',
          requestId
        });
      }

      // Strictly forbid ownership transfer / userId injection fields
      const unexpectedKeys = findUnexpectedBodyKeys(body, ['reasonCode', 'explanation']);
      if (unexpectedKeys.length > 0) {
        return res.status(400).json({
          ok: false,
          httpStatus: 400,
          errorCode: 'INVALID_PAYLOAD',
          code: 'INVALID_PAYLOAD',
          error: 'Taarifa zisizoruhusiwa kwenye ombi la kutenganisha akaunti zimekataliwa.',
          requestId
        });
      }

      const rawReasonCode = typeof body.reasonCode === 'string' ? body.reasonCode.trim() : '';
      if (!ADMIN_UNLINK_REASON_CODE_SET.has(rawReasonCode)) {
        return res.status(400).json({
          ok: false,
          httpStatus: 400,
          errorCode: 'INVALID_UNLINK_REASON',
          code: 'INVALID_UNLINK_REASON',
          error:
            'reasonCode rasmi inahitajika (COMPROMISED_ACCOUNT, LOST_ACCOUNT_ACCESS, WRONG_ACCOUNT_LINKED, USER_ACCOUNT_DELETED, USER_ACCOUNT_DISABLED, au OTHER_APPROVED_REASON).',
          requestId
        });
      }
      const reasonCode = rawReasonCode as AdminUnlinkReasonCode;

      const explanation = typeof body.explanation === 'string' ? body.explanation.trim() : '';
      if (reasonCode === 'OTHER_APPROVED_REASON' && explanation.length < 10) {
        return res.status(400).json({
          ok: false,
          httpStatus: 400,
          errorCode: 'EXPLANATION_REQUIRED',
          code: 'EXPLANATION_REQUIRED',
          error:
            'Maelezo ya kina (angalau herufi 10) yanahitajika unapochagua OTHER_APPROVED_REASON.',
          requestId
        });
      }
      if (explanation.length > 500) {
        return res.status(400).json({
          ok: false,
          httpStatus: 400,
          errorCode: 'INVALID_PAYLOAD',
          code: 'INVALID_PAYLOAD',
          error: 'Maelezo yasizidi herufi 500.',
          requestId
        });
      }

      const adapter = getReadyAdapter();
      if (
        !adapter ||
        typeof adapter.getProfessionalById !== 'function' ||
        typeof adapter.unlinkAccountAtomically !== 'function'
      ) {
        return res.status(503).json({
          ok: false,
          httpStatus: 503,
          errorCode: 'PERSISTENCE_UNAVAILABLE',
          code: 'PERSISTENCE_UNAVAILABLE',
          error: 'Huduma ya hifadhidata ya daftari haipatikani kwa sasa (Fail-Closed).',
          requestId
        });
      }

      let existingProf: ProfessionalRegistryRecord | null;
      try {
        existingProf = await adapter.getProfessionalById(professionalId);
      } catch {
        return res.status(503).json({
          ok: false,
          httpStatus: 503,
          errorCode: 'PERSISTENCE_UNAVAILABLE',
          code: 'PERSISTENCE_UNAVAILABLE',
          error: 'Imeshindwa kusoma rekodi ya mtaalamu kutoka Firestore (Fail-Closed).',
          requestId
        });
      }

      if (!existingProf) {
        return res.status(404).json({
          ok: false,
          httpStatus: 404,
          errorCode: 'NOT_FOUND',
          code: 'NOT_FOUND',
          error: 'Rekodi ya mtaalamu haikupatikana.',
          requestId
        });
      }

      const linkMeta = normalizeProfessionalLinkingMetadata(existingProf);
      if (!linkMeta.userId || linkMeta.accountLinkStatus !== 'LINKED') {
        return res.status(409).json({
          ok: false,
          httpStatus: 409,
          errorCode: 'PROFESSIONAL_NOT_LINKED',
          code: 'PROFESSIONAL_NOT_LINKED',
          error: 'Rekodi hii ya mtaalamu haijaunganishwa na akaunti yoyote kwa sasa.',
          requestId
        });
      }

      const structuredReason = explanation
        ? `${reasonCode}: ${explanation}`
        : `${reasonCode}`;
      const auditEventId = generateLinkAuditEventId('aud_link_admin_unlink');

      const result = await adapter.unlinkAccountAtomically({
        professionalId,
        expectedUserId: linkMeta.userId,
        actorType: 'ADMIN',
        actorUid: actorAdminUid,
        actorAdminUid,
        reason: structuredReason,
        auditEventId,
        nowMs: getNowMs()
      });

      if (result.ok === false) {
        logDaktariSecurityEvent({
          requestId,
          action,
          professionalId,
          actorAdminUid,
          outcome: result.httpStatus >= 500 ? 'ERROR' : 'VALIDATION_FAILED_400',
          reasonCode: result.errorCode,
          safeSummary: `Admin account unlink rejected (${result.errorCode}).`
        });
        return res.status(result.httpStatus).json({
          ok: false,
          httpStatus: result.httpStatus,
          errorCode: result.errorCode,
          code: result.errorCode,
          error: result.message,
          requestId
        });
      }

      logDaktariSecurityEvent({
        requestId,
        action,
        professionalId,
        actorAdminUid,
        outcome: 'SUCCESS',
        reasonCode: 'ACCOUNT_UNLINKED_BY_ADMIN',
        safeSummary: `Admin unlinked account from ${professionalId} (${reasonCode}).`
      });

      return res.status(200).json({
        ok: true,
        professionalId: result.professionalId,
        accountLinkStatus: 'UNLINKED',
        unlinkedAt: result.committedAt,
        reasonCode,
        revokedTokenId: result.revokedTokenId,
        auditEventId: result.auditEventId
      });
    }
  );

  // ==========================================================================
  // 4A. USER: REDEEM LINKING CODE
  // POST /api/daktari/account-link/redeem
  // ==========================================================================
  router.post(
    '/api/daktari/account-link/redeem',
    requireAuthenticatedUser,
    async (req, res) => {
      const action = 'USER_REDEEM_LINK_CODE';
      const requestId = res.locals.daktariRequestId as string;
      const user = res.locals.daktariAuthenticatedUser as {
        uid: string;
        role: string;
        authTimeSeconds: number | null;
      };
      const verifiedUid = user.uid;
      const trustedIp = resolveTrustedClientIp(req);

      // 1. Apply distributed IP (15/15m) and UID (5/15m) rate limits BEFORE parsing body/code
      //    so malformed and invalid redemption attempts always count against limits.
      const ipAllowed = await enforceDistributedRateLimit({
        res,
        requestId,
        action,
        scope: 'REDEEM_IP',
        rawSubject: trustedIp
      });
      if (!ipAllowed) return;

      const uidAllowed = await enforceDistributedRateLimit({
        res,
        requestId,
        action,
        scope: 'REDEEM_UID',
        rawSubject: verifiedUid
      });
      if (!uidAllowed) return;

      // 2. Request body must accept ONLY `{ code }` — reject unexpected identity/role fields
      const body = req.body;
      if (!isPlainObject(body)) {
        return res.status(400).json({
          ok: false,
          httpStatus: 400,
          errorCode: 'INVALID_PAYLOAD',
          code: 'INVALID_PAYLOAD',
          error: 'Muundo wa ombi si sahihi. Tuma kodi ya kuunganisha pekee.',
          requestId
        });
      }

      const unexpectedKeys = findUnexpectedBodyKeys(body, ['code']);
      if (unexpectedKeys.length > 0) {
        logDaktariSecurityEvent({
          requestId,
          action,
          outcome: 'VALIDATION_FAILED_400',
          reasonCode: 'UNEXPECTED_REDEEM_BODY_FIELDS',
          safeSummary: 'Rejected unexpected identity/role fields on link redemption request.'
        });
        return res.status(400).json({
          ok: false,
          httpStatus: 400,
          errorCode: 'INVALID_PAYLOAD',
          code: 'INVALID_PAYLOAD',
          error: 'Ombi lina taarifa zisizoruhusiwa. Tuma sehemu ya "code" pekee.',
          requestId
        });
      }

      // 3. Parse split-token selector & hash secret (fails closed 503 if server pepper missing)
      let parsed: ReturnType<typeof parseAndHashLinkingCode>;
      try {
        parsed = parseAndHashLinkingCode(body.code, options.pepperOptions);
      } catch (err: any) {
        if (err instanceof DaktariLinkCryptoError && err.code === 'LINK_TOKEN_PEPPER_MISSING') {
          return res.status(503).json({
            ok: false,
            httpStatus: 503,
            errorCode: 'PERSISTENCE_UNAVAILABLE',
            code: 'PERSISTENCE_UNAVAILABLE',
            error: 'Huduma ya usalama wa kuthibitisha kodi haipatikani kwa sasa (Fail-Closed).',
            requestId
          });
        }
        parsed = null;
      }

      // Malformed code returns exact same uniform generic invalid-code response
      if (!parsed) {
        return res.status(400).json({
          ok: false,
          httpStatus: 400,
          errorCode: 'INVALID_OR_EXPIRED_LINK_CODE',
          code: 'INVALID_OR_EXPIRED_LINK_CODE',
          error: GENERIC_INVALID_CODE_MESSAGE,
          requestId
        });
      }

      const adapter = getReadyAdapter();
      if (!adapter || typeof adapter.redeemLinkCodeAtomically !== 'function') {
        return res.status(503).json({
          ok: false,
          httpStatus: 503,
          errorCode: 'PERSISTENCE_UNAVAILABLE',
          code: 'PERSISTENCE_UNAVAILABLE',
          error: 'Huduma ya hifadhidata haipatikani kwa sasa (Fail-Closed).',
          requestId
        });
      }

      // 4. Call redeemLinkCodeAtomically() DIRECTLY (never recordLinkCodeFailedAttemptAtomically)
      const auditEventId = generateLinkAuditEventId('aud_link_redeem');
      const result = await adapter.redeemLinkCodeAtomically({
        tokenId: parsed.tokenId,
        submittedCodeHash: parsed.codeHash,
        verifiedUserId: verifiedUid,
        verifiedActorUid: verifiedUid,
        auditEventId,
        nowMs: getNowMs()
      });

      if (result.ok === false) {
        if (result.errorCode === 'INVALID_OR_EXPIRED_LINK_CODE') {
          logDaktariSecurityEvent({
            requestId,
            action,
            outcome: 'VALIDATION_FAILED_400',
            reasonCode: 'INVALID_OR_EXPIRED_LINK_CODE',
            safeSummary: 'Account-link code redemption failed with generic invalid/expired error.'
          });
          // Strictly identical generic response (never expose rolledBack or token existence)
          return res.status(400).json({
            ok: false,
            httpStatus: 400,
            errorCode: 'INVALID_OR_EXPIRED_LINK_CODE',
            code: 'INVALID_OR_EXPIRED_LINK_CODE',
            error: GENERIC_INVALID_CODE_MESSAGE,
            requestId
          });
        }

        logDaktariSecurityEvent({
          requestId,
          action,
          outcome: result.httpStatus >= 500 ? 'ERROR' : 'VALIDATION_FAILED_400',
          reasonCode: result.errorCode,
          safeSummary: `Account-link redemption rejected (${result.errorCode}).`
        });
        return res.status(result.httpStatus).json({
          ok: false,
          httpStatus: result.httpStatus,
          errorCode: result.errorCode,
          code: result.errorCode,
          error: result.message,
          requestId
        });
      }

      logDaktariSecurityEvent({
        requestId,
        action,
        professionalId: result.professionalId,
        outcome: 'SUCCESS',
        reasonCode: 'ACCOUNT_LINKED',
        safeSummary: `Verified user linked to professional ${result.professionalId} via ONE_TIME_CODE.`
      });

      return res.status(200).json({
        ok: true,
        linked: true,
        professionalId: result.professionalId,
        accountLinkStatus: 'LINKED',
        linkMethod: result.linkMethod,
        linkedAt: result.committedAt,
        auditEventId: result.auditEventId
      });
    }
  );

  // ==========================================================================
  // 4B. USER: GET OWN LINKED PROFESSIONAL PROFILE
  // GET /api/daktari/me/professional
  // ==========================================================================
  router.get(
    '/api/daktari/me/professional',
    requireAuthenticatedUser,
    async (req, res) => {
      const action = 'USER_GET_OWN_PROFESSIONAL';
      const requestId = res.locals.daktariRequestId as string;
      const user = res.locals.daktariAuthenticatedUser as {
        uid: string;
        role: string;
      };
      const verifiedUid = user.uid;

      const adapter = getReadyAdapter();
      if (
        !adapter ||
        typeof adapter.getAccountLinkByUserId !== 'function' ||
        typeof adapter.getProfessionalById !== 'function'
      ) {
        return res.status(503).json({
          ok: false,
          httpStatus: 503,
          errorCode: 'PERSISTENCE_UNAVAILABLE',
          code: 'PERSISTENCE_UNAVAILABLE',
          error: 'Huduma ya hifadhidata ya daftari haipatikani kwa sasa (Fail-Closed).',
          requestId
        });
      }

      // Read authoritative /professionalAccountLinks/{uid} directly from Firestore (never stale cache)
      let linkDoc: ProfessionalAccountLinkDocument | null;
      try {
        linkDoc = await adapter.getAccountLinkByUserId(verifiedUid);
      } catch {
        return res.status(503).json({
          ok: false,
          httpStatus: 503,
          errorCode: 'PERSISTENCE_UNAVAILABLE',
          code: 'PERSISTENCE_UNAVAILABLE',
          error: 'Imeshindwa kuthibitisha kiungo cha akaunti kutoka Firestore (Fail-Closed).',
          requestId
        });
      }

      if (!linkDoc || linkDoc.status !== 'ACTIVE') {
        return res.status(200).json({
          ok: true,
          linked: false,
          professional: null
        });
      }

      if (
        linkDoc.userId !== verifiedUid ||
        !VALID_DOC_ID_REGEX.test(linkDoc.professionalId || '')
      ) {
        return res.status(409).json({
          ok: false,
          httpStatus: 409,
          errorCode: 'LINK_OWNERSHIP_MISMATCH',
          code: 'LINK_OWNERSHIP_MISMATCH',
          error: 'Rekodi ya kiungo cha akaunti haiendani na utambulisho wako.',
          requestId
        });
      }

      // Read authoritative /professionals/{professionalId} directly from Firestore
      let prof: ProfessionalRegistryRecord | null;
      try {
        prof = await adapter.getProfessionalById(linkDoc.professionalId);
      } catch {
        return res.status(503).json({
          ok: false,
          httpStatus: 503,
          errorCode: 'PERSISTENCE_UNAVAILABLE',
          code: 'PERSISTENCE_UNAVAILABLE',
          error: 'Imeshindwa kusoma wasifu wa mtaalamu kutoka Firestore (Fail-Closed).',
          requestId
        });
      }

      const normalizedProfLink = normalizeProfessionalLinkingMetadata(prof);
      if (
        !prof ||
        prof.professionalId !== linkDoc.professionalId ||
        normalizedProfLink.userId !== verifiedUid ||
        normalizedProfLink.accountLinkStatus !== 'LINKED'
      ) {
        logDaktariSecurityEvent({
          requestId,
          action,
          professionalId: linkDoc.professionalId,
          outcome: 'ERROR',
          reasonCode: 'LINK_INTEGRITY_MISMATCH',
          safeSummary: 'Bidirectional ownership check failed between account link and professional record.'
        });
        return res.status(409).json({
          ok: false,
          httpStatus: 409,
          errorCode: 'LINK_OWNERSHIP_MISMATCH',
          code: 'LINK_OWNERSHIP_MISMATCH',
          error: 'Taarifa za umiliki wa wasifu hazilingani; tafadhali wasiliana na msimamizi.',
          requestId
        });
      }

      const safeSelfView = buildSafeSelfLinkedProfessionalView(prof, linkDoc);

      return res.status(200).json({
        ok: true,
        linked: true,
        professional: safeSelfView
      });
    }
  );

  // ==========================================================================
  // 4C. USER: SELF-UNLINK ACCOUNT
  // POST /api/daktari/me/professional/unlink
  // ==========================================================================
  router.post(
    '/api/daktari/me/professional/unlink',
    requireAuthenticatedUser,
    async (req, res) => {
      const action = 'USER_SELF_UNLINK_ACCOUNT';
      const requestId = res.locals.daktariRequestId as string;
      const user = res.locals.daktariAuthenticatedUser as {
        uid: string;
        role: string;
        authTimeSeconds: number | null;
      };
      const verifiedUid = user.uid;

      // 1. Distributed self-unlink rate limit (3 / 15 minutes per verified UID)
      const rateAllowed = await enforceDistributedRateLimit({
        res,
        requestId,
        action,
        scope: 'SELF_UNLINK_UID',
        rawSubject: verifiedUid
      });
      if (!rateAllowed) return;

      // 2. Reject unexpected client fields (do NOT accept professionalId, target UID, auth_time, etc.)
      const body = req.body;
      if (!isPlainObject(body)) {
        return res.status(400).json({
          ok: false,
          httpStatus: 400,
          errorCode: 'INVALID_PAYLOAD',
          code: 'INVALID_PAYLOAD',
          error: 'Muundo wa ombi si sahihi.',
          requestId
        });
      }

      const unexpectedKeys = findUnexpectedBodyKeys(body, ['confirm', 'reason']);
      if (unexpectedKeys.length > 0) {
        return res.status(400).json({
          ok: false,
          httpStatus: 400,
          errorCode: 'INVALID_PAYLOAD',
          code: 'INVALID_PAYLOAD',
          error: 'Taarifa zisizoruhusiwa kwenye ombi la kutenganisha akaunti zimekataliwa.',
          requestId
        });
      }

      if (body.confirm !== true) {
        return res.status(400).json({
          ok: false,
          httpStatus: 400,
          errorCode: 'CONFIRMATION_REQUIRED',
          code: 'CONFIRMATION_REQUIRED',
          error: 'Uthibitisho kamili ({ "confirm": true }) unahitajika kutenganisha akaunti yako.',
          requestId
        });
      }

      let reason = 'Mtumiaji ametenganisha akaunti yake na wasifu wa mtaalamu kwa hiari.';
      if (body.reason !== undefined && body.reason !== null) {
        if (typeof body.reason !== 'string' || !body.reason.trim() || body.reason.trim().length > 300) {
          return res.status(400).json({
            ok: false,
            httpStatus: 400,
            errorCode: 'INVALID_PAYLOAD',
            code: 'INVALID_PAYLOAD',
            error: 'Sababu (reason) lazima iwe maandishi sahihi yasiyozidi herufi 300.',
            requestId
          });
        }
        reason = body.reason.trim();
      }

      // 3. Enforce recent authentication using verified Firebase token `auth_time` (<= 300s)
      const nowMs = getNowMs();
      const nowSeconds = Math.floor(nowMs / 1000);
      const authTimeSeconds = user.authTimeSeconds;
      const authAgeSeconds =
        typeof authTimeSeconds === 'number' && Number.isFinite(authTimeSeconds) && authTimeSeconds > 0
          ? nowSeconds - authTimeSeconds
          : null;

      if (
        authAgeSeconds === null ||
        authAgeSeconds > SELF_UNLINK_MAX_AUTH_AGE_SECONDS ||
        authAgeSeconds < -60
      ) {
        logDaktariSecurityEvent({
          requestId,
          action,
          outcome: 'DENIED_403',
          reasonCode: 'RECENT_AUTHENTICATION_REQUIRED',
          safeSummary: 'Self-unlink denied because Firebase token auth_time is missing or older than 300 seconds.'
        });
        return res.status(403).json({
          ok: false,
          httpStatus: 403,
          errorCode: 'RECENT_AUTHENTICATION_REQUIRED',
          code: 'RECENT_AUTHENTICATION_REQUIRED',
          error:
            'Tafadhali ingia upya (re-authenticate) kabla ya kutenganisha akaunti yako. Uthibitisho wa hivi karibuni (ndani ya dakika 5) unahitajika.',
          maxAuthAgeSeconds: SELF_UNLINK_MAX_AUTH_AGE_SECONDS,
          requestId
        });
      }

      const adapter = getReadyAdapter();
      if (
        !adapter ||
        typeof adapter.getAccountLinkByUserId !== 'function' ||
        typeof adapter.unlinkAccountAtomically !== 'function'
      ) {
        return res.status(503).json({
          ok: false,
          httpStatus: 503,
          errorCode: 'PERSISTENCE_UNAVAILABLE',
          code: 'PERSISTENCE_UNAVAILABLE',
          error: 'Huduma ya hifadhidata haipatikani kwa sasa (Fail-Closed).',
          requestId
        });
      }

      // 4. Resolve linked professional strictly from authoritative /professionalAccountLinks/{uid}
      let linkDoc: ProfessionalAccountLinkDocument | null;
      try {
        linkDoc = await adapter.getAccountLinkByUserId(verifiedUid);
      } catch {
        return res.status(503).json({
          ok: false,
          httpStatus: 503,
          errorCode: 'PERSISTENCE_UNAVAILABLE',
          code: 'PERSISTENCE_UNAVAILABLE',
          error: 'Imeshindwa kuthibitisha kiungo cha akaunti kutoka Firestore (Fail-Closed).',
          requestId
        });
      }

      if (!linkDoc || linkDoc.status !== 'ACTIVE' || linkDoc.userId !== verifiedUid) {
        return res.status(409).json({
          ok: false,
          httpStatus: 409,
          errorCode: 'PROFESSIONAL_NOT_LINKED',
          code: 'PROFESSIONAL_NOT_LINKED',
          error: 'Akaunti yako haijaunganishwa na rekodi yoyote ya mtaalamu.',
          requestId
        });
      }

      // 5. Execute atomic unlink transaction with actorType = USER
      const auditEventId = generateLinkAuditEventId('aud_link_user_unlink');
      const result = await adapter.unlinkAccountAtomically({
        professionalId: linkDoc.professionalId,
        expectedUserId: verifiedUid,
        actorType: 'USER',
        actorUid: verifiedUid,
        actorAdminUid: null,
        reason,
        auditEventId,
        nowMs
      });

      if (result.ok === false) {
        logDaktariSecurityEvent({
          requestId,
          action,
          professionalId: linkDoc.professionalId,
          outcome: result.httpStatus >= 500 ? 'ERROR' : 'VALIDATION_FAILED_400',
          reasonCode: result.errorCode,
          safeSummary: `User self-unlink rejected (${result.errorCode}).`
        });
        return res.status(result.httpStatus).json({
          ok: false,
          httpStatus: result.httpStatus,
          errorCode: result.errorCode,
          code: result.errorCode,
          error: result.message,
          requestId
        });
      }

      logDaktariSecurityEvent({
        requestId,
        action,
        professionalId: result.professionalId,
        outcome: 'SUCCESS',
        reasonCode: 'ACCOUNT_UNLINKED_BY_USER',
        safeSummary: `Verified user unlinked own account from ${result.professionalId}.`
      });

      return res.status(200).json({
        ok: true,
        linked: false,
        professionalId: result.professionalId,
        accountLinkStatus: 'UNLINKED',
        unlinkedAt: result.committedAt,
        auditEventId: result.auditEventId
      });
    }
  );

  return router;
}
