/**
 * Ufugaji Update — Daktari Mtaani Kwako V2.1
 * Phase 1C.1 — Step 3.2: Firebase Admin Firestore Transactional Persistence Adapter
 *
 * Implements `DurableDaktariRegistryPersistenceContract` (Phase 1C.1 Step 3.1) using
 * server-only Firebase Admin Firestore transactions (`runTransaction`).
 *
 * Guarantees:
 * 1. Atomic Create: writes `/professionals/{professionalId}`, `/professionalCredentials/{professionalId}`,
 *    `/professionalRegistryAudits/{auditEventId}`, and `/professionalUniqueRegistryKeys/{keyHash}`
 *    in a single Firestore transaction with in-transaction duplicate key enforcement (409).
 * 2. Atomic Update: updates professional, optional private credentials, append-only audit event,
 *    and atomic unique-key rotation (release old + reserve new) in a single transaction,
 *    blocking silent registration identity swaps and unauthorized governance field mutations.
 * 3. Fail-Closed: returns `503 PERSISTENCE_UNAVAILABLE` whenever Firestore is unavailable,
 *    and rolls back completely on transaction failure or conflict with redacted, PII-safe errors.
 * 4. Strict Privacy: private credentials go only to `/professionalCredentials`; unique keys store
 *    zero PII or raw registration numbers; audit events remain strictly append-only.
 *
 * Explicitly out of scope in Step 3.2:
 * - No cold-start registry hydration
 * - No authority seeding or authority status changes
 * - No existing records migration
 * - No Firestore rules changes or deployment
 * - No local JSON or in-memory production fallback
 */

import {
  DAKTARI_PUBLIC_DIRECTORY_COLLECTION,
  DAKTARI_REGISTRY_COLLECTIONS,
  buildAccountLinkRateLimitDocumentPath,
  buildDuplicateRegistrationConflict,
  buildLegacyProfessionalLinkTokenDocumentPath,
  buildProfessionalAccountLinkDocumentPath,
  buildProfessionalCredentialsDocumentPath,
  buildProfessionalDocumentPath,
  buildProfessionalLinkTokenDocumentPath,
  buildProfessionalRegistryAuditDocumentPath,
  buildProfessionalUniqueRegistryKeyDocumentPath,
  buildPublicDirectoryProfessionalDocumentPath,
  buildVerificationAuthorityDocumentPath,
  evaluateProfessionalAccountLinkEligibility,
  findForbiddenUniqueKeyFields,
  generateProfessionalUniqueRegistryKey,
  normalizeCanonicalAuthorityCode,
  normalizeProfessionalLinkingMetadata,
  validateProfessionalAccountLinkDocument,
  validateProfessionalLinkTokenDocument
} from './daktariRegistryPersistenceFoundation';
import {
  LINKING_CODE_DEFAULT_MAX_ATTEMPTS,
  LINKING_CODE_MAX_TTL_HOURS,
  isValidLinkingTokenSelector,
  timingSafeCompareCodeHashes
} from './daktariAccountLinkCrypto';
import {
  validatePublicDirectoryProjectionDocument
} from './daktariPublicProjectionService';
import {
  initDaktariFirebaseAdminFirestore,
  type FirebaseAdminConfigResolutionOptions
} from './daktariFirebaseAdmin';
import {
  isAuthorityCompatibleWithCategory,
  isStandardProfessionalCategory,
  validateRegistryAuditEvent
} from './daktariRegistryFoundation';
import type {
  AccountLinkRateLimitAtomicInput,
  AccountLinkRateLimitAtomicResult,
  AccountLinkRateLimitDocument,
  AccountLinkTransactionError,
  AccountLinkTransactionErrorCode,
  AuthoritySeedingResult,
  DuplicateRegistrationConflict,
  DurableDaktariRegistryPersistenceContract,
  IssueLinkCodeAtomicInput,
  IssueLinkCodeAtomicResult,
  PrivateProfessionalCredentialsDocument,
  ProfessionalAccountLinkDocument,
  ProfessionalLinkTokenDocument,
  ProfessionalRegistryAuditEvent,
  ProfessionalRegistryRecord,
  ProfessionalUniqueRegistryKey,
  PublicDirectoryProfessionalDocument,
  PublicProjectionSyncResult,
  RecordLinkCodeFailedAttemptAtomicInput,
  RecordLinkCodeFailedAttemptAtomicResult,
  RedeemLinkCodeAtomicInput,
  RedeemLinkCodeAtomicResult,
  RegistryAtomicCommitError,
  RegistryAtomicCommitResult,
  RegistryAtomicCreateInput,
  RegistryAtomicUpdateInput,
  RegistryPaginatedResult,
  RegistryPaginationOptions,
  RegistryPublicProjectionSyncInput,
  RevokeLinkCodeAtomicInput,
  RevokeLinkCodeAtomicResult,
  UnlinkAccountAtomicInput,
  UnlinkAccountAtomicResult,
  VerificationAuthorityConfig
} from '../types/daktari';

// ============================================================================
// 1. STRUCTURAL FIRESTORE ADMIN INTERFACES (COMPATIBLE WITH firebase-admin/firestore)
// ============================================================================

export interface AdminFirestoreDocSnapshotLike {
  readonly id?: string;
  readonly exists: boolean;
  data(): Record<string, any> | undefined;
}

export interface AdminFirestoreQueryDocSnapshotLike {
  readonly id: string;
  data(): Record<string, any>;
}

export interface AdminFirestoreQuerySnapshotLike {
  readonly docs: AdminFirestoreQueryDocSnapshotLike[];
  readonly empty?: boolean;
}

export interface AdminFirestoreQueryLike {
  orderBy(fieldPath: string, directionStr?: 'asc' | 'desc'): AdminFirestoreQueryLike;
  limit(limit: number): AdminFirestoreQueryLike;
  startAfter(...fieldValues: unknown[]): AdminFirestoreQueryLike;
  get(): Promise<AdminFirestoreQuerySnapshotLike>;
}

export interface AdminFirestoreCollectionRefLike extends AdminFirestoreQueryLike {
  readonly path?: string;
}

export interface AdminFirestoreDocRefLike {
  readonly path: string;
  get(): Promise<AdminFirestoreDocSnapshotLike>;
}

export interface AdminFirestoreTransactionLike {
  get(ref: AdminFirestoreDocRefLike): Promise<AdminFirestoreDocSnapshotLike>;
  set(ref: AdminFirestoreDocRefLike, data: Record<string, any>): unknown;
  delete?(ref: AdminFirestoreDocRefLike): unknown;
}

export interface AdminFirestoreClientLike {
  doc(documentPath: string): AdminFirestoreDocRefLike;
  collection?(collectionPath: string): AdminFirestoreCollectionRefLike;
  runTransaction<T>(
    updateFunction: (transaction: AdminFirestoreTransactionLike) => Promise<T>
  ): Promise<T>;
}

// ============================================================================
// 2. INTERNAL TRANSACTION ERROR SENTINELS & SAFE ERROR MAPPING
// ============================================================================

const VALID_DOC_ID_REGEX = /^[a-zA-Z0-9_-]{3,128}$/;

/**
 * Private/internal fields that must NEVER be written onto `/professionals/{professionalId}`.
 */
const FORBIDDEN_PROFESSIONAL_DOC_FIELDS = new Set<string>([
  'credentials',
  'privateCredentials',
  'evidenceEntries',
  'currentEvidenceId',
  'evidenceSummary',
  'internalAdminNotes',
  'documentReferenceCode',
  'keyHash',
  'keyId',
  'uniqueKeyId',
  'uniqueRegistryKey',
  'canonicalCompositeKey',
  'rawCode',
  'rawSecret',
  'linkingCode',
  'normalizedCode',
  'normalizedSecret',
  'canonicalSecret',
  'plaintextCode',
  'secret',
  'pepper',
  'bearerToken',
  'idToken'
]);

const VALID_CODE_HASH_REGEX = /^[a-f0-9]{64}$/;

const VERIFICATION_GRANT_EVENT_TYPES = new Set<string>([
  'VERIFICATION_GRANTED',
  'VERIFICATION_REINSTATED'
]);

const EVIDENCE_ACCEPT_EVENT_TYPES = new Set<string>([
  'EVIDENCE_ACCEPTED',
  'VERIFICATION_GRANTED',
  'VERIFICATION_REINSTATED'
]);

const GOVERNANCE_RESET_OR_REVIEW_EVENT_TYPES = new Set<string>([
  'VERIFICATION_RESET',
  'VERIFICATION_GRANTED',
  'VERIFICATION_REJECTED',
  'VERIFICATION_CORRECTED',
  'VERIFICATION_SUSPENDED',
  'VERIFICATION_REINSTATED',
  'EVIDENCE_REGISTERED',
  'EVIDENCE_ACCEPTED',
  'EVIDENCE_REJECTED',
  'EVIDENCE_RETURNED_FOR_CORRECTION'
]);

class DuplicateRegistrationTransactionError extends Error {
  public readonly conflict: DuplicateRegistrationConflict;

  constructor(conflict: DuplicateRegistrationConflict) {
    super('DUPLICATE_AUTHORITY_REGISTRATION');
    this.name = 'DuplicateRegistrationTransactionError';
    this.conflict = conflict;
  }
}

class StructuredTransactionError extends Error {
  public readonly result: RegistryAtomicCommitError;

  constructor(result: RegistryAtomicCommitError) {
    super(result.errorCode);
    this.name = 'StructuredTransactionError';
    this.result = result;
  }
}

class StructuredAccountLinkTransactionError extends Error {
  public readonly result: AccountLinkTransactionError;

  constructor(result: AccountLinkTransactionError) {
    super(result.errorCode);
    this.name = 'StructuredAccountLinkTransactionError';
    this.result = result;
  }
}

function makeAccountLinkError(
  httpStatus: AccountLinkTransactionError['httpStatus'],
  errorCode: AccountLinkTransactionErrorCode,
  message: string
): AccountLinkTransactionError {
  return {
    ok: false,
    httpStatus,
    errorCode,
    rolledBack: true,
    message
  };
}

function mapAccountLinkFirestoreError(err: unknown): AccountLinkTransactionError {
  if (err instanceof StructuredAccountLinkTransactionError) {
    return err.result;
  }
  const mapped = mapUnknownFirestoreError(err);
  if (mapped.ok === false) {
    return {
      ok: false,
      httpStatus: mapped.httpStatus as AccountLinkTransactionError['httpStatus'],
      errorCode: mapped.errorCode,
      rolledBack: true,
      message: mapped.message
    };
  }
  return makeAccountLinkError(
    500,
    'TRANSACTION_FAILED',
    'Muamala wa kuunganisha akaunti umeshindikana na mabadiliko yote yamefutwa kwa usalama.'
  );
}

function makeUnavailableError(message?: string): RegistryAtomicCommitError {
  return {
    ok: false,
    httpStatus: 503,
    errorCode: 'PERSISTENCE_UNAVAILABLE',
    rolledBack: true,
    message:
      message ||
      'Huduma ya kuhifadhi kumbukumbu za daftari haipatikani kwa sasa (PERSISTENCE_UNAVAILABLE).'
  };
}

function makeInvalidPayloadError(message: string): RegistryAtomicCommitError {
  return {
    ok: false,
    httpStatus: 400,
    errorCode: 'INVALID_PAYLOAD',
    rolledBack: true,
    message
  };
}

function makeConflictError(message: string): RegistryAtomicCommitError {
  return {
    ok: false,
    httpStatus: 409,
    errorCode: 'TRANSACTION_CONFLICT',
    rolledBack: true,
    message
  };
}

function makeNotFoundError(message: string): RegistryAtomicCommitError {
  return {
    ok: false,
    httpStatus: 404,
    errorCode: 'NOT_FOUND',
    rolledBack: true,
    message
  };
}

/**
 * Maps unexpected Firestore/gRPC errors into safe, redacted persistence responses
 * without ever exposing raw registration numbers, evidence references, or credentials.
 */
function mapUnknownFirestoreError(err: unknown): RegistryAtomicCommitResult {
  if (err instanceof DuplicateRegistrationTransactionError) {
    return err.conflict;
  }
  if (err instanceof StructuredTransactionError) {
    return err.result;
  }

  const rawCode = (err as any)?.code;
  const codeStr = typeof rawCode === 'string' ? rawCode.toLowerCase() : '';
  const codeNum = typeof rawCode === 'number' ? rawCode : null;
  const rawMsg = typeof (err as any)?.message === 'string' ? (err as any).message.toLowerCase() : '';

  // gRPC / Firestore unavailability, auth, quota, deadline, or network outage -> 503 PERSISTENCE_UNAVAILABLE
  if (
    codeNum === 14 || // UNAVAILABLE
    codeNum === 4 || // DEADLINE_EXCEEDED
    codeNum === 16 || // UNAUTHENTICATED
    codeNum === 7 || // PERMISSION_DENIED
    codeNum === 8 || // RESOURCE_EXHAUSTED
    codeStr.includes('unavailable') ||
    codeStr.includes('deadline-exceeded') ||
    codeStr.includes('unauthenticated') ||
    codeStr.includes('permission-denied') ||
    codeStr.includes('resource-exhausted') ||
    rawMsg.includes('could not load the default credentials') ||
    rawMsg.includes('econnrefused') ||
    rawMsg.includes('etimedout') ||
    rawMsg.includes('network') ||
    rawMsg.includes('unavailable')
  ) {
    return makeUnavailableError(
      'Muunganisho wa hifadhidata ya daftari (Firestore Admin) haupatikani kwa sasa. Hakuna mabadiliko yaliyohifadhiwa.'
    );
  }

  // Transaction contention / ABORTED -> 409 TRANSACTION_CONFLICT
  if (
    codeNum === 10 || // ABORTED
    codeNum === 6 || // ALREADY_EXISTS
    codeStr.includes('aborted') ||
    codeStr.includes('already-exists') ||
    codeStr.includes('failed-precondition')
  ) {
    return makeConflictError(
      'Mgongano wa muamala wa hifadhidata umetokea; mabadiliko yote yamefutwa kwa usalama. Tafadhali jaribu tena.'
    );
  }

  return {
    ok: false,
    httpStatus: 500,
    errorCode: 'TRANSACTION_FAILED',
    rolledBack: true,
    message:
      'Muamala wa kuhifadhi kumbukumbu za daftari umeshindikana na mabadiliko yote yamefutwa kwa usalama.'
  };
}

/**
 * Clones a document for Firestore storage while stripping `undefined` values
 * and excluding forbidden fields.
 */
function sanitizeFirestorePayload(
  obj: Record<string, any>,
  forbiddenFields?: Set<string>
): Record<string, any> {
  const clean: Record<string, any> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value === undefined) continue;
    if (forbiddenFields && forbiddenFields.has(key)) continue;
    if (Array.isArray(value)) {
      clean[key] = value.map((item) =>
        item && typeof item === 'object' && !(item instanceof Date)
          ? sanitizeFirestorePayload(item as Record<string, any>)
          : item
      );
    } else if (value && typeof value === 'object' && !(value instanceof Date)) {
      clean[key] = sanitizeFirestorePayload(value as Record<string, any>);
    } else {
      clean[key] = value;
    }
  }
  return clean;
}

