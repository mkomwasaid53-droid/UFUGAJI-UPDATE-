/**
 * Ufugaji Update — Firebase Email Verification & Account Activation Service
 *
 * Security & Architecture Invariants:
 * 1. Uses ONLY the existing Firebase Authentication instance (`src/lib/firebase.ts`)
 *    and Firebase SDK's built-in `sendEmailVerification()`.
 * 2. Never creates a second Firebase Auth instance or introduces a third-party email provider.
 * 3. Never stores passwords, ID tokens, verification flags, or action codes in Firestore,
 *    localStorage, or sessionStorage.
 * 4. Verification state is derived EXCLUSIVELY from Firebase Auth (`user.reload()` ->
 *    `user.emailVerified === true` -> `user.getIdToken(true)`).
 * 5. Never fakes successful email delivery when Firebase rejects the request.
 * 6. Never auto-retries repeatedly on rate limit or failure; exposes safe Swahili diagnostics
 *    without leaking internal Firebase stack traces or account-sensitive information.
 */

import {
  sendEmailVerification as firebaseSendEmailVerification,
  type ActionCodeSettings
} from 'firebase/auth';
import { sanitizeInternalReturnTo } from '../utils/authRedirectUtils';

export const EMAIL_VERIFICATION_RESEND_COOLDOWN_SECONDS = 60 as const;

/**
 * Canonical production application domain for Ufugaji Update.
 * NOTE: `https://ufugajiupdate.co.tz` is the company profile website and MUST NEVER be used
 * as the application's verification continue URL.
 */
export const CANONICAL_PRODUCTION_APP_ORIGIN = 'https://app.ufugajiupdate.co.tz' as const;
export const CANONICAL_PRODUCTION_VERIFY_EMAIL_PATH = '/verify-email' as const;
export const CANONICAL_PRODUCTION_VERIFY_EMAIL_URL =
  'https://app.ufugajiupdate.co.tz/verify-email' as const;

/**
 * Hosts that belong to the separate company profile site and are strictly forbidden
 * as application email-verification continue destinations.
 */
export const FORBIDDEN_COMPANY_PROFILE_HOSTS = [
  'ufugajiupdate.co.tz',
  'www.ufugajiupdate.co.tz'
] as const;

/**
 * Hosts confirmed to exist in Firebase Authentication Authorized Domains.
 * Arbitrary preview hostnames (e.g., *.run.app) are NOT included so Firebase Auth never
 * fails with `auth/unauthorized-continue-uri` and preview hosts are never auto-authorized.
 */
export const FIREBASE_AUTHORIZED_APP_HOSTS = [
  'app.ufugajiupdate.co.tz',
  'ufugaji-update.firebaseapp.com',
  'ufugaji-update.web.app',
  'localhost',
  '127.0.0.1'
] as const;

export type VerificationUrlEnvironment =
  | 'production'
  | 'configured_origin'
  | 'firebase_hosting'
  | 'local_dev'
  | 'preview_fallback_to_production'
  | 'production_default';

export interface ResolvedVerificationActionCodeSettings {
  actionCodeSettings: ActionCodeSettings;
  continueUrl: string;
  baseOrigin: string;
  environment: VerificationUrlEnvironment;
  usedFallbackToProduction: boolean;
}

export interface FirebaseAuthUserLike {
  uid?: string;
  email?: string | null;
  emailVerified?: boolean;
  reload: () => Promise<void>;
  getIdToken: (forceRefresh?: boolean) => Promise<string>;
}

export interface ClassifiedVerificationError {
  code: string;
  messageSw: string;
  isRateLimited: boolean;
  isNetworkError: boolean;
  requiresReauth: boolean;
}

export type SendVerificationEmailResult =
  | {
      ok: true;
      acceptedAtMs: number;
      continueUrl: string;
      environment: VerificationUrlEnvironment;
    }
  | ({
      ok: false;
    } & ClassifiedVerificationError);

export type CheckEmailVerificationResult =
  | {
      ok: true;
      verified: boolean;
      tokenRefreshed: boolean;
    }
  | ({
      ok: false;
      verified: false;
      tokenRefreshed: false;
    } & ClassifiedVerificationError);

export function isForbiddenCompanyProfileHost(hostname: string | null | undefined): boolean {
  if (!hostname) return false;
  const normalized = hostname.trim().toLowerCase();
  return (FORBIDDEN_COMPANY_PROFILE_HOSTS as readonly string[]).includes(normalized);
}

