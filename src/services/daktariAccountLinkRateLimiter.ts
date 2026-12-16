/**
 * Ufugaji Update — Daktari Mtaani Kwako V2.1
 * Phase 1D — Step 3: Distributed Server-Side Rate Limiting & Trusted Client IP Resolution
 *
 * Policy:
 * - **Fixed-Window Atomic Firestore Counter Policy** (15-minute windows = 900,000 ms).
 * - Document path: `/professionalAccountLinkRateLimits/{bucketKey}` (strictly server-only).
 * - `bucketKey = "{scope}_{hmacSha256(pepper, domainPrefix + subject).slice(0, 40)}_{windowId}"`.
 * - Every increment executes inside a Firestore transaction (`consumeAccountLinkRateLimitAtomically`),
 *   ensuring shared, server-authoritative enforcement across multiple Cloud Run / Express instances.
 * - Uses server-side clock exclusively (`nowMs`), never client headers or timestamps.
 * - Hashes IP and UID identifiers with server-only HMAC-SHA256 (`DAKTARI_LINK_TOKEN_PEPPER`) and
 *   explicit domain separation (`DAK_RL_IP:v1:` / `DAK_RL_UID:v1:`) so raw IP addresses, raw linking
 *   codes, Bearer tokens, and credentials are NEVER persisted.
 * - Trusts forwarded IP headers ONLY when Express `app.get('trust proxy')` is explicitly configured;
 *   otherwise strictly ignores `x-forwarded-for`, `x-real-ip`, and `forwarded` headers and reads
 *   `req.socket.remoteAddress`.
 * - Fails closed with HTTP 503 (`RATE_LIMIT_UNAVAILABLE`) whenever Firestore or the server pepper
 *   is unavailable. Never falls back to per-instance in-memory Maps and has zero production bypasses.
 */

import crypto from 'node:crypto';
import type express from 'express';
import {
  resolveLinkingCodePepper,
  type LinkingCodePepperOptions
} from './daktariAccountLinkCrypto';
import type {
  AccountLinkRateLimitAtomicResult,
  AccountLinkRateLimitScope,
  DurableDaktariRegistryPersistenceContract
} from '../types/daktari';

export const ACCOUNT_LINK_RATE_LIMIT_POLICY = 'FIXED_WINDOW_ATOMIC_FIRESTORE_COUNTER' as const;
export const ACCOUNT_LINK_RATE_LIMIT_WINDOW_MS = 15 * 60 * 1000; // 15 minutes

export interface AccountLinkRateLimitRule {
  readonly scope: AccountLinkRateLimitScope;
  readonly limit: number;
  readonly windowMs: number;
  readonly subjectKind: 'UID' | 'IP';
}

export const ACCOUNT_LINK_RATE_LIMIT_RULES: Readonly<
  Record<AccountLinkRateLimitScope, AccountLinkRateLimitRule>
> = Object.freeze({
  REDEEM_UID: Object.freeze({
    scope: 'REDEEM_UID',
    limit: 5,
    windowMs: ACCOUNT_LINK_RATE_LIMIT_WINDOW_MS,
    subjectKind: 'UID'
  }),
  REDEEM_IP: Object.freeze({
    scope: 'REDEEM_IP',
    limit: 15,
    windowMs: ACCOUNT_LINK_RATE_LIMIT_WINDOW_MS,
    subjectKind: 'IP'
  }),
  ADMIN_ISSUE_CODE: Object.freeze({
    scope: 'ADMIN_ISSUE_CODE',
    limit: 10,
    windowMs: ACCOUNT_LINK_RATE_LIMIT_WINDOW_MS,
    subjectKind: 'UID'
  }),
  ADMIN_REVOKE_CODE: Object.freeze({
    scope: 'ADMIN_REVOKE_CODE',
    limit: 20,
    windowMs: ACCOUNT_LINK_RATE_LIMIT_WINDOW_MS,
    subjectKind: 'UID'
  }),
  ADMIN_UNLINK_ACCOUNT: Object.freeze({
    scope: 'ADMIN_UNLINK_ACCOUNT',
    limit: 20,
    windowMs: ACCOUNT_LINK_RATE_LIMIT_WINDOW_MS,
    subjectKind: 'UID'
  }),
  SELF_UNLINK_UID: Object.freeze({
    scope: 'SELF_UNLINK_UID',
    limit: 3,
    windowMs: ACCOUNT_LINK_RATE_LIMIT_WINDOW_MS,
    subjectKind: 'UID'
  })
});

function normalizeIpString(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  let trimmed = raw.trim().toLowerCase();
  if (!trimmed) return '';
  // Strip IPv4-mapped IPv6 prefix (e.g., "::ffff:127.0.0.1" -> "127.0.0.1")
  if (trimmed.startsWith('::ffff:')) {
    trimmed = trimmed.slice(7);
  }
  // Remove zone index if present on IPv6 (e.g., "fe80::1%eth0")
  const pctIdx = trimmed.indexOf('%');
  if (pctIdx > 0) {
    trimmed = trimmed.slice(0, pctIdx);
  }
  return trimmed.slice(0, 64);
}