function validateUniqueKeyDocumentConsistency(params: {
  uniqueKey: ProfessionalUniqueRegistryKey;
  professional: ProfessionalRegistryRecord;
}): RegistryAtomicCommitError | null {
  const { uniqueKey, professional } = params;

  const forbidden = findForbiddenUniqueKeyFields(
    uniqueKey as unknown as Record<string, unknown>
  );
  if (forbidden.length > 0) {
    return makeInvalidPayloadError(
      'Rekodi ya unique registry key hairuhusiwi kuwa na taarifa binafsi au namba ghafi ya usajili.'
    );
  }

  if (uniqueKey.professionalId !== professional.professionalId) {
    return makeInvalidPayloadError(
      'professionalId ya unique registry key hailingani na rekodi ya mtaalamu.'
    );
  }

  if (
    !professional.verificationAuthority ||
    !professional.authorityRegistrationNumber
  ) {
    return makeInvalidPayloadError(
      'Mamlaka ya uthibitishaji na namba ya usajili zinahitajika kuthibitisha unique registry key.'
    );
  }

  if (
    !isStandardProfessionalCategory(professional.professionalCategory) ||
    !isAuthorityCompatibleWithCategory(
      professional.verificationAuthority,
      professional.professionalCategory
    )
  ) {
    return makeInvalidPayloadError(
      'Kategoria ya mtaalamu na mamlaka ya uthibitishaji haziendani.'
    );
  }

  const recomputed = generateProfessionalUniqueRegistryKey({
    verificationAuthority: professional.verificationAuthority,
    professionalCategory: professional.professionalCategory,
    authorityRegistrationNumber: professional.authorityRegistrationNumber
  });

  if (recomputed.ok === false) {
    return makeInvalidPayloadError(
      'Taarifa za utambulisho wa usajili hazikukidhi viwango vya canonical key.'
    );
  }

  if (
    uniqueKey.keyId !== recomputed.documentId ||
    uniqueKey.keyHash !== recomputed.keyHash ||
    uniqueKey.verificationAuthority !== recomputed.verificationAuthority ||
    uniqueKey.professionalCategory !== recomputed.professionalCategory ||
    uniqueKey.status !== 'ACTIVE'
  ) {
    return makeInvalidPayloadError(
      'Unique registry key hailingani na kategoria, mamlaka, na namba ya usajili ya mtaalamu.'
    );
  }

  return null;
}

function computeCanonicalKeyIdIfPresent(
  record: Partial<ProfessionalRegistryRecord> | null | undefined
): string | null {
  if (
    !record ||
    !record.verificationAuthority ||
    !record.authorityRegistrationNumber ||
    !isStandardProfessionalCategory(record.professionalCategory)
  ) {
    return null;
  }
  const generated = generateProfessionalUniqueRegistryKey({
    verificationAuthority: record.verificationAuthority,
    professionalCategory: record.professionalCategory,
    authorityRegistrationNumber: record.authorityRegistrationNumber
  });
  return generated.ok ? generated.documentId : null;
}

// ============================================================================
// 3. DURABLE FIREBASE ADMIN FIRESTORE PERSISTENCE ADAPTER
// ============================================================================

export interface DaktariFirestoreAdminAdapterOptions {
  firestore: AdminFirestoreClientLike | null;
  projectId?: string | null;
  mode?: 'EMULATOR' | 'ADC_CREDENTIALS_FILE' | 'CLOUD_RUNTIME_ADC' | 'INJECTED_CLIENT' | 'UNAVAILABLE';
}