function parseAuthorizedAppOrigin(
  candidateOrigin: string | null | undefined
): { origin: string; hostname: string } | null {
  if (typeof candidateOrigin !== 'string' || !candidateOrigin.trim()) {
    return null;
  }
  try {
    const parsed = new URL(candidateOrigin.trim());
    const hostname = parsed.hostname.toLowerCase();

    // Never allow the separate company profile domain as the application verification destination
    if (isForbiddenCompanyProfileHost(hostname)) {
      return null;
    }

    const isLocalHost = hostname === 'localhost' || hostname === '127.0.0.1';
    if (isLocalHost) {
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
        return null;
      }
      return { origin: parsed.origin, hostname };
    }

    if (parsed.protocol !== 'https:') {
      return null;
    }

    if ((FIREBASE_AUTHORIZED_APP_HOSTS as readonly string[]).includes(hostname)) {
      return { origin: parsed.origin, hostname };
    }

    return null;
  } catch {
    return null;
  }
}

function readConfiguredAppBaseUrl(): string | null {
  try {
    const metaEnv = (import.meta as unknown as { env?: Record<string, string | undefined> })?.env;
    const val = metaEnv?.VITE_APP_BASE_URL;
    return typeof val === 'string' && val.trim() ? val.trim() : null;
  } catch {
    return null;
  }
}

function readBrowserRuntimeOrigin(): string | null {
  try {
    if (typeof window !== 'undefined' && window.location && typeof window.location.origin === 'string') {
      return window.location.origin;
    }
  } catch {
    // Non-browser environment
  }
  return null;
}

/**
 * Builds Firebase `ActionCodeSettings` for built-in `sendEmailVerification(user, actionCodeSettings)`.
 *
 * Rules:
 * - Preserves Firebase's default hosted email action handler (`handleCodeInApp: false`).
 * - Production canonical continue URL is `https://app.ufugajiupdate.co.tz/verify-email`.
 * - Never allows the company profile domain (`ufugajiupdate.co.tz` / `www.ufugajiupdate.co.tz`).
 * - Supports authorized local/Firebase-hosting origins when running directly on them.
 * - Never emits unauthorized preview hostnames (e.g. `*.run.app`) that Firebase Auth rejects with
 *   `auth/unauthorized-continue-uri`; falls back cleanly to canonical production continue URL while
 *   keeping in-app preview navigation strictly relative.
 * - Appends ONLY a strictly sanitized internal `returnTo` query parameter when non-root.
 */
export function buildEmailVerificationActionCodeSettings(options?: {
  runtimeOrigin?: string | null;
  configuredAppOrigin?: string | null;
  returnTo?: string | null;
}): ResolvedVerificationActionCodeSettings {
  const configuredRaw =
    options && 'configuredAppOrigin' in options
      ? options.configuredAppOrigin
      : readConfiguredAppBaseUrl();
  const runtimeRaw =
    options && 'runtimeOrigin' in options ? options.runtimeOrigin : readBrowserRuntimeOrigin();

  let baseOrigin: string = CANONICAL_PRODUCTION_APP_ORIGIN;
  let environment: VerificationUrlEnvironment = 'production_default';
  let usedFallbackToProduction = false;

  const parsedConfigured = parseAuthorizedAppOrigin(configuredRaw);
  if (parsedConfigured) {
    baseOrigin = parsedConfigured.origin;
    environment =
      parsedConfigured.hostname === 'app.ufugajiupdate.co.tz'
        ? 'production'
        : 'configured_origin';
  } else if (runtimeRaw) {
    const parsedRuntime = parseAuthorizedAppOrigin(runtimeRaw);
    if (parsedRuntime) {
      baseOrigin = parsedRuntime.origin;
      if (parsedRuntime.hostname === 'app.ufugajiupdate.co.tz') {
        environment = 'production';
      } else if (
        parsedRuntime.hostname === 'localhost' ||
        parsedRuntime.hostname === '127.0.0.1'
      ) {
        environment = 'local_dev';
      } else {
        environment = 'firebase_hosting';
      }
    } else {
      // Unlisted preview/staging origin (e.g. *.run.app) or forbidden company domain:
      // Never pass an unauthorized or company-profile host to Firebase Auth.
      baseOrigin = CANONICAL_PRODUCTION_APP_ORIGIN;
      environment = 'preview_fallback_to_production';
      usedFallbackToProduction = true;
    }
  }

  const safeReturnTo = sanitizeInternalReturnTo(options?.returnTo, '/');
  const continueUrlObj = new URL(CANONICAL_PRODUCTION_VERIFY_EMAIL_PATH, baseOrigin);
  if (safeReturnTo !== '/') {
    continueUrlObj.searchParams.set('returnTo', safeReturnTo);
  }
  const continueUrl = continueUrlObj.toString();

  const actionCodeSettings: ActionCodeSettings = {
    url: continueUrl,
    handleCodeInApp: false
  };

  return {
    actionCodeSettings,
    continueUrl,
    baseOrigin,
    environment,
    usedFallbackToProduction
  };
}

