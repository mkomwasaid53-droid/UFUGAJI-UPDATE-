import React, { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  CheckCircle2,
  Copy,
  KeyRound,
  Link2,
  Loader2,
  ShieldAlert,
  Unlink,
  X,
  XCircle
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import type { AdminUnlinkReasonCode } from '../../types/daktari';
import {
  ADMIN_UNLINK_REASON_OPTIONS,
  classifyAccountLinkApiError,
  daktariService,
  evaluateAdminUiLinkEligibility,
  type AdminIssueLinkCodeResponse,
  type AdminProfessionalLinkingMeta,
  type DaktariAccountLinkErrorInfo
} from '../../services/daktariService';

export interface AdminAccountLinkingApiPort {
  adminIssueLinkCode: typeof daktariService.adminIssueLinkCode;
  adminRevokeLinkCode: typeof daktariService.adminRevokeLinkCode;
  adminUnlinkAccount: typeof daktariService.adminUnlinkAccount;
}

export interface AdminAccountLinkingControlsProps {
  professionalId: string;
  professionalName: string;
  professionalTitle?: string;
  linkingMeta: AdminProfessionalLinkingMeta;
  onRefreshRequired: (optimisticPatch?: Partial<AdminProfessionalLinkingMeta>) => Promise<void> | void;
  /** Optional override for isolated unit/component tests; defaults to AuthContext `isAdmin`. */
  isAdminOverride?: boolean;
  /** Optional API client injection for isolated tests; defaults to centralized `daktariService`. */
  apiClient?: AdminAccountLinkingApiPort;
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

export function validateAdminRevokeInput(
  reason: string,
  confirmed: boolean
): DaktariAccountLinkErrorInfo | null {
  const cleanReason = reason.trim();
  if (cleanReason.length < 3) {
    return {
      kind: 'VALIDATION',
      httpStatus: 400,
      errorCode: 'REASON_REQUIRED',
      message: 'Tafadhali andika sababu rasmi ya kubatilisha kodi (angalau herufi 3).',
      retryAfterSeconds: null
    };
  }
  if (!confirmed) {
    return {
      kind: 'VALIDATION',
      httpStatus: 400,
      errorCode: 'CONFIRMATION_REQUIRED',
      message: 'Tafadhali weka alama ya uthibitisho kabla ya kubatilisha kodi.',
      retryAfterSeconds: null
    };
  }
  return null;
}

export function validateAdminUnlinkInput(
  reasonCode: AdminUnlinkReasonCode | '',
  explanation: string,
  confirmed: boolean
): DaktariAccountLinkErrorInfo | null {
  if (!reasonCode) {
    return {
      kind: 'VALIDATION',
      httpStatus: 400,
      errorCode: 'INVALID_UNLINK_REASON',
      message: 'Tafadhali chagua sababu rasmi ya kutenganisha akaunti.',
      retryAfterSeconds: null
    };
  }
  const cleanExplanation = explanation.trim();
  if (reasonCode === 'OTHER_APPROVED_REASON' && cleanExplanation.length < 10) {
    return {
      kind: 'VALIDATION',
      httpStatus: 400,
      errorCode: 'EXPLANATION_REQUIRED',
      message:
        'Maelezo rasmi (angalau herufi 10) yanahitajika unapochagua "Sababu Nyingine Iliyoidhinishwa".',
      retryAfterSeconds: null
    };
  }
  if (!confirmed) {
    return {
      kind: 'VALIDATION',
      httpStatus: 400,
      errorCode: 'CONFIRMATION_REQUIRED',
      message: 'Tafadhali thibitisha kuwa unataka kutenganisha akaunti hii.',
      retryAfterSeconds: null
    };
  }
  return null;
}

export interface AdminAccountLinkingControlsViewProps
  extends Omit<AdminAccountLinkingControlsProps, 'isAdminOverride'> {
  isAdmin: boolean;
  /** Optional controlled dialog state for isolated component/SSR unit tests only. */
  initialDialogsForTesting?: {
    issuedCodeDialog?: AdminIssueLinkCodeResponse | null;
    showRevokeDialog?: boolean;
    showUnlinkDialog?: boolean;
  };
}

export const AdminAccountLinkingControlsView: React.FC<AdminAccountLinkingControlsViewProps> = ({
  professionalId,
  professionalName,
  professionalTitle,
  linkingMeta,
  onRefreshRequired,
  isAdmin,
  apiClient = daktariService,
  initialDialogsForTesting
}) => {
  const eligibility = evaluateAdminUiLinkEligibility(linkingMeta);
  const isLinked = linkingMeta.accountLinkStatus === 'LINKED';
  const hasRevocableToken = !isLinked && Boolean(linkingMeta.activeLinkTokenId);

  // Issue Linking Code state (plaintext code lives ONLY in transient dialog state)
  const [selectedTtlHours, setSelectedTtlHours] = useState<'default' | number>('default');
  const [issueReason, setIssueReason] = useState('');
  const [issuedCodeDialog, setIssuedCodeDialog] = useState<AdminIssueLinkCodeResponse | null>(
    initialDialogsForTesting?.issuedCodeDialog ?? null
  );
  const [copiedCode, setCopiedCode] = useState(false);

  // Revoke Linking Code dialog state
  const [showRevokeDialog, setShowRevokeDialog] = useState(
    Boolean(initialDialogsForTesting?.showRevokeDialog)
  );
  const [revokeReason, setRevokeReason] = useState('');
  const [revokeConfirmed, setRevokeConfirmed] = useState(false);

  // Admin Unlink Account dialog state
  const [showUnlinkDialog, setShowUnlinkDialog] = useState(
    Boolean(initialDialogsForTesting?.showUnlinkDialog)
  );
  const [unlinkReasonCode, setUnlinkReasonCode] = useState<AdminUnlinkReasonCode | ''>('');
  const [unlinkExplanation, setUnlinkExplanation] = useState('');
  const [unlinkConfirmed, setUnlinkConfirmed] = useState(false);

  // Shared submission & feedback state
  const [isSubmitting, setIsSubmitting] = useState(false);
  const [feedbackError, setFeedbackError] = useState<DaktariAccountLinkErrorInfo | null>(null);
  const [feedbackSuccess, setFeedbackSuccess] = useState<string | null>(null);
  const inFlightRef = useRef(false);

  // Clear sensitive plaintext linking code on unmount or when switching professionals
  useEffect(() => {
    setIssuedCodeDialog(null);
    setCopiedCode(false);
    setShowRevokeDialog(false);
    setShowUnlinkDialog(false);
    setFeedbackError(null);
    setFeedbackSuccess(null);
    return () => {
      setIssuedCodeDialog(null);
    };
  }, [professionalId]);

  // Escape key closes active modal and clears plaintext code
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      if (issuedCodeDialog) {
        setIssuedCodeDialog(null);
        setCopiedCode(false);
      } else if (showRevokeDialog && !isSubmitting) {
        setShowRevokeDialog(false);
      } else if (showUnlinkDialog && !isSubmitting) {
        setShowUnlinkDialog(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [issuedCodeDialog, showRevokeDialog, showUnlinkDialog, isSubmitting]);

  const handleCloseIssuedCodeDialog = () => {
    // Explicitly wipe plaintext code from component state; never display again
    setIssuedCodeDialog(null);
    setCopiedCode(false);
  };

  const handleCopyIssuedCode = async () => {
    if (!issuedCodeDialog?.code) return;
    try {
      if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(issuedCodeDialog.code);
        setCopiedCode(true);
      }
    } catch {
      // Clipboard API unavailable; user can still manually select the displayed code
      setCopiedCode(false);
    }
  };

  const handleIssueLinkCode = async () => {
    if (inFlightRef.current || isSubmitting || !eligibility.eligible) return;
    inFlightRef.current = true;
    setIsSubmitting(true);
    setFeedbackError(null);
    setFeedbackSuccess(null);

    try {
      const options: { ttlHours?: number; reason?: string } = {};
      if (selectedTtlHours !== 'default') {
        options.ttlHours = selectedTtlHours;
      }
      if (issueReason.trim()) {
        options.reason = issueReason.trim();
      }

      const issued = await apiClient.adminIssueLinkCode(professionalId, options);
      setIssuedCodeDialog(issued);
      setCopiedCode(false);
      setIssueReason('');
      setFeedbackSuccess('Kodi ya mara moja imetolewa. Mkabidhi mtaalamu kupitia njia salama.');

      await onRefreshRequired({
        activeLinkTokenId: issued.tokenId,
        accountLinkStatus: 'UNLINKED'
      });
    } catch (err) {
      setFeedbackError(classifyAccountLinkApiError(err));
    } finally {
      inFlightRef.current = false;
      setIsSubmitting(false);
    }
  };

  const handleConfirmRevoke = async (e: React.FormEvent) => {
    e.preventDefault();
    if (inFlightRef.current || isSubmitting || !linkingMeta.activeLinkTokenId) return;

    const validationError = validateAdminRevokeInput(revokeReason, revokeConfirmed);
    if (validationError) {
      setFeedbackError(validationError);
      return;
    }

    const cleanReason = revokeReason.trim();
    inFlightRef.current = true;
    setIsSubmitting(true);
    setFeedbackError(null);
    setFeedbackSuccess(null);

    try {
      await apiClient.adminRevokeLinkCode(professionalId, {
        tokenId: linkingMeta.activeLinkTokenId,
        reason: cleanReason
      });
      setShowRevokeDialog(false);
      setRevokeReason('');
      setRevokeConfirmed(false);
      setFeedbackSuccess('Kodi hai ya kuunganisha akaunti imebatilishwa kikamilifu.');

      await onRefreshRequired({
        activeLinkTokenId: null
      });
    } catch (err) {
      setFeedbackError(classifyAccountLinkApiError(err));
    } finally {
      inFlightRef.current = false;
      setIsSubmitting(false);
    }
  };

  const handleConfirmAdminUnlink = async (e: React.FormEvent) => {
    e.preventDefault();
    if (inFlightRef.current || isSubmitting || !isLinked) return;

    const validationError = validateAdminUnlinkInput(
      unlinkReasonCode,
      unlinkExplanation,
      unlinkConfirmed
    );
    if (validationError || !unlinkReasonCode) {
      setFeedbackError(validationError);
      return;
    }

    const cleanExplanation = unlinkExplanation.trim();
    inFlightRef.current = true;
    setIsSubmitting(true);
    setFeedbackError(null);
    setFeedbackSuccess(null);

    try {
      await apiClient.adminUnlinkAccount(professionalId, {
        reasonCode: unlinkReasonCode,
        ...(cleanExplanation ? { explanation: cleanExplanation } : {})
      });
      setShowUnlinkDialog(false);
      setUnlinkReasonCode('');
      setUnlinkExplanation('');
      setUnlinkConfirmed(false);
      setFeedbackSuccess(
        'Akaunti imetenganishwa na wasifu wa mtaalamu. Rekodi ya mtaalamu, vyeti, na historia ya uhakiki vimehifadhiwa.'
      );

      await onRefreshRequired({
        accountLinkStatus: 'UNLINKED',
        linkedUserId: null,
        accountLinkedAt: null,
        accountLinkMethod: null,
        activeLinkTokenId: null
      });
    } catch (err) {
      setFeedbackError(classifyAccountLinkApiError(err));
    } finally {
      inFlightRef.current = false;
      setIsSubmitting(false);
    }
  };

  // Strict defense-in-depth gate placed after hooks: ordinary users never see Admin controls
  if (!isAdmin) {
    return null;
  }

  return (
    <section
      aria-label="Usimamizi wa Kuunganisha Akaunti ya Mtaalamu"
      className="pt-4 border-t border-stone-200 space-y-3"
    >
      {/* Section Heading & Authoritative Status Summary */}
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
        <div>
          <h4 className="text-xs font-bold text-stone-900 flex items-center gap-1.5">
            <Link2 className="w-3.5 h-3.5 text-emerald-700" />
            <span>Kuunganisha Akaunti ya Mtumiaji (Account Linking)</span>
          </h4>
          <p className="text-[11px] text-stone-500 mt-0.5">
            {isLinked ? (
              <>
                Hali: <strong className="text-emerald-800">Imeunganishwa</strong>
                <span aria-hidden="true"> · </span>
                <span>Akaunti: {linkingMeta.linkedUserId || 'Imethibitishwa'}</span>
                {linkingMeta.accountLinkedAt && (
                  <>
                    <span aria-hidden="true"> · </span>
                    <span>Tarehe: {formatSwahiliDateTime(linkingMeta.accountLinkedAt)}</span>
                  </>
                )}
              </>
            ) : (
              <>
                Hali: <strong className="text-stone-700">Haijaunganishwa</strong>
                <span aria-hidden="true"> · </span>
                <span>
                  {hasRevocableToken
                    ? 'Kuna linking code hai inayosubiri kutumiwa'
                    : 'Hakuna linking code hai kwa sasa'}
                </span>
              </>
            )}
          </p>
        </div>
      </div>

      {/* Feedback Alerts */}
      {feedbackSuccess && (
        <div
          role="status"
          className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-900 text-xs flex items-start gap-2"
        >
          <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0 mt-0.5" />
          <span>{feedbackSuccess}</span>
        </div>
      )}

      {feedbackError && (
        <div
          role="alert"
          className="p-3 rounded-xl bg-red-50 border border-red-200 text-red-900 text-xs flex items-start gap-2"
        >
          <AlertCircle className="w-4 h-4 text-red-700 shrink-0 mt-0.5" />
          <div className="space-y-0.5">
            <p className="font-semibold">{feedbackError.message}</p>
            {feedbackError.kind === 'RATE_LIMITED' && feedbackError.retryAfterSeconds && (
              <p className="text-[11px] text-red-700 tabular-nums">
                Muda wa kusubiri: sekunde {feedbackError.retryAfterSeconds}.
              </p>
            )}
          </div>
        </div>
      )}

      {/* A. UNLINKED STATE — Issue & Optional Revoke Controls */}
      {!isLinked && (
        <div className="space-y-3">
          {!eligibility.eligible ? (
            <div className="p-3 rounded-xl bg-stone-50 border border-stone-200 text-xs text-stone-700 flex items-start gap-2">
              <ShieldAlert className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
              <div className="space-y-0.5">
                <p className="font-semibold text-stone-900">
                  Hauwezi kutoa linking code kwa rekodi hii kwa sasa
                </p>
                <p className="text-[11px] text-stone-600">{eligibility.reasonSw}</p>
              </div>
            </div>
          ) : (
            <div className="p-3.5 rounded-xl bg-stone-50 border border-stone-200 space-y-3">
              <p className="text-[11px] text-stone-600 leading-relaxed">
                Toa kodi ya siri ya mara moja (<strong>One-Time Linking Code</strong>) ili mtaalamu
                aweze kuunganisha akaunti yake ya mtumiaji bila kubadili cheo chake (
                <span className="font-medium">User.role</span>) au hali ya uhakiki.
              </p>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                <div>
                  <label
                    htmlFor={`admin-link-ttl-${professionalId}`}
                    className="block text-[11px] font-semibold text-stone-700 mb-1"
                  >
                    Muda wa Uhalali (TTL):
                  </label>
                  <select
                    id={`admin-link-ttl-${professionalId}`}
                    value={String(selectedTtlHours)}
                    onChange={(e) => {
                      const val = e.target.value;
                      setSelectedTtlHours(val === 'default' ? 'default' : Number(val));
                    }}
                    disabled={isSubmitting}
                    className="w-full px-3 py-2 bg-white border border-stone-300 rounded-xl text-xs text-stone-800 min-h-[40px]"
                  >
                    <option value="default">Saa 48 (Chaguo-msingi la mfumo)</option>
                    <option value="24">Saa 24</option>
                    <option value="12">Saa 12</option>
                    <option value="6">Saa 6</option>
                    <option value="1">Saa 1</option>
                    <option value="72">Saa 72 (Kiwango cha juu)</option>
                  </select>
                </div>

                <div>
                  <label
                    htmlFor={`admin-link-issue-reason-${professionalId}`}
                    className="block text-[11px] font-semibold text-stone-700 mb-1"
                  >
                    Maelezo ya Ukaguzi (Hiari):
                  </label>
                  <input
                    id={`admin-link-issue-reason-${professionalId}`}
                    type="text"
                    maxLength={300}
                    value={issueReason}
                    onChange={(e) => setIssueReason(e.target.value)}
                    disabled={isSubmitting}
                    placeholder="Mfano: Mtaalamu amehakikiwa kwa simu"
                    className="w-full px-3 py-2 bg-white border border-stone-300 rounded-xl text-xs text-stone-800 min-h-[40px]"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2 pt-1">
                <button
                  type="button"
                  onClick={handleIssueLinkCode}
                  disabled={isSubmitting}
                  className="px-4 py-2.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 disabled:opacity-60 text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer min-h-[44px] whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-emerald-700 focus-visible:ring-offset-2"
                >
                  {isSubmitting ? (
                    <Loader2 className="w-4 h-4 animate-spin" />
                  ) : (
                    <KeyRound className="w-4 h-4" />
                  )}
                  <span>Toa Linking Code</span>
                </button>

                {hasRevocableToken && (
                  <button
                    type="button"
                    onClick={() => {
                      setFeedbackError(null);
                      setRevokeReason('');
                      setRevokeConfirmed(false);
                      setShowRevokeDialog(true);
                    }}
                    disabled={isSubmitting}
                    className="px-4 py-2.5 rounded-xl bg-white hover:bg-amber-50 border border-amber-300 text-amber-900 text-xs font-bold inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer min-h-[44px] whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-amber-700 focus-visible:ring-offset-2"
                  >
                    <XCircle className="w-4 h-4 text-amber-700" />
                    <span>Batili Linking Code</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>
      )}

      {/* B. LINKED STATE — Admin Unlink Control (Zero Direct Link / Zero UID Replacement) */}
      {isLinked && (
        <div className="p-3.5 rounded-xl bg-stone-50 border border-stone-200 space-y-2.5">
          <p className="text-[11px] text-stone-600 leading-relaxed">
            Wasifu huu umeunganishwa na akaunti ya mtumiaji. Kutenganisha akaunti hakufuti rekodi
            ya mtaalamu, vyeti, historia ya uhakiki, wala historia ya usajili/malipo. Ili
            kuunganisha tena baadaye, itahitajika kodi mpya ya mara moja.
          </p>
          <button
            type="button"
            onClick={() => {
              setFeedbackError(null);
              setUnlinkReasonCode('');
              setUnlinkExplanation('');
              setUnlinkConfirmed(false);
              setShowUnlinkDialog(true);
            }}
            disabled={isSubmitting}
            className="px-4 py-2.5 rounded-xl bg-white hover:bg-red-50 border border-red-300 text-red-800 text-xs font-bold inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer min-h-[44px] whitespace-nowrap focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-red-700 focus-visible:ring-offset-2"
          >
            <Unlink className="w-4 h-4 text-red-700" />
            <span>Tenganisha Akaunti</span>
          </button>
        </div>
      )}

      {/* ==================================================================== */}
      {/* SECURE ONE-TIME DISPLAY DIALOG (PLAINTEXT CODE — NEVER PERSISTED)    */}
      {/* ==================================================================== */}
      {issuedCodeDialog && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="issued-link-code-dialog-title"
          className="fixed inset-0 z-[60] bg-stone-950/70 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <div className="bg-white rounded-2xl max-w-md w-full p-5 shadow-2xl border border-stone-200 space-y-4">
            <div className="flex items-start justify-between gap-3 border-b border-stone-200 pb-3">
              <div>
                <h3
                  id="issued-link-code-dialog-title"
                  className="text-sm font-bold text-stone-900 flex items-center gap-2"
                >
                  <KeyRound className="w-4 h-4 text-emerald-700" />
                  <span>Linking Code ya Siri (Onyesho la Mara Moja)</span>
                </h3>
                <p className="text-[11px] text-stone-500 mt-0.5">
                  {professionalTitle ? `${professionalTitle} ` : ''}
                  {professionalName}
                </p>
              </div>
              <button
                type="button"
                onClick={handleCloseIssuedCodeDialog}
                aria-label="Funga dirisha la kodi"
                className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl text-stone-500 hover:bg-stone-100 hover:text-stone-900 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <div className="p-3 rounded-xl bg-amber-50 border border-amber-200 text-amber-950 text-xs space-y-1">
              <p className="font-bold">Tahadhari ya Usalama:</p>
              <p className="text-[11px] leading-relaxed">
                Kodi hii ni ya siri na inaonyeshwa <strong>mara moja pekee</strong>. Mkabidhi
                mtaalamu husika pekee kupitia njia salama. Ukifunga dirisha hili, kodi itafutwa na
                haitaweza kuonyeshwa tena.
              </p>
            </div>

            <div className="p-3.5 rounded-xl bg-stone-900 text-emerald-300 border border-stone-800 space-y-2">
              <p className="text-[11px] text-stone-400">Linking Code:</p>
              <p
                data-testid="issued-linking-code-value"
                className="font-mono text-sm font-bold tracking-wider break-all select-all text-white"
              >
                {issuedCodeDialog.code}
              </p>
            </div>

            <div className="text-[11px] text-stone-600 space-y-1 tabular-nums">
              <p>
                <strong>Muda wa Kuisha:</strong> {formatSwahiliDateTime(issuedCodeDialog.expiresAt)} (Saa{' '}
                {issuedCodeDialog.ttlHours})
              </p>
              <p>
                <strong>Kikomo cha Majaribio:</strong> Majaribio {issuedCodeDialog.maxAttempts} pekee kabla ya
                kufungwa kiusalama.
              </p>
              {issuedCodeDialog.replacedPreviousTokenId && (
                <p className="text-amber-800">
                  Kodi ya awali iliyokuwa hai imebatilishwa kiotomatiki.
                </p>
              )}
            </div>

            <div className="flex flex-col sm:flex-row gap-2 pt-2 border-t border-stone-200">
              <button
                type="button"
                onClick={handleCopyIssuedCode}
                className="flex-1 px-4 py-2.5 rounded-xl bg-emerald-700 hover:bg-emerald-800 text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer min-h-[44px]"
              >
                {copiedCode ? <Check className="w-4 h-4" /> : <Copy className="w-4 h-4" />}
                <span>{copiedCode ? 'Imenakiliwa' : 'Nakili Kodi'}</span>
              </button>

              <button
                type="button"
                onClick={handleCloseIssuedCodeDialog}
                className="flex-1 px-4 py-2.5 rounded-xl bg-stone-100 hover:bg-stone-200 text-stone-900 text-xs font-bold inline-flex items-center justify-center gap-1.5 transition-colors cursor-pointer min-h-[44px]"
              >
                <span>Funga na Futa Kodi</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* ==================================================================== */}
      {/* REVOKE LINKING CODE CONFIRMATION DIALOG                              */}
      {/* ==================================================================== */}
      {showRevokeDialog && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="revoke-link-code-dialog-title"
          className="fixed inset-0 z-[60] bg-stone-950/70 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleConfirmRevoke}
            className="bg-white rounded-2xl max-w-md w-full p-5 shadow-2xl border border-stone-200 space-y-4"
          >
            <div className="flex items-start justify-between gap-3 border-b border-stone-200 pb-3">
              <div>
                <h3
                  id="revoke-link-code-dialog-title"
                  className="text-sm font-bold text-stone-900"
                >
                  Batili Linking Code Hai
                </h3>
                <p className="text-[11px] text-stone-500 mt-0.5">
                  {professionalTitle ? `${professionalTitle} ` : ''}
                  {professionalName}
                </p>
              </div>
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => setShowRevokeDialog(false)}
                aria-label="Funga"
                className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl text-stone-500 hover:bg-stone-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            <p className="text-xs text-stone-600 leading-relaxed">
              Ukibatilisha kodi hii, mtaalamu hataweza kuitumia tena kuunganisha akaunti yake.
              Utahitaji kutoa kodi mpya baadaye ikihitajika.
            </p>

            <div>
              <label
                htmlFor="admin-revoke-reason-input"
                className="block text-xs font-semibold text-stone-800 mb-1"
              >
                Sababu Rasmi ya Kubatilisha <span className="text-red-600">*</span>
              </label>
              <textarea
                id="admin-revoke-reason-input"
                rows={3}
                required
                minLength={3}
                maxLength={300}
                value={revokeReason}
                onChange={(e) => setRevokeReason(e.target.value)}
                disabled={isSubmitting}
                placeholder="Mfano: Kodi ilitumwa kwenye namba isiyo sahihi au mtaalamu ameomba mpya."
                className="w-full p-2.5 text-xs bg-stone-50 border border-stone-300 rounded-xl text-stone-900 focus:bg-white focus:ring-2 focus:ring-amber-600"
              />
            </div>

            <label className="flex items-start gap-2.5 text-xs text-stone-700 cursor-pointer">
              <input
                type="checkbox"
                checked={revokeConfirmed}
                onChange={(e) => setRevokeConfirmed(e.target.checked)}
                disabled={isSubmitting}
                className="mt-0.5 w-4 h-4 rounded text-amber-700 focus:ring-amber-600"
              />
              <span>Ninathibitisha kubatilisha kodi hai ya kuunganisha akaunti hii.</span>
            </label>

            <div className="flex gap-2 pt-2 border-t border-stone-200">
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => setShowRevokeDialog(false)}
                className="flex-1 px-4 py-2.5 rounded-xl bg-stone-100 hover:bg-stone-200 text-stone-800 text-xs font-semibold cursor-pointer min-h-[44px]"
              >
                Ghairi
              </button>
              <button
                type="submit"
                disabled={isSubmitting || revokeReason.trim().length < 3 || !revokeConfirmed}
                className="flex-1 px-4 py-2.5 rounded-xl bg-amber-700 hover:bg-amber-800 disabled:opacity-50 text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer min-h-[44px]"
              >
                {isSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                <span>Thibitisha Kubatilisha</span>
              </button>
            </div>
          </form>
        </div>
      )}

      {/* ==================================================================== */}
      {/* ADMIN UNLINK ACCOUNT CONFIRMATION DIALOG                             */}
      {/* ==================================================================== */}
      {showUnlinkDialog && (
        <div
          role="dialog"
          aria-modal="true"
          aria-labelledby="admin-unlink-dialog-title"
          className="fixed inset-0 z-[60] bg-stone-950/70 backdrop-blur-xs flex items-center justify-center p-4"
        >
          <form
            onSubmit={handleConfirmAdminUnlink}
            className="bg-white rounded-2xl max-w-md w-full max-h-[90vh] overflow-y-auto p-5 shadow-2xl border border-stone-200 space-y-4"
          >
            <div className="flex items-start justify-between gap-3 border-b border-stone-200 pb-3">
              <div>
                <h3 id="admin-unlink-dialog-title" className="text-sm font-bold text-stone-900">
                  Tenganisha Akaunti ya Mtaalamu
                </h3>
                <p className="text-[11px] text-stone-500 mt-0.5">
                  Hatua rasmi ya kiusalama (hakuna uhamisho wa moja kwa moja wa akaunti).
                </p>
              </div>
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => setShowUnlinkDialog(false)}
                aria-label="Funga"
                className="min-w-[40px] min-h-[40px] flex items-center justify-center rounded-xl text-stone-500 hover:bg-stone-100 cursor-pointer"
              >
                <X className="w-4 h-4" />
              </button>
            </div>

            {/* Professional Identity & Linked Account Context */}
            <div className="p-3 rounded-xl bg-stone-50 border border-stone-200 text-xs space-y-1">
              <p>
                <strong>Mtaalamu:</strong> {professionalTitle ? `${professionalTitle} ` : ''}
                {professionalName}
              </p>
              <p>
                <strong>Kitambulisho cha Daftari:</strong> {professionalId}
              </p>
              <p>
                <strong>Akaunti Iliyounganishwa (UID):</strong>{' '}
                <span className="font-mono">{linkingMeta.linkedUserId || 'Haijulikani'}</span>
              </p>
              {linkingMeta.accountLinkedAt && (
                <p>
                  <strong>Iliunganishwa Tarehe:</strong>{' '}
                  {formatSwahiliDateTime(linkingMeta.accountLinkedAt)}
                </p>
              )}
            </div>

            <div className="p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-emerald-950 text-[11px] leading-relaxed">
              Kutenganisha akaunti <strong>hakufuti</strong> rekodi ya mtaalamu, vyeti vya
              kitaalamu, historia ya uhakiki, wala historia ya usajili/malipo. Baada ya kutenganisha,
              mtaalamu atahitaji kodi mpya ya mara moja ili kuunganisha akaunti nyingine.
            </div>

            <div>
              <label
                htmlFor="admin-unlink-reason-code"
                className="block text-xs font-semibold text-stone-800 mb-1"
              >
                Sababu Rasmi (Reason Code) <span className="text-red-600">*</span>
              </label>
              <select
                id="admin-unlink-reason-code"
                required
                value={unlinkReasonCode}
                onChange={(e) => setUnlinkReasonCode(e.target.value as AdminUnlinkReasonCode | '')}
                disabled={isSubmitting}
                className="w-full px-3 py-2.5 bg-stone-50 border border-stone-300 rounded-xl text-xs text-stone-900 min-h-[44px]"
              >
                <option value="">-- Chagua sababu rasmi --</option>
                {ADMIN_UNLINK_REASON_OPTIONS.map((opt) => (
                  <option key={opt.code} value={opt.code}>
                    {opt.label}
                  </option>
                ))}
              </select>
              {unlinkReasonCode && (
                <p className="text-[11px] text-stone-500 mt-1">
                  {ADMIN_UNLINK_REASON_OPTIONS.find((o) => o.code === unlinkReasonCode)?.description}
                </p>
              )}
            </div>

            <div>
              <label
                htmlFor="admin-unlink-explanation"
                className="block text-xs font-semibold text-stone-800 mb-1"
              >
                Maelezo ya Ziada{' '}
                {unlinkReasonCode === 'OTHER_APPROVED_REASON' ? (
                  <span className="text-red-600">* (Angalau herufi 10)</span>
                ) : (
                  <span className="text-stone-400 font-normal">(Hiari)</span>
                )}
              </label>
              <textarea
                id="admin-unlink-explanation"
                rows={3}
                required={unlinkReasonCode === 'OTHER_APPROVED_REASON'}
                minLength={unlinkReasonCode === 'OTHER_APPROVED_REASON' ? 10 : undefined}
                maxLength={500}
                value={unlinkExplanation}
                onChange={(e) => setUnlinkExplanation(e.target.value)}
                disabled={isSubmitting}
                placeholder="Andika maelezo mafupi ya kumbukumbu ya ukaguzi..."
                className="w-full p-2.5 text-xs bg-stone-50 border border-stone-300 rounded-xl text-stone-900 focus:bg-white focus:ring-2 focus:ring-red-600"
              />
            </div>

            <label className="flex items-start gap-2.5 text-xs text-stone-700 cursor-pointer">
              <input
                type="checkbox"
                checked={unlinkConfirmed}
                onChange={(e) => setUnlinkConfirmed(e.target.checked)}
                disabled={isSubmitting}
                className="mt-0.5 w-4 h-4 rounded text-red-700 focus:ring-red-600"
              />
              <span>
                Ninathibitisha kutenganisha akaunti hii na wasifu wa mtaalamu bila kufuta rekodi za
                daftari.
              </span>
            </label>

            <div className="flex gap-2 pt-2 border-t border-stone-200">
              <button
                type="button"
                disabled={isSubmitting}
                onClick={() => setShowUnlinkDialog(false)}
                className="flex-1 px-4 py-2.5 rounded-xl bg-stone-100 hover:bg-stone-200 text-stone-800 text-xs font-semibold cursor-pointer min-h-[44px]"
              >
                Ghairi
              </button>
              <button
                type="submit"
                disabled={
                  isSubmitting ||
                  !unlinkReasonCode ||
                  !unlinkConfirmed ||
                  (unlinkReasonCode === 'OTHER_APPROVED_REASON' &&
                    unlinkExplanation.trim().length < 10)
                }
                className="flex-1 px-4 py-2.5 rounded-xl bg-red-700 hover:bg-red-800 disabled:opacity-50 text-white text-xs font-bold inline-flex items-center justify-center gap-1.5 cursor-pointer min-h-[44px]"
              >
                {isSubmitting ? <Loader2 className="w-4 h-4 animate-spin" /> : null}
                <span>Tenganisha Akaunti</span>
              </button>
            </div>
          </form>
        </div>
      )}
    </section>
  );
};

export const AdminAccountLinkingControls: React.FC<AdminAccountLinkingControlsProps> = ({
  isAdminOverride,
  ...rest
}) => {
  const authContext = useAuth();
  const isAdmin = isAdminOverride !== undefined ? isAdminOverride : authContext.isAdmin;
  if (!isAdmin) {
    return null;
  }
  return <AdminAccountLinkingControlsView {...rest} isAdmin={isAdmin} />;
};

