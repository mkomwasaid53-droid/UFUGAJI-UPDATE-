import React, { useCallback, useEffect, useRef, useState } from 'react';
import { Link, Navigate, useLocation, useNavigate } from 'react-router-dom';
import {
  MailCheck,
  RefreshCw,
  Send,
  LogOut,
  LogIn,
  AlertCircle,
  CheckCircle2,
  Loader2,
  ShieldCheck,
  Stethoscope,
  Clock
} from 'lucide-react';
import { useAuth } from '../context/AuthContext';
import {
  EMAIL_VERIFICATION_RESEND_COOLDOWN_SECONDS,
  type CheckEmailVerificationResult,
  type SendVerificationEmailResult
} from '../services/emailVerificationService';
import {
  buildFirebaseLoginTarget,
  resolveSafeReturnTo,
  sanitizeInternalReturnTo,
  type LoginRouteState,
  type VerifyEmailRouteState
} from '../utils/authRedirectUtils';

export interface VerifyEmailViewProps {
  loading: boolean;
  firebaseAuthReady: boolean;
  hasFirebaseSession: boolean;
  emailVerified: boolean;
  userEmail: string | null;
  checkEmailVerification: () => Promise<CheckEmailVerificationResult>;
  resendVerificationEmail: (options?: {
    returnTo?: string | null;
  }) => Promise<SendVerificationEmailResult>;
  logout: () => Promise<void>;
  cooldownSeconds?: number;
}

export type VerifyEmailRouteDecision =
  | { action: 'LOADING' }
  | {
      action: 'RENDER_SIGN_IN_RECOVERY';
      safeReturnTo: string;
      loginTarget: { to: string; state: LoginRouteState };
    }
  | { action: 'REDIRECT'; to: string; state?: LoginRouteState }
  | { action: 'RENDER'; safeReturnTo: string };

/**
 * Determines whether `/verify-email` should automatically call `user.reload()` on mount
 * (e.g., when the authenticated user returns from clicking Firebase's verification link).
 * Never trusts query flags and never runs right after fresh signup navigation (`verificationJustSent`).
 */
export function shouldAutoReloadOnVerifyEmailReturn(input: {
  loading: boolean;
  firebaseAuthReady: boolean;
  hasFirebaseSession: boolean;
  emailVerified: boolean;
  verificationJustSent: boolean;
}): boolean {
  if (input.loading || !input.firebaseAuthReady) return false;
  if (!input.hasFirebaseSession) return false;
  if (input.emailVerified) return false;
  if (input.verificationJustSent) return false;
  return true;
}

/**
 * Pure async orchestrator for verifying an authenticated returning Firebase user.
 * Calls `checkEmailVerification()` (which executes `user.reload()` -> checks actual Firebase
 * `emailVerified` -> calls `getIdToken(true)` and refreshes AuthContext/Admin status).
 * Navigates ONLY to a strictly sanitized internal `returnTo` when Firebase confirms verified=true.
 */
export async function runVerificationReturnReloadCheck(input: {
  checkEmailVerification: () => Promise<CheckEmailVerificationResult>;
  rawReturnTo?: string | null;
  onNavigateVerified: (safeDestination: string) => void;
}): Promise<CheckEmailVerificationResult> {
  const safeDestination = sanitizeInternalReturnTo(input.rawReturnTo, '/');
  const result = await input.checkEmailVerification();
  if (result.ok && result.verified) {
    input.onNavigateVerified(safeDestination);
  }
  return result;
}

export function resolveVerifyEmailRouteDecision(input: {
  loading: boolean;
  firebaseAuthReady: boolean;
  hasFirebaseSession: boolean;
  emailVerified: boolean;
  location: { search?: string; state?: unknown };
}): VerifyEmailRouteDecision {
  const safeReturnTo = resolveSafeReturnTo({
    search: input.location.search,
    state: input.location.state,
    fallback: '/'
  });

  if (input.loading || !input.firebaseAuthReady) {
    return { action: 'LOADING' };
  }

  // No genuine Firebase session (e.g., opened verification link in another browser or device):
  // Show a safe Swahili sign-in/recovery screen preserving safe returnTo — never auto-activate any account.
  if (!input.hasFirebaseSession) {
    const loginTarget = buildFirebaseLoginTarget(
      { pathname: safeReturnTo },
      { reason: 'firebase_auth_required' }
    );
    return {
      action: 'RENDER_SIGN_IN_RECOVERY',
      safeReturnTo,
      loginTarget
    };
  }

  // Already verified in authoritative Firebase Auth -> proceed directly to safe destination
  if (input.emailVerified) {
    return { action: 'REDIRECT', to: safeReturnTo };
  }

  return { action: 'RENDER', safeReturnTo };
}

