import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  CheckCircle2,
  Info,
  KeyRound,
  Link2,
  Loader2,
  Lock,
  MapPin,
  Phone,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Stethoscope,
  Unlink,
  X
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import type { SafeSelfLinkedProfessionalView } from '../../types/daktari';
import {
  classifyAccountLinkApiError,
  daktariService,
  normalizeLinkingCodeForSubmission,
  pickSafeSelfLinkedProfessionalView,
  type DaktariAccountLinkErrorInfo
} from '../../services/daktariService';

export interface UserAccountLinkApiPort {
  getMyLinkedProfessional: typeof daktariService.getMyLinkedProfessional;
  redeemAccountLinkCode: typeof daktariService.redeemAccountLinkCode;
  selfUnlinkMyProfessional: typeof daktariService.selfUnlinkMyProfessional;
}

export type UserAccountLinkLoadState =
  | 'loading'
  | 'unlinked'
  | 'linked'
  | 'auth_expired'
  | 'backend_unavailable';

export interface UserAccountLinkSectionViewProps {
  isAuthenticated: boolean;
  userEmail: string | null;
  hasPasswordProvider: boolean;
  reauthenticateWithPassword: (password: string) => Promise<void>;
  apiClient?: UserAccountLinkApiPort;
  /** Optional controlled initial state for isolated component/SSR unit tests. */
  initialStateForTesting?: {
    loadState: UserAccountLinkLoadState;
    linkedProfessional?: SafeSelfLinkedProfessionalView | null;
    loadError?: DaktariAccountLinkErrorInfo | null;
    showSelfUnlinkDialog?: boolean;
    requiresRecentAuth?: boolean;
    reauthCompleted?: boolean;
  };
}

export function formatVerificationStatusSw(status: string | null | undefined): string {
  switch (status) {
    case 'VERIFIED':
      return 'Imethibitishwa (Verified)';
    case 'PENDING':
      return 'Inasubiri Uhakiki';
    case 'NEEDS_CORRECTION':
      return 'Inahitaji Marekebisho';
    case 'EXPIRED':
      return 'Uhakiki Umeisha Muda';
    case 'SUSPENDED':
      return 'Imesitishwa';
    case 'REJECTED':
      return 'Imekataliwa';
    default:
      return status || 'Haijulikani';
  }
}

export function formatRegistrationStatusSw(status: string | null | undefined): string {
  switch (status) {
    case 'ACTIVE':
      return 'Hai (Active)';
    case 'DRAFT':
      return 'Rasimu (Draft)';
    case 'INACTIVE':
      return 'Haina Shughuli (Inactive)';
    case 'ARCHIVED':
      return 'Imehifadhiwa (Archived)';
    default:
      return status || 'Haijulikani';
  }
}

export function formatSubscriptionStatusSw(status: string | null | undefined): string {
  switch (status) {
    case 'ACTIVE':
      return 'Hai (Active)';
    case 'PENDING_PAYMENT':
      return 'Inasubiri Malipo';
    case 'EXPIRED':
      return 'Imeisha Muda';
    case 'SUSPENDED':
      return 'Imesitishwa';
    case 'NONE':
    default:
      return 'Hakuna Usajili Hai';
  }
}

export function formatEvidenceStatusSw(status: string | null | undefined): string {
  switch (status) {
    case 'ACCEPTED':
      return 'Nyaraka Zimeidhinishwa';
    case 'PENDING_REVIEW':
      return 'Nyaraka Zinasubiri Uhakiki';
    case 'REJECTED':
      return 'Nyaraka Zimekataliwa';
    case 'NOT_PROVIDED':
    default:
      return 'Hazijawasilishwa';
  }
}

export function formatCategorySw(category: string | null | undefined): string {
  switch (category) {
    case 'VETERINARIAN':
      return 'Daktari wa Mifugo (Veterinarian)';
    case 'ANIMAL_HEALTH_PARAPROFESSIONAL':
      return 'Afisa Afya ya Mifugo (Animal Health Paraprofessional)';
    case 'LIVESTOCK_EXTENSION_OFFICER':
      return 'Afisa Ugani wa Mifugo (Livestock Extension Officer)';
    default:
      return category || 'Mtaalamu wa Mifugo';
  }
}

function formatSwahiliDate(iso: string | null | undefined): string {
  if (!iso) return 'Haijawekwa';
  try {
    return new Date(iso).toLocaleDateString('sw-TZ', {
      year: 'numeric',
      month: 'short',
      day: 'numeric'
    });
  } catch {
    return iso;
  }
}

