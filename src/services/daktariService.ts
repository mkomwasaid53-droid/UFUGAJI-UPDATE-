import { onAuthStateChanged } from 'firebase/auth';
import { doc, getDoc, setDoc } from 'firebase/firestore';
import { auth, db } from '../lib/firebase';
import { apiFetch } from '../utils/apiClient';
import {
  ProfessionalProfile,
  ProfessionalCredentials,
  DoctorFilterOptions,
  VerificationStatus,
  RegistrationStatus,
  SafePublicDirectoryProfessional,
  ProfessionalRegistryRecord,
  AdminUnlinkReasonCode,
  SafeSelfLinkedProfessionalView,
  ProfessionalAccountLinkMethod,
  ProfessionalRegistryAccountLinkState,
  RegistryVerificationStatus,
  RegistryRegistrationStatus,
  LegacyRecordClassification
} from '../types/daktari';

// ============================================================================
// PHASE 1D STEP 4 — ACCOUNT LINKING FRONTEND CONTRACTS & HELPERS
// ============================================================================

export interface AdminProfessionalLinkingMeta {
  professionalId: string;
  accountLinkStatus: ProfessionalRegistryAccountLinkState;
  linkedUserId: string | null;
  accountLinkedAt: string | null;
  accountLinkMethod: ProfessionalAccountLinkMethod | null;
  activeLinkTokenId: string | null;
  verificationStatus: RegistryVerificationStatus;
  registrationStatus: RegistryRegistrationStatus;
  recordClassification: LegacyRecordClassification;
  isDemoRecord: boolean;
  isRestricted: boolean;
  isSuspended: boolean;
  isRejected: boolean;
  isArchived: boolean;
}

export interface AdminDoctorReviewItem {
  profile: ProfessionalProfile;
  credentials?: ProfessionalCredentials;
  linkingMeta: AdminProfessionalLinkingMeta;
}

export interface AdminIssueLinkCodeResponse {
  ok: true;
  professionalId: string;
  tokenId: string;
  code: string;
  expiresAt: string;
  expiresAtMs: number;
  ttlHours: number;
  maxAttempts: number;
  replacedPreviousTokenId: string | null;
  auditEventId: string;
  displayOnceNotice: string;
}

export interface AdminRevokeLinkCodeResponse {
  ok: true;
  professionalId: string;
  tokenId: string;
  status: 'REVOKED';
  revokedAt: string;
  auditEventId: string;
}

export interface AdminUnlinkAccountResponse {
  ok: true;
  professionalId: string;
  accountLinkStatus: 'UNLINKED';
  unlinkedAt: string;
  reasonCode: AdminUnlinkReasonCode;
  revokedTokenId: string | null;
  auditEventId: string;
}

export interface UserRedeemLinkCodeResponse {
  ok: true;
  linked: true;
  professionalId: string;
  accountLinkStatus: 'LINKED';
  linkMethod: ProfessionalAccountLinkMethod;
  linkedAt: string;
  auditEventId: string;
}

export interface UserLinkedProfessionalResponse {
  ok: true;
  linked: boolean;
  professional: SafeSelfLinkedProfessionalView | null;
}

export interface UserSelfUnlinkResponse {
  ok: true;
  linked: false;
  professionalId: string;
  accountLinkStatus: 'UNLINKED';
  unlinkedAt: string;
  auditEventId: string;
}

export type AccountLinkUiErrorKind =
  | 'INVALID_CODE'
  | 'VALIDATION'
  | 'AUTH_SESSION_MISSING'
  | 'TOKEN_ACQUISITION_FAILED'
  | 'AUTH_EXPIRED'
  | 'PERMISSION_DENIED'
  | 'RECENT_AUTH_REQUIRED'
  | 'ALREADY_LINKED'
  | 'NOT_LINKED'
  | 'NOT_ELIGIBLE'
  | 'TOKEN_NOT_ACTIVE'
  | 'RATE_LIMITED'
  | 'BACKEND_UNAVAILABLE'
  | 'UNKNOWN';

export interface DaktariAccountLinkErrorInfo {
  kind: AccountLinkUiErrorKind;
  httpStatus: number;
  errorCode: string;
  message: string;
  retryAfterSeconds: number | null;
}

export const ADMIN_UNLINK_REASON_OPTIONS: ReadonlyArray<{
  code: AdminUnlinkReasonCode;
  label: string;
  description: string;
}> = Object.freeze([
  {
    code: 'COMPROMISED_ACCOUNT',
    label: 'Akaunti Imeingiliwa (Compromised Account)',
    description: 'Akaunti ya mtumiaji imedukuliwa au usalama wake uko hatarini.'
  },
  {
    code: 'LOST_ACCOUNT_ACCESS',
    label: 'Amepoteza Ufikiaji wa Akaunti',
    description: 'Mtaalamu hawezi tena kufikia barua pepe au namba yake ya kuingia.'
  },
  {
    code: 'WRONG_ACCOUNT_LINKED',
    label: 'Akaunti Isiyo Sahihi Iliunganishwa',
    description: 'Wasifu wa mtaalamu uliunganishwa kimakosa na akaunti nyingine.'
  },
  {
    code: 'USER_ACCOUNT_DELETED',
    label: 'Akaunti ya Mtumiaji Imefutwa',
    description: 'Akaunti ya mtumiaji imefutwa na haiwezi kutumika tena.'
  },
  {
    code: 'USER_ACCOUNT_DISABLED',
    label: 'Akaunti ya Mtumiaji Imezimwa',
    description: 'Akaunti ya mtumiaji imezimwa au kusitishwa kwenye mfumo.'
  },
  {
    code: 'OTHER_APPROVED_REASON',
    label: 'Sababu Nyingine Iliyoidhinishwa',
    description: 'Inahitaji maelezo rasmi ya kina (angalau herufi 10).'
  }
]);

const ELIGIBLE_LINK_VERIFICATION_STATUSES = new Set<string>([
  'VERIFIED',
  'PENDING',
  'NEEDS_CORRECTION',
  'EXPIRED'
]);

/**
 * Pure UI helper reflecting the backend linking eligibility policy.
 * The backend remains the sole authoritative enforcer.
 */