export const VerifyEmailView: React.FC<VerifyEmailViewProps> = ({
  loading,
  firebaseAuthReady,
  hasFirebaseSession,
  emailVerified,
  userEmail,
  checkEmailVerification,
  resendVerificationEmail,
  logout,
  cooldownSeconds = EMAIL_VERIFICATION_RESEND_COOLDOWN_SECONDS
}) => {
  const location = useLocation();
  const navigate = useNavigate();

  const routeState = (location.state || null) as VerifyEmailRouteState | null;
  const routeDecision = resolveVerifyEmailRouteDecision({
    loading,
    firebaseAuthReady,
    hasFirebaseSession,
    emailVerified,
    location
  });
  const safeReturnTo =
    routeDecision.action === 'RENDER' || routeDecision.action === 'RENDER_SIGN_IN_RECOVERY'
      ? routeDecision.safeReturnTo
      : resolveSafeReturnTo({
          search: location.search,
          state: location.state,
          fallback: '/'
        });

  const [isChecking, setIsChecking] = useState(false);
  const [isResending, setIsResending] = useState(false);
  const [isSigningOut, setIsSigningOut] = useState(false);
  const [resendCooldownRemaining, setResendCooldownRemaining] = useState<number>(() =>
    routeState?.verificationSent === true ? cooldownSeconds : 0
  );
  const [statusMessage, setStatusMessage] = useState<string | null>(() =>
    routeState?.verificationSent === true
      ? 'Ombi la kutuma kiungo cha uthibitisho limekubaliwa na mfumo. Tafadhali kagua kikasha chako cha barua pepe (na folda ya Spam).'
      : null
  );
  const [errorMessage, setErrorMessage] = useState<string | null>(
    () => routeState?.verificationSendError || null
  );
  const [requiresReauth, setRequiresReauth] = useState(false);

  const autoCheckAttemptedRef = useRef(false);
  const checkInFlightRef = useRef(false);

  // Visible resend cooldown timer
  useEffect(() => {
    if (resendCooldownRemaining <= 0) return;
    const timer = setInterval(() => {
      setResendCooldownRemaining((prev) => (prev <= 1 ? 0 : prev - 1));
    }, 1000);
    return () => clearInterval(timer);
  }, [resendCooldownRemaining > 0]);

  const executeVerificationStatusCheck = useCallback(
    async (mode: 'manual' | 'auto') => {
      if (checkInFlightRef.current || isSigningOut) return;
      checkInFlightRef.current = true;
      setIsChecking(true);
      if (mode === 'manual') {
        setErrorMessage(null);
        setStatusMessage(null);
      }

      try {
        const result = await runVerificationReturnReloadCheck({
          checkEmailVerification,
          rawReturnTo: safeReturnTo,
          onNavigateVerified: (safeDestination) => {
            setStatusMessage(
              'Barua pepe imethibitishwa kikamilifu! Inakupeleka kwenye akaunti yako...'
            );
            navigate(safeDestination, { replace: true });
          }
        });

        if (result.ok === false) {
          setErrorMessage(result.messageSw);
          if (result.requiresReauth) {
            setRequiresReauth(true);
          }
          return;
        }

        if (!result.verified && mode === 'manual') {
          setStatusMessage(
            'Barua pepe yako bado haijathibitishwa. Tafadhali fungua ujumbe kwenye barua pepe yako, bofya kiungo cha uthibitisho, kisha ubonyeze tena kitufe hiki.'
          );
        }
      } catch {
        if (mode === 'manual') {
          setErrorMessage(
            'Imeshindikana kuhakiki hali ya barua pepe kwa sasa. Tafadhali hakikisha mtandao unafanya kazi na ujaribu tena.'
          );
        }
      } finally {
        checkInFlightRef.current = false;
        setIsChecking(false);
      }
    },
    [checkEmailVerification, isSigningOut, navigate, safeReturnTo]
  );

  // Safe return flow: when an authenticated user returns to /verify-email (e.g. from Firebase's
  // hosted verification link), automatically run user.reload() -> check actual Firebase emailVerified
  // -> force-refresh ID token via getIdToken(true). Never trusts URL flags.
  useEffect(() => {
    if (autoCheckAttemptedRef.current) return;
    if (
      shouldAutoReloadOnVerifyEmailReturn({
        loading,
        firebaseAuthReady,
        hasFirebaseSession,
        emailVerified,
        verificationJustSent: routeState?.verificationSent === true
      })
    ) {
      autoCheckAttemptedRef.current = true;
      void executeVerificationStatusCheck('auto');
    }
  }, [
    loading,
    firebaseAuthReady,
    hasFirebaseSession,
    emailVerified,
    routeState?.verificationSent,
    executeVerificationStatusCheck
  ]);

  // Also check safely when user returns to this browser tab after verifying email in another tab
  useEffect(() => {
    if (typeof document === 'undefined' || !hasFirebaseSession || emailVerified || requiresReauth) {
      return;
    }
    const handleVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        void executeVerificationStatusCheck('auto');
      }
    };
    document.addEventListener('visibilitychange', handleVisibilityChange);
    return () => document.removeEventListener('visibilitychange', handleVisibilityChange);
  }, [hasFirebaseSession, emailVerified, requiresReauth, executeVerificationStatusCheck]);

  if (routeDecision.action === 'LOADING') {
    return (
      <div
        data-testid="verify-email-loading"
        className="flex-1 p-6 flex flex-col items-center justify-center min-h-[60vh]"
      >
        <div className="w-12 h-12 rounded-2xl bg-emerald-600 flex items-center justify-center shadow-lg shadow-emerald-600/20 mb-3">
          <Loader2 className="w-6 h-6 text-white animate-spin" />
        </div>
        <p className="text-stone-600 font-medium text-sm">Inahakiki hali ya barua pepe...</p>
      </div>
    );
  }

  if (routeDecision.action === 'RENDER_SIGN_IN_RECOVERY') {
    return (
      <div
        data-testid="verify-email-no-session-recovery"
        className="flex-1 p-5 flex flex-col justify-center max-w-md mx-auto w-full"
      >
        <div className="bg-white rounded-3xl p-6 shadow-md border border-stone-200 space-y-5">
          <div className="text-center space-y-2.5">
            <div className="w-16 h-16 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-700 flex items-center justify-center mx-auto">
              <MailCheck className="w-8 h-8" />
            </div>
            <h2 className="text-xl font-black text-stone-900 tracking-tight">
              Ingia Kukamilisha Uthibitisho wa Barua Pepe
            </h2>
            <p className="text-xs text-stone-600 leading-relaxed">
              Ikiwa umetoka kubofya kiungo cha uthibitisho wa barua pepe kwenye kifaa au kivinjari
              kingine, tafadhali ingia kwa barua pepe na nenosiri lako halisi ili mfumo uhakiki na
              kufungua akaunti yako kwa usalama.
            </p>
          </div>

          <div className="p-3 bg-emerald-50/70 border border-emerald-200/80 rounded-xl flex items-start gap-2 text-[11px] text-emerald-950 leading-relaxed">
            <ShieldCheck className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
            <p>
              Kwa usalama wa akaunti yako, mfumo hauwezi kuamilisha kikao kipya bila kuingia tena
              kupitia Firebase Authentication kwenye kifaa hiki.
            </p>
          </div>

          <div className="space-y-2.5 pt-1">
            <Link
              id="verify-email-recovery-login-link"
              to={routeDecision.loginTarget.to}
              state={routeDecision.loginTarget.state}
              className="w-full py-3 bg-emerald-700 hover:bg-emerald-800 active:bg-emerald-900 text-white font-semibold text-sm rounded-xl flex items-center justify-center gap-2 shadow-sm transition-colors min-h-[44px]"
            >
              <LogIn className="w-4 h-4" />
              <span>Ingia kwenye Akaunti Yako</span>
            </Link>
          </div>

          <div className="pt-3 border-t border-stone-100 text-center">
            <Link
              to="/daktari"
              id="verify-email-recovery-public-daktari-link"
              className="inline-flex items-center justify-center gap-1.5 text-xs font-semibold text-emerald-700 hover:underline"
            >
              <Stethoscope className="w-3.5 h-3.5" />
              <span>Vinjari Orodha ya Umma ya Daktari Mtaani Kwako</span>
            </Link>
          </div>
        </div>
      </div>
    );
  }

  if (routeDecision.action === 'REDIRECT') {
    return <Navigate to={routeDecision.to} state={routeDecision.state} replace />;
  }

  const handleCheckStatus = async () => {
    await executeVerificationStatusCheck('manual');
  };

  const handleResend = async () => {
    if (isResending || resendCooldownRemaining > 0 || isSigningOut) return;
    setIsResending(true);
    setErrorMessage(null);
    setStatusMessage(null);

    try {
      const result = await resendVerificationEmail({ returnTo: safeReturnTo });
      if (result.ok === false) {
        setErrorMessage(result.messageSw);
        if (result.requiresReauth) {
          setRequiresReauth(true);
        }
        if (result.isRateLimited) {
          setResendCooldownRemaining(cooldownSeconds);
        }
        return;
      }

      setResendCooldownRemaining(cooldownSeconds);
      setStatusMessage(
        'Kiungo kipya cha uthibitisho kimetumwa na Firebase Authentication. Tafadhali angalia kikasha chako cha barua pepe (pamoja na folda ya Spam/Junk).'
      );
    } catch {
      setErrorMessage(
        'Imeshindikana kutuma tena kiungo cha uthibitisho. Tafadhali jaribu tena baada ya muda mfupi.'
      );
    } finally {
      setIsResending(false);
    }
  };

  const handleSignOut = async () => {
    if (isSigningOut) return;
    setIsSigningOut(true);
    try {
      await logout();
      navigate('/login', { replace: true });
    } finally {
      setIsSigningOut(false);
    }
  };

  const initialSendFailed = Boolean(routeState?.verificationSendError && !statusMessage);

  return (
    <div
      data-testid="verify-email-screen"
      className="flex-1 p-5 flex flex-col justify-center max-w-md mx-auto w-full"
    >
      <div className="bg-white rounded-3xl p-6 shadow-md border border-stone-200 space-y-5">
        {/* Header Icon & Title */}
        <div className="text-center space-y-2.5">
          <div className="w-16 h-16 rounded-2xl bg-emerald-50 border border-emerald-200 text-emerald-700 flex items-center justify-center mx-auto">
            <MailCheck className="w-8 h-8" />
          </div>
          <h2 className="text-xl font-black text-stone-900 tracking-tight">
            Thibitisha Barua Pepe Yako
          </h2>
          <p className="text-xs text-stone-600 leading-relaxed">
            {initialSendFailed
              ? 'Akaunti yako imeundwa, lakini kutuma kiungo cha uthibitisho kulishindikana mara ya kwanza. Tafadhali bofya kitufe cha kutuma tena hapa chini ili kuamilisha akaunti yako.'
              : 'Tumetuma kiungo cha uthibitisho kwenye barua pepe uliyotumia kujisajili. Tafadhali fungua ujumbe huo na ubofye kiungo cha uthibitisho ili kuamilisha akaunti yako.'}
          </p>
        </div>

        {/* Authenticated Email Display */}
        {userEmail && (
          <div
            data-testid="verify-email-address-box"
            className="p-3 bg-stone-50 border border-stone-200 rounded-xl flex items-center justify-between gap-2"
          >
            <div className="min-w-0">
              <p className="text-[10px] font-semibold uppercase tracking-wide text-stone-500">
                Barua Pepe ya Akaunti
              </p>
              <p className="text-xs font-bold text-stone-900 truncate">{userEmail}</p>
            </div>
            <span className="shrink-0 px-2 py-0.5 text-[10px] font-bold bg-amber-100 text-amber-900 rounded-md border border-amber-200">
              Haijathibitishwa
            </span>
          </div>
        )}

        {/* Security Notice */}
        <div className="p-3 bg-emerald-50/70 border border-emerald-200/80 rounded-xl flex items-start gap-2 text-[11px] text-emerald-950 leading-relaxed">
          <ShieldCheck className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
          <p>
            Kwa usalama wa akaunti yako, vipengele vilivyolindwa vinahitaji uthibitisho halisi wa
            barua pepe kupitia Firebase Authentication. Ukimaliza kubofya kiungo kwenye barua pepe,
            rudi hapa na ubonyeze <strong>Kagua Hali ya Uthibitisho</strong>.
          </p>
        </div>

        {/* Status Feedback */}
        {statusMessage && (
          <div
            role="status"
            data-testid="verify-email-status-banner"
            className="p-3 bg-blue-50 border border-blue-200 rounded-xl flex items-start gap-2 text-blue-900 text-xs leading-relaxed"
          >
            <CheckCircle2 className="w-4 h-4 text-blue-700 shrink-0 mt-0.5" />
            <span>{statusMessage}</span>
          </div>
        )}

        {/* Error Feedback */}
        {errorMessage && (
          <div
            role="alert"
            data-testid="verify-email-error-banner"
            className="p-3 bg-red-50 border border-red-200 rounded-xl flex items-start gap-2 text-red-800 text-xs leading-relaxed"
          >
            <AlertCircle className="w-4 h-4 text-red-600 shrink-0 mt-0.5" />
            <span>{errorMessage}</span>
          </div>
        )}

        {/* Action Buttons */}
        <div className="space-y-2.5 pt-1">
          {/* 1. Check Verification Status */}
          <button
            id="verify-email-check-btn"
            type="button"
            onClick={handleCheckStatus}
            disabled={isChecking || isSigningOut || requiresReauth}
            className="w-full py-3 bg-emerald-700 hover:bg-emerald-800 active:bg-emerald-900 disabled:opacity-60 text-white font-semibold text-sm rounded-xl flex items-center justify-center gap-2 shadow-sm transition-colors cursor-pointer min-h-[44px]"
          >
            {isChecking ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Inakagua uthibitisho...</span>
              </>
            ) : (
              <>
                <RefreshCw className="w-4 h-4" />
                <span>Kagua Hali ya Uthibitisho</span>
              </>
            )}
          </button>

          {/* 2. Resend Verification Email (with visible cooldown) */}
          <button
            id="verify-email-resend-btn"
            type="button"
            onClick={handleResend}
            disabled={isResending || resendCooldownRemaining > 0 || isSigningOut || requiresReauth}
            className="w-full py-2.5 bg-white hover:bg-stone-50 disabled:opacity-60 text-emerald-800 border border-emerald-300 font-semibold text-xs rounded-xl flex items-center justify-center gap-2 transition-colors cursor-pointer min-h-[42px]"
          >
            {isResending ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Inatuma kiungo cha uthibitisho...</span>
              </>
            ) : resendCooldownRemaining > 0 ? (
              <>
                <Clock className="w-4 h-4" />
                <span>Tuma Tena Baada ya Sekunde {resendCooldownRemaining}</span>
              </>
            ) : (
              <>
                <Send className="w-4 h-4" />
                <span>Tuma Tena Barua Pepe ya Uthibitisho</span>
              </>
            )}
          </button>

          {/* 3. Sign Out / Switch Account */}
          <button
            id="verify-email-signout-btn"
            type="button"
            onClick={handleSignOut}
            disabled={isSigningOut}
            className="w-full py-2.5 bg-stone-100 hover:bg-stone-200 disabled:opacity-60 text-stone-700 font-semibold text-xs rounded-xl flex items-center justify-center gap-2 transition-colors cursor-pointer min-h-[42px]"
          >
            {isSigningOut ? (
              <>
                <Loader2 className="w-4 h-4 animate-spin" />
                <span>Inatoka...</span>
              </>
            ) : (
              <>
                <LogOut className="w-4 h-4" />
                <span>Toka (Sign Out) / Tumia Barua Pepe Nyingine</span>
              </>
            )}
          </button>
        </div>

        {/* Helpful footer & Public Directory Link */}
        <div className="pt-3 border-t border-stone-100 space-y-2 text-center">
          <p className="text-[11px] text-stone-500">
            Huoni ujumbe? Kagua folda ya <strong>Spam</strong> au <strong>Promotions</strong> kwenye
            barua pepe yako.
          </p>
          <Link
            to="/daktari"
            id="verify-email-public-daktari-link"
            className="inline-flex items-center justify-center gap-1.5 text-xs font-semibold text-emerald-700 hover:underline"
          >
            <Stethoscope className="w-3.5 h-3.5" />
            <span>Vinjari Orodha ya Umma ya Daktari Mtaani Kwako</span>
          </Link>
        </div>
      </div>
    </div>
  );
};

export const VerifyEmail: React.FC = () => {
  const {
    currentUser,
    loading,
    firebaseAuthReady,
    hasFirebaseSession,
    emailVerified,
    checkEmailVerification,
    resendVerificationEmail,
    logout
  } = useAuth();

  return (
    <VerifyEmailView
      loading={loading}
      firebaseAuthReady={firebaseAuthReady}
      hasFirebaseSession={hasFirebaseSession}
      emailVerified={emailVerified}
      userEmail={currentUser?.email ?? null}
      checkEmailVerification={checkEmailVerification}
      resendVerificationEmail={resendVerificationEmail}
      logout={logout}
    />
  );
};