export class DaktariFirestoreAdminPersistenceAdapter
  implements DurableDaktariRegistryPersistenceContract
{
  public readonly mode = 'SERVER_ONLY_DURABLE_ADAPTER' as const;
  private readonly firestore: AdminFirestoreClientLike | null;
  private readonly runtimeMode: string;
  private readonly projectId: string | null;

  constructor(options: DaktariFirestoreAdminAdapterOptions) {
    this.firestore = options.firestore ?? null;
    this.projectId = options.projectId ?? null;
    this.runtimeMode = options.mode ?? (this.firestore ? 'INJECTED_CLIENT' : 'UNAVAILABLE');
  }

  public isReady(): boolean {
    return Boolean(
      this.firestore &&
        typeof this.firestore.doc === 'function' &&
        typeof this.firestore.runTransaction === 'function'
    );
  }

  public getRuntimeDiagnostics(): {
    ready: boolean;
    runtimeMode: string;
    projectId: string | null;
  } {
    return {
      ready: this.isReady(),
      runtimeMode: this.runtimeMode,
      projectId: this.projectId
    };
  }

  public async checkUniqueRegistrationConflict(
    keyId: string,
    excludeProfessionalId?: string | null
  ): Promise<DuplicateRegistrationConflict | null> {
    if (!this.isReady() || !this.firestore) {
      return null;
    }
    if (typeof keyId !== 'string' || !/^[a-f0-9]{64}$/.test(keyId.trim())) {
      return null;
    }
    const ref = this.firestore.doc(
      buildProfessionalUniqueRegistryKeyDocumentPath(keyId.trim())
    );
    const snap = await ref.get();
    if (!snap.exists) {
      return null;
    }
    const existing = snap.data() as ProfessionalUniqueRegistryKey | undefined;
    if (!existing || existing.status === 'RELEASED') {
      return null;
    }
    if (excludeProfessionalId && existing.professionalId === excludeProfessionalId) {
      return null;
    }
    return buildDuplicateRegistrationConflict({
      existingKey: {
        keyId: existing.keyId || keyId.trim(),
        professionalId: existing.professionalId,
        verificationAuthority: existing.verificationAuthority,
        professionalCategory: existing.professionalCategory
      }
    });
  }

  /**
   * Atomically creates a professional registry record with its private credentials,
   * append-only audit event, and (when authority+regNumber are present) unique registration key
   * inside a single Firestore transaction.
   */
  public async createProfessionalAtomically(
    input: RegistryAtomicCreateInput
  ): Promise<RegistryAtomicCommitResult> {
    if (!this.isReady() || !this.firestore) {
      return makeUnavailableError();
    }

    if (!input || typeof input !== 'object' || !input.professional || !input.auditEvent) {
      return makeInvalidPayloadError('Taarifa kamili za kuunda rekodi ya mtaalamu zinahitajika.');
    }

    const { professional, credentials, auditEvent } = input;
    let uniqueRegistryKey = input.uniqueRegistryKey ?? null;

    // 1. Validate IDs
    if (!professional.professionalId || !VALID_DOC_ID_REGEX.test(professional.professionalId)) {
      return makeInvalidPayloadError('professionalId si sahihi.');
    }
    if (!auditEvent.eventId || !VALID_DOC_ID_REGEX.test(auditEvent.eventId)) {
      return makeInvalidPayloadError('auditEvent.eventId si sahihi.');
    }
    if (auditEvent.professionalId !== professional.professionalId) {
      return makeInvalidPayloadError('auditEvent.professionalId hailingani na professionalId.');
    }
    if (!auditEvent.actorAdminUid || !VALID_DOC_ID_REGEX.test(auditEvent.actorAdminUid)) {
      return makeInvalidPayloadError('Verified server-side actorAdminUid inahitajika.');
    }

    // 2. Enforce strict initial governance invariants (client cannot pre-verify, activate, or set subscription)
    if (
      professional.verificationStatus !== 'UNVERIFIED' ||
      professional.registrationStatus !== 'DRAFT' ||
      professional.verificationEvidenceStatus !== 'NOT_PROVIDED' ||
      professional.verifiedByAdminUid !== null ||
      professional.verifiedAt !== null ||
      (professional.platformSubscriptionStatus !== undefined &&
        professional.platformSubscriptionStatus !== 'NONE') ||
      (professional.platformSubscriptionExpiresAt !== undefined &&
        professional.platformSubscriptionExpiresAt !== null)
    ) {
      return makeInvalidPayloadError(
        'Rekodi mpya hairuhusiwi kuanza ikiwa imethibitishwa, hai, au na usajili wa jukwaa (must be DRAFT / UNVERIFIED / NOT_PROVIDED / NONE).'
      );
    }

    // 2a. Phase 1D Step 2/2A: Enforce unlinked initial state on create (only dedicated linking transactions may bind userId)
    if (
      (professional.userId !== undefined && professional.userId !== null) ||
      (professional.accountLinkStatus !== undefined &&
        professional.accountLinkStatus !== 'UNLINKED') ||
      (professional.accountLinkedAt !== undefined && professional.accountLinkedAt !== null) ||
      (professional.accountLinkMethod !== undefined && professional.accountLinkMethod !== null) ||
      (professional.accountLinkedByActorUid !== undefined &&
        professional.accountLinkedByActorUid !== null) ||
      (professional.activeLinkTokenId !== undefined &&
        professional.activeLinkTokenId !== null) ||
      (professional.activeLinkTokenHash !== undefined &&
        professional.activeLinkTokenHash !== null)
    ) {
      return makeInvalidPayloadError(
        'Rekodi mpya ya mtaalamu haiwezi kuundwa ikiwa tayari imeunganishwa na akaunti ya mtumiaji (userId must be null on create).'
      );
    }

    // 2b. Newly created DRAFT/UNVERIFIED records must NEVER publish a public projection
    if (input.publicProjectionSync && input.publicProjectionSync.action === 'UPSERT') {
      return makeInvalidPayloadError(
        'Rekodi mpya (DRAFT/UNVERIFIED) haiwezi kuchapishwa kwenye public directory projection.'
      );
    }

    // 3. Validate private credentials document presence & linkage
    if (!credentials || credentials.professionalId !== professional.professionalId) {
      return makeInvalidPayloadError(
        'Rekodi ya private credentials inayolingana na professionalId inahitajika wakati wa kuunda mtaalamu.'
      );
    }

    // 4. Validate audit event contract
    const auditValidation = validateRegistryAuditEvent(auditEvent);
    if (!auditValidation.valid) {
      return makeInvalidPayloadError('Muundo wa rekodi ya ukaguzi (auditEvent) si sahihi.');
    }

    // 5. Validate category, authority, registration number & unique key consistency
    if (!isStandardProfessionalCategory(professional.professionalCategory)) {
      return makeInvalidPayloadError('Kategoria ya mtaalamu si sahihi.');
    }

    const hasAuthority = Boolean(
      typeof professional.verificationAuthority === 'string' &&
        professional.verificationAuthority.trim()
    );
    const hasRegNumber = Boolean(
      typeof professional.authorityRegistrationNumber === 'string' &&
        professional.authorityRegistrationNumber.trim()
    );

    if (hasRegNumber && !hasAuthority) {
      return makeInvalidPayloadError(
        'Mamlaka ya uthibitishaji (verificationAuthority) inahitajika pamoja na namba ya usajili.'
      );
    }

    if (hasAuthority && hasRegNumber) {
      if (!uniqueRegistryKey) {
        return makeInvalidPayloadError(
          'Unique registry key inahitajika wakati mamlaka na namba ya usajili vimetolewa.'
        );
      }
      const keyErr = validateUniqueKeyDocumentConsistency({ uniqueKey: uniqueRegistryKey, professional });
      if (keyErr) return keyErr;
    } else if (uniqueRegistryKey) {
      const keyErr = validateUniqueKeyDocumentConsistency({ uniqueKey: uniqueRegistryKey, professional });
      if (keyErr) return keyErr;
    }

    const profRef = this.firestore.doc(
      buildProfessionalDocumentPath(professional.professionalId)
    );
    const credRef = this.firestore.doc(
      buildProfessionalCredentialsDocumentPath(professional.professionalId)
    );
    const auditRef = this.firestore.doc(
      buildProfessionalRegistryAuditDocumentPath(auditEvent.eventId)
    );
    const uniqueKeyRef = uniqueRegistryKey
      ? this.firestore.doc(
          buildProfessionalUniqueRegistryKeyDocumentPath(uniqueRegistryKey.keyId)
        )
      : null;

    const sanitizedProf = sanitizeFirestorePayload(
      professional as unknown as Record<string, any>,
      FORBIDDEN_PROFESSIONAL_DOC_FIELDS
    );
    const sanitizedCred = sanitizeFirestorePayload(
      credentials as unknown as Record<string, any>
    );
    const sanitizedAudit = sanitizeFirestorePayload(
      auditEvent as unknown as Record<string, any>
    );
    const sanitizedUniqueKey = uniqueRegistryKey
      ? sanitizeFirestorePayload(uniqueRegistryKey as unknown as Record<string, any>)
      : null;

    try {
      const committedAt = new Date().toISOString();

      await this.firestore.runTransaction(async (tx) => {
        // READ PHASE (all reads before any writes, strictly inside transaction)
        const profSnap = await tx.get(profRef);
        const credSnap = await tx.get(credRef);
        const auditSnap = await tx.get(auditRef);
        const uniqueKeySnap = uniqueKeyRef ? await tx.get(uniqueKeyRef) : null;

        // AUTHORITATIVE IN-TRANSACTION CHECKS
        if (uniqueKeySnap && uniqueKeySnap.exists) {
          const existingKey = uniqueKeySnap.data() as ProfessionalUniqueRegistryKey | undefined;
          if (!existingKey || existingKey.status !== 'RELEASED') {
            throw new DuplicateRegistrationTransactionError(
              buildDuplicateRegistrationConflict({
                existingKey: {
                  keyId: existingKey?.keyId || uniqueRegistryKey!.keyId,
                  professionalId: existingKey?.professionalId || 'unknown',
                  verificationAuthority:
                    existingKey?.verificationAuthority || uniqueRegistryKey!.verificationAuthority,
                  professionalCategory:
                    existingKey?.professionalCategory || uniqueRegistryKey!.professionalCategory
                }
              })
            );
          }
        }

        if (profSnap.exists) {
          throw new StructuredTransactionError(
            makeConflictError('professionalId tayari inatumika na rekodi nyingine.')
          );
        }

        if (credSnap.exists) {
          throw new StructuredTransactionError(
            makeConflictError('Rekodi ya private credentials kwa professionalId hii tayari ipo.')
          );
        }

        if (auditSnap.exists) {
          throw new StructuredTransactionError(
            makeConflictError('auditEventId tayari imetumika (audit log ni append-only).')
          );
        }

        // ATOMIC WRITE PHASE (all documents committed together or none at all)
        tx.set(profRef, sanitizedProf);
        tx.set(credRef, sanitizedCred);
        tx.set(auditRef, sanitizedAudit);
        if (uniqueKeyRef && sanitizedUniqueKey) {
          tx.set(uniqueKeyRef, sanitizedUniqueKey);
        }
      });

      return {
        ok: true,
        committedAt,
        professionalId: professional.professionalId,
        auditEventId: auditEvent.eventId,
        uniqueKeyId: uniqueRegistryKey?.keyId ?? null
      };
    } catch (err) {
      return mapUnknownFirestoreError(err);
    }
  }

  /**
   * Atomically updates an existing professional record, optional private credentials,
   * append-only audit event, and (when registration identity changes) releases the old
   * unique key and reserves the new unique key within a single Firestore transaction.
   */
  public async updateProfessionalAtomically(
    input: RegistryAtomicUpdateInput
  ): Promise<RegistryAtomicCommitResult> {
    if (!this.isReady() || !this.firestore) {
      return makeUnavailableError();
    }

    if (!input || typeof input !== 'object' || !input.professional || !input.auditEvent) {
      return makeInvalidPayloadError('Taarifa kamili za kuhariri rekodi ya mtaalamu zinahitajika.');
    }

    const {
      professional,
      credentials,
      auditEvent,
      uniqueRegistryKeyTransition,
      publicProjectionSync
    } = input;

    if (!professional.professionalId || !VALID_DOC_ID_REGEX.test(professional.professionalId)) {
      return makeInvalidPayloadError('professionalId si sahihi.');
    }
    if (!auditEvent.eventId || !VALID_DOC_ID_REGEX.test(auditEvent.eventId)) {
      return makeInvalidPayloadError('auditEvent.eventId si sahihi.');
    }
    if (auditEvent.professionalId !== professional.professionalId) {
      return makeInvalidPayloadError('auditEvent.professionalId hailingani na professionalId.');
    }
    if (!auditEvent.actorAdminUid || !VALID_DOC_ID_REGEX.test(auditEvent.actorAdminUid)) {
      return makeInvalidPayloadError('Verified server-side actorAdminUid inahitajika.');
    }
    if (credentials && credentials.professionalId !== professional.professionalId) {
      return makeInvalidPayloadError('credentials.professionalId hailingani na professionalId.');
    }

    const auditValidation = validateRegistryAuditEvent(auditEvent);
    if (!auditValidation.valid) {
      return makeInvalidPayloadError('Muundo wa rekodi ya ukaguzi (auditEvent) si sahihi.');
    }

    if (!isStandardProfessionalCategory(professional.professionalCategory)) {
      return makeInvalidPayloadError('Kategoria ya mtaalamu si sahihi.');
    }

    // Validate public projection payload strictly before starting transaction
    let sanitizedPublicProjection: Record<string, any> | null = null;
    if (publicProjectionSync && publicProjectionSync.action === 'UPSERT') {
      const projValidation = validatePublicDirectoryProjectionDocument(
        publicProjectionSync.projection
      );
      if (
        !projValidation.valid ||
        publicProjectionSync.projection.professionalId !== professional.professionalId
      ) {
        return makeInvalidPayloadError(
          'Muundo wa public directory projection si sahihi au una fields zisizoruhusiwa.'
        );
      }
      sanitizedPublicProjection = sanitizeFirestorePayload(
        publicProjectionSync.projection as unknown as Record<string, any>
      );
    }

    const releasePreviousKeyId =
      typeof uniqueRegistryKeyTransition?.releasePreviousKeyId === 'string' &&
      uniqueRegistryKeyTransition.releasePreviousKeyId.trim()
        ? uniqueRegistryKeyTransition.releasePreviousKeyId.trim()
        : null;

    const reserveNewKey = uniqueRegistryKeyTransition?.reserveNewKey ?? null;

    if (reserveNewKey) {
      const keyErr = validateUniqueKeyDocumentConsistency({
        uniqueKey: reserveNewKey,
        professional
      });
      if (keyErr) return keyErr;
    }

    const profRef = this.firestore.doc(
      buildProfessionalDocumentPath(professional.professionalId)
    );
    const credRef = credentials
      ? this.firestore.doc(
          buildProfessionalCredentialsDocumentPath(professional.professionalId)
        )
      : null;
    const auditRef = this.firestore.doc(
      buildProfessionalRegistryAuditDocumentPath(auditEvent.eventId)
    );
    const releaseKeyRef =
      releasePreviousKeyId && releasePreviousKeyId !== reserveNewKey?.keyId
        ? this.firestore.doc(
            buildProfessionalUniqueRegistryKeyDocumentPath(releasePreviousKeyId)
          )
        : null;
    const reserveKeyRef = reserveNewKey
      ? this.firestore.doc(
          buildProfessionalUniqueRegistryKeyDocumentPath(reserveNewKey.keyId)
        )
      : null;
    const publicProjRef = publicProjectionSync
      ? this.firestore.doc(
          buildPublicDirectoryProfessionalDocumentPath(professional.professionalId)
        )
      : null;

    const sanitizedProf = sanitizeFirestorePayload(
      professional as unknown as Record<string, any>,
      FORBIDDEN_PROFESSIONAL_DOC_FIELDS
    );
    const sanitizedCred = credentials
      ? sanitizeFirestorePayload(credentials as unknown as Record<string, any>)
      : null;
    const sanitizedAudit = sanitizeFirestorePayload(
      auditEvent as unknown as Record<string, any>
    );
    const sanitizedReserveKey = reserveNewKey
      ? sanitizeFirestorePayload(reserveNewKey as unknown as Record<string, any>)
      : null;

    try {
      const committedAt = new Date().toISOString();

      await this.firestore.runTransaction(async (tx) => {
        // READ PHASE
        const profSnap = await tx.get(profRef);
        const auditSnap = await tx.get(auditRef);
        const releaseKeySnap = releaseKeyRef ? await tx.get(releaseKeyRef) : null;
        const reserveKeySnap = reserveKeyRef ? await tx.get(reserveKeyRef) : null;
        const publicProjSnap =
          publicProjRef && publicProjectionSync?.action === 'DELETE'
            ? await tx.get(publicProjRef)
            : null;

        // AUTHORITATIVE IN-TRANSACTION CHECKS
        if (!profSnap.exists) {
          throw new StructuredTransactionError(
            makeNotFoundError('Rekodi ya mtaalamu haikupatikana kwenye hifadhidata.')
          );
        }

        if (auditSnap.exists) {
          throw new StructuredTransactionError(
            makeConflictError('auditEventId tayari imetumika (audit log ni append-only).')
          );
        }

        const existingProf = profSnap.data() as ProfessionalRegistryRecord;

        // Optional optimistic concurrency timestamp check
        if (
          input.expectedPreviousUpdatedAt !== undefined &&
          input.expectedPreviousUpdatedAt !== null &&
          String(existingProf.updatedAt) !== String(input.expectedPreviousUpdatedAt)
        ) {
          throw new StructuredTransactionError(
            makeConflictError(
              'Rekodi imebadilishwa na mchakato mwingine; tafadhali pakia upya na ujaribu tena.'
            )
          );
        }

        // Defense-in-depth governance transition guards:
        // Block unauthorized mutations to verification, subscription, or admin approval via plain profile update
        const eventType = auditEvent.eventType;
        if (
          professional.verificationStatus !== existingProf.verificationStatus &&
          !GOVERNANCE_RESET_OR_REVIEW_EVENT_TYPES.has(eventType)
        ) {
          throw new StructuredTransactionError(
            makeInvalidPayloadError(
              'Mabadiliko ya verificationStatus hayaruhusiwi kupitia sasisho la kawaida la wasifu.'
            )
          );
        }

        if (
          professional.verificationStatus === 'VERIFIED' &&
          existingProf.verificationStatus !== 'VERIFIED' &&
          !VERIFICATION_GRANT_EVENT_TYPES.has(eventType)
        ) {
          throw new StructuredTransactionError(
            makeInvalidPayloadError(
              'Hali ya VERIFIED haiwezi kuwekwa bila tukio rasmi la uthibitishaji wa msimamizi.'
            )
          );
        }

        if (
          professional.verifiedByAdminUid !== existingProf.verifiedByAdminUid &&
          professional.verifiedByAdminUid !== null &&
          !VERIFICATION_GRANT_EVENT_TYPES.has(eventType)
        ) {
          throw new StructuredTransactionError(
            makeInvalidPayloadError(
              'verifiedByAdminUid haiwezi kubadilishwa kupitia sasisho la kawaida.'
            )
          );
        }

        if (
          professional.verificationEvidenceStatus === 'ACCEPTED' &&
          existingProf.verificationEvidenceStatus !== 'ACCEPTED' &&
          !EVIDENCE_ACCEPT_EVENT_TYPES.has(eventType)
        ) {
          throw new StructuredTransactionError(
            makeInvalidPayloadError(
              'verificationEvidenceStatus haiwezi kuwa ACCEPTED kupitia sasisho la kawaida.'
            )
          );
        }

        if (
          professional.platformSubscriptionStatus !== existingProf.platformSubscriptionStatus ||
          String(professional.platformSubscriptionExpiresAt ?? '') !==
            String(existingProf.platformSubscriptionExpiresAt ?? '')
        ) {
          throw new StructuredTransactionError(
            makeInvalidPayloadError(
              'Hali ya platformSubscriptionStatus haiwezi kubadilishwa kupitia sasisho la kawaida la daftari.'
            )
          );
        }

        // Phase 1D Step 2/2A Defense-in-Depth:
        // Generic profile/governance updates must NEVER mutate authoritative account-linking fields.
        // Only dedicated atomic linking/unlinking transaction methods may modify userId or link metadata.
        const existingLinkNorm = normalizeProfessionalLinkingMetadata(existingProf);
        const nextLinkNorm = normalizeProfessionalLinkingMetadata(professional);
        if (
          existingLinkNorm.userId !== nextLinkNorm.userId ||
          existingLinkNorm.accountLinkStatus !== nextLinkNorm.accountLinkStatus ||
          String(existingLinkNorm.accountLinkedAt ?? '') !==
            String(nextLinkNorm.accountLinkedAt ?? '') ||
          String(existingLinkNorm.accountUnlinkedAt ?? '') !==
            String(nextLinkNorm.accountUnlinkedAt ?? '') ||
          existingLinkNorm.accountLinkMethod !== nextLinkNorm.accountLinkMethod ||
          existingLinkNorm.accountLinkedByActorUid !== nextLinkNorm.accountLinkedByActorUid ||
          existingLinkNorm.activeLinkTokenId !== nextLinkNorm.activeLinkTokenId ||
          existingLinkNorm.activeLinkTokenHash !== nextLinkNorm.activeLinkTokenHash
        ) {
          throw new StructuredTransactionError(
            makeInvalidPayloadError(
              'Taarifa za kuunganisha akaunti (userId/accountLinkStatus) haziwezi kubadilishwa kupitia sasisho la kawaida la daftari.'
            )
          );
        }

        // Guard against silent uncoordinated registration identity changes
        const existingKeyId = computeCanonicalKeyIdIfPresent(existingProf);
        const nextKeyId = computeCanonicalKeyIdIfPresent(professional);

        if (existingKeyId !== nextKeyId) {
          // Verified records must NEVER keep VERIFIED status if registration identity changes
          if (
            existingProf.verificationStatus === 'VERIFIED' &&
            professional.verificationStatus === 'VERIFIED'
          ) {
            throw new StructuredTransactionError(
              makeInvalidPayloadError(
                'Utambulisho wa usajili wa mtaalamu aliyethibitishwa hauwezi kubadilishwa bila kuweka upya uthibitisho.'
              )
            );
          }

          // Require explicit uniqueRegistryKeyTransition matching the exact identity change
          if (existingKeyId && releasePreviousKeyId !== existingKeyId) {
            throw new StructuredTransactionError(
              makeInvalidPayloadError(
                'Mabadiliko ya kimyakimya ya utambulisho wa usajili hayaruhusiwi bila kuachilia unique key ya zamani.'
              )
            );
          }
          if (nextKeyId && reserveNewKey?.keyId !== nextKeyId) {
            throw new StructuredTransactionError(
              makeInvalidPayloadError(
                'Mabadiliko ya kimyakimya ya utambulisho wa usajili hayaruhusiwi bila kusajili unique key mpya.'
              )
            );
          }
        }

        // Validate ownership of previous key before releasing
        let releasedKeyDoc: Record<string, any> | null = null;
        if (releaseKeyRef && releaseKeySnap && releaseKeySnap.exists) {
          const prevKeyData = releaseKeySnap.data() as ProfessionalUniqueRegistryKey;
          if (
            prevKeyData.status !== 'RELEASED' &&
            prevKeyData.professionalId !== professional.professionalId
          ) {
            throw new StructuredTransactionError(
              makeConflictError(
                'Unique registry key ya zamani inamilikiwa na rekodi tofauti ya mtaalamu.'
              )
            );
          }
          releasedKeyDoc = sanitizeFirestorePayload({
            ...prevKeyData,
            status: 'RELEASED',
            updatedAt: committedAt,
            updatedByAdminUid: auditEvent.actorAdminUid
          });
        }

        // Check duplicate conflict for new unique key strictly inside the transaction
        if (reserveKeyRef && reserveKeySnap && reserveKeySnap.exists) {
          const existingTargetKey = reserveKeySnap.data() as ProfessionalUniqueRegistryKey | undefined;
          if (
            existingTargetKey &&
            existingTargetKey.status !== 'RELEASED' &&
            existingTargetKey.professionalId !== professional.professionalId
          ) {
            throw new DuplicateRegistrationTransactionError(
              buildDuplicateRegistrationConflict({
                existingKey: {
                  keyId: existingTargetKey.keyId || reserveNewKey!.keyId,
                  professionalId: existingTargetKey.professionalId,
                  verificationAuthority:
                    existingTargetKey.verificationAuthority || reserveNewKey!.verificationAuthority,
                  professionalCategory:
                    existingTargetKey.professionalCategory || reserveNewKey!.professionalCategory
                }
              })
            );
          }
        }

        // ATOMIC WRITE PHASE (internal registry + credentials + audit + unique keys + public projection)
        tx.set(profRef, sanitizedProf);
        if (credRef && sanitizedCred) {
          tx.set(credRef, sanitizedCred);
        }
        tx.set(auditRef, sanitizedAudit);
        if (releaseKeyRef && releasedKeyDoc) {
          tx.set(releaseKeyRef, releasedKeyDoc);
        }
        if (reserveKeyRef && sanitizedReserveKey) {
          tx.set(reserveKeyRef, sanitizedReserveKey);
        }
        if (publicProjRef && publicProjectionSync) {
          if (publicProjectionSync.action === 'UPSERT' && sanitizedPublicProjection) {
            tx.set(publicProjRef, sanitizedPublicProjection);
          } else if (publicProjectionSync.action === 'DELETE' && publicProjSnap?.exists) {
            if (typeof tx.delete !== 'function') {
              throw new StructuredTransactionError(
                makeUnavailableError(
                  'Muamala wa kufuta public directory projection hauwezi kutekelezwa (tx.delete haipatikani).'
                )
              );
            }
            tx.delete(publicProjRef);
          }
        }
      });

      return {
        ok: true,
        committedAt,
        professionalId: professional.professionalId,
        auditEventId: auditEvent.eventId,
        uniqueKeyId: reserveNewKey?.keyId ?? null
      };
    } catch (err) {
      return mapUnknownFirestoreError(err);
    }
  }

  public async getProfessionalById(
    professionalId: string
  ): Promise<ProfessionalRegistryRecord | null> {
    if (!this.isReady() || !this.firestore || !VALID_DOC_ID_REGEX.test(professionalId)) {
      return null;
    }
    const snap = await this.firestore.doc(buildProfessionalDocumentPath(professionalId)).get();
    return snap.exists ? (snap.data() as ProfessionalRegistryRecord) : null;
  }

  public async getCredentialsByProfessionalId(
    professionalId: string
  ): Promise<PrivateProfessionalCredentialsDocument | null> {
    if (!this.isReady() || !this.firestore || !VALID_DOC_ID_REGEX.test(professionalId)) {
      return null;
    }
    const snap = await this.firestore
      .doc(buildProfessionalCredentialsDocumentPath(professionalId))
      .get();
    return snap.exists ? (snap.data() as PrivateProfessionalCredentialsDocument) : null;
  }

  public async getUniqueRegistryKeyById(
    keyId: string
  ): Promise<ProfessionalUniqueRegistryKey | null> {
    if (!this.isReady() || !this.firestore || !/^[a-f0-9]{64}$/.test(keyId)) {
      return null;
    }
    const snap = await this.firestore
      .doc(buildProfessionalUniqueRegistryKeyDocumentPath(keyId))
      .get();
    return snap.exists ? (snap.data() as ProfessionalUniqueRegistryKey) : null;
  }

  public async getPublicDirectoryProjectionById(
    professionalId: string
  ): Promise<PublicDirectoryProfessionalDocument | null> {
    if (!this.isReady() || !this.firestore || !VALID_DOC_ID_REGEX.test(professionalId)) {
      return null;
    }
    const snap = await this.firestore
      .doc(buildPublicDirectoryProfessionalDocumentPath(professionalId))
      .get();
    if (!snap.exists) return null;
    const data = snap.data() as PublicDirectoryProfessionalDocument | undefined;
    if (!data) return null;
    const validation = validatePublicDirectoryProjectionDocument(data);
    return validation.valid ? data : null;
  }

  /**
   * Cursor-paginated read of `/publicDirectoryProfessionals` used solely for
   * server-side stale-projection cleanup during hydration/reconciliation.
   */
  public async listPublicDirectoryProjectionsPaginated(
    options?: RegistryPaginationOptions
  ): Promise<RegistryPaginatedResult<PublicDirectoryProfessionalDocument>> {
    if (
      !this.isReady() ||
      !this.firestore ||
      typeof this.firestore.collection !== 'function'
    ) {
      throw new StructuredTransactionError(
        makeUnavailableError(
          'Hifadhidata ya Firestore Admin haipatikani kwa ajili ya kupakia /publicDirectoryProfessionals.'
        )
      );
    }

    const pageSize = Math.min(Math.max(Math.floor(Number(options?.pageSize) || 200), 1), 500);
    let query = this.firestore
      .collection(DAKTARI_PUBLIC_DIRECTORY_COLLECTION)
      .orderBy('__name__')
      .limit(pageSize + 1);

    if (options?.cursor !== undefined && options?.cursor !== null) {
      query = query.startAfter(options.cursor);
    }

    const snap = await query.get();
    const docs = Array.isArray(snap.docs) ? snap.docs : [];
    const hasMore = docs.length > pageSize;
    const pageDocs = hasMore ? docs.slice(0, pageSize) : docs;

    const items = pageDocs.map((docSnap) => {
      const raw = (docSnap.data() || {}) as Record<string, any>;
      return {
        ...raw,
        professionalId:
          typeof raw.professionalId === 'string' && raw.professionalId.trim()
            ? raw.professionalId.trim()
            : docSnap.id
      } as PublicDirectoryProfessionalDocument;
    });

    return {
      items,
      nextCursor: hasMore ? pageDocs[pageDocs.length - 1] : null,
      hasMore
    };
  }

  /**
   * Transactionally upserts or deletes a single `/publicDirectoryProfessionals/{professionalId}`
   * document (used during authority changes, expiry sweeps, and hydration rebuilds).
   * Fails closed on validation error or Firestore failure without leaking private data.
   */
  public async syncPublicDirectoryProjectionAtomically(
    professionalId: string,
    sync: RegistryPublicProjectionSyncInput
  ): Promise<PublicProjectionSyncResult> {
    if (!this.isReady() || !this.firestore) {
      return {
        ok: false,
        httpStatus: 503,
        errorCode: 'PERSISTENCE_UNAVAILABLE',
        message: 'Huduma ya Firestore Admin haipatikani kwa kusasisha public directory projection.'
      };
    }

    if (!professionalId || !VALID_DOC_ID_REGEX.test(professionalId)) {
      return {
        ok: false,
        httpStatus: 400,
        errorCode: 'INVALID_PAYLOAD',
        message: 'professionalId si sahihi kwa public directory projection.'
      };
    }

    let sanitizedProj: Record<string, any> | null = null;
    if (sync.action === 'UPSERT') {
      const validation = validatePublicDirectoryProjectionDocument(sync.projection);
      if (!validation.valid || sync.projection.professionalId !== professionalId) {
        return {
          ok: false,
          httpStatus: 400,
          errorCode: 'INVALID_PAYLOAD',
          message: 'Public directory projection ina taarifa zisizoruhusiwa au zisizokidhi masharti.'
        };
      }
      sanitizedProj = sanitizeFirestorePayload(sync.projection as unknown as Record<string, any>);
    }

    const publicProjRef = this.firestore.doc(
      buildPublicDirectoryProfessionalDocumentPath(professionalId)
    );

    try {
      const committedAt = new Date().toISOString();
      let actionTaken: 'UPSERTED' | 'DELETED' | 'NOOP' = 'NOOP';

      await this.firestore.runTransaction(async (tx) => {
        const existingSnap = await tx.get(publicProjRef);
        if (sync.action === 'UPSERT' && sanitizedProj) {
          tx.set(publicProjRef, sanitizedProj);
          actionTaken = 'UPSERTED';
        } else if (sync.action === 'DELETE') {
          if (existingSnap.exists) {
            if (typeof tx.delete !== 'function') {
              throw new StructuredTransactionError(
                makeUnavailableError(
                  'Muamala wa kufuta public directory projection haupatikani.'
                )
              );
            }
            tx.delete(publicProjRef);
            actionTaken = 'DELETED';
          } else {
            actionTaken = 'NOOP';
          }
        }
      });

      return {
        ok: true,
        professionalId,
        action: actionTaken,
        committedAt
      };
    } catch (err) {
      const mapped = mapUnknownFirestoreError(err);
      if (mapped.ok === false) {
        return {
          ok: false,
          httpStatus:
            mapped.httpStatus === 404 ? 500 : (mapped.httpStatus as 400 | 409 | 500 | 503),
          errorCode:
            mapped.errorCode === 'PERSISTENCE_UNAVAILABLE'
              ? 'PERSISTENCE_UNAVAILABLE'
              : 'PROJECTION_SYNC_FAILED',
          message: 'Imeshindwa kusasisha public directory projection kwa usalama.'
        };
      }
      return {
        ok: false,
        httpStatus: 500,
        errorCode: 'PROJECTION_SYNC_FAILED',
        message: 'Imeshindwa kusasisha public directory projection kwa usalama.'
      };
    }
  }

  /**
   * Cursor-paginated authoritative read of `/professionals` for cold-start hydration.
   * Strips any forbidden private credential or unique-key fields and preserves
   * existing record statuses without mutating or promoting legacy/demo records.
   */
  public async listProfessionalsPaginated(
    options?: RegistryPaginationOptions
  ): Promise<RegistryPaginatedResult<ProfessionalRegistryRecord>> {
    if (
      !this.isReady() ||
      !this.firestore ||
      typeof this.firestore.collection !== 'function'
    ) {
      throw new StructuredTransactionError(
        makeUnavailableError(
          'Hifadhidata ya Firestore Admin haipatikani kwa ajili ya kupakia /professionals.'
        )
      );
    }

    const pageSize = Math.min(Math.max(Math.floor(Number(options?.pageSize) || 200), 1), 500);
    let query = this.firestore
      .collection(DAKTARI_REGISTRY_COLLECTIONS.PROFESSIONALS)
      .orderBy('__name__')
      .limit(pageSize + 1);

    if (options?.cursor !== undefined && options?.cursor !== null) {
      query = query.startAfter(options.cursor);
    }

    const snap = await query.get();
    const docs = Array.isArray(snap.docs) ? snap.docs : [];
    const hasMore = docs.length > pageSize;
    const pageDocs = hasMore ? docs.slice(0, pageSize) : docs;

    const items: ProfessionalRegistryRecord[] = pageDocs.map((docSnap) => {
      const raw = (docSnap.data() || {}) as Record<string, any>;
      const sanitized = sanitizeFirestorePayload(raw, FORBIDDEN_PROFESSIONAL_DOC_FIELDS);
      return {
        ...sanitized,
        professionalId:
          typeof sanitized.professionalId === 'string' && sanitized.professionalId.trim()
            ? sanitized.professionalId.trim()
            : docSnap.id
      } as ProfessionalRegistryRecord;
    });

    return {
      items,
      nextCursor: hasMore ? pageDocs[pageDocs.length - 1] : null,
      hasMore
    };
  }

  /**
   * Cursor-paginated authoritative read of `/verificationAuthorities` for cold-start hydration.
   * Preserves exact administrator-configured status (`ACTIVE` / `INACTIVE` / `UNCONFIGURED`).
   */
  public async listVerificationAuthoritiesPaginated(
    options?: RegistryPaginationOptions
  ): Promise<RegistryPaginatedResult<VerificationAuthorityConfig>> {
    if (
      !this.isReady() ||
      !this.firestore ||
      typeof this.firestore.collection !== 'function'
    ) {
      throw new StructuredTransactionError(
        makeUnavailableError(
          'Hifadhidata ya Firestore Admin haipatikani kwa ajili ya kupakia /verificationAuthorities.'
        )
      );
    }

    const pageSize = Math.min(Math.max(Math.floor(Number(options?.pageSize) || 100), 1), 500);
    let query = this.firestore
      .collection(DAKTARI_REGISTRY_COLLECTIONS.VERIFICATION_AUTHORITIES)
      .orderBy('__name__')
      .limit(pageSize + 1);

    if (options?.cursor !== undefined && options?.cursor !== null) {
      query = query.startAfter(options.cursor);
    }

    const snap = await query.get();
    const docs = Array.isArray(snap.docs) ? snap.docs : [];
    const hasMore = docs.length > pageSize;
    const pageDocs = hasMore ? docs.slice(0, pageSize) : docs;

    const items: VerificationAuthorityConfig[] = pageDocs.map((docSnap) => {
      const raw = (docSnap.data() || {}) as Record<string, any>;
      const sanitized = sanitizeFirestorePayload(raw);
      return {
        ...sanitized,
        authorityId:
          typeof sanitized.authorityId === 'string' && sanitized.authorityId.trim()
            ? sanitized.authorityId.trim()
            : docSnap.id
      } as VerificationAuthorityConfig;
    });

    return {
      items,
      nextCursor: hasMore ? pageDocs[pageDocs.length - 1] : null,
      hasMore
    };
  }

  /**
   * Safe, idempotent create-if-absent seeding of `/verificationAuthorities/{authorityId}`.
   *
   * Strict invariants:
   * 1. Runs inside a Firestore transaction (reads all target docs before writing).
   * 2. NEVER overwrites or modifies any existing authority document or admin-chosen status.
   * 3. Newly created authority documents ALWAYS start as `status: 'UNCONFIGURED'` (NEVER `'ACTIVE'`)
   *    with `officialReferenceUrl: null` and zero government partnership claims.
   * 4. Validates canonical authority codes and standard category compatibility before writing.
   */
  public async seedVerificationAuthoritiesIfAbsent(
    seeds: readonly VerificationAuthorityConfig[]
  ): Promise<AuthoritySeedingResult> {
    if (!this.isReady() || !this.firestore) {
      return {
        ok: false,
        httpStatus: 503,
        errorCode: 'PERSISTENCE_UNAVAILABLE',
        message: 'Huduma ya Firestore Admin haipatikani kwa ajili ya seeding ya mamlaka.'
      };
    }

    if (!Array.isArray(seeds) || seeds.length === 0) {
      return {
        ok: true,
        createdAuthorityIds: [],
        existingAuthorityIds: [],
        totalProcessed: 0
      };
    }

    // Deduplicate and validate seed definitions before starting transaction
    const preparedSeeds: Array<{
      authorityId: string;
      docRef: AdminFirestoreDocRefLike;
      payload: Record<string, any>;
    }> = [];
    const seenIds = new Set<string>();
    const nowIso = new Date().toISOString();

    for (const seed of seeds) {
      const canonicalId = normalizeCanonicalAuthorityCode(seed?.authorityId);
      if (!canonicalId) {
        return {
          ok: false,
          httpStatus: 400,
          errorCode: 'INVALID_PAYLOAD',
          message: 'Msimbo wa authorityId kwenye seed si sahihi.'
        };
      }
      if (seenIds.has(canonicalId)) continue;
      seenIds.add(canonicalId);

      if (
        !Array.isArray(seed.applicableCategories) ||
        seed.applicableCategories.length === 0 ||
        !seed.applicableCategories.every((cat) => isStandardProfessionalCategory(cat))
      ) {
        return {
          ok: false,
          httpStatus: 400,
          errorCode: 'INVALID_PAYLOAD',
          message: 'Kategoria za mamlaka kwenye seed lazima ziwe kategoria rasmi za mfumo.'
        };
      }

      // Enforce fail-closed non-active default status ('UNCONFIGURED') and null official URL
      const safeStatus = seed.status === 'INACTIVE' ? 'INACTIVE' : 'UNCONFIGURED';
      const safeDoc: VerificationAuthorityConfig = {
        authorityId: canonicalId,
        displayName: String(seed.displayName || canonicalId).trim(),
        displayNameSw: String(seed.displayNameSw || seed.displayName || canonicalId).trim(),
        authorityType: seed.authorityType,
        applicableCategories: [...seed.applicableCategories],
        requiresRegistrationNumber: seed.requiresRegistrationNumber !== false,
        requiresExpiryDate: seed.requiresExpiryDate !== false,
        officialReferenceUrl: null,
        status: safeStatus,
        seededBySystem: true,
        createdAt: nowIso,
        updatedAt: nowIso
      };

      preparedSeeds.push({
        authorityId: canonicalId,
        docRef: this.firestore.doc(buildVerificationAuthorityDocumentPath(canonicalId)),
        payload: sanitizeFirestorePayload(safeDoc as unknown as Record<string, any>)
      });
    }

    try {
      const createdAuthorityIds: string[] = [];
      const existingAuthorityIds: string[] = [];

      await this.firestore.runTransaction(async (tx) => {
        // READ PHASE FIRST (all reads before any writes)
        const snapshots = await Promise.all(
          preparedSeeds.map(async (item) => ({
            item,
            snap: await tx.get(item.docRef)
          }))
        );

        // WRITE PHASE: strictly create-if-absent (NEVER overwrite existing admin docs)
        for (const { item, snap } of snapshots) {
          if (snap.exists) {
            existingAuthorityIds.push(item.authorityId);
          } else {
            tx.set(item.docRef, item.payload);
            createdAuthorityIds.push(item.authorityId);
          }
        }
      });

      return {
        ok: true,
        createdAuthorityIds,
        existingAuthorityIds,
        totalProcessed: preparedSeeds.length
      };
    } catch (err) {
      const mapped = mapUnknownFirestoreError(err);
      if (mapped.ok === false) {
        return {
          ok: false,
          httpStatus:
            mapped.httpStatus === 404 ? 500 : (mapped.httpStatus as 400 | 409 | 500 | 503),
          errorCode: mapped.errorCode,
          message: mapped.message
        };
      }
      return {
        ok: false,
        httpStatus: 500,
        errorCode: 'TRANSACTION_FAILED',
        message: 'Seeding ya mamlaka za uthibitishaji imeshindikana.'
      };
    }
  }

  // ==========================================================================
  // PHASE 1D — STEP 2: ATOMIC ACCOUNT-LINKING & TOKEN TRANSACTIONS
  // ==========================================================================

  public async getAccountLinkByUserId(
    userId: string
  ): Promise<ProfessionalAccountLinkDocument | null> {
    if (!this.isReady() || !this.firestore || !VALID_DOC_ID_REGEX.test(userId)) {
      return null;
    }
    const snap = await this.firestore
      .doc(buildProfessionalAccountLinkDocumentPath(userId))
      .get();
    return snap.exists ? (snap.data() as ProfessionalAccountLinkDocument) : null;
  }

  public async getLinkTokenById(
    tokenId: string
  ): Promise<ProfessionalLinkTokenDocument | null> {
    if (!this.isReady() || !this.firestore || !isValidLinkingTokenSelector(tokenId)) {
      return null;
    }
    const snap = await this.firestore
      .doc(buildProfessionalLinkTokenDocumentPath(tokenId))
      .get();
    return snap.exists ? (snap.data() as ProfessionalLinkTokenDocument) : null;
  }

  /** @deprecated Use getLinkTokenById(tokenId) for Step 2A selector-keyed tokens. */
  public async getLinkTokenByHash(
    codeHash: string
  ): Promise<ProfessionalLinkTokenDocument | null> {
    if (!this.isReady() || !this.firestore || !VALID_CODE_HASH_REGEX.test(codeHash)) {
      return null;
    }
    const snap = await this.firestore
      .doc(buildLegacyProfessionalLinkTokenDocumentPath(codeHash))
      .get();
    return snap.exists ? (snap.data() as ProfessionalLinkTokenDocument) : null;
  }

  /**
   * Server-side authoritative read of `/users/{uid}` via Firebase Admin Firestore.
   * Used exclusively by `verifyAuthenticatedFirebaseUser()` so client headers/body
   * are never trusted for account status or role checks.
   */
  public async getUserDocumentByUid(
    userId: string
  ): Promise<Record<string, any> | null> {
    if (!this.isReady() || !this.firestore || !VALID_DOC_ID_REGEX.test(userId)) {
      throw new StructuredAccountLinkTransactionError(
        makeAccountLinkError(
          503,
          'PERSISTENCE_UNAVAILABLE',
          'Hifadhidata ya Firestore Admin haipatikani kwa ajili ya kuthibitisha akaunti ya mtumiaji.'
        )
      );
    }
    const snap = await this.firestore.doc(`/users/${userId}`).get();
    return snap.exists ? ((snap.data() as Record<string, any>) ?? null) : null;
  }

  /**
   * A. Atomically issues a new split-token one-time linking code stored at
   * `/professionalLinkTokens/{tokenId}` (keyed by opaque random selector `tokenId`,
   * storing HMAC-SHA256 `codeHash` of ONLY the secret component), revoking any
   * previous active linking token in the same transaction.
   *
   * Never persists or logs any raw code, raw secret, pepper, or bearer token.
   */
  public async issueLinkCodeAtomically(
    input: IssueLinkCodeAtomicInput
  ): Promise<IssueLinkCodeAtomicResult> {
    if (!this.isReady() || !this.firestore) {
      return makeAccountLinkError(
        503,
        'PERSISTENCE_UNAVAILABLE',
        'Huduma ya Firestore Admin haipatikani kwa ajili ya kutoa kodi ya kuunganisha akaunti.'
      );
    }

    if (!input || typeof input !== 'object') {
      return makeAccountLinkError(400, 'INVALID_PAYLOAD', 'Taarifa za kutoa kodi zinahitajika.');
    }

    const professionalId =
      typeof input.professionalId === 'string' ? input.professionalId.trim() : '';
    const actorAdminUid =
      typeof input.actorAdminUid === 'string' ? input.actorAdminUid.trim() : '';
    const tokenId = typeof input.tokenId === 'string' ? input.tokenId.trim() : '';
    const codeHash = typeof input.codeHash === 'string' ? input.codeHash.trim().toLowerCase() : '';
    const auditEventId =
      typeof input.auditEventId === 'string' ? input.auditEventId.trim() : '';
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';

    if (
      !VALID_DOC_ID_REGEX.test(professionalId) ||
      !VALID_DOC_ID_REGEX.test(actorAdminUid) ||
      !isValidLinkingTokenSelector(tokenId) ||
      !VALID_CODE_HASH_REGEX.test(codeHash) ||
      !VALID_DOC_ID_REGEX.test(auditEventId) ||
      !reason
    ) {
      return makeAccountLinkError(
        400,
        'INVALID_PAYLOAD',
        'Taarifa za kutoa kodi ya kuunganisha (professionalId, actorAdminUid, tokenId, codeHash, reason) si sahihi.'
      );
    }

    const nowMs =
      typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
    const maxAttempts =
      typeof input.maxAttempts === 'number' &&
      Number.isInteger(input.maxAttempts) &&
      input.maxAttempts >= 1 &&
      input.maxAttempts <= 10
        ? input.maxAttempts
        : LINKING_CODE_DEFAULT_MAX_ATTEMPTS;

    if (
      typeof input.expiresAtMs !== 'number' ||
      !Number.isFinite(input.expiresAtMs) ||
      input.expiresAtMs <= nowMs ||
      input.expiresAtMs - nowMs > LINKING_CODE_MAX_TTL_HOURS * 60 * 60 * 1000 + 60_000
    ) {
      return makeAccountLinkError(
        400,
        'INVALID_PAYLOAD',
        'Muda wa mwisho wa kodi ya kuunganisha (expiresAtMs) si sahihi au unazidi ukomo wa saa 72.'
      );
    }

    const committedAt =
      typeof input.issuedAt === 'string' && input.issuedAt.trim()
        ? input.issuedAt.trim()
        : new Date(nowMs).toISOString();

    const profRef = this.firestore.doc(buildProfessionalDocumentPath(professionalId));
    const newTokenRef = this.firestore.doc(buildProfessionalLinkTokenDocumentPath(tokenId));
    const auditRef = this.firestore.doc(buildProfessionalRegistryAuditDocumentPath(auditEventId));

    try {
      let replacedPreviousTokenId: string | null = null;

      await this.firestore.runTransaction(async (tx) => {
        replacedPreviousTokenId = null;

        // READ PHASE (all reads strictly before writes)
        const profSnap = await tx.get(profRef);
        const newTokenSnap = await tx.get(newTokenRef);
        const auditSnap = await tx.get(auditRef);

        if (!profSnap.exists) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(
              404,
              'NOT_FOUND',
              'Rekodi ya mtaalamu haikupatikana kwenye hifadhidata.'
            )
          );
        }

        const existingProf = profSnap.data() as ProfessionalRegistryRecord;
        const prevTokenIdRaw =
          typeof existingProf.activeLinkTokenId === 'string' &&
          isValidLinkingTokenSelector(existingProf.activeLinkTokenId.trim())
            ? existingProf.activeLinkTokenId.trim()
            : null;
        const prevLegacyHashRaw =
          !prevTokenIdRaw &&
          typeof existingProf.activeLinkTokenHash === 'string' &&
          VALID_CODE_HASH_REGEX.test(existingProf.activeLinkTokenHash.trim())
            ? existingProf.activeLinkTokenHash.trim()
            : null;

        const prevTokenRef =
          prevTokenIdRaw && prevTokenIdRaw !== tokenId
            ? this.firestore!.doc(buildProfessionalLinkTokenDocumentPath(prevTokenIdRaw))
            : prevLegacyHashRaw
            ? this.firestore!.doc(buildLegacyProfessionalLinkTokenDocumentPath(prevLegacyHashRaw))
            : null;
        const prevTokenSnap = prevTokenRef ? await tx.get(prevTokenRef) : null;

        // IN-TRANSACTION INVARIANTS
        if (auditSnap.exists) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(
              409,
              'TRANSACTION_CONFLICT',
              'auditEventId tayari imetumika (audit log ni append-only).'
            )
          );
        }

        if (newTokenSnap.exists) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(
              409,
              'TRANSACTION_CONFLICT',
              'Kodi ya kuunganisha tayari imeshatumika au kusajiliwa.'
            )
          );
        }

        const eligibility = evaluateProfessionalAccountLinkEligibility(existingProf);
        if (!eligibility.eligible) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(
              400,
              'PROFESSIONAL_NOT_ELIGIBLE_FOR_LINKING',
              'Rekodi ya mtaalamu haikidhi masharti ya kutoa kodi ya kuunganisha akaunti.'
            )
          );
        }

        const normalizedLink = normalizeProfessionalLinkingMetadata(existingProf);
        if (normalizedLink.userId !== null || normalizedLink.accountLinkStatus === 'LINKED') {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(
              409,
              'PROFESSIONAL_ALREADY_LINKED',
              'Rekodi hii ya mtaalamu tayari imeunganishwa na akaunti nyingine ya mtumiaji.'
            )
          );
        }

        // Prepare optional previous token revocation (supports both Step 2A tokenId and legacy Step 2 tokenHash)
        let revokedPrevDoc: Record<string, any> | null = null;
        if (prevTokenRef && prevTokenSnap && prevTokenSnap.exists) {
          const prevTokenData = prevTokenSnap.data() as ProfessionalLinkTokenDocument;
          if (
            prevTokenData.status === 'ACTIVE' &&
            prevTokenData.professionalId === professionalId
          ) {
            const nextPrev: ProfessionalLinkTokenDocument = {
              ...prevTokenData,
              status: 'REVOKED',
              revokedByAdminUid: actorAdminUid,
              revokedAt: committedAt,
              revokeReason: 'REPLACED_BY_NEW_LINK_CODE'
            };
            if (prevTokenIdRaw) {
              const prevCheck = validateProfessionalLinkTokenDocument(nextPrev, prevTokenIdRaw);
              if (!prevCheck.valid) {
                throw new StructuredAccountLinkTransactionError(
                  makeAccountLinkError(
                    500,
                    'TRANSACTION_FAILED',
                    'Imeshindwa kufuta kodi ya awali ya kuunganisha.'
                  )
                );
              }
            }
            revokedPrevDoc = sanitizeFirestorePayload(nextPrev as unknown as Record<string, any>);
            replacedPreviousTokenId = prevTokenData.tokenId;
          }
        }

        // Prepare new selector-keyed hashed token document (never stores full code, raw secret, or pepper)
        const newTokenDoc: ProfessionalLinkTokenDocument = {
          tokenId,
          codeHash,
          professionalId,
          status: 'ACTIVE',
          issuedByAdminUid: actorAdminUid,
          issuedAt: committedAt,
          expiresAt: input.expiresAt,
          expiresAtMs: input.expiresAtMs,
          failedAttempts: 0,
          maxAttempts,
          consumedByUserId: null,
          consumedAt: null,
          revokedByAdminUid: null,
          revokedAt: null,
          revokeReason: null
        };

        const tokenCheck = validateProfessionalLinkTokenDocument(newTokenDoc, tokenId);
        if (!tokenCheck.valid) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(
              400,
              'INVALID_PAYLOAD',
              'Muundo wa rekodi ya kodi ya kuunganisha si sahihi.'
            )
          );
        }

        // Preserve all verification, registration, evidence, authority & subscription fields unchanged
        const updatedProf: ProfessionalRegistryRecord = {
          ...existingProf,
          userId: null,
          accountLinkStatus: 'UNLINKED',
          accountLinkedAt: null,
          accountLinkMethod: null,
          accountLinkedByActorUid: null,
          activeLinkTokenId: tokenId,
          activeLinkTokenHash: null,
          updatedAt: committedAt
        };

        const auditEvent: ProfessionalRegistryAuditEvent = {
          eventId: auditEventId,
          professionalId,
          action: 'ISSUE_ACCOUNT_LINK_CODE',
          actorType: 'ADMIN',
          actorUid: actorAdminUid,
          actorAdminUid,
          eventType: 'ACCOUNT_LINK_CODE_ISSUED',
          timestamp: committedAt,
          reason,
          changedFields: ['accountLinkStatus'],
          tokenId,
          linkMethod: 'ONE_TIME_CODE',
          newValues: {
            accountLinkStatus: 'UNLINKED',
            expiresAt: input.expiresAt
          }
        };

        const auditCheck = validateRegistryAuditEvent(auditEvent);
        if (!auditCheck.valid) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(
              400,
              'INVALID_PAYLOAD',
              'Muundo wa rekodi ya ukaguzi wa kodi ya kuunganisha si sahihi.'
            )
          );
        }

        // ATOMIC WRITE PHASE
        if (prevTokenRef && revokedPrevDoc) {
          tx.set(prevTokenRef, revokedPrevDoc);
        }
        tx.set(newTokenRef, sanitizeFirestorePayload(newTokenDoc as unknown as Record<string, any>));
        tx.set(
          profRef,
          sanitizeFirestorePayload(
            updatedProf as unknown as Record<string, any>,
            FORBIDDEN_PROFESSIONAL_DOC_FIELDS
          )
        );
        tx.set(auditRef, sanitizeFirestorePayload(auditEvent as unknown as Record<string, any>));
      });

      return {
        ok: true,
        committedAt,
        professionalId,
        tokenId,
        expiresAt: input.expiresAt,
        expiresAtMs: input.expiresAtMs,
        replacedPreviousTokenId,
        auditEventId
      };
    } catch (err) {
      return mapAccountLinkFirestoreError(err);
    }
  }

  /**
   * B. Atomically revokes an ACTIVE linking token (`/professionalLinkTokens/{tokenId}`) owned by
   * `professionalId`, clearing `activeLinkTokenId` only when it points to the revoked token.
   */
  public async revokeLinkCodeAtomically(
    input: RevokeLinkCodeAtomicInput
  ): Promise<RevokeLinkCodeAtomicResult> {
    if (!this.isReady() || !this.firestore) {
      return makeAccountLinkError(
        503,
        'PERSISTENCE_UNAVAILABLE',
        'Huduma ya Firestore Admin haipatikani kwa ajili ya kubatilisha kodi ya kuunganisha.'
      );
    }

    if (!input || typeof input !== 'object') {
      return makeAccountLinkError(400, 'INVALID_PAYLOAD', 'Taarifa za kubatilisha kodi zinahitajika.');
    }

    const professionalId =
      typeof input.professionalId === 'string' ? input.professionalId.trim() : '';
    const tokenId = typeof input.tokenId === 'string' ? input.tokenId.trim() : '';
    const actorUid = typeof input.actorUid === 'string' ? input.actorUid.trim() : '';
    const actorAdminUid =
      input.actorType === 'ADMIN' && typeof input.actorAdminUid === 'string'
        ? input.actorAdminUid.trim()
        : null;
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    const auditEventId =
      typeof input.auditEventId === 'string' ? input.auditEventId.trim() : '';

    if (
      !VALID_DOC_ID_REGEX.test(professionalId) ||
      !isValidLinkingTokenSelector(tokenId) ||
      !VALID_DOC_ID_REGEX.test(actorUid) ||
      !VALID_DOC_ID_REGEX.test(auditEventId) ||
      !reason ||
      (input.actorType !== 'ADMIN' && input.actorType !== 'SYSTEM') ||
      (input.actorType === 'ADMIN' && (!actorAdminUid || !VALID_DOC_ID_REGEX.test(actorAdminUid)))
    ) {
      return makeAccountLinkError(
        400,
        'INVALID_PAYLOAD',
        'Taarifa za kubatilisha kodi ya kuunganisha si sahihi.'
      );
    }

    const nowMs =
      typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
    const committedAt = new Date(nowMs).toISOString();

    const profRef = this.firestore.doc(buildProfessionalDocumentPath(professionalId));
    const tokenRef = this.firestore.doc(buildProfessionalLinkTokenDocumentPath(tokenId));
    const auditRef = this.firestore.doc(buildProfessionalRegistryAuditDocumentPath(auditEventId));

    try {
      let revokedTokenId = '';

      await this.firestore.runTransaction(async (tx) => {
        revokedTokenId = '';

        // READ PHASE
        const profSnap = await tx.get(profRef);
        const tokenSnap = await tx.get(tokenRef);
        const auditSnap = await tx.get(auditRef);

        if (!profSnap.exists) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(404, 'NOT_FOUND', 'Rekodi ya mtaalamu haikupatikana.')
          );
        }
        if (!tokenSnap.exists) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(404, 'NOT_FOUND', 'Kodi ya kuunganisha haikupatikana.')
          );
        }
        if (auditSnap.exists) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(
              409,
              'TRANSACTION_CONFLICT',
              'auditEventId tayari imetumika (audit log ni append-only).'
            )
          );
        }

        const existingProf = profSnap.data() as ProfessionalRegistryRecord;
        const tokenData = tokenSnap.data() as ProfessionalLinkTokenDocument;

        if (tokenData.professionalId !== professionalId || tokenData.tokenId !== tokenId) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(
              403,
              'LINK_OWNERSHIP_MISMATCH',
              'Kodi ya kuunganisha haimilikiwi na rekodi hii ya mtaalamu.'
            )
          );
        }

        if (tokenData.status !== 'ACTIVE') {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(
              409,
              'TOKEN_NOT_ACTIVE',
              'Kodi hii ya kuunganisha si hai tena (hali yake hairuhusu kubatilishwa).'
            )
          );
        }

        const revokedToken: ProfessionalLinkTokenDocument = {
          ...tokenData,
          status: 'REVOKED',
          revokedByAdminUid: input.actorType === 'ADMIN' ? actorAdminUid : null,
          revokedAt: committedAt,
          revokeReason: reason
        };

        const tokenValidation = validateProfessionalLinkTokenDocument(revokedToken, tokenId);
        if (!tokenValidation.valid) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(400, 'INVALID_PAYLOAD', 'Muundo wa kodi iliyobatilishwa si sahihi.')
          );
        }

        const pointsToThisToken =
          typeof existingProf.activeLinkTokenId === 'string' &&
          existingProf.activeLinkTokenId.trim() === tokenId;

        const updatedProf: ProfessionalRegistryRecord = pointsToThisToken
          ? {
              ...existingProf,
              activeLinkTokenId: null,
              activeLinkTokenHash: null,
              updatedAt: committedAt
            }
          : existingProf;

        const auditEvent: ProfessionalRegistryAuditEvent = {
          eventId: auditEventId,
          professionalId,
          action: 'REVOKE_ACCOUNT_LINK_CODE',
          actorType: input.actorType,
          actorUid: input.actorType === 'ADMIN' ? actorAdminUid! : actorUid,
          actorAdminUid: input.actorType === 'ADMIN' ? actorAdminUid : null,
          eventType: 'ACCOUNT_LINK_CODE_REVOKED',
          timestamp: committedAt,
          reason,
          changedFields: ['accountLinkStatus'],
          tokenId: tokenData.tokenId,
          linkMethod: 'ONE_TIME_CODE'
        };

        const auditValidation = validateRegistryAuditEvent(auditEvent);
        if (!auditValidation.valid) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(
              400,
              'INVALID_PAYLOAD',
              'Muundo wa rekodi ya ukaguzi wa kubatilisha kodi si sahihi.'
            )
          );
        }

        revokedTokenId = tokenData.tokenId;

        // ATOMIC WRITE PHASE
        tx.set(tokenRef, sanitizeFirestorePayload(revokedToken as unknown as Record<string, any>));
        if (pointsToThisToken) {
          tx.set(
            profRef,
            sanitizeFirestorePayload(
              updatedProf as unknown as Record<string, any>,
              FORBIDDEN_PROFESSIONAL_DOC_FIELDS
            )
          );
        }
        tx.set(auditRef, sanitizeFirestorePayload(auditEvent as unknown as Record<string, any>));
      });

      return {
        ok: true,
        committedAt,
        professionalId,
        tokenId: revokedTokenId,
        auditEventId
      };
    } catch (err) {
      return mapAccountLinkFirestoreError(err);
    }
  }

  /**
   * C. Atomically redeems a split one-time linking code (`tokenId` + `submittedCodeHash` of secret)
   * for a server-verified Firebase UID, with real atomic per-token failed-attempt tracking and lockout.
   *
   * Single-transaction guarantees:
   * - Looks up `/professionalLinkTokens/{tokenId}` directly by opaque random selector.
   * - Unknown selector, malformed selector/hash, expired, revoked, consumed, locked, or stale
   *   `activeLinkTokenId` tokens return uniform `400 INVALID_OR_EXPIRED_LINK_CODE` with ZERO writes.
   * - If the token exists and is `ACTIVE`, verifies `submittedCodeHash` against stored `codeHash`
   *   using constant-time `timingSafeCompareCodeHashes()`.
   * - **On incorrect secret**: atomically increments `failedAttempts`, locks (`status: 'LOCKED'`)
   *   and clears `professional.activeLinkTokenId = null` when `failedAttempts >= maxAttempts`,
   *   writes `ACCOUNT_LINK_FAILED_ATTEMPT` audit (zero secret/code/hash), COMMITS the transaction,
   *   and returns the EXACT SAME generic `400 INVALID_OR_EXPIRED_LINK_CODE` (zero enumeration).
   * - **On correct secret**: executes full atomic ownership-link transaction enforcing eligibility,
   *   1:1 uniqueness, and complete invariance of verification/registration/evidence/subscription fields.
   */
  public async redeemLinkCodeAtomically(
    input: RedeemLinkCodeAtomicInput
  ): Promise<RedeemLinkCodeAtomicResult> {
    if (!this.isReady() || !this.firestore) {
      return makeAccountLinkError(
        503,
        'PERSISTENCE_UNAVAILABLE',
        'Huduma ya Firestore Admin haipatikani kwa ajili ya kuunganisha akaunti.'
      );
    }

    const genericInvalidCodeError = (rolledBack = true): AccountLinkTransactionError => ({
      ok: false,
      httpStatus: 400,
      errorCode: 'INVALID_OR_EXPIRED_LINK_CODE',
      rolledBack,
      message: 'Kodi ya kuunganisha si sahihi au muda wake umeisha.'
    });

    if (!input || typeof input !== 'object') {
      return genericInvalidCodeError(true);
    }

    const tokenId = typeof input.tokenId === 'string' ? input.tokenId.trim() : '';
    const submittedCodeHash =
      typeof input.submittedCodeHash === 'string'
        ? input.submittedCodeHash.trim().toLowerCase()
        : '';
    const verifiedUserId =
      typeof input.verifiedUserId === 'string' ? input.verifiedUserId.trim() : '';
    const verifiedActorUid =
      typeof input.verifiedActorUid === 'string' ? input.verifiedActorUid.trim() : '';
    const auditEventId =
      typeof input.auditEventId === 'string' ? input.auditEventId.trim() : '';

    if (
      !VALID_DOC_ID_REGEX.test(verifiedUserId) ||
      !VALID_DOC_ID_REGEX.test(verifiedActorUid) ||
      verifiedActorUid !== verifiedUserId ||
      !VALID_DOC_ID_REGEX.test(auditEventId)
    ) {
      return makeAccountLinkError(
        400,
        'INVALID_PAYLOAD',
        'Utambulisho wa mtumiaji au muamala wa kuunganisha si sahihi.'
      );
    }

    if (!isValidLinkingTokenSelector(tokenId) || !VALID_CODE_HASH_REGEX.test(submittedCodeHash)) {
      return genericInvalidCodeError(true);
    }

    const nowMs =
      typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
    const committedAt = new Date(nowMs).toISOString();
    const reason =
      typeof input.reason === 'string' && input.reason.trim()
        ? input.reason.trim()
        : 'Mtumiaji aliyethibitishwa ameunganisha akaunti yake kwa kodi ya mara moja.';

    const tokenRef = this.firestore.doc(buildProfessionalLinkTokenDocumentPath(tokenId));
    const accountLinkRef = this.firestore.doc(
      buildProfessionalAccountLinkDocumentPath(verifiedUserId)
    );
    const auditRef = this.firestore.doc(buildProfessionalRegistryAuditDocumentPath(auditEventId));

    try {
      let resolvedProfessionalId = '';
      let resolvedTokenId = '';
      let incorrectSecretRecorded = false;

      await this.firestore.runTransaction(async (tx) => {
        // Reset per-attempt outer flags in case of optimistic-concurrency transaction retry
        resolvedProfessionalId = '';
        resolvedTokenId = '';
        incorrectSecretRecorded = false;

        // READ PHASE (all required documents read before any write)
        const tokenSnap = await tx.get(tokenRef);
        const accountLinkSnap = await tx.get(accountLinkRef);
        const auditSnap = await tx.get(auditRef);

        // Unknown selector -> zero writes, uniform non-enumerating error
        if (!tokenSnap.exists) {
          throw new StructuredAccountLinkTransactionError(genericInvalidCodeError(true));
        }

        const tokenData = tokenSnap.data() as ProfessionalLinkTokenDocument;
        if (
          !tokenData ||
          tokenData.tokenId !== tokenId ||
          !VALID_DOC_ID_REGEX.test(tokenData.professionalId || '') ||
          !VALID_CODE_HASH_REGEX.test(tokenData.codeHash || '')
        ) {
          throw new StructuredAccountLinkTransactionError(genericInvalidCodeError(true));
        }

        const profRef = this.firestore!.doc(
          buildProfessionalDocumentPath(tokenData.professionalId)
        );
        const profSnap = await tx.get(profRef);

        // Non-enumerating rejection for revoked, consumed, locked, or expired tokens (zero writes)
        if (
          tokenData.status !== 'ACTIVE' ||
          typeof tokenData.expiresAtMs !== 'number' ||
          tokenData.expiresAtMs <= nowMs ||
          typeof tokenData.failedAttempts !== 'number' ||
          typeof tokenData.maxAttempts !== 'number' ||
          tokenData.failedAttempts >= tokenData.maxAttempts
        ) {
          throw new StructuredAccountLinkTransactionError(genericInvalidCodeError(true));
        }

        if (!profSnap.exists) {
          throw new StructuredAccountLinkTransactionError(genericInvalidCodeError(true));
        }

        const existingProf = profSnap.data() as ProfessionalRegistryRecord;

        // Stale activeLinkTokenId protection: active token pointer on professional MUST match selector
        if (
          typeof existingProf.activeLinkTokenId !== 'string' ||
          existingProf.activeLinkTokenId.trim() !== tokenId
        ) {
          throw new StructuredAccountLinkTransactionError(genericInvalidCodeError(true));
        }

        // CONSTANT-TIME SECRET VERIFICATION
        const secretMatches = timingSafeCompareCodeHashes(tokenData.codeHash, submittedCodeHash);

        if (!secretMatches) {
          // Append-only audit conflict guard
          if (auditSnap.exists) {
            throw new StructuredAccountLinkTransactionError(
              makeAccountLinkError(
                409,
                'TRANSACTION_CONFLICT',
                'auditEventId tayari imetumika (audit log ni append-only).'
              )
            );
          }

          const nextAttempts = tokenData.failedAttempts + 1;
          const tokenMaxAttempts =
            tokenData.maxAttempts >= 1 ? tokenData.maxAttempts : LINKING_CODE_DEFAULT_MAX_ATTEMPTS;
          const shouldLock = nextAttempts >= tokenMaxAttempts;

          const updatedFailedToken: ProfessionalLinkTokenDocument = {
            ...tokenData,
            failedAttempts: nextAttempts,
            status: shouldLock ? 'LOCKED' : 'ACTIVE',
            revokeReason: shouldLock ? 'MAX_FAILED_ATTEMPTS_EXCEEDED' : tokenData.revokeReason
          };

          const failedTokenValidation = validateProfessionalLinkTokenDocument(
            updatedFailedToken,
            tokenId
          );
          if (!failedTokenValidation.valid) {
            throw new StructuredAccountLinkTransactionError(
              makeAccountLinkError(
                500,
                'TRANSACTION_FAILED',
                'Imeshindwa kusasisha rekodi ya majaribio ya kodi ya kuunganisha.'
              )
            );
          }

          const failedAuditEvent: ProfessionalRegistryAuditEvent = {
            eventId: auditEventId,
            professionalId: tokenData.professionalId,
            action: shouldLock ? 'LOCK_ACCOUNT_LINK_CODE' : 'RECORD_LINK_FAILED_ATTEMPT',
            actorType: 'USER',
            actorUid: verifiedActorUid,
            actorAdminUid: null,
            eventType: 'ACCOUNT_LINK_FAILED_ATTEMPT',
            timestamp: committedAt,
            reason: shouldLock
              ? `Jaribio la kutumia kodi ya kuunganisha limeshindwa; kodi imefungwa baada ya kufikia kikomo cha majaribio ${tokenMaxAttempts}.`
              : 'Jaribio la kutumia kodi ya kuunganisha limeshindwa (siri ya kodi haikulingana).',
            changedFields: shouldLock ? ['failedAttempts', 'accountLinkStatus'] : ['failedAttempts'],
            tokenId: tokenData.tokenId,
            newValues: {
              failedAttempts: nextAttempts,
              locked: shouldLock
            }
          };

          const failedAuditValidation = validateRegistryAuditEvent(failedAuditEvent);
          if (!failedAuditValidation.valid) {
            throw new StructuredAccountLinkTransactionError(
              makeAccountLinkError(
                400,
                'INVALID_PAYLOAD',
                'Muundo wa rekodi ya ukaguzi wa jaribio lililoshindwa si sahihi.'
              )
            );
          }

          // ATOMIC WRITE & COMMIT (do NOT throw inside transaction or failedAttempts would roll back)
          tx.set(
            tokenRef,
            sanitizeFirestorePayload(updatedFailedToken as unknown as Record<string, any>)
          );
          if (shouldLock) {
            tx.set(
              profRef,
              sanitizeFirestorePayload(
                {
                  ...existingProf,
                  activeLinkTokenId: null,
                  activeLinkTokenHash: null,
                  updatedAt: committedAt
                },
                FORBIDDEN_PROFESSIONAL_DOC_FIELDS
              )
            );
          }
          tx.set(
            auditRef,
            sanitizeFirestorePayload(failedAuditEvent as unknown as Record<string, any>)
          );

          incorrectSecretRecorded = true;
          return;
        }

        // CORRECT SECRET PATH — IN-TRANSACTION VALIDATIONS
        if (auditSnap.exists) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(
              409,
              'TRANSACTION_CONFLICT',
              'auditEventId tayari imetumika (audit log ni append-only).'
            )
          );
        }

        // Check professional eligibility (never allow UNVERIFIED, REJECTED, SUSPENDED, ARCHIVED, DEMO, restricted)
        const eligibility = evaluateProfessionalAccountLinkEligibility(existingProf);
        if (!eligibility.eligible) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(
              400,
              'PROFESSIONAL_NOT_ELIGIBLE_FOR_LINKING',
              'Rekodi ya mtaalamu haikidhi masharti ya kuunganishwa kwa sasa.'
            )
          );
        }

        // Explicit 1:1 conflict checks (without exposing any other user's identity)
        const normalizedProfLink = normalizeProfessionalLinkingMetadata(existingProf);
        if (
          normalizedProfLink.userId !== null ||
          normalizedProfLink.accountLinkStatus === 'LINKED'
        ) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(
              409,
              'PROFESSIONAL_ALREADY_LINKED',
              'Rekodi hii ya mtaalamu tayari imeunganishwa na akaunti ya mtumiaji.'
            )
          );
        }

        if (accountLinkSnap.exists) {
          const existingAccountLink = accountLinkSnap.data() as ProfessionalAccountLinkDocument;
          if (existingAccountLink && existingAccountLink.status === 'ACTIVE') {
            throw new StructuredAccountLinkTransactionError(
              makeAccountLinkError(
                409,
                'USER_ALREADY_LINKED',
                'Akaunti yako tayari imeunganishwa na rekodi nyingine ya mtaalamu.'
              )
            );
          }
        }

        // BUILD ATOMIC TARGET DOCUMENTS
        const consumedToken: ProfessionalLinkTokenDocument = {
          ...tokenData,
          status: 'CONSUMED',
          consumedByUserId: verifiedUserId,
          consumedAt: committedAt
        };
        const tokenValidation = validateProfessionalLinkTokenDocument(consumedToken, tokenId);
        if (!tokenValidation.valid) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(500, 'TRANSACTION_FAILED', 'Imeshindwa kuthibitisha muundo wa kodi.')
          );
        }

        // Strictly preserve all verification, registration, evidence, authority & subscription fields
        const linkedProf: ProfessionalRegistryRecord = {
          ...existingProf,
          userId: verifiedUserId,
          accountLinkStatus: 'LINKED',
          accountLinkedAt: committedAt,
          accountLinkMethod: 'ONE_TIME_CODE',
          accountLinkedByActorUid: verifiedActorUid,
          activeLinkTokenId: null,
          activeLinkTokenHash: null,
          updatedAt: committedAt
        };

        const accountLinkDoc: ProfessionalAccountLinkDocument = {
          userId: verifiedUserId,
          professionalId: tokenData.professionalId,
          status: 'ACTIVE',
          linkMethod: 'ONE_TIME_CODE',
          linkedAt: committedAt,
          linkedByActorUid: verifiedActorUid,
          unlinkedAt: null,
          unlinkedByActorUid: null,
          unlinkReason: null,
          updatedAt: committedAt
        };
        const linkValidation = validateProfessionalAccountLinkDocument(
          accountLinkDoc,
          verifiedUserId
        );
        if (!linkValidation.valid) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(
              500,
              'TRANSACTION_FAILED',
              'Imeshindwa kuthibitisha muundo wa kiungo cha akaunti.'
            )
          );
        }

        const auditEvent: ProfessionalRegistryAuditEvent = {
          eventId: auditEventId,
          professionalId: tokenData.professionalId,
          action: 'REDEEM_ACCOUNT_LINK_CODE',
          actorType: 'USER',
          actorUid: verifiedActorUid,
          actorAdminUid: null,
          eventType: 'ACCOUNT_LINKED',
          timestamp: committedAt,
          reason,
          changedFields: ['userId', 'accountLinkStatus', 'accountLinkedAt', 'accountLinkMethod'],
          tokenId: tokenData.tokenId,
          targetUserId: verifiedUserId,
          linkMethod: 'ONE_TIME_CODE',
          previousValues: {
            accountLinkStatus: 'UNLINKED'
          },
          newValues: {
            accountLinkStatus: 'LINKED',
            accountLinkMethod: 'ONE_TIME_CODE'
          }
        };
        const auditValidation = validateRegistryAuditEvent(auditEvent);
        if (!auditValidation.valid) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(
              400,
              'INVALID_PAYLOAD',
              'Muundo wa rekodi ya ukaguzi wa kuunganisha akaunti si sahihi.'
            )
          );
        }

        resolvedProfessionalId = tokenData.professionalId;
        resolvedTokenId = tokenData.tokenId;

        // ATOMIC WRITE PHASE
        tx.set(tokenRef, sanitizeFirestorePayload(consumedToken as unknown as Record<string, any>));
        tx.set(
          profRef,
          sanitizeFirestorePayload(
            linkedProf as unknown as Record<string, any>,
            FORBIDDEN_PROFESSIONAL_DOC_FIELDS
          )
        );
        tx.set(
          accountLinkRef,
          sanitizeFirestorePayload(accountLinkDoc as unknown as Record<string, any>)
        );
        tx.set(auditRef, sanitizeFirestorePayload(auditEvent as unknown as Record<string, any>));
      });

      // Return uniform generic non-enumerating error after committing failed-attempt counter/lockout
      if (incorrectSecretRecorded) {
        return genericInvalidCodeError(false);
      }

      return {
        ok: true,
        committedAt,
        professionalId: resolvedProfessionalId,
        userId: verifiedUserId,
        tokenId: resolvedTokenId,
        linkMethod: 'ONE_TIME_CODE',
        auditEventId
      };
    } catch (err) {
      return mapAccountLinkFirestoreError(err);
    }
  }

  /**
   * Safe atomic failed-attempt accounting for known ACTIVE linking tokens keyed by opaque `tokenId`.
   *
   * Security invariants:
   * - Never reveals whether an unknown selector exists (`recorded: false`, no writes).
   * - Never overwrites a CONSUMED, REVOKED, EXPIRED, or already-LOCKED token.
   * - Locks the token (`status: 'LOCKED'`) atomically when `failedAttempts >= maxAttempts` (default 5)
   *   and clears `activeLinkTokenId` on the professional if it points to this token.
   * - Writes an append-only `ACCOUNT_LINK_FAILED_ATTEMPT` audit event containing zero raw code/secret/hash.
   */
  public async recordLinkCodeFailedAttemptAtomically(
    input: RecordLinkCodeFailedAttemptAtomicInput
  ): Promise<RecordLinkCodeFailedAttemptAtomicResult> {
    if (!this.isReady() || !this.firestore) {
      return makeAccountLinkError(
        503,
        'PERSISTENCE_UNAVAILABLE',
        'Huduma ya Firestore Admin haipatikani kwa ajili ya kurekodi jaribio lililoshindwa.'
      );
    }

    if (!input || typeof input !== 'object') {
      return makeAccountLinkError(400, 'INVALID_PAYLOAD', 'Taarifa za jaribio zinahitajika.');
    }

    const tokenIdInput = typeof input.tokenId === 'string' ? input.tokenId.trim() : '';
    const actorUid = typeof input.actorUid === 'string' ? input.actorUid.trim() : '';
    const auditEventId =
      typeof input.auditEventId === 'string' ? input.auditEventId.trim() : '';

    if (
      !VALID_DOC_ID_REGEX.test(actorUid) ||
      !VALID_DOC_ID_REGEX.test(auditEventId) ||
      (input.actorType !== 'USER' && input.actorType !== 'SYSTEM')
    ) {
      return makeAccountLinkError(400, 'INVALID_PAYLOAD', 'Taarifa za mhusika si sahihi.');
    }

    // Unknown or invalid selector: do not reveal existence and write nothing
    if (!isValidLinkingTokenSelector(tokenIdInput)) {
      return {
        ok: true,
        recorded: false,
        locked: false,
        failedAttempts: null,
        maxAttempts: null,
        tokenId: null,
        auditEventId: null
      };
    }

    const nowMs =
      typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
    const committedAt = new Date(nowMs).toISOString();
    const reason =
      typeof input.reason === 'string' && input.reason.trim()
        ? input.reason.trim()
        : 'Jaribio la kutumia kodi ya kuunganisha limeshindwa.';

    const tokenRef = this.firestore.doc(buildProfessionalLinkTokenDocumentPath(tokenIdInput));
    const auditRef = this.firestore.doc(buildProfessionalRegistryAuditDocumentPath(auditEventId));

    try {
      let recorded = false;
      let locked = false;
      let failedAttempts: number | null = null;
      let maxAttempts: number | null = null;
      let tokenId: string | null = null;

      await this.firestore.runTransaction(async (tx) => {
        recorded = false;
        locked = false;
        failedAttempts = null;
        maxAttempts = null;
        tokenId = null;

        const tokenSnap = await tx.get(tokenRef);
        const auditSnap = await tx.get(auditRef);

        // Unknown selector -> no-op, reveal nothing
        if (!tokenSnap.exists) {
          return;
        }

        const tokenData = tokenSnap.data() as ProfessionalLinkTokenDocument;
        if (
          !tokenData ||
          tokenData.tokenId !== tokenIdInput ||
          !VALID_DOC_ID_REGEX.test(tokenData.professionalId || '')
        ) {
          return;
        }

        const profRef = this.firestore!.doc(
          buildProfessionalDocumentPath(tokenData.professionalId)
        );
        const profSnap = await tx.get(profRef);

        // CRITICAL (Step 3 Hardening): Never overwrite CONSUMED, REVOKED, EXPIRED,
        // already-LOCKED, missing-professional, superseded (stale activeLinkTokenId),
        // or already-exhausted tokens.
        if (tokenData.status !== 'ACTIVE') {
          locked = tokenData.status === 'LOCKED';
          return;
        }

        if (
          typeof tokenData.expiresAtMs !== 'number' ||
          tokenData.expiresAtMs <= nowMs ||
          typeof tokenData.failedAttempts !== 'number' ||
          typeof tokenData.maxAttempts !== 'number' ||
          tokenData.failedAttempts >= tokenData.maxAttempts
        ) {
          return;
        }

        if (!profSnap.exists) {
          return;
        }

        const existingProf = profSnap.data() as ProfessionalRegistryRecord;
        if (
          typeof existingProf.activeLinkTokenId !== 'string' ||
          existingProf.activeLinkTokenId.trim() !== tokenIdInput
        ) {
          return;
        }

        if (auditSnap.exists) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(
              409,
              'TRANSACTION_CONFLICT',
              'auditEventId tayari imetumika (audit log ni append-only).'
            )
          );
        }

        const nextAttempts = tokenData.failedAttempts + 1;
        const tokenMaxAttempts =
          tokenData.maxAttempts >= 1 ? tokenData.maxAttempts : LINKING_CODE_DEFAULT_MAX_ATTEMPTS;
        const shouldLock = nextAttempts >= tokenMaxAttempts;

        const nextToken: ProfessionalLinkTokenDocument = {
          ...tokenData,
          failedAttempts: nextAttempts,
          status: shouldLock ? 'LOCKED' : 'ACTIVE',
          revokeReason: shouldLock ? 'MAX_FAILED_ATTEMPTS_EXCEEDED' : tokenData.revokeReason
        };

        const tokenCheck = validateProfessionalLinkTokenDocument(nextToken, tokenIdInput);
        if (!tokenCheck.valid) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(500, 'TRANSACTION_FAILED', 'Imeshindwa kusasisha hali ya kodi.')
          );
        }

        const auditEvent: ProfessionalRegistryAuditEvent = {
          eventId: auditEventId,
          professionalId: tokenData.professionalId,
          action: shouldLock ? 'LOCK_ACCOUNT_LINK_CODE' : 'RECORD_LINK_FAILED_ATTEMPT',
          actorType: input.actorType,
          actorUid,
          actorAdminUid: null,
          eventType: 'ACCOUNT_LINK_FAILED_ATTEMPT',
          timestamp: committedAt,
          reason: shouldLock
            ? `${reason} (Kodi imefungwa baada ya kufikia kikomo cha majaribio ${tokenMaxAttempts}).`
            : reason,
          changedFields: shouldLock ? ['failedAttempts', 'accountLinkStatus'] : ['failedAttempts'],
          tokenId: tokenData.tokenId,
          newValues: {
            failedAttempts: nextAttempts,
            locked: shouldLock
          }
        };

        const auditCheck = validateRegistryAuditEvent(auditEvent);
        if (!auditCheck.valid) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(
              400,
              'INVALID_PAYLOAD',
              'Muundo wa rekodi ya ukaguzi wa jaribio lililoshindwa si sahihi.'
            )
          );
        }

        // ATOMIC WRITE PHASE
        tx.set(tokenRef, sanitizeFirestorePayload(nextToken as unknown as Record<string, any>));
        if (shouldLock) {
          tx.set(
            profRef,
            sanitizeFirestorePayload(
              {
                ...existingProf,
                activeLinkTokenId: null,
                activeLinkTokenHash: null,
                updatedAt: committedAt
              },
              FORBIDDEN_PROFESSIONAL_DOC_FIELDS
            )
          );
        }
        tx.set(auditRef, sanitizeFirestorePayload(auditEvent as unknown as Record<string, any>));

        recorded = true;
        locked = shouldLock;
        failedAttempts = nextAttempts;
        maxAttempts = tokenMaxAttempts;
        tokenId = tokenData.tokenId;
      });

      return {
        ok: true,
        recorded,
        locked,
        failedAttempts,
        maxAttempts,
        tokenId,
        auditEventId: recorded ? auditEventId : null
      };
    } catch (err) {
      return mapAccountLinkFirestoreError(err);
    }
  }

  /**
   * D. Atomically unlinks an active Firebase Auth UID from a professional registry record.
   *
   * Guarantees:
   * - Verifies `/professionals/{professionalId}` and `/professionalAccountLinks/{expectedUserId}` agree.
   * - Clears `professional.userId`, sets `accountLinkStatus = 'UNLINKED'`, sets `accountUnlinkedAt`,
   *   clears `activeLinkTokenId` (and legacy `activeLinkTokenHash`), and releases
   *   `/professionalAccountLinks/{expectedUserId}` to `UNLINKED`.
   * - Revokes any known active linking token atomically.
   * - Writes an append-only `ACCOUNT_UNLINKED_BY_USER` or `ACCOUNT_UNLINKED_BY_ADMIN` audit event.
   * - NEVER deletes the professional record, credential evidence, subscription history, or audit history.
   * - NEVER transfers ownership directly to another UID.
   */
  public async unlinkAccountAtomically(
    input: UnlinkAccountAtomicInput
  ): Promise<UnlinkAccountAtomicResult> {
    if (!this.isReady() || !this.firestore) {
      return makeAccountLinkError(
        503,
        'PERSISTENCE_UNAVAILABLE',
        'Huduma ya Firestore Admin haipatikani kwa ajili ya kutenganisha akaunti.'
      );
    }

    if (!input || typeof input !== 'object') {
      return makeAccountLinkError(400, 'INVALID_PAYLOAD', 'Taarifa za kutenganisha akaunti zinahitajika.');
    }

    const professionalId =
      typeof input.professionalId === 'string' ? input.professionalId.trim() : '';
    const expectedUserId =
      typeof input.expectedUserId === 'string' ? input.expectedUserId.trim() : '';
    const actorUid = typeof input.actorUid === 'string' ? input.actorUid.trim() : '';
    const actorAdminUid =
      input.actorType === 'ADMIN' && typeof input.actorAdminUid === 'string'
        ? input.actorAdminUid.trim()
        : null;
    const reason = typeof input.reason === 'string' ? input.reason.trim() : '';
    const auditEventId =
      typeof input.auditEventId === 'string' ? input.auditEventId.trim() : '';

    if (
      !VALID_DOC_ID_REGEX.test(professionalId) ||
      !VALID_DOC_ID_REGEX.test(expectedUserId) ||
      !VALID_DOC_ID_REGEX.test(actorUid) ||
      !VALID_DOC_ID_REGEX.test(auditEventId) ||
      !reason ||
      (input.actorType !== 'USER' && input.actorType !== 'ADMIN') ||
      (input.actorType === 'ADMIN' && (!actorAdminUid || !VALID_DOC_ID_REGEX.test(actorAdminUid))) ||
      (input.actorType === 'USER' && actorUid !== expectedUserId)
    ) {
      return makeAccountLinkError(
        400,
        'INVALID_PAYLOAD',
        'Taarifa za kutenganisha akaunti (professionalId, expectedUserId, actor, reason) si sahihi.'
      );
    }

    const nowMs =
      typeof input.nowMs === 'number' && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();
    const committedAt = new Date(nowMs).toISOString();

    const profRef = this.firestore.doc(buildProfessionalDocumentPath(professionalId));
    const accountLinkRef = this.firestore.doc(
      buildProfessionalAccountLinkDocumentPath(expectedUserId)
    );
    const auditRef = this.firestore.doc(buildProfessionalRegistryAuditDocumentPath(auditEventId));

    try {
      let revokedTokenId: string | null = null;

      await this.firestore.runTransaction(async (tx) => {
        revokedTokenId = null;

        // READ PHASE
        const profSnap = await tx.get(profRef);
        const accountLinkSnap = await tx.get(accountLinkRef);
        const auditSnap = await tx.get(auditRef);

        if (!profSnap.exists) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(404, 'NOT_FOUND', 'Rekodi ya mtaalamu haikupatikana.')
          );
        }

        const existingProf = profSnap.data() as ProfessionalRegistryRecord;
        const activeTokenId =
          typeof existingProf.activeLinkTokenId === 'string' &&
          isValidLinkingTokenSelector(existingProf.activeLinkTokenId.trim())
            ? existingProf.activeLinkTokenId.trim()
            : null;
        const legacyActiveTokenHash =
          !activeTokenId &&
          typeof existingProf.activeLinkTokenHash === 'string' &&
          VALID_CODE_HASH_REGEX.test(existingProf.activeLinkTokenHash.trim())
            ? existingProf.activeLinkTokenHash.trim()
            : null;

        const activeTokenRef = activeTokenId
          ? this.firestore!.doc(buildProfessionalLinkTokenDocumentPath(activeTokenId))
          : legacyActiveTokenHash
          ? this.firestore!.doc(buildLegacyProfessionalLinkTokenDocumentPath(legacyActiveTokenHash))
          : null;
        const activeTokenSnap = activeTokenRef ? await tx.get(activeTokenRef) : null;

        if (auditSnap.exists) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(
              409,
              'TRANSACTION_CONFLICT',
              'auditEventId tayari imetumika (audit log ni append-only).'
            )
          );
        }

        const normalizedProfLink = normalizeProfessionalLinkingMetadata(existingProf);
        if (normalizedProfLink.userId === null || normalizedProfLink.accountLinkStatus !== 'LINKED') {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(
              409,
              'PROFESSIONAL_NOT_LINKED',
              'Rekodi hii ya mtaalamu haijaunganishwa na akaunti yoyote kwa sasa.'
            )
          );
        }

        if (normalizedProfLink.userId !== expectedUserId) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(
              403,
              'LINK_OWNERSHIP_MISMATCH',
              'Akaunti ya mtumiaji haiendani na mmiliki aliyeunganishwa na rekodi hii.'
            )
          );
        }

        if (!accountLinkSnap.exists) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(
              409,
              'LINK_OWNERSHIP_MISMATCH',
              'Rekodi ya kiungo cha akaunti haikupatikana kwa mtumiaji husika.'
            )
          );
        }

        const existingLinkDoc = accountLinkSnap.data() as ProfessionalAccountLinkDocument;
        if (
          !existingLinkDoc ||
          existingLinkDoc.status !== 'ACTIVE' ||
          existingLinkDoc.userId !== expectedUserId ||
          existingLinkDoc.professionalId !== professionalId
        ) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(
              409,
              'LINK_OWNERSHIP_MISMATCH',
              'Rekodi ya mtaalamu na rekodi ya kiungo cha akaunti hazilingani.'
            )
          );
        }

        // Prepare released account-link record (status -> UNLINKED)
        const releasedLinkDoc: ProfessionalAccountLinkDocument = {
          ...existingLinkDoc,
          status: 'UNLINKED',
          unlinkedAt: committedAt,
          unlinkedByActorUid: input.actorType === 'ADMIN' ? actorAdminUid! : actorUid,
          unlinkReason: reason,
          updatedAt: committedAt
        };
        const linkValidation = validateProfessionalAccountLinkDocument(
          releasedLinkDoc,
          expectedUserId
        );
        if (!linkValidation.valid) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(
              500,
              'TRANSACTION_FAILED',
              'Imeshindwa kuthibitisha muundo wa kiungo kilichotenganishwa.'
            )
          );
        }

        // Preserve all verification, registration, evidence, authority & subscription fields intact
        const unlinkedProf: ProfessionalRegistryRecord = {
          ...existingProf,
          userId: null,
          accountLinkStatus: 'UNLINKED',
          accountLinkedAt: null,
          accountUnlinkedAt: committedAt,
          accountLinkMethod: null,
          accountLinkedByActorUid: null,
          activeLinkTokenId: null,
          activeLinkTokenHash: null,
          updatedAt: committedAt
        };

        // Revoke any known active token atomically
        let revokedTokenPayload: Record<string, any> | null = null;
        if (activeTokenRef && activeTokenSnap && activeTokenSnap.exists) {
          const tokenData = activeTokenSnap.data() as ProfessionalLinkTokenDocument;
          if (tokenData.status === 'ACTIVE' && tokenData.professionalId === professionalId) {
            const revokedToken: ProfessionalLinkTokenDocument = {
              ...tokenData,
              status: 'REVOKED',
              revokedByAdminUid: input.actorType === 'ADMIN' ? actorAdminUid : null,
              revokedAt: committedAt,
              revokeReason: 'REVOKED_ON_ACCOUNT_UNLINK'
            };
            if (activeTokenId) {
              const tokenCheck = validateProfessionalLinkTokenDocument(
                revokedToken,
                activeTokenId
              );
              if (!tokenCheck.valid) {
                throw new StructuredAccountLinkTransactionError(
                  makeAccountLinkError(
                    500,
                    'TRANSACTION_FAILED',
                    'Imeshindwa kubatilisha kodi hai wakati wa kutenganisha akaunti.'
                  )
                );
              }
            }
            revokedTokenPayload = sanitizeFirestorePayload(
              revokedToken as unknown as Record<string, any>
            );
            revokedTokenId = tokenData.tokenId;
          }
        }

        const auditEvent: ProfessionalRegistryAuditEvent = {
          eventId: auditEventId,
          professionalId,
          action:
            input.actorType === 'ADMIN'
              ? 'UNLINK_ACCOUNT_BY_ADMIN'
              : 'UNLINK_ACCOUNT_BY_USER',
          actorType: input.actorType,
          actorUid: input.actorType === 'ADMIN' ? actorAdminUid! : actorUid,
          actorAdminUid: input.actorType === 'ADMIN' ? actorAdminUid : null,
          eventType:
            input.actorType === 'ADMIN'
              ? 'ACCOUNT_UNLINKED_BY_ADMIN'
              : 'ACCOUNT_UNLINKED_BY_USER',
          timestamp: committedAt,
          reason,
          changedFields: ['userId', 'accountLinkStatus', 'accountUnlinkedAt'],
          targetUserId: expectedUserId,
          previousValues: {
            accountLinkStatus: 'LINKED'
          },
          newValues: {
            accountLinkStatus: 'UNLINKED'
          }
        };
        const auditValidation = validateRegistryAuditEvent(auditEvent);
        if (!auditValidation.valid) {
          throw new StructuredAccountLinkTransactionError(
            makeAccountLinkError(
              400,
              'INVALID_PAYLOAD',
              'Muundo wa rekodi ya ukaguzi wa kutenganisha akaunti si sahihi.'
            )
          );
        }

        // ATOMIC WRITE PHASE (preserves registry record, credentials, subscription & prior audits)
        tx.set(
          profRef,
          sanitizeFirestorePayload(
            unlinkedProf as unknown as Record<string, any>,
            FORBIDDEN_PROFESSIONAL_DOC_FIELDS
          )
        );
        tx.set(
          accountLinkRef,
          sanitizeFirestorePayload(releasedLinkDoc as unknown as Record<string, any>)
        );
        if (activeTokenRef && revokedTokenPayload) {
          tx.set(activeTokenRef, revokedTokenPayload);
        }
        tx.set(auditRef, sanitizeFirestorePayload(auditEvent as unknown as Record<string, any>));
      });

      return {
        ok: true,
        committedAt,
        professionalId,
        unlinkedUserId: expectedUserId,
        revokedTokenId,
        auditEventId
      };
    } catch (err) {
      return mapAccountLinkFirestoreError(err);
    }
  }

  /**
   * E. Phase 1D Step 3 — Durable Distributed Fixed-Window Rate-Limit Counter Transaction.
   *
   * Stored exclusively in `/professionalAccountLinkRateLimits/{bucketKey}` (server-only).
   * Atomically enforces per-UID and per-HMAC-IP rate limits across multiple backend instances.
   * Fails closed with HTTP 503 (`RATE_LIMIT_UNAVAILABLE`) whenever Firestore is unavailable
   * or the transaction fails. Never persists raw IP addresses, raw codes, Bearer tokens, or PII.
   */
  public async consumeAccountLinkRateLimitAtomically(
    input: AccountLinkRateLimitAtomicInput
  ): Promise<AccountLinkRateLimitAtomicResult> {
    if (!this.isReady() || !this.firestore) {
      return {
        ok: false,
        httpStatus: 503,
        errorCode: 'RATE_LIMIT_UNAVAILABLE',
        message:
          'Huduma ya kudhibiti idadi ya maombi (Firestore rate-limit store) haipatikani kwa sasa (Fail-Closed).'
      };
    }

    if (
      !input ||
      typeof input !== 'object' ||
      typeof input.bucketKey !== 'string' ||
      !/^[A-Za-z0-9_-]{8,128}$/.test(input.bucketKey) ||
      !Number.isInteger(input.limit) ||
      input.limit < 1 ||
      !Number.isInteger(input.windowId) ||
      input.windowId < 0 ||
      !Number.isFinite(input.windowStartMs) ||
      !Number.isFinite(input.windowEndsAtMs) ||
      input.windowEndsAtMs <= input.windowStartMs ||
      !Number.isFinite(input.nowMs)
    ) {
      return {
        ok: false,
        httpStatus: 400,
        errorCode: 'INVALID_PAYLOAD',
        message: 'Taarifa za kikomo cha maombi (rate-limit bucket) si sahihi.'
      };
    }

    const docRef = this.firestore.doc(buildAccountLinkRateLimitDocumentPath(input.bucketKey));
    const committedAt = new Date(input.nowMs).toISOString();
    const retryAfterSeconds = Math.max(1, Math.ceil((input.windowEndsAtMs - input.nowMs) / 1000));

    try {
      let allowed = false;
      let currentCount = 0;

      await this.firestore.runTransaction(async (tx) => {
        // Reset per-attempt flags for retry safety
        allowed = false;
        currentCount = 0;

        const snap = await tx.get(docRef);
        const existing = snap.exists
          ? (snap.data() as Partial<AccountLinkRateLimitDocument> | undefined)
          : undefined;
        const existingCount =
          existing &&
          existing.windowId === input.windowId &&
          typeof existing.count === 'number' &&
          Number.isInteger(existing.count) &&
          existing.count >= 0
            ? existing.count
            : 0;

        if (existingCount >= input.limit) {
          allowed = false;
          currentCount = existingCount;
          return;
        }

        const nextCount = existingCount + 1;
        const nextDoc: AccountLinkRateLimitDocument = {
          bucketKey: input.bucketKey,
          scope: input.scope,
          windowId: input.windowId,
          windowStartMs: input.windowStartMs,
          windowEndsAtMs: input.windowEndsAtMs,
          count: nextCount,
          limit: input.limit,
          updatedAt: committedAt,
          expiresAtMs: input.windowEndsAtMs + 60_000
        };

        tx.set(docRef, sanitizeFirestorePayload(nextDoc as unknown as Record<string, any>));
        allowed = true;
        currentCount = nextCount;
      });

      return {
        ok: true,
        allowed,
        scope: input.scope,
        currentCount,
        limit: input.limit,
        remaining: Math.max(0, input.limit - currentCount),
        retryAfterSeconds: allowed ? 0 : retryAfterSeconds,
        windowEndsAtMs: input.windowEndsAtMs
      };
    } catch {
      return {
        ok: false,
        httpStatus: 503,
        errorCode: 'RATE_LIMIT_UNAVAILABLE',
        message:
          'Imeshindwa kuthibitisha kikomo cha maombi kwenye Firestore; ombi limekataliwa kwa usalama (Fail-Closed).'
      };
    }
  }
}