export function evaluateAdminUiLinkEligibility(meta: AdminProfessionalLinkingMeta): {
  eligible: boolean;
  reasonSw: string | null;
} {
  if (meta.accountLinkStatus === 'LINKED' || Boolean(meta.linkedUserId)) {
    return {
      eligible: false,
      reasonSw: 'Wasifu huu tayari umeunganishwa na akaunti ya mtumiaji.'
    };
  }
  if (meta.isDemoRecord || meta.recordClassification === 'DEMO_ARCHIVE') {
    return {
      eligible: false,
      reasonSw: 'Rekodi za majaribio (Demo) haziruhusiwi kuunganishwa na akaunti.'
    };
  }
  if (meta.isRestricted) {
    return {
      eligible: false,
      reasonSw: 'Wasifu huu umewekewa vikwazo vya kiusalama na hauwezi kuunganishwa.'
    };
  }
  if (meta.isSuspended || meta.verificationStatus === 'SUSPENDED') {
    return {
      eligible: false,
      reasonSw: 'Wasifu uliositishwa hauwezi kupewa linking code.'
    };
  }
  if (meta.isRejected || meta.verificationStatus === 'REJECTED') {
    return {
      eligible: false,
      reasonSw: 'Wasifu uliokataliwa hauwezi kupewa linking code.'
    };
  }
  if (meta.isArchived || meta.registrationStatus === 'ARCHIVED') {
    return {
      eligible: false,
      reasonSw: 'Wasifu uliohifadhiwa kwenye kumbukumbu (Archived) hauwezi kuunganishwa.'
    };
  }
  if (!ELIGIBLE_LINK_VERIFICATION_STATUSES.has(meta.verificationStatus)) {
    return {
      eligible: false,
      reasonSw: `Hali ya uhakiki (${meta.verificationStatus}) hairuhusu kutoa linking code bado.`
    };
  }
  return { eligible: true, reasonSw: null };
}

/**
 * Normalizes a user-entered linking code ONLY by trimming outer whitespace and
 * collapsing internal whitespace runs. Never mutates characters in the secret portion.
 */
export function normalizeLinkingCodeForSubmission(raw: string): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/\s+/g, ' ');
}

/**
 * Defensive frontend allowlist mirror of `SafeSelfLinkedProfessionalView` (28 fields).
 * Guarantees private fields (`authorityRegistrationNumber`, `credentials`, `evidenceEntries`,
 * `internalAdminNotes`, `verifiedByAdminUid`, `activeLinkTokenId`, `activeLinkTokenHash`,
 * `codeHash`, `userId`, etc.) can NEVER enter component state or render in the DOM.
 */
export function pickSafeSelfLinkedProfessionalView(
  raw: unknown
): SafeSelfLinkedProfessionalView | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return null;
  }
  const src = raw as Record<string, any>;
  if (typeof src.professionalId !== 'string' || !src.professionalId.trim()) {
    return null;
  }

  return {
    professionalId: src.professionalId,
    fullName: typeof src.fullName === 'string' ? src.fullName : '',
    professionalTitle: typeof src.professionalTitle === 'string' ? src.professionalTitle : '',
    professionalCategory: src.professionalCategory,
    region: typeof src.region === 'string' ? src.region : '',
    district: typeof src.district === 'string' ? src.district : '',
    wardOrArea: typeof src.wardOrArea === 'string' ? src.wardOrArea : '',
    locationDescription: typeof src.locationDescription === 'string' ? src.locationDescription : '',
    animalTypesServed: Array.isArray(src.animalTypesServed)
      ? src.animalTypesServed.filter((x: unknown): x is string => typeof x === 'string')
      : [],
    specialization: Array.isArray(src.specialization)
      ? src.specialization.filter((x: unknown): x is string => typeof x === 'string')
      : [],
    emergencyAvailable: Boolean(src.emergencyAvailable),
    availability: typeof src.availability === 'string' ? src.availability : 'available_today',
    phone: typeof src.phone === 'string' ? src.phone : '',
    whatsapp: typeof src.whatsapp === 'string' ? src.whatsapp : '',
    publicContactSharingApproved: src.publicContactSharingApproved !== false,
    bio: typeof src.bio === 'string' ? src.bio : '',
    profileImage: typeof src.profileImage === 'string' ? src.profileImage : '',
    verificationStatus: src.verificationStatus,
    registrationStatus: src.registrationStatus,
    verificationAuthority:
      typeof src.verificationAuthority === 'string' ? src.verificationAuthority : null,
    verificationExpiryDate: src.verificationExpiryDate ?? null,
    verificationEvidenceStatus: src.verificationEvidenceStatus,
    platformSubscriptionStatus: src.platformSubscriptionStatus ?? 'NONE',
    platformSubscriptionExpiresAt: src.platformSubscriptionExpiresAt ?? null,
    accountLinkStatus: 'LINKED',
    accountLinkedAt: src.accountLinkedAt ?? null,
    accountLinkMethod: src.accountLinkMethod ?? 'ONE_TIME_CODE',
    updatedAt: src.updatedAt ?? ''
  };
}

/**
 * Classifies backend account-linking errors into safe, user-friendly Swahili states.
 * Strictly preserves uniform non-enumerating copy for invalid/expired/revoked/locked codes.
 */
