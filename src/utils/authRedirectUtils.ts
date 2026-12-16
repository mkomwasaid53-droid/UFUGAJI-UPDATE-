/**
 * Safe Internal Authentication Redirect & Login Routing Utilities
 *
 * Enforces:
 * 1. Strict internal-only `returnTo` validation (blocks open redirects, external URLs,
 *    protocol-relative URLs, dangerous schemes, control chars, and auth-page loops).
 * 2. Preservation of intended Admin destination across both React Router state and URL query params
 *    so browser refreshes retain the exact return flow.
 * 3. Deterministic auto-redirect decision on `/login` that respects Firebase Auth initialization
 *    (`firebaseAuthReady`) and genuine Firebase sessions (`hasFirebaseSession`), preventing legacy
 *    local-only Admin sessions from prematurely bouncing users to Home (`/`).
 */

export type AuthLoginReason = 'firebase_auth_required' | 'session_expired';

export interface LocationLike {
  pathname: string;
  search?: string;
  hash?: string;
}

export interface LoginRouteState {
  from?: LocationLike | string;
  returnTo?: string;
  reason?: AuthLoginReason;
  requireFirebaseAuth?: boolean;
}

export interface VerifyEmailRouteState {
  from?: LocationLike | string;
  returnTo?: string;
  verificationSent?: boolean;
  verificationSendError?: string | null;
}

const DISALLOWED_AUTH_LOOP_PREFIXES = ['/login', '/signup', '/verify-email'];

/**
 * Validates that a candidate redirect path is a strictly safe internal application path.
 * Never accepts arbitrary external URLs, protocol-relative URLs, backslashes, or non-path schemes.
 */
export function sanitizeInternalReturnTo(candidate: unknown, fallback = '/'): string {
  if (typeof candidate !== 'string') {
    return fallback;
  }

  const trimmed = candidate.trim();
  if (!trimmed) {
    return fallback;
  }

  // Reject control characters or whitespace inside URL
  if (/[\u0000-\u001F\u007F\r\n\t]/.test(trimmed)) {
    return fallback;
  }

  // Must start with exactly one forward slash (blocks https://, http://, javascript:, //evil.com)
  if (!trimmed.startsWith('/') || trimmed.startsWith('//')) {
    return fallback;
  }

  // Reject backslashes (which some browsers normalize to //host)
  if (trimmed.includes('\\')) {
    return fallback;
  }

  // Verify via URL parser against a fixed dummy origin so encoded host tricks are impossible
  try {
    const parsed = new URL(trimmed, 'https://ufugaji.internal');
    if (parsed.origin !== 'https://ufugaji.internal') {
      return fallback;
    }

    const normalizedPath = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    const lowerPath = parsed.pathname.toLowerCase();

    // Prevent redirect loops back onto login/signup
    for (const loopPrefix of DISALLOWED_AUTH_LOOP_PREFIXES) {
      if (lowerPath === loopPrefix || lowerPath.startsWith(`${loopPrefix}/`)) {
        return fallback;
      }
    }

    return normalizedPath || fallback;
  } catch {
    return fallback;
  }
}

/**
 * Extracts and sanitizes the intended post-login destination from URL query params (`?returnTo=`)
 * or React Router location state (`state.returnTo` / `state.from`).
 */
export function resolveSafeReturnTo(input: {
  search?: string | null;
  state?: unknown;
  fallback?: string;
}): string {
  const fallback = input.fallback ?? '/';

  // 1. URL query parameter (?returnTo=...) — survives browser refresh
  if (typeof input.search === 'string' && input.search.trim()) {
    try {
      const params = new URLSearchParams(input.search);
      const queryReturnTo = params.get('returnTo');
      if (queryReturnTo !== null) {
        const sanitized = sanitizeInternalReturnTo(queryReturnTo, '');
        if (sanitized) return sanitized;
      }
    } catch {
      // Ignore malformed query string
    }
  }

  // 2. React Router location.state
  const stateObj =
    input.state && typeof input.state === 'object' ? (input.state as LoginRouteState) : null;

  if (stateObj?.returnTo) {
    const sanitized = sanitizeInternalReturnTo(stateObj.returnTo, '');
    if (sanitized) return sanitized;
  }

  if (stateObj?.from) {
    if (typeof stateObj.from === 'string') {
      const sanitized = sanitizeInternalReturnTo(stateObj.from, '');
      if (sanitized) return sanitized;
    } else if (typeof stateObj.from === 'object' && typeof stateObj.from.pathname === 'string') {
      const combined = `${stateObj.from.pathname}${stateObj.from.search || ''}${
        stateObj.from.hash || ''
      }`;
      const sanitized = sanitizeInternalReturnTo(combined, '');
      if (sanitized) return sanitized;
    }
  }

  return fallback;
}