/**
 * Creates a `DaktariFirestoreAdminPersistenceAdapter` backed by the shared server-only
 * Firebase Admin Firestore singleton. Fails closed (`available: false`, `adapter: null`)
 * whenever project configuration or Admin credentials are missing.
 */
export function createDaktariFirestoreAdminAdapterFromEnv(
  options?: FirebaseAdminConfigResolutionOptions
):
  | {
      available: true;
      adapter: DaktariFirestoreAdminPersistenceAdapter;
      mode: 'EMULATOR' | 'ADC_CREDENTIALS_FILE' | 'CLOUD_RUNTIME_ADC';
      projectId: string;
      reusedExistingApp: boolean;
    }
  | {
      available: false;
      adapter: null;
      mode: 'UNAVAILABLE';
      projectId: string | null;
      reasonCode: string;
      message: string;
    } {
  const initResult = initDaktariFirebaseAdminFirestore(options);
  if (initResult.available === false) {
    return {
      available: false,
      adapter: null,
      mode: 'UNAVAILABLE',
      projectId: initResult.projectId,
      reasonCode: initResult.reasonCode,
      message: initResult.message
    };
  }

  const adapter = new DaktariFirestoreAdminPersistenceAdapter({
    firestore: initResult.firestore as unknown as AdminFirestoreClientLike,
    projectId: initResult.projectId,
    mode: initResult.mode
  });

  return {
    available: true,
    adapter,
    mode: initResult.mode,
    projectId: initResult.projectId,
    reusedExistingApp: initResult.reusedExistingApp
  };
}
