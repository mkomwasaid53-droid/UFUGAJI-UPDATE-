import React from 'react';
import { Link, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { ShieldCheck, ShieldAlert, LogIn, ArrowLeft, Loader2, MailCheck } from 'lucide-react';
import {
  buildFirebaseLoginTarget,
  buildVerifyEmailTarget
} from '../utils/authRedirectUtils';

export interface AdminRouteViewProps {
  loading: boolean;
  firebaseAuthReady: boolean;
  adminStatusReady: boolean;
  hasFirebaseSession: boolean;
  emailVerified?: boolean;
  isAdmin: boolean;
  userEmail?: string | null;
  userDisplayName?: string | null;
  role?: string | null;
  children: React.ReactNode;
}

export const AdminRouteView: React.FC<AdminRouteViewProps> = ({
  loading,
  firebaseAuthReady,
  adminStatusReady,
  hasFirebaseSession,
  emailVerified = true,
  isAdmin,
  userEmail,
  userDisplayName,
  role,
  children
}) => {
  const location = useLocation();

  if (loading || !firebaseAuthReady || !adminStatusReady) {
    return (
      <div
        data-testid="admin-route-initializing"
        className="min-h-screen bg-stone-50 flex flex-col items-center justify-center p-4"
      >
        <div className="flex flex-col items-center space-y-4">
          <div className="w-12 h-12 rounded-2xl bg-amber-600 flex items-center justify-center shadow-lg shadow-amber-600/20">
            <Loader2 className="w-6 h-6 text-white animate-spin" />
          </div>
          <p className="text-stone-700 font-semibold text-sm">
            Inahakiki mamlaka ya msimamizi...
          </p>
        </div>
      </div>
    );
  }

  // Strictly requires a genuine, email-verified Firebase Auth session AND server-verified Admin grant.
  // Local-only sessions, unverified emails, or frontend User.role flags NEVER grant Admin route access.
  if (hasFirebaseSession && emailVerified === true && isAdmin) {
    return <>{children}</>;
  }

  // Authenticated Firebase user with unverified email -> block Admin Panel and guide to /verify-email
  if (hasFirebaseSession && emailVerified === false) {
    const verifyTarget = buildVerifyEmailTarget(location);
    return (
      <div
        data-testid="admin-route-email-unverified"
        className="min-h-screen bg-stone-100 flex items-center justify-center p-4"
      >
        <div className="w-full max-w-md bg-white rounded-3xl p-6 sm:p-8 shadow-xl border border-stone-200 space-y-6">
          <div className="text-center space-y-3">
            <div className="w-16 h-16 rounded-2xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-center mx-auto text-amber-700">
              <MailCheck className="w-8 h-8" />
            </div>
            <h1 className="text-xl font-black text-stone-900">
              Thibitisha Barua Pepe Yako Kwanza
            </h1>
            <p className="text-xs text-stone-600 leading-relaxed">
              Barua pepe <strong className="text-stone-800">{userEmail || 'yako'}</strong> haijathibitishwa bado kwenye Firebase Authentication. Watumiaji ambao hawajathibitisha barua pepe hawaruhusiwi kufikia Paneli ya Usimamizi (HTTP 403).
            </p>
          </div>

          <div className="space-y-3">
            <Link
              to={verifyTarget.to}
              state={verifyTarget.state}
              id="admin-route-go-verify-btn"
              className="w-full py-3.5 bg-emerald-700 hover:bg-emerald-800 text-white font-bold text-sm rounded-xl flex items-center justify-center gap-2 shadow-md transition-colors"
            >
              <MailCheck className="w-4 h-4" />
              <span>Nenda Kuthibitisha Barua Pepe</span>
            </Link>
          </div>

          <div className="pt-2 border-t border-stone-100 text-center">
            <Link
              to="/daktari"
              className="inline-flex items-center gap-1.5 text-xs text-stone-500 hover:text-stone-800 font-medium"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Vinjari Orodha ya Umma ya Daktari</span>
            </Link>
          </div>
        </div>
      </div>
    );
  }

  // Unauthenticated or lacking genuine Firebase Auth session -> prompt genuine Firebase Email/Password sign-in
  if (!hasFirebaseSession) {
    const loginTarget = buildFirebaseLoginTarget(location, {
      reason: 'firebase_auth_required'
    });
    return (
      <div
        data-testid="admin-route-sign-in-required"
        className="min-h-screen bg-stone-100 flex items-center justify-center p-4"
      >
        <div className="w-full max-w-md bg-white rounded-3xl p-6 sm:p-8 shadow-xl border border-stone-200 space-y-6">
          <div className="text-center space-y-3">
            <div className="w-16 h-16 rounded-2xl bg-amber-500/10 border border-amber-500/30 flex items-center justify-center mx-auto text-amber-600">
              <ShieldCheck className="w-8 h-8" />
            </div>
            <h1 className="text-xl font-black text-stone-900">
              Uthibitisho Halisi wa Firebase Auth Unahitajika
            </h1>
            <p className="text-xs text-stone-600 leading-relaxed">
              Paneli ya Usimamizi (Admin Panel) inahitaji akaunti halisi ya Msimamizi iliyoingia kupitia Firebase Authentication (barua pepe na nenosiri).
            </p>
          </div>

          <div className="space-y-3">
            <Link
              to={loginTarget.to}
              state={loginTarget.state}
              className="w-full py-3.5 bg-amber-700 hover:bg-amber-800 text-white font-bold text-sm rounded-xl flex items-center justify-center gap-2 shadow-md transition-colors"
            >
              <LogIn className="w-4 h-4" />
              <span>Ingia kwa Barua Pepe &amp; Nenosiri</span>
            </Link>
          </div>

          <div className="pt-2 border-t border-stone-100 text-center">
            <Link
              to="/"
              className="inline-flex items-center gap-1.5 text-xs text-stone-500 hover:text-stone-800 font-medium"
            >
              <ArrowLeft className="w-3.5 h-3.5" />
              <span>Rudi kwenye Ukurasa Mkuu</span>
            </Link>
          </div>
        </div>
      </div>
    );
  }

  // Genuine Firebase user WITHOUT server-verified Admin grant -> clear HTTP 403 UI, zero self-elevation, zero logout
  return (
    <div
      data-testid="admin-route-forbidden"
      className="min-h-screen bg-stone-100 flex items-center justify-center p-4"
    >
      <div className="w-full max-w-md bg-white rounded-3xl p-6 sm:p-8 shadow-xl border border-stone-200 space-y-6">
        <div className="text-center space-y-3">
          <div className="w-16 h-16 rounded-2xl bg-red-500/10 border border-red-500/30 flex items-center justify-center mx-auto text-red-600">
            <ShieldAlert className="w-8 h-8" />
          </div>
          <h1 className="text-xl font-black text-stone-900">
            Huna ruhusa za Msimamizi (HTTP 403)
          </h1>
          <p className="text-xs text-stone-600 leading-relaxed">
            Umeingia kama <strong className="text-stone-800">{userEmail || userDisplayName || 'Mtumiaji'}</strong> (Cheo cha akaunti: <span className="font-semibold text-stone-800">{role || 'farmer'}</span>). Akaunti yako haijapewa mamlaka ya Msimamizi kwenye seva, na akaunti yako haijatolewa nje.
          </p>
        </div>

        <div className="space-y-3">
          <Link
            to="/"
            className="w-full py-3 bg-stone-900 hover:bg-black text-white font-semibold text-xs rounded-xl flex items-center justify-center gap-2 transition-colors"
          >
            <ArrowLeft className="w-4 h-4" />
            <span>Rudi Nyumbani</span>
          </Link>
        </div>
      </div>
    </div>
  );
};

interface AdminRouteProps {
  children: React.ReactNode;
}

export const AdminRoute: React.FC<AdminRouteProps> = ({ children }) => {
  const {
    currentUser,
    role,
    loading,
    firebaseAuthReady,
    adminStatusReady,
    hasFirebaseSession,
    emailVerified,
    isAdmin
  } = useAuth();

  return (
    <AdminRouteView
      loading={loading}
      firebaseAuthReady={firebaseAuthReady}
      adminStatusReady={adminStatusReady}
      hasFirebaseSession={hasFirebaseSession}
      emailVerified={emailVerified}
      isAdmin={isAdmin}
      userEmail={currentUser?.email ?? null}
      userDisplayName={currentUser?.displayName ?? null}
      role={role}
    >
      {children}
    </AdminRouteView>
  );
};