/**
 * Authoritative boolean check against the live Firebase Authentication user object ONLY.
 * Never consults Firestore `/users/{uid}`, `User.role`, or browser storage.
 */
export function isFirebaseUserEmailVerified(
  user: { emailVerified?: unknown } | null | undefined
): boolean {
  return Boolean(user && user.emailVerified === true);
}

/**
 * Computes remaining resend cooldown seconds deterministically.
 */
export function calculateResendCooldownRemainingSeconds(
  lastSentAtMs: number | null | undefined,
  nowMs: number = Date.now(),
  cooldownSeconds: number = EMAIL_VERIFICATION_RESEND_COOLDOWN_SECONDS
): number {
  if (typeof lastSentAtMs !== 'number' || !Number.isFinite(lastSentAtMs)) {
    return 0;
  }
  const elapsedSeconds = Math.floor((nowMs - lastSentAtMs) / 1000);
  if (elapsedSeconds < 0) {
    return cooldownSeconds;
  }
  return Math.max(0, cooldownSeconds - elapsedSeconds);
}

/**
 * Maps Firebase Authentication error codes into safe, user-friendly Swahili messages
 * without exposing internal Firebase details or account-sensitive data.
 */
export function classifyFirebaseEmailVerificationError(
  err: unknown
): ClassifiedVerificationError {
  const e = err as Record<string, any> | null | undefined;
  const rawCode = typeof e?.code === 'string' ? e.code.trim().toLowerCase() : '';
  const rawMessage = typeof e?.message === 'string' ? e.message.toLowerCase() : '';

  if (rawCode === 'auth/too-many-requests' || rawMessage.includes('too-many-requests')) {
    return {
      code: 'auth/too-many-requests',
      messageSw:
        'Umeomba kutuma kiungo cha uthibitisho mara nyingi sana kwa muda mfupi. Tafadhali subiri dakika chache kisha ujaribu tena.',
      isRateLimited: true,
      isNetworkError: false,
      requiresReauth: false
    };
  }

  if (
    rawCode === 'auth/network-request-failed' ||
    rawMessage.includes('network-request-failed') ||
    rawMessage.includes('failed to fetch')
  ) {
    return {
      code: 'auth/network-request-failed',
      messageSw:
        'Hitilafu ya muunganisho wa intaneti. Tafadhali hakikisha kifaa chako kimeunganishwa kwenye mtandao kisha ujaribu tena.',
      isRateLimited: false,
      isNetworkError: true,
      requiresReauth: false
    };
  }

  if (
    rawCode === 'auth/unauthorized-continue-uri' ||
    rawCode === 'auth/invalid-continue-uri' ||
    rawMessage.includes('unauthorized-continue-uri') ||
    rawMessage.includes('invalid-continue-uri')
  ) {
    return {
      code: rawCode || 'auth/unauthorized-continue-uri',
      messageSw:
        'Usanidi wa kiungo cha kurudi kwenye programu haujaidhinishwa. Tafadhali jaribu tena baada ya muda mfupi au wasiliana na msimamizi.',
      isRateLimited: false,
      isNetworkError: false,
      requiresReauth: false
    };
  }

  if (
    rawCode === 'auth/user-token-expired' ||
    rawCode === 'auth/invalid-user-token' ||
    rawCode === 'auth/requires-recent-login' ||
    rawCode === 'auth/no-current-user' ||
    rawCode === 'auth/user-not-found'
  ) {
    return {
      code: rawCode || 'auth/session-expired',
      messageSw:
        'Kipindi chako cha kuingia kimeisha muda au si halali tena. Tafadhali toka (Sign Out) na uingie tena kwa barua pepe na nenosiri lako.',
      isRateLimited: false,
      isNetworkError: false,
      requiresReauth: true
    };
  }

  if (rawCode === 'auth/user-disabled') {
    return {
      code: 'auth/user-disabled',
      messageSw: 'Akaunti hii imefungwa au kusimamishwa. Tafadhali wasiliana na msimamizi.',
      isRateLimited: false,
      isNetworkError: false,
      requiresReauth: true
    };
  }

  return {
    code: rawCode || 'auth/verification-failed',
    messageSw:
      'Imeshindikana kukamilisha ombi la uthibitisho wa barua pepe kwa sasa. Tafadhali jaribu tena baada ya muda mfupi.',
    isRateLimited: false,
    isNetworkError: false,
    requiresReauth: false
  };
}