export function classifyAccountLinkApiError(err: unknown): DaktariAccountLinkErrorInfo {
  const e = err as Record<string, any> | null | undefined;
  const httpStatus =
    typeof e?.status === 'number'
      ? e.status
      : typeof e?.statusCode === 'number'
      ? e.statusCode
      : 0;
  const errorCode =
    typeof e?.errorCode === 'string' && e.errorCode
      ? e.errorCode
      : typeof e?.code === 'string' && e.code
      ? e.code
      : typeof e?.data?.errorCode === 'string' && e.data.errorCode
      ? e.data.errorCode
      : typeof e?.data?.code === 'string' && e.data.code
      ? e.data.code
      : '';
  const retryAfterSeconds =
    typeof e?.retryAfterSeconds === 'number'
      ? e.retryAfterSeconds
      : typeof e?.data?.retryAfterSeconds === 'number'
      ? e.data.retryAfterSeconds
      : null;
  const rawMessage =
    typeof e?.message === 'string' && e.message.trim() ? e.message.trim() : '';

  if (httpStatus === 429 || errorCode === 'RATE_LIMIT_EXCEEDED') {
    const waitNote =
      retryAfterSeconds && retryAfterSeconds > 0
        ? ` Tafadhali subiri sekunde ${retryAfterSeconds} (takribani dakika ${Math.max(
            1,
            Math.ceil(retryAfterSeconds / 60)
          )}) kabla ya kujaribu tena.`
        : ' Tafadhali subiri kidogo kabla ya kujaribu tena.';
    return {
      kind: 'RATE_LIMITED',
      httpStatus: 429,
      errorCode: 'RATE_LIMIT_EXCEEDED',
      message: `Umezidi kikomo cha maombi kwa muda huu.${waitNote}`,
      retryAfterSeconds
    };
  }

  if (
    httpStatus === 503 ||
    errorCode === 'PERSISTENCE_UNAVAILABLE' ||
    errorCode === 'RATE_LIMIT_UNAVAILABLE' ||
    errorCode === 'AUTH_SERVICE_UNAVAILABLE' ||
    errorCode === 'NETWORK_ERROR'
  ) {
    return {
      kind: 'BACKEND_UNAVAILABLE',
      httpStatus: 503,
      errorCode: errorCode || 'PERSISTENCE_UNAVAILABLE',
      message:
        'Huduma ya seva ya usalama haipatikani kwa sasa. Tafadhali jaribu tena baada ya muda mfupi.',
      retryAfterSeconds: null
    };
  }

  if (errorCode === 'AUTH_SESSION_MISSING') {
    return {
      kind: 'AUTH_SESSION_MISSING',
      httpStatus: 401,
      errorCode: 'AUTH_SESSION_MISSING',
      message:
        rawMessage ||
        'Kipindi halisi cha kuingia (Firebase Auth) hakipatikani. Tafadhali ingia kwa barua pepe na nenosiri lako.',
      retryAfterSeconds: null
    };
  }

  if (errorCode === 'TOKEN_ACQUISITION_FAILED') {
    return {
      kind: 'TOKEN_ACQUISITION_FAILED',
      httpStatus: 401,
      errorCode: 'TOKEN_ACQUISITION_FAILED',
      message:
        rawMessage ||
        'Imeshindikana kupata au kusasisha tokeni ya uthibitisho kutoka Firebase Auth. Tafadhali jaribu tena au ingia upya.',
      retryAfterSeconds: null
    };
  }

  if (errorCode === 'EMAIL_VERIFICATION_REQUIRED') {
    return {
      kind: 'PERMISSION_DENIED',
      httpStatus: 403,
      errorCode: 'EMAIL_VERIFICATION_REQUIRED',
      message:
        rawMessage ||
        'Barua pepe yako haijathibitishwa bado. Tafadhali thibitisha barua pepe yako kwanza kabla ya kuendelea.',
      retryAfterSeconds: null
    };
  }

  if (errorCode === 'RECENT_AUTHENTICATION_REQUIRED') {
    return {
      kind: 'RECENT_AUTH_REQUIRED',
      httpStatus: 403,
      errorCode: 'RECENT_AUTHENTICATION_REQUIRED',
      message:
        'Kwa usalama wa akaunti yako, tafadhali thibitisha utambulisho wako upya (ndani ya dakika 5) kabla ya kutenganisha akaunti.',
      retryAfterSeconds: null
    };
  }

  if (errorCode === 'INVALID_OR_EXPIRED_LINK_CODE') {
    return {
      kind: 'INVALID_CODE',
      httpStatus: 400,
      errorCode: 'INVALID_OR_EXPIRED_LINK_CODE',
      message:
        'Kodi ya kuunganisha si sahihi, imetumika tayari, imebatilishwa, imefungwa, au muda wake umeisha.',
      retryAfterSeconds: null
    };
  }

  if (httpStatus === 401 || errorCode === 'TOKEN_EXPIRED' || errorCode === 'TOKEN_REVOKED') {
    return {
      kind: 'AUTH_EXPIRED',
      httpStatus: 401,
      errorCode: errorCode || 'UNAUTHORIZED',
      message: 'Muda wa kuingia umeisha au uthibitisho wako haujatambulika. Tafadhali ingia tena.',
      retryAfterSeconds: null
    };
  }

  if (httpStatus === 403) {
    return {
      kind: 'PERMISSION_DENIED',
      httpStatus: 403,
      errorCode: errorCode || 'FORBIDDEN',
      message: rawMessage || 'Huna ruhusa ya kufanya hatua hii.',
      retryAfterSeconds: null
    };
  }

  if (errorCode === 'USER_ALREADY_LINKED' || errorCode === 'PROFESSIONAL_ALREADY_LINKED') {
    return {
      kind: 'ALREADY_LINKED',
      httpStatus: 409,
      errorCode,
      message:
        errorCode === 'USER_ALREADY_LINKED'
          ? 'Akaunti yako tayari imeunganishwa na wasifu mwingine wa kitaalamu.'
          : 'Wasifu huu wa mtaalamu tayari umeunganishwa na akaunti ya mtumiaji.',
      retryAfterSeconds: null
    };
  }

  if (errorCode === 'PROFESSIONAL_NOT_LINKED') {
    return {
      kind: 'NOT_LINKED',
      httpStatus: 409,
      errorCode,
      message: rawMessage || 'Hakuna akaunti iliyounganishwa kwa sasa.',
      retryAfterSeconds: null
    };
  }

  if (errorCode === 'TOKEN_NOT_ACTIVE') {
    return {
      kind: 'TOKEN_NOT_ACTIVE',
      httpStatus: 409,
      errorCode,
      message: 'Kodi hii ya kuunganisha haiko hai tena (imeisha muda, imetumika, imebatilishwa, au imefungwa).',
      retryAfterSeconds: null
    };
  }

  if (errorCode === 'PROFESSIONAL_NOT_ELIGIBLE_FOR_LINKING') {
    return {
      kind: 'NOT_ELIGIBLE',
      httpStatus: httpStatus || 400,
      errorCode,
      message:
        rawMessage ||
        'Wasifu huu wa mtaalamu haukidhi vigezo vya kupewa kodi ya kuunganisha kwa sasa.',
      retryAfterSeconds: null
    };
  }

  if (httpStatus === 400) {
    return {
      kind: 'VALIDATION',
      httpStatus: 400,
      errorCode: errorCode || 'INVALID_PAYLOAD',
      message: rawMessage || 'Taarifa ulizowasilisha si sahihi. Tafadhali kagua na ujaribu tena.',
      retryAfterSeconds: null
    };
  }

  if (httpStatus === 0 && rawMessage.toLowerCase().includes('mtandao')) {
    return {
      kind: 'BACKEND_UNAVAILABLE',
      httpStatus: 503,
      errorCode: 'NETWORK_UNAVAILABLE',
      message: 'Imeshindikana kuunganishwa na seva. Tafadhali angalia mtandao wako na ujaribu tena.',
      retryAfterSeconds: null
    };
  }

  return {
    kind: 'UNKNOWN',
    httpStatus: httpStatus || 500,
    errorCode: errorCode || 'UNKNOWN_ERROR',
    message: rawMessage || 'Hitilafu isiyotarajiwa imetokea. Tafadhali jaribu tena.',
    retryAfterSeconds
  };
}

export interface DaktariAuthInstanceLike {
  currentUser: {
    uid?: string;
    email?: string | null;
    getIdToken: (forceRefresh?: boolean) => Promise<string>;
  } | null;
  authStateReady?: () => Promise<void>;
}

let testOnlyTokenProviderOverride: ((forceRefresh?: boolean) => Promise<string>) | null = null;
let testOnlyAuthInstanceOverride: DaktariAuthInstanceLike | null = null;

/**
 * Isolated test-only token provider override. Strictly restricted to Node test environments
 * (`process.env.NODE_ENV === 'test'`); inert in browser/production runtimes.
 */
export function setDaktariTokenProviderForTesting(
  provider: ((forceRefresh?: boolean) => Promise<string>) | null
): void {
  if (
    typeof process === 'undefined' ||
    !process.env ||
    process.env.NODE_ENV !== 'test'
  ) {
    throw new Error('setDaktariTokenProviderForTesting is strictly isolated to NODE_ENV=test.');
  }
  testOnlyTokenProviderOverride = provider;
}

/**
 * Isolated test-only Firebase Auth instance override for testing `authStateReady()`,
 * missing sessions, and `getIdToken(forceRefresh)` behavior strictly under `NODE_ENV=test`.
 */