function formatSwahiliDateTime(iso: string | null | undefined): string {
  if (!iso) return 'Haijulikani';
  try {
    return new Date(iso).toLocaleString('sw-TZ', {
      year: 'numeric',
      month: 'short',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit'
    });
  } catch {
    return iso;
  }
}

export const UserAccountLinkSectionView: React.FC<UserAccountLinkSectionViewProps> = ({
  isAuthenticated,
  userEmail,
  hasPasswordProvider,
  reauthenticateWithPassword,
  apiClient = daktariService,
  initialStateForTesting
}) => {
  // Authoritative linked professional state from GET /api/daktari/me/professional
  const [loadState, setLoadState] = useState<UserAccountLinkLoadState>(
    initialStateForTesting?.loadState ?? 'loading'
  );
  const [linkedProfessional, setLinkedProfessional] =
    useState<SafeSelfLinkedProfessionalView | null>(
      initialStateForTesting?.linkedProfessional
        ? pickSafeSelfLinkedProfessionalView(initialStateForTesting.linkedProfessional)
        : null
    );
  const [loadError, setLoadError] = useState<DaktariAccountLinkErrorInfo | null>(
    initialStateForTesting?.loadError ?? null
  );

  // Redeem linking code state (strictly transient; cleared on success & unmount; never persisted)
  const [codeInput, setCodeInput] = useState('');
  const [isRedeeming, setIsRedeeming] = useState(false);
  const [redeemError, setRedeemError] = useState<DaktariAccountLinkErrorInfo | null>(null);
  const [statusSuccess, setStatusSuccess] = useState<string | null>(null);
  const redeemInFlightRef = useRef(false);

  // Self-unlink dialog & real Firebase reauthentication state
  const [showSelfUnlinkDialog, setShowSelfUnlinkDialog] = useState(
    Boolean(initialStateForTesting?.showSelfUnlinkDialog)
  );
  const [selfUnlinkConfirmed, setSelfUnlinkConfirmed] = useState(false);
  const [isUnlinking, setIsUnlinking] = useState(false);
  const [unlinkError, setUnlinkError] = useState<DaktariAccountLinkErrorInfo | null>(null);
  const [requiresRecentAuth, setRequiresRecentAuth] = useState(
    Boolean(initialStateForTesting?.requiresRecentAuth)
  );
  const [reauthPassword, setReauthPassword] = useState('');
  const [isReauthenticating, setIsReauthenticating] = useState(false);
  const [reauthError, setReauthError] = useState<string | null>(null);
  const [reauthCompleted, setReauthCompleted] = useState(
    Boolean(initialStateForTesting?.reauthCompleted)
  );
  const unlinkInFlightRef = useRef(false);

  const loadLinkedProfile = useCallback(async () => {
    if (!isAuthenticated) {
      setLoadState('auth_expired');
      setLinkedProfessional(null);
      return;
    }

    setLoadState('loading');
    setLoadError(null);

    try {
      const response = await apiClient.getMyLinkedProfessional();
      if (response.linked && response.professional) {
        const safeView = pickSafeSelfLinkedProfessionalView(response.professional);
        if (safeView) {
          setLinkedProfessional(safeView);
          setLoadState('linked');
          return;
        }
      }
      setLinkedProfessional(null);
      setLoadState('unlinked');
    } catch (err) {
      const classified = classifyAccountLinkApiError(err);
      setLoadError(classified);
      setLinkedProfessional(null);
      if (classified.kind === 'AUTH_EXPIRED') {
        setLoadState('auth_expired');
      } else {
        setLoadState('backend_unavailable');
      }
    }
  }, [apiClient, isAuthenticated]);

  // Load on mount (skip automatic fetch when controlled initialStateForTesting is supplied)
  useEffect(() => {
    if (initialStateForTesting) return;
    loadLinkedProfile();
  }, [loadLinkedProfile, initialStateForTesting]);

  // Clear sensitive inputs (linking code & reauth password) on unmount
  useEffect(() => {
    return () => {
      setCodeInput('');
      setReauthPassword('');
    };
  }, []);

  // Escape key closes self-unlink dialog safely when not submitting
  useEffect(() => {
    if (!showSelfUnlinkDialog) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !isUnlinking && !isReauthenticating) {
        setShowSelfUnlinkDialog(false);
        setReauthPassword('');
        setUnlinkError(null);
        setReauthError(null);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [showSelfUnlinkDialog, isUnlinking, isReauthenticating]);

  const handleRedeemSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (redeemInFlightRef.current || isRedeeming) return;

    const normalizedCode = normalizeLinkingCodeForSubmission(codeInput);
    if (!normalizedCode) {
      setRedeemError({
        kind: 'VALIDATION',
        httpStatus: 400,
        errorCode: 'LINK_CODE_REQUIRED',
        message: 'Tafadhali weka Linking Code uliyopokea kutoka kwa msimamizi.',
        retryAfterSeconds: null
      });
      return;
    }

    redeemInFlightRef.current = true;
    setIsRedeeming(true);
    setRedeemError(null);
    setStatusSuccess(null);

    try {
      await apiClient.redeemAccountLinkCode(normalizedCode);
      // Immediately clear plaintext code from transient state on success
      setCodeInput('');
      setStatusSuccess(
        'Hongera! Akaunti yako imeunganishwa na wasifu wako wa kitaalamu. Cheo chako cha mtumiaji hakijabadilishwa.'
      );
      await loadLinkedProfile();
    } catch (err) {
      // Never auto-retry; display safe uniform classified message
      setRedeemError(classifyAccountLinkApiError(err));
    } finally {
      redeemInFlightRef.current = false;
      setIsRedeeming(false);
    }
  };

  const handleOpenSelfUnlinkDialog = () => {
    setUnlinkError(null);
    setReauthError(null);
    setReauthPassword('');
    setSelfUnlinkConfirmed(false);
    setRequiresRecentAuth(false);
    setReauthCompleted(false);
    setShowSelfUnlinkDialog(true);
  };

  const handleCloseSelfUnlinkDialog = () => {
    if (isUnlinking || isReauthenticating) return;
    setShowSelfUnlinkDialog(false);
    setReauthPassword('');
    setSelfUnlinkConfirmed(false);
    setUnlinkError(null);
    setReauthError(null);
    setRequiresRecentAuth(false);
    setReauthCompleted(false);
  };

  const handleReauthenticateSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (isReauthenticating || !hasPasswordProvider) return;

    if (!reauthPassword) {
      setReauthError('Tafadhali ingiza nenosiri lako la sasa ili kuthibitisha utambulisho.');
      return;
    }

    setIsReauthenticating(true);
    setReauthError(null);

    try {
      // Real Firebase SDK reauthentication + forced ID token refresh
      await reauthenticateWithPassword(reauthPassword);
      // Wipe password from state immediately after successful reauthentication
      setReauthPassword('');
      setReauthCompleted(true);
      setUnlinkError(null);
      // IMPORTANT: NEVER auto-retry self-unlink! User must explicitly click retry button.
    } catch (err: any) {
      const code = typeof err?.code === 'string' ? err.code : '';
      if (
        code === 'auth/wrong-password' ||
        code === 'auth/invalid-credential' ||
        code === 'auth/invalid-login-credentials'
      ) {
        setReauthError('Nenosiri si sahihi. Tafadhali hakikisha na ujaribu tena.');
      } else if (code === 'auth/too-many-requests') {
        setReauthError('Majaribio mengi mno ya nenosiri. Tafadhali subiri kidogo kabla ya kujaribu tena.');
      } else {
        setReauthError(
          'Imeshindikana kuthibitisha utambulisho wako sasa. Tafadhali jaribu tena au toka na uingie upya.'
        );
      }
    } finally {
      setIsReauthenticating(false);
    }
  };

  const handleConfirmSelfUnlink = async () => {
    if (unlinkInFlightRef.current || isUnlinking || !selfUnlinkConfirmed) return;

    unlinkInFlightRef.current = true;
    setIsUnlinking(true);
    setUnlinkError(null);

    try {
      await apiClient.selfUnlinkMyProfessional({ forceTokenRefresh: reauthCompleted });
      setShowSelfUnlinkDialog(false);
      setSelfUnlinkConfirmed(false);
      setRequiresRecentAuth(false);
      setReauthCompleted(false);
      setReauthPassword('');
      setStatusSuccess(
        'Akaunti yako imetenganishwa na wasifu wa kitaalamu. Rekodi ya mtaalamu, vyeti, na historia ya uhakiki vimehifadhiwa.'
      );
      await loadLinkedProfile();
    } catch (err) {
      const classified = classifyAccountLinkApiError(err);
      setUnlinkError(classified);
      if (classified.kind === 'RECENT_AUTH_REQUIRED') {
        setRequiresRecentAuth(true);
        setReauthCompleted(false);
      }
    } finally {
      unlinkInFlightRef.current = false;
      setIsUnlinking(false);
    }
  };

  if (!isAuthenticated) {
    return null;
  }

  return (
    <section
      id="daktari-account-link"
      aria-labelledby="daktari-account-link-heading"
      className="bg-white border border-stone-200/90 rounded-2xl p-4 sm:p-5 shadow-xs space-y-4"
    >
      {/* Header */}
      <div className="flex items-start justify-between gap-3 border-b border-stone-100 pb-3">
        <div className="flex items-start gap-2.5">
          <div className="w-9 h-9 rounded-xl bg-emerald-100 text-emerald-800 flex items-center justify-center shrink-0">
            <Stethoscope className="w-4 h-4" />
          </div>
          <div>
            <h3
              id="daktari-account-link-heading"
              className="text-sm font-bold text-stone-900"
            >
              {loadState === 'linked'
                ? 'Taarifa za Akaunti Iliyounganishwa'
                : 'Unganisha Akaunti ya Kitaalamu'}
            </h3>
            <p className="text-[11px] text-stone-500 mt-0.5">
              Daktari Mtaani Kwako · Uhifadhi salama wa utambulisho wa mtaalamu
            </p>
          </div>
        </div>

        <button
          type="button"
          onClick={loadLinkedProfile}
          disabled={loadState === 'loading'}
          aria-label="Sasisha hali ya muunganisho"
          className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl text-stone-500 hover:bg-stone-100 hover:text-stone-900 transition-colors cursor-pointer disabled:opacity-50"
        >
          <RefreshCw className={`w-4 h-4 ${loadState === 'loading' ? 'animate-spin' : ''}`} />
        </button>
      </div>

      {/* Transient Success Feedback */}
      {statusSuccess && (
        <div
          role="status"
          className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs flex items-start gap-2"
        >
          <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
          <span>{statusSuccess}</span>
        </div>
      )}

      {/* STATE 1: LOADING */}
      {loadState === 'loading' && (
        <div className="py-6 text-center space-y-2">
          <Loader2 className="w-6 h-6 text-emerald-700 animate-spin mx-auto" />
          <p className="text-xs text-stone-500">
            Inahakiki hali ya muunganisho wa wasifu wako wa kitaalamu...
          </p>
        </div>
      )}

      {/* STATE 2: AUTH EXPIRED (401) */}
      {loadState === 'auth_expired' && (
        <div
          role="alert"
          className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-950 text-xs space-y-2"
        >
          <div className="flex items-start gap-2">
            <ShieldAlert className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <p className="font-bold">Kipindi cha kuingia kimeisha muda</p>
              <p className="text-[11px] leading-relaxed">
                {loadError?.message ||
                  'Tafadhali toka na uingie tena kwenye akaunti yako ili kuona au kuunganisha wasifu wa kitaalamu.'}
              </p>
            </div>
          </div>
        </div>
      )}

      {/* STATE 3: BACKEND UNAVAILABLE (503 / Network) */}
      {loadState === 'backend_unavailable' && (
        <div
          role="alert"
          className="p-3.5 rounded-xl bg-red-50 border border-red-200 text-red-900 text-xs space-y-3"
        >
          <div className="flex items-start gap-2">
            <AlertCircle className="w-4 h-4 text-red-700 shrink-0 mt-0.5" />
            <div className="space-y-1">
              <p className="font-bold">Huduma haipatikani kwa muda</p>
              <p className="text-[11px] leading-relaxed">
                {loadError?.message ||
                  'Imeshindikana kuwasiliana na daftari rasmi la wataalamu kwa sasa. Tafadhali jaribu tena baada ya muda mfupi.'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={loadLinkedProfile}
            className="px-4 py-2.5 rounded-xl bg-white hover:bg-red-100 border border-red-300 text-red-900 text-xs font-bold inline-flex items-center gap-1.5 cursor-pointer min-h-[44px]"
          >
            <RefreshCw className="w-3.5 h-3.5" />
            <span>Jaribu Tena</span>
          </button>
        </div>
      )}

      {/* STATE 4: UNLINKED EMPTY STATE + REDEEM LINKING CODE FORM */}
      {loadState === 'unlinked' && (
        <div className="space-y-4">
          <div className="p-3.5 rounded-xl bg-stone-50 border border-stone-200 text-xs text-stone-700 space-y-1.5">
            <p className="font-semibold text-stone-900">
              Akaunti yako haijaunganishwa na wasifu wowote wa Daktari Mtaani Kwako.
            </p>
            <p className="text-[11px] text-stone-600 leading-relaxed">
              Ikiwa tayari umesajiliwa na msimamizi kwenye daftari la wataalamu, weka{' '}
              <strong>Linking Code</strong> ya mara moja uliyopokea ili kuunganisha akaunti hii.
              Kuunganisha akaunti <strong>hakubadilishi</strong> cheo chako cha mfugaji (
              <span className="font-medium">Mfugaji</span>) wala hali ya uhakiki wa vyeti.
            </p>
          </div>

          {redeemError && (
            <div
              role="alert"
              data-testid="redeem-link-error"
              className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-900 text-xs flex items-start gap-2"
            >
              <AlertCircle className="w-4 h-4 text-red-700 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <p className="font-semibold">{redeemError.message}</p>
                {redeemError.kind === 'RATE_LIMITED' && redeemError.retryAfterSeconds && (
                  <p className="text-[11px] text-red-700 tabular-nums">
                    Tafadhali subiri sekunde {redeemError.retryAfterSeconds} kabla ya kujaribu tena.
                  </p>
                )}
              </div>
            </div>
          )}

          <form onSubmit={handleRedeemSubmit} className="space-y-3" autoComplete="off">
            <div>
              <label
                htmlFor="user-linking-code-input"
                className="block text-xs font-semibold text-stone-800 mb-1"
              >
                Weka Linking Code <span className="text-red-600">*</span>
              </label>
              <div className="relative">
                <KeyRound className="w-4 h-4 text-stone-400 absolute left-3.5 top-1/2 -translate-y-1/2 pointer-events-none" />
                <input
                  id="user-linking-code-input"
                  name="linkingCode"
                  type="text"
                  autoComplete="off"
                  autoCorrect="off"
                  autoCapitalize="characters"
                  spellCheck={false}
                  disabled={isRedeeming}
                  value={codeInput}
                  onChange={(e) => {
                    setCodeInput(e.target.value);
                    if (redeemError) setRedeemError(null);
                  }}
                  placeholder="Mfano: DAK-XXXX...-XXXX..."
                  className="w-full pl-10 pr-3.5 py-2.5 bg-white border border-stone-300 rounded-xl text-xs sm:text-sm font-mono text-stone-900 placeholder:font-sans placeholder:text-stone-400 focus:outline-none focus:ring-2 focus:ring-emerald-700 focus:border-transparent min-h-[44px]"
                />
              </div>
              <p className="text-[11px] text-stone-500 mt-1">
                Kodi hii hutumika mara moja pekee na haihifadhiwi kwenye kivinjari chako.
              </p>
            </div>

            <button
              type="submit"
              disabled={isRedeeming || !codeInput.trim()}
              className="w-full py-2.5 px-4 bg-emerald-700 hover:bg-emerald-800 active:bg-emerald-900 disabled:opacity-55 text-white text-xs font-bold rounded-xl inline-flex items-center justify-center gap-2 transition-colors cursor-pointer min-h-[44px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 focus-visible:ring-offset-2"
            >
              {isRedeeming ? (
                <>
                  <Loader2 className="w-4 h-4 animate-spin" />
                  <span>Inahakiki na Kuunganisha...</span>
                </>
              ) : (
                <>
                  <Link2 className="w-4 h-4" />
                  <span>Unganisha Akaunti ya Kitaalamu</span>
                </>
              )}
            </button>
          </form>
        </div>
      )}

      {/* STATE 5: LINKED PROFESSIONAL VIEW (ALLOWLISTED SAFE FIELDS ONLY) */}
      {loadState === 'linked' && linkedProfessional && (
        <div className="space-y-4">
          {/* Identity Summary */}
          <div className="p-3.5 rounded-xl bg-emerald-50/70 border border-emerald-200 space-y-2">
            <div className="flex items-start justify-between gap-2">
              <div>
                <p className="text-sm font-bold text-stone-900">
                  {linkedProfessional.professionalTitle
                    ? `${linkedProfessional.professionalTitle} `
                    : ''}
                  {linkedProfessional.fullName}
                </p>
                <p className="text-xs text-emerald-900 font-medium">
                  {formatCategorySw(linkedProfessional.professionalCategory)}
                </p>
              </div>
              <span className="text-[11px] font-bold text-emerald-800 inline-flex items-center gap-1 shrink-0">
                <ShieldCheck className="w-3.5 h-3.5 text-emerald-700" />
                <span>Imeunganishwa</span>
              </span>
            </div>

            <p className="text-[11px] text-stone-600 tabular-nums">
              Kitambulisho cha Daftari: <strong>{linkedProfessional.professionalId}</strong>
              {linkedProfessional.accountLinkedAt && (
                <>
                  <span aria-hidden="true"> · </span>
                  <span>Iliunganishwa: {formatSwahiliDateTime(linkedProfessional.accountLinkedAt)}</span>
                </>
              )}
            </p>
          </div>

          {/* Explicit Non-Automatic Public Visibility Notice */}
          <div className="p-3 rounded-xl bg-stone-50 border border-stone-200 text-[11px] text-stone-700 flex items-start gap-2 leading-relaxed">
            <Info className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
            <p>
              <strong>Kumbuka:</strong> Kuunganisha akaunti yako na wasifu huu{' '}
              <strong>hakukufanyi uonekane moja kwa moja</strong> kwenye orodha ya umma ya Daktari
              Mtaani Kwako. Kuonekana kwa umma kunahitaji uhakiki uliokamilika, usajili ulio hai,
              mamlaka halali, na usajili wa jukwaa (subscription) unaostahiki.
            </p>
          </div>

          {/* Allowlisted Safe Fields Details */}
          <div className="divide-y divide-stone-100 text-xs">
            <div className="py-2.5 flex items-start justify-between gap-3">
              <span className="text-stone-500 flex items-center gap-1.5 shrink-0">
                <MapPin className="w-3.5 h-3.5 text-stone-400" /> Eneo la Huduma
              </span>
              <span className="font-semibold text-stone-900 text-right">
                {[
                  linkedProfessional.wardOrArea,
                  linkedProfessional.district,
                  linkedProfessional.region
                ]
                  .filter(Boolean)
                  .join(', ') || 'Haijawekwa'}
              </span>
            </div>

            <div className="py-2.5 flex items-start justify-between gap-3">
              <span className="text-stone-500 flex items-center gap-1.5 shrink-0">
                <Phone className="w-3.5 h-3.5 text-stone-400" /> Mawasiliano
              </span>
              <span className="font-semibold text-stone-900 text-right tabular-nums">
                {linkedProfessional.phone || 'Haijawekwa'}
                {linkedProfessional.whatsapp &&
                linkedProfessional.whatsapp !== linkedProfessional.phone
                  ? ` · WhatsApp: ${linkedProfessional.whatsapp}`
                  : ''}
              </span>
            </div>

            {linkedProfessional.animalTypesServed.length > 0 && (
              <div className="py-2.5 flex items-start justify-between gap-3">
                <span className="text-stone-500 shrink-0">Aina za Mifugo</span>
                <span className="font-medium text-stone-800 text-right">
                  {linkedProfessional.animalTypesServed.join(', ')}
                </span>
              </div>
            )}

            {linkedProfessional.specialization.length > 0 && (
              <div className="py-2.5 flex items-start justify-between gap-3">
                <span className="text-stone-500 shrink-0">Huduma / Utaalamu</span>
                <span className="font-medium text-stone-800 text-right">
                  {linkedProfessional.specialization.join(', ')}
                </span>
              </div>
            )}

            <div className="py-2.5 flex items-start justify-between gap-3">
              <span className="text-stone-500 shrink-0">Hali ya Uhakiki</span>
              <span className="font-semibold text-stone-900 text-right">
                {formatVerificationStatusSw(linkedProfessional.verificationStatus)}
              </span>
            </div>

            {linkedProfessional.verificationAuthority && (
              <div className="py-2.5 flex items-start justify-between gap-3">
                <span className="text-stone-500 shrink-0">Mamlaka ya Uhakiki</span>
                <span className="font-medium text-stone-800 text-right">
                  {linkedProfessional.verificationAuthority}
                </span>
              </div>
            )}

            <div className="py-2.5 flex items-start justify-between gap-3">
              <span className="text-stone-500 shrink-0">Hali ya Nyaraka</span>
              <span className="font-medium text-stone-800 text-right">
                {formatEvidenceStatusSw(linkedProfessional.verificationEvidenceStatus)}
              </span>
            </div>

            {linkedProfessional.verificationExpiryDate && (
              <div className="py-2.5 flex items-start justify-between gap-3">
                <span className="text-stone-500 shrink-0">Uhalali wa Uhakiki</span>
                <span className="font-medium text-stone-800 text-right tabular-nums">
                  Hadi {formatSwahiliDate(linkedProfessional.verificationExpiryDate)}
                </span>
              </div>
            )}

            <div className="py-2.5 flex items-start justify-between gap-3">
              <span className="text-stone-500 shrink-0">Hali ya Usajili (Registry)</span>
              <span className="font-medium text-stone-800 text-right">
                {formatRegistrationStatusSw(linkedProfessional.registrationStatus)}
              </span>
            </div>

            <div className="py-2.5 flex items-start justify-between gap-3">
              <span className="text-stone-500 shrink-0">Usajili wa Jukwaa (Subscription)</span>
              <span className="font-medium text-stone-800 text-right tabular-nums">
                {formatSubscriptionStatusSw(linkedProfessional.platformSubscriptionStatus)}
                {linkedProfessional.platformSubscriptionExpiresAt
                  ? ` · Hadi ${formatSwahiliDate(linkedProfessional.platformSubscriptionExpiresAt)}`
                  : ''}
              </span>
            </div>
          </div>

          {/* Self Unlink Trigger */}
          <div className="pt-2 border-t border-stone-100">
            <button
              type="button"
              id="user-self-unlink-open-btn"
              onClick={handleOpenSelfUnlinkDialog}
              className="w-full py-2.5 px-4 bg-white hover:bg-red-50 border border-red-300 text-red-800 text-xs font-bold rounded-xl inline-flex items-center justify-center gap-2 transition-colors cursor-pointer min-h-[44px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-700 focus-visible:ring-offset-2"
            >
              <Unlink className="w-4 h-4 text-red-700" />
              <span>Tenganisha Akaunti</span>
            </button>
          </div>
        </div>
      )}

      {/* ==================================================================== */}
      {/* SELF-UNLINK CONFIRMATION & REAL FIREBASE REAUTHENTICATION DIALOG     */}
      {/* ==================================================================== */}
      {showSelfUnlinkDialog && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="user-self-unlink-dialog-title"
          className="fixed inset-0 z-[60] bg-stone-950/70 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div className="bg-white rounded-2xl max-w-md w-full max-h-[90vh] overflow-y-auto p-5 shadow-2xl border border-stone-200 space-y-4">
            <div className="flex items-start justify-between gap-3 border-b border-stone-200 pb-3">
              <div>
                <h3
                  id="user-self-unlink-dialog-title"
                  className="text-sm font-bold text-stone-900"
                >
                  Tenganisha Akaunti ya Kitaalamu
                </h3>
                <p className="text-[11px] text-stone-500 mt-0.5">
                  Hatua hii inatenganisha akaunti yako na wasifu wako wa Daktari Mtaani Kwako.
                </p>
              </div>
              <button
                type="button"
                disabled={isUnlinking || isReauthenticating}
                onClick={handleCloseSelfUnlinkDialog}
                aria-label="Funga"
                className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl text-stone-500 hover:bg-stone-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Consequences Explanation */}
            <div className="p-3 rounded-xl bg-stone-50 border border-stone-200 text-xs text-stone-700 space-y-1.5 leading-relaxed">
              <p className="font-semibold text-stone-900">Nini kitatokea baada ya kutenganisha?</p>
              <ul className="list-disc pl-4 space-y-1 text-[11px]">
                <li>Muunganisho kati ya akaunti yako ya mtumiaji na wasifu huu utaondolewa.</li>
                <li>
                  Rekodi yako ya mtaalamu, vyeti, historia ya uhakiki, usajili wa jukwaa, na
                  kumbukumbu za ukaguzi <strong>zitahifadhiwa salama</strong>.
                </li>
                <li>
                  Ili kuunganisha tena baadaye, utahitaji kupokea{' '}
                  <strong>Linking Code mpya</strong> kutoka kwa msimamizi.
                </li>
              </ul>
            </div>

            {/* Error Alert (including RATE_LIMITED, BACKEND_UNAVAILABLE, RECENT_AUTH_REQUIRED) */}
            {unlinkError && (
              <div
                role="alert"
                data-testid="self-unlink-error"
                className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-900 text-xs flex items-start gap-2"
              >
                <AlertCircle className="w-4 h-4 text-red-700 shrink-0 mt-0.5" />
                <div className="space-y-0.5">
                  <p className="font-semibold">{unlinkError.message}</p>
                  {unlinkError.kind === 'RATE_LIMITED' && unlinkError.retryAfterSeconds && (
                    <p className="text-[11px] text-red-700 tabular-nums">
                      Muda wa kusubiri: sekunde {unlinkError.retryAfterSeconds}.
                    </p>
                  )}
                </div>
              </div>
            )}

            {/* Inline Real Firebase Reauthentication Step (Triggered ONLY on RECENT_AUTHENTICATION_REQUIRED) */}
            {requiresRecentAuth && !reauthCompleted && (
              <div
                data-testid="reauth-required-panel"
                className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 space-y-3"
              >
                <div className="flex items-start gap-2 text-amber-950">
                  <Lock className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
                  <div className="text-xs space-y-0.5">
                    <p className="font-bold">Uthibitisho Mpya wa Utambulisho Unahitajika</p>
                    <p className="text-[11px] leading-relaxed">
                      Kwa sababu za kiusalama, thibitisha utambulisho wako kupitia Firebase kwanza,
                      kisha ubofye tena kitufe cha kutenganisha akaunti.
                    </p>
                  </div>
                </div>

                {hasPasswordProvider ? (
                  <form onSubmit={handleReauthenticateSubmit} className="space-y-2.5">
                    {userEmail && (
                      <p className="text-[11px] text-stone-600">
                        Akaunti: <strong>{userEmail}</strong>
                      </p>
                    )}

                    <div>
                      <label
                        htmlFor="user-reauth-password-input"
                        className="block text-xs font-semibold text-stone-800 mb-1"
                      >
                        Nenosiri la Sasa (Current Password)
                      </label>
                      <input
                        id="user-reauth-password-input"
                        type="password"
                        autoComplete="current-password"
                        required
                        disabled={isReauthenticating}
                        value={reauthPassword}
                        onChange={(e) => {
                          setReauthPassword(e.target.value);
                          if (reauthError) setReauthError(null);
                        }}
                        placeholder="Ingiza nenosiri lako..."
                        className="w-full px-3 py-2.5 bg-white border border-amber-300 rounded-xl text-xs text-stone-900 focus:outline-none focus:ring-2 focus:ring-amber-600 min-h-[44px]"
                      />
                    </div>

                    {reauthError && (
                      <p role="alert" className="text-[11px] font-semibold text-red-700">
                        {reauthError}
                      </p>
                    )}

                    <button
                      type="submit"
                      disabled={isReauthenticating || !reauthPassword}
                      className="w-full py-2.5 px-4 bg-amber-700 hover:bg-amber-800 disabled:opacity-55 text-white text-xs font-bold rounded-xl inline-flex items-center justify-center gap-1.5 cursor-pointer min-h-[44px]"
                    >
                      {isReauthenticating ? (
                        <>
                          <Loader2 className="w-4 h-4 animate-spin" />
                          <span>Inathibitisha...</span>
                        </>
                      ) : (
                        <>
                          <Lock className="w-3.5 h-3.5" />
                          <span>Thibitisha Utambulisho Sasa</span>
                        </>
                      )}
                    </button>
                  </form>
                ) : (
                  <p className="text-[11px] text-amber-900 leading-relaxed">
                    Akaunti yako haitumii nenosiri la barua pepe. Tafadhali toka kwenye akaunti
                    (Logout) kisha uingie upya ili kufanya uthibitisho mpya kabla ya kutenganisha
                    akaunti.
                  </p>
                )}
              </div>
            )}

            {/* Reauthentication Succeeded — Require Explicit User Click to Retry */}
            {reauthCompleted && (
              <div
                role="status"
                data-testid="reauth-completed-notice"
                className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs flex items-start gap-2"
              >
                <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
                <span>
                  Utambulisho wako umethibitishwa upya. Bofya{' '}
                  <strong>"Thibitisha Kutenganisha Sasa"</strong> hapa chini ili kukamilisha hatua
                  hii.
                </span>
              </div>
            )}

            {/* Explicit Confirmation Checkbox */}
            <label className="flex items-start gap-2.5 text-xs text-stone-700 cursor-pointer">
              <input
                type="checkbox"
                checked={selfUnlinkConfirmed}
                onChange={(e) => setSelfUnlinkConfirmed(e.target.checked)}
                disabled={isUnlinking || isReauthenticating}
                className="mt-0.5 w-4 h-4 rounded text-red-700 focus:ring-red-600"
              />
              <span>
                Ninathibitisha kuwa nataka kutenganisha akaunti yangu na wasifu huu wa kitaalamu.
              </span>
            </label>

            {/* Dialog Action Buttons */}
            <div className="flex gap-2 pt-2 border-t border-stone-200">
              <button
                type="button"
                disabled={isUnlinking || isReauthenticating}
                onClick={handleCloseSelfUnlinkDialog}
                className="flex-1 px-4 py-2.5 rounded-xl bg-stone-100 hover:bg-stone-200 text-stone-800 text-xs font-semibold cursor-pointer min-h-[44px]"
              >
                Ghairi
              </button>
              <button
                type="button"
                disabled={
                  isUnlinking ||
                  isReauthenticating ||
                  !selfUnlinkConfirmed ||
                  (requiresRecentAuth && !reauthCompleted)
                }
                onClick={handleConfirmSelfUnlink}
                className="flex-1 px-4 py-2.5 rounded-xl bg-red-700 hover:bg-red-800 disabled:opacity-50 text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer min-h-[44px]"
              >
                {isUnlinking ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                <span>
                  {reauthCompleted ? 'Thibitisha Kutenganisha Sasa' : 'Tenganisha Akaunti'}
                </span>
              </button>
            </div>
          </div>
        </div>
      )}
    </section>
  );
};

export const UserAccountLinkSection: React.FC = () => {
  const { currentUser, reauthenticateWithPassword } = useAuth();
  const hasPasswordProvider = Boolean(
    currentUser?.providerData?.some((p) => p?.providerId === 'password')
  );

  return (
    <UserAccountLinkSectionView
      isAuthenticated={Boolean(currentUser)}
      userEmail={currentUser?.email ?? null}
      hasPasswordProvider={hasPasswordProvider}
      reauthenticateWithPassword={reauthenticateWithPassword}
    />
  );
};