/**
 * Triggers Firebase built-in `sendEmailVerification(user, actionCodeSettings)` on the authenticated
 * Firebase user using the canonical Ufugaji Update application continue URL.
 * Never fakes success on error and never auto-retries in a loop.
 */
export async function sendFirebaseVerificationEmail(
  user: FirebaseAuthUserLike | null | undefined,
  deps?: {
    sendFn?: (u: any, actionCodeSettings?: ActionCodeSettings) => Promise<void>;
    nowMs?: () => number;
    runtimeOrigin?: string | null;
    configuredAppOrigin?: string | null;
    returnTo?: string | null;
  }
): Promise<SendVerificationEmailResult> {
  if (!user) {
    return {
      ok: false,
      ...classifyFirebaseEmailVerificationError({ code: 'auth/no-current-user' })
    };
  }

  const resolvedSettings = buildEmailVerificationActionCodeSettings({
    ...(deps && 'runtimeOrigin' in deps ? { runtimeOrigin: deps.runtimeOrigin } : {}),
    ...(deps && 'configuredAppOrigin' in deps
      ? { configuredAppOrigin: deps.configuredAppOrigin }
      : {}),
    returnTo: deps?.returnTo
  });

  const sendFn =
    deps?.sendFn ??
    ((u: any, settings?: ActionCodeSettings) => firebaseSendEmailVerification(u, settings));
  const getNowMs = deps?.nowMs ?? (() => Date.now());

  try {
    await sendFn(user, resolvedSettings.actionCodeSettings);
    return {
      ok: true,
      acceptedAtMs: getNowMs(),
      continueUrl: resolvedSettings.continueUrl,
      environment: resolvedSettings.environment
    };
  } catch (err) {
    return {
      ok: false,
      ...classifyFirebaseEmailVerificationError(err)
    };
  }
}

/**
 * Performs the authoritative Firebase Email Verification check sequence:
 * 1. Calls `user.reload()` to fetch the latest user record from Firebase Auth servers.
 * 2. Reads the refreshed `user.emailVerified` property strictly from Firebase Auth.
 * 3. If verified (`true`), force-refreshes the Firebase ID token via `user.getIdToken(true)`
 *    so `email_verified: true` is present in the JWT sent to backend endpoints.
 */
export async function checkFirebaseVerificationStatus(
  user: FirebaseAuthUserLike | null | undefined,
  deps?: {
    getCurrentUserAfterReload?: () => FirebaseAuthUserLike | null | undefined;
  }
): Promise<CheckEmailVerificationResult> {
  if (!user || typeof user.reload !== 'function') {
    return {
      ok: false,
      verified: false,
      tokenRefreshed: false,
      ...classifyFirebaseEmailVerificationError({ code: 'auth/no-current-user' })
    };
  }

  try {
    await user.reload();
    const refreshedUser = deps?.getCurrentUserAfterReload
      ? deps.getCurrentUserAfterReload() ?? user
      : user;

    const verified = isFirebaseUserEmailVerified(refreshedUser);
    if (!verified) {
      return {
        ok: true,
        verified: false,
        tokenRefreshed: false
      };
    }

    // Force-refresh Firebase ID token so backend immediately sees `email_verified: true`
    await refreshedUser.getIdToken(true);
    return {
      ok: true,
      verified: true,
      tokenRefreshed: true
    };
  } catch (err) {
    return {
      ok: false,
      verified: false,
      tokenRefreshed: false,
      ...classifyFirebaseEmailVerificationError(err)
    };
  }
}