export function setDaktariAuthInstanceForTesting(
  authInstance: DaktariAuthInstanceLike | null
): void {
  if (
    typeof process === 'undefined' ||
    !process.env ||
    process.env.NODE_ENV !== 'test'
  ) {
    throw new Error('setDaktariAuthInstanceForTesting is strictly isolated to NODE_ENV=test.');
  }
  testOnlyAuthInstanceOverride = authInstance;
}

function getActiveFirebaseAuth(): DaktariAuthInstanceLike | null {
  if (
    testOnlyAuthInstanceOverride &&
    typeof process !== 'undefined' &&
    process.env?.NODE_ENV === 'test'
  ) {
    return testOnlyAuthInstanceOverride;
  }
  return auth as unknown as DaktariAuthInstanceLike;
}

/**
 * Waits for the singleton Firebase Auth SDK instance to complete initial session restoration
 * before inspecting `auth.currentUser`. Never creates a second Firebase Auth instance.
 */
export async function waitForFirebaseAuthReady(
  authInstance: DaktariAuthInstanceLike | null = getActiveFirebaseAuth()
): Promise<void> {
  if (!authInstance) return;

  if (typeof authInstance.authStateReady === 'function') {
    await authInstance.authStateReady();
    return;
  }

  // Fallback for environments without `authStateReady`: wait for first onAuthStateChanged callback
  if (authInstance === (auth as unknown as DaktariAuthInstanceLike)) {
    await new Promise<void>((resolve) => {
      const unsubscribe = onAuthStateChanged(
        auth,
        () => {
          unsubscribe();
          resolve();
        },
        () => {
          unsubscribe();
          resolve();
        }
      );
    });
  }
}

/**
 * Single canonical helper to obtain a genuine Firebase Auth ID token for authenticated API requests.
 * - Awaits Firebase Auth initialization (`auth.authStateReady()`) before inspecting `auth.currentUser`.
 * - Never fabricates mock tokens, never injects custom Admin headers, and never stores tokens in
 *   `localStorage` or `sessionStorage`.
 * - Distinctly classifies missing session (`AUTH_SESSION_MISSING`) vs token acquisition/refresh
 *   failure (`TOKEN_ACQUISITION_FAILED`), never confusing either with HTTP 403 permission denial.
 */
async function getAuthenticatedAuthHeaders(
  options: { forceRefresh?: boolean; requireAdminMessage?: boolean } = {}
): Promise<Record<string, string>> {
  const { forceRefresh = false, requireAdminMessage = false } = options;

  let token = '';
  if (
    testOnlyTokenProviderOverride &&
    typeof process !== 'undefined' &&
    process.env?.NODE_ENV === 'test'
  ) {
    try {
      token = await testOnlyTokenProviderOverride(forceRefresh);
    } catch {
      const err: any = new Error(
        requireAdminMessage
          ? 'Imeshindikana kupata au kusasisha tokeni ya uthibitisho wa msimamizi. Tafadhali jaribu tena au ingia upya.'
          : 'Imeshindikana kupata au kusasisha tokeni ya uthibitisho wa akaunti. Tafadhali jaribu tena au ingia upya.'
      );
      err.status = 401;
      err.statusCode = 401;
      err.code = 'TOKEN_ACQUISITION_FAILED';
      err.errorCode = 'TOKEN_ACQUISITION_FAILED';
      throw err;
    }
  } else {
    const activeAuth = getActiveFirebaseAuth();
    await waitForFirebaseAuthReady(activeAuth);

    const user = activeAuth?.currentUser;
    if (!user || typeof user.getIdToken !== 'function') {
      const err: any = new Error(
        requireAdminMessage
          ? 'Kipindi halisi cha kuingia kwa msimamizi (Firebase Auth) hakipatikani. Tafadhali ingia kwa barua pepe na nenosiri lako.'
          : 'Uthibitisho wa akaunti yako unahitajika (tafadhali ingia tena).'
      );
      err.status = 401;
      err.statusCode = 401;
      err.code = 'AUTH_SESSION_MISSING';
      err.errorCode = 'AUTH_SESSION_MISSING';
      throw err;
    }

    try {
      token = await user.getIdToken(forceRefresh);
    } catch {
      const err: any = new Error(
        requireAdminMessage
          ? 'Imeshindikana kupata au kusasisha tokeni ya uthibitisho wa msimamizi kutoka Firebase Auth. Tafadhali jaribu tena au ingia upya.'
          : 'Imeshindikana kupata au kusasisha tokeni ya uthibitisho wa akaunti kutoka Firebase Auth. Tafadhali jaribu tena au ingia upya.'
      );
      err.status = 401;
      err.statusCode = 401;
      err.code = 'TOKEN_ACQUISITION_FAILED';
      err.errorCode = 'TOKEN_ACQUISITION_FAILED';
      throw err;
    }
  }

  if (!token || !token.trim()) {
    const err: any = new Error(
      requireAdminMessage
        ? 'Tokeni ya uthibitisho wa msimamizi haikupatikana kutoka Firebase Auth. Tafadhali jaribu tena au ingia upya.'
        : 'Tokeni ya uthibitisho wa akaunti haikupatikana kutoka Firebase Auth. Tafadhali jaribu tena au ingia upya.'
    );
    err.status = 401;
    err.statusCode = 401;
    err.code = 'TOKEN_ACQUISITION_FAILED';
    err.errorCode = 'TOKEN_ACQUISITION_FAILED';
    throw err;
  }

  return {
    Authorization: `Bearer ${token.trim()}`,
    'Content-Type': 'application/json'
  };
}

async function getAdminAuthHeaders(forceRefresh = false): Promise<Record<string, string>> {
  return getAuthenticatedAuthHeaders({ forceRefresh, requireAdminMessage: true });
}

/**
 * Single consistent authenticated request helper for Daktari endpoints.
 * - Uses `getAuthenticatedAuthHeaders` + `apiFetch` (preserving `Authorization: Bearer <token>`).
 * - For safe idempotent `GET` requests ONLY, if the backend responds with HTTP 401 on an initial
 *   non-forced token, performs at most ONE legitimate Firebase SDK token refresh (`getIdToken(true)`)
 *   and repeats the `GET` request.
 * - NEVER retries mutations (`POST`/`PATCH`/`PUT`/`DELETE`) automatically.
 */