/**
 * Resolves the authoritative client IP address for rate limiting without trusting
 * arbitrary spoofable forwarding headers (`X-Forwarded-For`, `X-Real-IP`, `Forwarded`).
 *
 * - If Express `trust proxy` is explicitly enabled (truthy and not `0` / `false`),
 *   uses Express's proxy-aware `req.ip`.
 * - Otherwise ignores all forwarding headers and reads strictly `req.socket.remoteAddress`.
 */
export function resolveTrustedClientIp(
  req: Pick<express.Request, 'ip' | 'socket' | 'app'>
): string {
  const trustProxySetting =
    req.app && typeof req.app.get === 'function' ? req.app.get('trust proxy') : false;
  const isTrustProxyExplicitlyEnabled =
    trustProxySetting !== false &&
    trustProxySetting !== undefined &&
    trustProxySetting !== null &&
    trustProxySetting !== 0 &&
    trustProxySetting !== 'false' &&
    trustProxySetting !== '0';

  if (isTrustProxyExplicitlyEnabled) {
    const expressIp = normalizeIpString(req.ip);
    if (expressIp) {
      return expressIp;
    }
  }

  const socketIp = normalizeIpString(req.socket?.remoteAddress);
  return socketIp || 'unknown_socket';
}

/**
 * Computes a domain-separated server-only HMAC-SHA256 hash of an IP or UID subject
 * using `DAKTARI_LINK_TOKEN_PEPPER`. Never returns or logs raw identifiers.
 */
export function hashRateLimitSubject(
  kind: 'IP' | 'UID',
  rawSubject: string,
  pepperOptions?: LinkingCodePepperOptions
): string {
  const normalized =
    kind === 'IP' ? normalizeIpString(rawSubject) || 'unknown_socket' : rawSubject.trim();
  const pepper = resolveLinkingCodePepper(pepperOptions);
  const domainPrefix = kind === 'IP' ? 'DAK_RL_IP:v1:' : 'DAK_RL_UID:v1:';
  return crypto
    .createHmac('sha256', pepper)
    .update(`${domainPrefix}${normalized}`, 'utf8')
    .digest('hex');
}

/**
 * Computes deterministic fixed-window bucket metadata for the given server timestamp.
 */
export function buildFixedWindowRateLimitBucket(params: {
  scope: AccountLinkRateLimitScope;
  rawSubject: string;
  nowMs?: number;
  pepperOptions?: LinkingCodePepperOptions;
}): {
  bucketKey: string;
  scope: AccountLinkRateLimitScope;
  windowId: number;
  windowStartMs: number;
  windowEndsAtMs: number;
  limit: number;
  nowMs: number;
} {
  const rule = ACCOUNT_LINK_RATE_LIMIT_RULES[params.scope];
  const nowMs =
    typeof params.nowMs === 'number' && Number.isFinite(params.nowMs) ? params.nowMs : Date.now();
  const windowId = Math.floor(nowMs / rule.windowMs);
  const windowStartMs = windowId * rule.windowMs;
  const windowEndsAtMs = windowStartMs + rule.windowMs;
  const subjectHash = hashRateLimitSubject(rule.subjectKind, params.rawSubject, params.pepperOptions);
  const bucketKey = `${rule.scope}_${subjectHash.slice(0, 40)}_${windowId}`;

  return {
    bucketKey,
    scope: rule.scope,
    windowId,
    windowStartMs,
    windowEndsAtMs,
    limit: rule.limit,
    nowMs
  };
}

/**
 * Consumes one unit from the shared Firestore-backed fixed-window rate-limit counter.
 * Strictly fails closed (HTTP 503 `RATE_LIMIT_UNAVAILABLE`) if Firestore or the pepper
 * is unavailable.
 */
export async function consumeDistributedAccountLinkRateLimit(params: {
  adapter: DurableDaktariRegistryPersistenceContract | null;
  scope: AccountLinkRateLimitScope;
  rawSubject: string;
  nowMs?: number;
  pepperOptions?: LinkingCodePepperOptions;
}): Promise<AccountLinkRateLimitAtomicResult> {
  const { adapter, scope, rawSubject, nowMs, pepperOptions } = params;

  if (
    !adapter ||
    !adapter.isReady() ||
    typeof adapter.consumeAccountLinkRateLimitAtomically !== 'function'
  ) {
    return {
      ok: false,
      httpStatus: 503,
      errorCode: 'RATE_LIMIT_UNAVAILABLE',
      message:
        'Huduma ya kudhibiti idadi ya maombi haipatikani kwa sasa (Fail-Closed).'
    };
  }

  let bucket: ReturnType<typeof buildFixedWindowRateLimitBucket>;
  try {
    bucket = buildFixedWindowRateLimitBucket({
      scope,
      rawSubject,
      nowMs,
      pepperOptions
    });
  } catch {
    return {
      ok: false,
      httpStatus: 503,
      errorCode: 'RATE_LIMIT_UNAVAILABLE',
      message:
        'Usanidi wa seva wa usalama wa kikomo cha maombi haujakamilika (Fail-Closed).'
    };
  }

  return adapter.consumeAccountLinkRateLimitAtomically(bucket);
}
