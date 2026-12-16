import React from 'react';
import { Navigate, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { Loader2 } from 'lucide-react';
import {
  buildFirebaseLoginTarget,
  buildVerifyEmailTarget,
  type LoginRouteState,
  type VerifyEmailRouteState
} from '../utils/authRedirectUtils';

export interface ProtectedRouteViewProps {
  loading: boolean;
  firebaseAuthReady: boolean;
  hasFirebaseSession: boolean;
  emailVerified: boolean;
  children: React.ReactNode;
}

export type ProtectedRouteDecision =
  | { action: 'LOADING' }
  | { action: 'REDIRECT'; to: string; state?: LoginRouteState | VerifyEmailRouteState }
  | { action: 'ALLOW' };

export function resolveProtectedRouteDecision(input: {
  loading: boolean;
  firebaseAuthReady: boolean;
  hasFirebaseSession: boolean;
  emailVerified: boolean;
  location: { pathname: string; search?: string; hash?: string };
}): ProtectedRouteDecision {
  if (input.loading || !input.firebaseAuthReady) {
    return { action: 'LOADING' };
  }

  // Strictly requires a genuine Firebase Auth session (local-only sessions cannot pass)
  if (!input.hasFirebaseSession) {
    const loginTarget = buildFirebaseLoginTarget(input.location, {
      reason: 'firebase_auth_required'
    });
    return { action: 'REDIRECT', to: loginTarget.to, state: loginTarget.state };
  }

  // Authenticated Firebase users whose email is not yet verified are gated to /verify-email
  // while preserving their original safe internal destination (returnTo).
  if (!input.emailVerified) {
    const verifyTarget = buildVerifyEmailTarget(input.location);
    return { action: 'REDIRECT', to: verifyTarget.to, state: verifyTarget.state };
  }

  return { action: 'ALLOW' };
}

export const ProtectedRouteView: React.FC<ProtectedRouteViewProps> = ({
  loading,
  firebaseAuthReady,
  hasFirebaseSession,
  emailVerified,
  children
}) => {
  const location = useLocation();
  const decision = resolveProtectedRouteDecision({
    loading,
    firebaseAuthReady,
    hasFirebaseSession,
    emailVerified,
    location
  });

  if (decision.action === 'LOADING') {
    return (
      <div
        data-testid="protected-route-loading"
        className="min-h-screen bg-stone-50 flex flex-col items-center justify-center p-4"
      >
        <div className="flex flex-col items-center space-y-4">
          <div className="w-12 h-12 rounded-2xl bg-emerald-600 flex items-center justify-center shadow-lg shadow-emerald-600/20">
            <Loader2 className="w-6 h-6 text-white animate-spin" />
          </div>
          <p className="text-stone-600 font-medium text-sm">Inapakia UFUGAJI UPDATE...</p>
        </div>
      </div>
    );
  }

  if (decision.action === 'REDIRECT') {
    return <Navigate to={decision.to} state={decision.state} replace />;
  }

  return <>{children}</>;
};

interface ProtectedRouteProps {
  children: React.ReactNode;
}

export const ProtectedRoute: React.FC<ProtectedRouteProps> = ({ children }) => {
  const { loading, firebaseAuthReady, hasFirebaseSession, emailVerified } = useAuth();

  return (
    <ProtectedRouteView
      loading={loading}
      firebaseAuthReady={firebaseAuthReady}
      hasFirebaseSession={hasFirebaseSession}
      emailVerified={emailVerified}
    >
      {children}
    </ProtectedRouteView>
  );
};