async function authenticatedDaktariFetch<T>(
  endpoint: string,
  options: {
    method: 'GET' | 'POST' | 'PATCH' | 'PUT' | 'DELETE';
    body?: string;
    signal?: AbortSignal;
    forceRefresh?: boolean;
    requireAdminMessage?: boolean;
  }
): Promise<T> {
  const {
    method,
    body,
    signal,
    forceRefresh = false,
    requireAdminMessage = false
  } = options;

  const headers = await getAuthenticatedAuthHeaders({
    forceRefresh,
    requireAdminMessage
  });

  if (signal?.aborted) {
    const abortErr: any = new Error('Ombi limesitishwa.');
    abortErr.name = 'AbortError';
    throw abortErr;
  }

  try {
    return await apiFetch<T>(endpoint, {
      method,
      headers,
      ...(body !== undefined ? { body } : {}),
      ...(signal ? { signal } : {})
    });
  } catch (err: any) {
    const isSafeGet = method === 'GET';
    const isBackend401 = err?.status === 401 || err?.statusCode === 401;
    const shouldRetryWithFreshToken =
      isSafeGet &&
      isBackend401 &&
      !forceRefresh &&
      !signal?.aborted;

    if (!shouldRetryWithFreshToken) {
      throw err;
    }

    const refreshedHeaders = await getAuthenticatedAuthHeaders({
      forceRefresh: true,
      requireAdminMessage
    });

    if (signal?.aborted) {
      const abortErr: any = new Error('Ombi limesitishwa.');
      abortErr.name = 'AbortError';
      throw abortErr;
    }

    return apiFetch<T>(endpoint, {
      method,
      headers: refreshedHeaders,
      ...(signal ? { signal } : {})
    });
  }
}

/**
 * Defensive conversion from server-mediated SafePublicDirectoryProfessional
 * to UI-compatible ProfessionalProfile without introducing any private fields.
 */
function normalizePublicDirectoryItem(
  item: SafePublicDirectoryProfessional
): ProfessionalProfile {
  const publicId = item.professionalId || item.uid;
  return {
    uid: publicId,
    professionalId: publicId,
    fullName: item.fullName || '',
    professionalTitle: item.professionalTitle || '',
    professionalType: item.professionalType || 'Veterinarian',
    professionalCategory: item.professionalCategory,
    phone: item.publicContactSharingApproved === false ? '' : item.phone || '',
    whatsapp: item.publicContactSharingApproved === false ? '' : item.whatsapp || '',
    region: item.region || '',
    district: item.district || '',
    wardOrArea: item.wardOrArea || '',
    livestockSpecialties: Array.isArray(item.livestockSpecialties) ? item.livestockSpecialties : [],
    services: Array.isArray(item.services) ? item.services : [],
    availability: item.availability || 'by_appointment',
    emergencyAvailable: Boolean(item.emergencyAvailable),
    bio: item.bio || '',
    profileImage: item.profileImage || '',
    registrationStatus: 'active',
    verificationStatus: 'verified',
    registryRegistrationStatus: 'ACTIVE',
    registryVerificationStatus: 'VERIFIED',
    createdAt: item.updatedAt || '',
    updatedAt: item.updatedAt || ''
  };
}

/**
 * Maps an admin-endpoint ProfessionalRegistryRecord into the UI view shape
 * used by AdminDoctorReview without touching Firestore directly.
 */
function mapAdminRecordToReviewProfile(
  record: ProfessionalRegistryRecord
): ProfessionalProfile {
  const statusMap: Record<string, VerificationStatus> = {
    VERIFIED: 'verified',
    PENDING_REVIEW: 'pending',
    NEEDS_CORRECTION: 'needs_correction',
    REJECTED: 'rejected',
    SUSPENDED: 'rejected',
    EXPIRED: 'unverified',
    UNVERIFIED: 'unverified'
  };
  const regStatusMap: Record<string, RegistrationStatus> = {
    ACTIVE: 'active',
    DRAFT: 'registered',
    INACTIVE: 'registered',
    SUSPENDED: 'suspended',
    ARCHIVED: 'suspended'
  };

  return {
    uid: record.professionalId,
    professionalId: record.professionalId,
    fullName: record.fullName || '',
    professionalTitle: record.professionalTitle || '',
    professionalType:
      record.professionalCategory === 'VETERINARIAN'
        ? 'Veterinarian'
        : record.professionalCategory === 'ANIMAL_HEALTH_PARAPROFESSIONAL'
        ? 'Animal Health Professional'
        : 'Livestock Extension Professional',
    professionalCategory: record.professionalCategory,
    phone: record.phone || '',
    whatsapp: record.whatsapp || '',
    region: record.region || '',
    district: record.district || '',
    wardOrArea: record.wardOrArea || '',
    livestockSpecialties: Array.isArray(record.animalTypesServed) ? record.animalTypesServed : [],
    services: Array.isArray(record.specialization) ? record.specialization : [],
    availability: record.availability || 'by_appointment',
    emergencyAvailable: Boolean(record.emergencyAvailable),
    bio: record.bio || '',
    profileImage: record.profileImage || '',
    registrationStatus: regStatusMap[record.registrationStatus] || 'registered',
    verificationStatus: statusMap[record.verificationStatus] || 'unverified',
    registryRegistrationStatus: record.registrationStatus,
    registryVerificationStatus: record.verificationStatus,
    adminVerificationNotes: record.rejectionReason || record.suspensionReason || null,
    createdAt: typeof record.createdAt === 'string' ? record.createdAt : '',
    updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : ''
  };
}

/**
 * Extracts strictly safe, non-secret Admin linking metadata from an authoritative
 * `ProfessionalRegistryRecord`. Never extracts `activeLinkTokenHash` or `codeHash`.
 */
function mapAdminRecordToLinkingMeta(
  record: ProfessionalRegistryRecord
): AdminProfessionalLinkingMeta {
  const linkedUserId =
    typeof record.userId === 'string' && record.userId.trim() ? record.userId.trim() : null;
  const accountLinkStatus: ProfessionalRegistryAccountLinkState =
    record.accountLinkStatus === 'LINKED' || linkedUserId ? 'LINKED' : 'UNLINKED';
  const activeLinkTokenId =
    accountLinkStatus === 'UNLINKED' &&
    typeof record.activeLinkTokenId === 'string' &&
    record.activeLinkTokenId.trim()
      ? record.activeLinkTokenId.trim()
      : null;

  return {
    professionalId: record.professionalId,
    accountLinkStatus,
    linkedUserId: accountLinkStatus === 'LINKED' ? linkedUserId : null,
    accountLinkedAt:
      accountLinkStatus === 'LINKED' && typeof record.accountLinkedAt === 'string'
        ? record.accountLinkedAt
        : null,
    accountLinkMethod:
      accountLinkStatus === 'LINKED' ? record.accountLinkMethod ?? 'ONE_TIME_CODE' : null,
    activeLinkTokenId,
    verificationStatus: record.verificationStatus,
    registrationStatus: record.registrationStatus,
    recordClassification: record.recordClassification || 'STANDARD_REGISTRY',
    isDemoRecord: Boolean(record.isDemoRecord || record.isDemo),
    isRestricted: Boolean(record.isRestricted),
    isSuspended: Boolean(record.isSuspended || record.verificationStatus === 'SUSPENDED'),
    isRejected: Boolean(record.isRejected || record.verificationStatus === 'REJECTED'),
    isArchived: Boolean(record.isArchived || record.registrationStatus === 'ARCHIVED')
  };
}