/**
 * Resolves whether the Login screen was explicitly opened to establish or refresh a genuine
 * Firebase Auth session (preserved across refreshes via `?reason=...`).
 */
export function resolveLoginReason(input: {
  search?: string | null;
  state?: unknown;
}): AuthLoginReason | null {
  if (typeof input.search === 'string' && input.search.trim()) {
    try {
      const params = new URLSearchParams(input.search);
      const reason = params.get('reason');
      if (reason === 'firebase_auth_required' || reason === 'session_expired') {
        return reason;
      }
    } catch {
      // Ignore malformed query string
    }
  }

  const stateObj =
    input.state && typeof input.state === 'object' ? (input.state as LoginRouteState) : null;
  if (stateObj?.reason === 'firebase_auth_required' || stateObj?.reason === 'session_expired') {
    return stateObj.reason;
  }
  if (stateObj?.requireFirebaseAuth) {
    return 'firebase_auth_required';
  }
  return null;
}

/**
 * Builds the `/login` navigation target (URL + Router state) preserving the validated internal
 * destination and auth reason across both client navigation and browser refreshes.
 */
export function buildFirebaseLoginTarget(
  currentLocation: LocationLike,
  options?: { reason?: AuthLoginReason }
): {
  to: string;
  state: LoginRouteState;
} {
  const combined = `${currentLocation.pathname || '/'}${currentLocation.search || ''}${
    currentLocation.hash || ''
  }`;
  const safeReturnTo = sanitizeInternalReturnTo(combined, '/admin');
  const reason: AuthLoginReason = options?.reason ?? 'firebase_auth_required';

  const params = new URLSearchParams();
  params.set('returnTo', safeReturnTo);
  params.set('reason', reason);

  return {
    to: `/login?${params.toString()}`,
    state: {
      from: {
        pathname: currentLocation.pathname || '/admin',
        search: currentLocation.search || '',
        hash: currentLocation.hash || ''
      },
      returnTo: safeReturnTo,
      reason,
      requireFirebaseAuth: true
    }
  };
}

/**
 * Builds the `/verify-email` navigation target preserving the validated internal
 * destination across both client navigation and browser refreshes without loops.
 */
export function buildVerifyEmailTarget(
  currentLocation?: LocationLike | string | null,
  options?: {
    verificationSent?: boolean;
    verificationSendError?: string | null;
  }
): {
  to: string;
  state: VerifyEmailRouteState;
} {
  let rawCandidate = '/';
  if (typeof currentLocation === 'string') {
    rawCandidate = currentLocation;
  } else if (currentLocation && typeof currentLocation.pathname === 'string') {
    rawCandidate = `${currentLocation.pathname || '/'}${currentLocation.search || ''}${
      currentLocation.hash || ''
    }`;
  }

  const safeReturnTo = sanitizeInternalReturnTo(rawCandidate, '/');
  const params = new URLSearchParams();
  if (safeReturnTo !== '/') {
    params.set('returnTo', safeReturnTo);
  }
  const query = params.toString();

  return {
    to: query ? `/verify-email?${query}` : '/verify-email',
    state: {
      returnTo: safeReturnTo,
      from:
        currentLocation && typeof currentLocation === 'object'
          ? {
              pathname: currentLocation.pathname || '/',
              search: currentLocation.search || '',
              hash: currentLocation.hash || ''
            }
          : safeReturnTo,
      verificationSent: options?.verificationSent,
      verificationSendError: options?.verificationSendError ?? null
    }
  };
}

/**
 * Deterministic guard deciding whether the `/login` page should auto-redirect away to `returnTo`.
 *
 * Rules:
 * 1. NEVER redirect while AuthContext or Firebase Auth is still initializing (`loading || !firebaseAuthReady`).
 * 2. NEVER redirect while the login form is actively submitting (let `handleSubmit` handle return navigation).
 * 3. NEVER redirect when there is NO genuine Firebase Auth session (`!hasFirebaseSession`), even if a
 *    legacy local-only Admin session exists in `currentUser` / `localStorage`.
 * 4. NEVER auto-redirect away when explicitly opened for `session_expired` re-authentication.
 * 5. Only auto-redirect once Firebase Auth initialization is complete AND a genuine Firebase session exists.
 */
export function shouldLoginPageAutoRedirect(input: {
  loading: boolean;
  firebaseAuthReady: boolean;
  hasFirebaseSession: boolean;
  loginReason: AuthLoginReason | null;
  isSubmitting: boolean;
}): boolean {
  if (input.loading || !input.firebaseAuthReady) {
    return false;
  }
  if (input.isSubmitting) {
    return false;
  }
  if (!input.hasFirebaseSession) {
    return false;
  }
  if (input.loginReason === 'session_expired') {
    return false;
  }
  return true;
}