export const daktariService = {
  /**
   * Fetch public-eligible professionals strictly via the server-mediated public directory API.
   * Zero direct Firestore reads against internal `/professionals` or `/professionalCredentials`.
   */
  async getDoctors(filters?: DoctorFilterOptions): Promise<ProfessionalProfile[]> {
    try {
      const params = new URLSearchParams();
      if (filters?.region && filters.region !== 'all') {
        params.set('region', filters.region);
      }
      if (filters?.district && filters.district !== 'all') {
        params.set('district', filters.district);
      }

      const qs = params.toString();
      const endpoint = qs ? `/api/daktari/professionals?${qs}` : '/api/daktari/professionals';
      const response = await apiFetch<{
        status: string;
        professionals?: SafePublicDirectoryProfessional[];
      }>(endpoint, { method: 'GET' });

      const list: ProfessionalProfile[] = Array.isArray(response?.professionals)
        ? response.professionals.map(normalizePublicDirectoryItem)
        : [];

      let filtered = list;

      if (filters) {
        const queryLower = filters.query?.trim().toLowerCase() || '';

        filtered = filtered.filter((prof) => {
          if (queryLower) {
            const matchesName = (prof.fullName || '').toLowerCase().includes(queryLower);
            const matchesTitle = (prof.professionalTitle || '').toLowerCase().includes(queryLower);
            const matchesRegion = (prof.region || '').toLowerCase().includes(queryLower);
            const matchesDistrict = (prof.district || '').toLowerCase().includes(queryLower);
            const matchesArea = (prof.wardOrArea || '').toLowerCase().includes(queryLower);
            const matchesSpecialty = (prof.livestockSpecialties || []).some((s) =>
              s.toLowerCase().includes(queryLower)
            );
            const matchesService = (prof.services || []).some((s) =>
              s.toLowerCase().includes(queryLower)
            );

            if (
              !matchesName &&
              !matchesTitle &&
              !matchesRegion &&
              !matchesDistrict &&
              !matchesArea &&
              !matchesSpecialty &&
              !matchesService
            ) {
              return false;
            }
          }

          if (filters.region && filters.region !== 'all') {
            if ((prof.region || '').toLowerCase() !== filters.region.toLowerCase()) {
              return false;
            }
          }

          if (filters.district && filters.district !== 'all') {
            if ((prof.district || '').toLowerCase() !== filters.district.toLowerCase()) {
              return false;
            }
          }

          if (filters.livestockType && filters.livestockType !== 'all') {
            const specLower = filters.livestockType.toLowerCase();
            const hasSpec = (prof.livestockSpecialties || []).some(
              (s) => s.toLowerCase().includes(specLower) || specLower.includes(s.toLowerCase())
            );
            if (!hasSpec) return false;
          }

          if (filters.service && filters.service !== 'all') {
            const srvLower = filters.service.toLowerCase();
            const hasSrv = (prof.services || []).some(
              (s) => s.toLowerCase().includes(srvLower) || srvLower.includes(s.toLowerCase())
            );
            if (!hasSrv) return false;
          }

          if (filters.emergencyOnly && !prof.emergencyAvailable) {
            return false;
          }

          if (filters.verifiedOnly && prof.verificationStatus !== 'verified') {
            return false;
          }

          return true;
        });
      }

      filtered.sort((a, b) => {
        const aVerified = a.verificationStatus === 'verified' ? 1 : 0;
        const bVerified = b.verificationStatus === 'verified' ? 1 : 0;
        if (bVerified !== aVerified) return bVerified - aVerified;

        const aEmergency = a.emergencyAvailable ? 1 : 0;
        const bEmergency = b.emergencyAvailable ? 1 : 0;
        if (bEmergency !== aEmergency) return bEmergency - aEmergency;

        return (b.updatedAt || b.createdAt || '').localeCompare(a.updatedAt || a.createdAt || '');
      });

      return filtered;
    } catch (err) {
      console.error('Hitilafu ya kupata orodha ya madaktari:', err);
      return [];
    }
  },

  /**
   * Fetch a single public-eligible professional strictly via the server-mediated public API.
   */
  async getDoctorById(professionalId: string): Promise<ProfessionalProfile | null> {
    if (!professionalId) return null;
    try {
      const response = await apiFetch<{
        status: string;
        professional?: SafePublicDirectoryProfessional | null;
      }>(`/api/daktari/professionals/${encodeURIComponent(professionalId)}`, {
        method: 'GET'
      });

      if (response?.professional) {
        return normalizePublicDirectoryItem(response.professional);
      }
      return null;
    } catch {
      return null;
    }
  },

  /**
   * Fetch the signed-in user's own onboarding draft profile from `/users/{uid}/professionalProfile/profile`.
   * Never reads internal `/professionals` or `/professionalCredentials`.
   */
  async getOwnProfessionalProfile(uid: string): Promise<ProfessionalProfile | null> {
    if (!uid) return null;
    try {
      const profileRef = doc(db, 'users', uid, 'professionalProfile', 'profile');
      const snap = await getDoc(profileRef);
      if (snap.exists()) {
        return { ...(snap.data() as ProfessionalProfile), uid };
      }
      return null;
    } catch {
      return null;
    }
  },

  /**
   * Fetch the signed-in user's own uploaded credentials draft (owner-scoped subcollection).
   */
  async getDoctorCredentials(uid: string): Promise<ProfessionalCredentials | null> {
    if (!uid) return null;
    try {
      const credRef = doc(db, 'users', uid, 'professionalProfile', 'credentials');
      const snap = await getDoc(credRef);
      if (snap.exists()) {
        return snap.data() as ProfessionalCredentials;
      }
      return null;
    } catch (err) {
      console.warn('Haikuweza kusoma vyeti (huenda hauna idhini au bado havijawekwa):', err);
      return null;
    }
  },

  /**
   * Fetch user's own onboarding profile and credentials for self-management.
   */
  async getUserProfessionalData(uid: string): Promise<{
    profile: ProfessionalProfile | null;
    credentials: ProfessionalCredentials | null;
  }> {
    if (!uid) return { profile: null, credentials: null };

    const [profile, credentials] = await Promise.all([
      this.getOwnProfessionalProfile(uid),
      this.getDoctorCredentials(uid)
    ]);

    return { profile, credentials };
  },

  /**
   * Save / Update user's own onboarding draft under `/users/{uid}/professionalProfile/*` ONLY.
   * NEVER writes directly to `/professionals` or `/publicDirectoryProfessionals` (server-authoritative only).
   */
  async saveProfessionalProfile(
    uid: string,
    profileData: Partial<ProfessionalProfile>,
    credentialsData?: Partial<ProfessionalCredentials>
  ): Promise<ProfessionalProfile> {
    if (!uid) throw new Error('Kitambulisho cha mtumiaji (UID) kinahitajika.');

    const now = new Date().toISOString();
    const existing = await this.getOwnProfessionalProfile(uid);

    const defaultTrialEnd = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString();

    const mergedProfile: ProfessionalProfile = {
      uid,
      fullName: profileData.fullName?.trim() || existing?.fullName || '',
      professionalTitle: profileData.professionalTitle?.trim() || existing?.professionalTitle || 'Daktari wa Mifugo',
      professionalType: profileData.professionalType || existing?.professionalType || 'Veterinarian',
      phone: profileData.phone?.trim() || existing?.phone || '',
      whatsapp: profileData.whatsapp?.trim() || existing?.whatsapp || profileData.phone?.trim() || existing?.phone || '',
      region: profileData.region?.trim() || existing?.region || 'Morogoro',
      district: profileData.district?.trim() || existing?.district || '',
      wardOrArea: profileData.wardOrArea?.trim() || existing?.wardOrArea || '',
      locationDescription: profileData.locationDescription?.trim() || existing?.locationDescription || '',
      livestockSpecialties: profileData.livestockSpecialties || existing?.livestockSpecialties || ['Kuku'],
      services: profileData.services || existing?.services || ['Ziara ya Shamba', 'Ushauri wa Afya'],
      availability: profileData.availability || existing?.availability || 'available_today',
      emergencyAvailable:
        profileData.emergencyAvailable !== undefined
          ? profileData.emergencyAvailable
          : existing?.emergencyAvailable ?? true,
      bio: profileData.bio?.trim() || existing?.bio || '',
      profileImage: profileData.profileImage || existing?.profileImage || '',

      // Status preservation: ordinary user cannot self-verify or self-activate
      registrationStatus: 'registered',
      verificationStatus:
        existing?.verificationStatus === 'pending' ||
        existing?.verificationStatus === 'needs_correction' ||
        existing?.verificationStatus === 'rejected'
          ? existing.verificationStatus
          : 'unverified',
      verificationSubmittedAt: existing?.verificationSubmittedAt || null,
      verifiedAt: null,
      adminVerificationNotes: existing?.adminVerificationNotes || null,

      registrationFee: 5000,
      registrationPaymentStatus: existing?.registrationPaymentStatus || 'unpaid',
      subscriptionStatus: existing?.subscriptionStatus || 'free_trial',
      subscriptionStart: existing?.subscriptionStart || now,
      subscriptionEnd: existing?.subscriptionEnd || defaultTrialEnd,
      freeTrialStart: existing?.freeTrialStart || now,
      freeTrialEnd: existing?.freeTrialEnd || defaultTrialEnd,
      nextPaymentDue: existing?.nextPaymentDue || defaultTrialEnd,

      createdAt: existing?.createdAt || now,
      updatedAt: now
    };

    const userProfileRef = doc(db, 'users', uid, 'professionalProfile', 'profile');
    await setDoc(userProfileRef, mergedProfile, { merge: true });

    if (credentialsData) {
      const credRef = doc(db, 'users', uid, 'professionalProfile', 'credentials');
      const existingCred = await this.getDoctorCredentials(uid);
      const mergedCred: ProfessionalCredentials = {
        uid,
        professionalRegistrationNumber:
          credentialsData.professionalRegistrationNumber?.trim() ||
          existingCred?.professionalRegistrationNumber ||
          '',
        professionalQualification:
          credentialsData.professionalQualification?.trim() ||
          existingCred?.professionalQualification ||
          '',
        institution: credentialsData.institution?.trim() || existingCred?.institution || '',
        graduationYear: credentialsData.graduationYear || existingCred?.graduationYear || '',
        documentUrls: credentialsData.documentUrls || existingCred?.documentUrls || [],
        documentNotes: credentialsData.documentNotes?.trim() || existingCred?.documentNotes || '',
        submittedAt: existingCred?.submittedAt || now,
        updatedAt: now
      };
      await setDoc(credRef, mergedCred, { merge: true });
    }

    return mergedProfile;
  },

  /**
   * Submit user's own onboarding draft for Admin review (`/users/{uid}/professionalProfile/profile` ONLY).
   */
  async submitForVerification(uid: string): Promise<void> {
    if (!uid) throw new Error('Kitambulisho kinahitajika');

    const now = new Date().toISOString();
    const updatePayload = {
      registrationStatus: 'submitted' as RegistrationStatus,
      verificationStatus: 'pending' as VerificationStatus,
      verificationSubmittedAt: now,
      adminVerificationNotes: null,
      updatedAt: now
    };

    const userProfileRef = doc(db, 'users', uid, 'professionalProfile', 'profile');
    await setDoc(userProfileRef, updatePayload, { merge: true });
  },

  /**
   * Admin read: list all professionals via server-authenticated `/api/admin/daktari/professionals`.
   * Zero direct Firestore client reads on internal `/professionals`.
   */
  async adminListProfessionals(
    options?: { signal?: AbortSignal; forceRefresh?: boolean }
  ): Promise<AdminDoctorReviewItem[]> {
    const response = await authenticatedDaktariFetch<{
      status: string;
      professionals?: ProfessionalRegistryRecord[];
    }>('/api/admin/daktari/professionals?includeDemo=false', {
      method: 'GET',
      signal: options?.signal,
      forceRefresh: Boolean(options?.forceRefresh),
      requireAdminMessage: true
    });

    const records = Array.isArray(response?.professionals) ? response.professionals : [];
    return records.map((record) => ({
      profile: mapAdminRecordToReviewProfile(record),
      credentials: record.authorityRegistrationNumber
        ? {
            uid: record.professionalId,
            professionalRegistrationNumber: record.authorityRegistrationNumber,
            professionalQualification: record.professionalTitle || '',
            institution: record.verificationAuthority || '',
            graduationYear: '',
            documentUrls: [],
            documentNotes: record.rejectionReason || record.suspensionReason || '',
            submittedAt: typeof record.createdAt === 'string' ? record.createdAt : '',
            updatedAt: typeof record.updatedAt === 'string' ? record.updatedAt : ''
          }
        : undefined,
      linkingMeta: mapAdminRecordToLinkingMeta(record)
    }));
  },

  /**
   * Admin actions routed strictly through server-authenticated `/api/admin/daktari/*` endpoints.
   * Never performs direct client Firestore writes on `/professionals` or `/publicDirectoryProfessionals`.
   * Never automatically retries mutations.
   */
  async adminReviewProfile(
    professionalId: string,
    action: 'verify' | 'reject' | 'needs_correction' | 'suspend',
    notes?: string
  ): Promise<void> {
    if (!professionalId) throw new Error('Kitambulisho kinahitajika');

    const encodedId = encodeURIComponent(professionalId);
    const reason =
      notes?.trim() ||
      (action === 'verify'
        ? 'Verified by admin review'
        : action === 'reject'
        ? 'Rejected by admin review'
        : action === 'needs_correction'
        ? 'Correction requested by admin review'
        : 'Suspended by admin review');

    if (action === 'verify') {
      await authenticatedDaktariFetch(`/api/admin/daktari/professionals/${encodedId}/verify`, {
        method: 'POST',
        body: JSON.stringify({ reason, adminVerificationNotes: reason }),
        requireAdminMessage: true
      });
      return;
    }

    if (action === 'reject') {
      await authenticatedDaktariFetch(`/api/admin/daktari/professionals/${encodedId}/reject`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
        requireAdminMessage: true
      });
      return;
    }

    if (action === 'needs_correction') {
      await authenticatedDaktariFetch(
        `/api/admin/daktari/professionals/${encodedId}/request-correction`,
        {
          method: 'POST',
          body: JSON.stringify({ reason }),
          requireAdminMessage: true
        }
      );
      return;
    }

    if (action === 'suspend') {
      await authenticatedDaktariFetch(`/api/admin/daktari/professionals/${encodedId}/suspend`, {
        method: 'POST',
        body: JSON.stringify({ reason }),
        requireAdminMessage: true
      });
    }
  },

  // ==========================================================================
  // PHASE 1D STEP 4 — ADMIN ACCOUNT-LINKING API CLIENT METHODS
  // ==========================================================================

  /**
   * Admin: Issue a one-time account linking code for an eligible unlinked professional.
   * POST /api/admin/daktari/professionals/:professionalId/link-code
   * Never accepts an Admin UID from client input; backend derives Admin UID from Bearer token.
   * Never automatically retries.
   */
  async adminIssueLinkCode(
    professionalId: string,
    options?: { ttlHours?: number; reason?: string }
  ): Promise<AdminIssueLinkCodeResponse> {
    if (!professionalId || !professionalId.trim()) {
      throw new Error('Kitambulisho cha mtaalamu (professionalId) kinahitajika.');
    }
    const bodyPayload: Record<string, unknown> = {};
    if (typeof options?.ttlHours === 'number' && Number.isFinite(options.ttlHours)) {
      bodyPayload.ttlHours = options.ttlHours;
    }
    if (typeof options?.reason === 'string' && options.reason.trim()) {
      bodyPayload.reason = options.reason.trim();
    }

    return authenticatedDaktariFetch<AdminIssueLinkCodeResponse>(
      `/api/admin/daktari/professionals/${encodeURIComponent(professionalId.trim())}/link-code`,
      {
        method: 'POST',
        body: JSON.stringify(bodyPayload),
        requireAdminMessage: true
      }
    );
  },

  /**
   * Admin: Revoke an active one-time linking token.
   * POST /api/admin/daktari/professionals/:professionalId/link-code/revoke
   * Never automatically retries.
   */
  async adminRevokeLinkCode(
    professionalId: string,
    payload: { tokenId: string; reason: string }
  ): Promise<AdminRevokeLinkCodeResponse> {
    if (!professionalId || !professionalId.trim()) {
      throw new Error('Kitambulisho cha mtaalamu (professionalId) kinahitajika.');
    }
    return authenticatedDaktariFetch<AdminRevokeLinkCodeResponse>(
      `/api/admin/daktari/professionals/${encodeURIComponent(professionalId.trim())}/link-code/revoke`,
      {
        method: 'POST',
        body: JSON.stringify({
          tokenId: payload.tokenId.trim(),
          reason: payload.reason.trim()
        }),
        requireAdminMessage: true
      }
    );
  },

  /**
   * Admin: Unlink a currently linked user account from a professional record.
   * POST /api/admin/daktari/professionals/:professionalId/unlink-account
   * Strictly sends ONLY `{ reasonCode, explanation? }` — never accepts replacement UID or ownership transfer.
   * Never automatically retries.
   */
  async adminUnlinkAccount(
    professionalId: string,
    payload: { reasonCode: AdminUnlinkReasonCode; explanation?: string }
  ): Promise<AdminUnlinkAccountResponse> {
    if (!professionalId || !professionalId.trim()) {
      throw new Error('Kitambulisho cha mtaalamu (professionalId) kinahitajika.');
    }
    const bodyPayload: Record<string, string> = {
      reasonCode: payload.reasonCode
    };
    if (typeof payload.explanation === 'string' && payload.explanation.trim()) {
      bodyPayload.explanation = payload.explanation.trim();
    }

    return authenticatedDaktariFetch<AdminUnlinkAccountResponse>(
      `/api/admin/daktari/professionals/${encodeURIComponent(professionalId.trim())}/unlink-account`,
      {
        method: 'POST',
        body: JSON.stringify(bodyPayload),
        requireAdminMessage: true
      }
    );
  },

  // ==========================================================================
  // PHASE 1D STEP 4 — AUTHENTICATED USER ACCOUNT-LINKING API CLIENT METHODS
  // ==========================================================================

  /**
   * Authenticated User: Redeem a one-time linking code.
   * POST /api/daktari/account-link/redeem
   * Request body contains ONLY `{ "code": "..." }`. Never sends UID, professionalId, or role.
   * Never automatically retries.
   */
  async redeemAccountLinkCode(rawCode: string): Promise<UserRedeemLinkCodeResponse> {
    const normalized = normalizeLinkingCodeForSubmission(rawCode);
    return authenticatedDaktariFetch<UserRedeemLinkCodeResponse>(
      '/api/daktari/account-link/redeem',
      {
        method: 'POST',
        body: JSON.stringify({ code: normalized }),
        forceRefresh: false,
        requireAdminMessage: false
      }
    );
  },

  /**
   * Authenticated User: Fetch own linked professional profile strictly via server API.
   * GET /api/daktari/me/professional
   * Passes the response through `pickSafeSelfLinkedProfessionalView()` to guarantee allowlist integrity.
   */
  async getMyLinkedProfessional(
    options?: { signal?: AbortSignal }
  ): Promise<UserLinkedProfessionalResponse> {
    const response = await authenticatedDaktariFetch<{
      ok: true;
      linked: boolean;
      professional: unknown;
    }>('/api/daktari/me/professional', {
      method: 'GET',
      signal: options?.signal,
      forceRefresh: false,
      requireAdminMessage: false
    });

    if (!response || response.linked !== true) {
      return {
        ok: true,
        linked: false,
        professional: null
      };
    }

    const safeProfessional = pickSafeSelfLinkedProfessionalView(response.professional);
    return {
      ok: true,
      linked: Boolean(safeProfessional),
      professional: safeProfessional
    };
  },

  /**
   * Authenticated User: Self-unlink own account from linked professional profile.
   * POST /api/daktari/me/professional/unlink
   * Request body contains ONLY `{ "confirm": true }`. Never sends UID or professionalId.
   * Never automatically retries.
   */
  async selfUnlinkMyProfessional(
    options?: { forceTokenRefresh?: boolean }
  ): Promise<UserSelfUnlinkResponse> {
    return authenticatedDaktariFetch<UserSelfUnlinkResponse>(
      '/api/daktari/me/professional/unlink',
      {
        method: 'POST',
        body: JSON.stringify({ confirm: true }),
        forceRefresh: Boolean(options?.forceTokenRefresh),
        requireAdminMessage: false
      }
    );
  }
};
