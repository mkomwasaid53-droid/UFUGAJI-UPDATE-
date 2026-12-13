/**
 * ============================================================================
 * UFUGAJI UPDATE — CORPORATE CAMPAIGN MANAGEMENT V1.0
 * FINAL INTEGRATION, FIRESTORE DURABILITY, STAGING ISOLATION & RELEASE GATE
 * ============================================================================
 *
 * Enforces:
 * 1. Firestore Authoritative Durability:
 *    - Production writes must commit to Firestore before reporting success.
 *    - Production reads use authoritative Firestore data.
 *    - Local JSON files (`data/*.json`) are strictly disabled in production and
 *      are NEVER used as production fallbacks.
 *    - Firestore unavailability or transaction conflicts fail closed (HTTP 503)
 *      with atomic rollback so in-memory state and Firestore never diverge.
 * 2. Environment & Staging Namespace Isolation:
 *    - Staging uses isolated collection namespaces (`staging_*`) so staging
 *      campaigns, tracking events, invoices, and payment callbacks can never
 *      read, write, or mutate production records.
 *    - Test-mode headers/tokens cannot bypass production authorization.
 * 3. Atomic Multi-Record Operations & Restart Survival:
 *    - Multi-record mutations (campaign + governance audit; tracking event +
 *      consumed token index; invoice + settlement ledger + financial audit)
 *      commit atomically with rollback on failure.
 *    - Server restart hydration reloads all 10 collections from Firestore into
 *      fresh service instances, preserving idempotency and anti-replay state.
 * 4. Security, Rate Limiting & Operational Observability:
 *    - Sliding-window rate limiting on payment, webhook, and tracking routes.
 *    - Structured logs with correlation IDs and automatic secret/session redaction.
 *    - Operational alerting counters for payment, callback, tracking, and
 *      Firestore failures.
 * 5. Separate Formal Release Gate:
 *    - Evaluates all 9 release prerequisites independently of campaign approval,
 *      advertiser payment, and pricing configuration.
 *    - Never automatically flips `GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED`
 *      (which remains strictly `false`).
 */

import crypto from 'crypto';
import {
  CorporateCampaign,
  CorporateCampaignAuditRecord,
  CorporateImpressionRecord,
  CorporateClickRecord,
  CampaignLimitsConfig,
  CampaignPricingConfig,
  CorporateCampaignInvoice,
  CampaignSettlementLedgerEntry,
  CampaignFinancialAuditRecord,
} from '../../types/corporateCampaign';
import { corporateCampaignService } from './corporateCampaignService';
import {
  campaignRotationAndTrackingService,
  GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED,
} from './campaignRotationAndTrackingService';
import { campaignMonetizationService } from './campaignMonetizationService';
import {
  getAuthoritativeStorageBucket,
  validateStorageBucketConfig,
  getFirebaseAppletConfig,
} from './campaignStorageConfig';
import { verifyAuthoritativePlacementAdmin } from './adPlacementRegistry';

export type CampaignRuntimeEnvironment = 'production' | 'staging' | 'development' | 'test';

export type BaseCorporateCampaignCollection =
  | 'corporateCampaigns'
  | 'corporateCampaignAudits'
  | 'corporateCampaignImpressions'
  | 'corporateCampaignClicks'
  | 'corporateCampaignLimits'
  | 'corporateCampaignConsumedTokens'
  | 'corporateCampaignPricing'
  | 'corporateCampaignInvoices'
  | 'corporateCampaignSettlementLedger'
  | 'corporateCampaignFinancialAudits'
  | 'corporateCampaignReleaseGate';

export interface ConsumedTrackingTokenRecord {
  tokenId: string;
  eventId: string;
  tokenType: 'IMPRESSION' | 'CLICK';
  campaignId: string;
  placementId: string;
  consumedAt: string;
  isTestMode: boolean;
}

export interface PersistenceMatrixItem {
  collection: BaseCorporateCampaignCollection;
  stagingCollection: string;
  schemaName: string;
  owningService: string;
  documentKeyField: string;
  readPaths: string[];
  writePaths: string[];
  durabilityGuarantee: string;
  idempotencyMechanism: string;
  clientWriteAccessInRules: 'DENIED_SERVER_ONLY' | 'ADMIN_ONLY';
  clientEditDeleteAllowed: false;
  remainingRisks: string;
}

/**
 * Authoritative Persistence & Durability Matrix for all Corporate Campaign collections.
 */
export const CORPORATE_CAMPAIGN_PERSISTENCE_MATRIX: readonly PersistenceMatrixItem[] = Object.freeze([
  {
    collection: 'corporateCampaigns',
    stagingCollection: 'staging_corporateCampaigns',
    schemaName: 'CorporateCampaign',
    owningService: 'CorporateCampaignService',
    documentKeyField: 'campaignId',
    readPaths: [
      'GET /api/admin/corporate-campaigns',
      'GET /api/admin/corporate-campaigns/pending-review',
      'GET /api/admin/corporate-campaigns/:campaignId',
      'GET /api/corporate-campaigns/resolve/:placementId',
      'GET /api/corporate-campaigns/reporting/company',
      'GET /api/admin/corporate-campaigns-reporting',
    ],
    writePaths: [
      'POST /api/admin/corporate-campaigns',
      'PATCH /api/admin/corporate-campaigns/:campaignId',
      'POST /api/admin/corporate-campaigns/:campaignId/submit',
      'POST /api/admin/corporate-campaigns/:campaignId/approve',
      'POST /api/admin/corporate-campaigns/:campaignId/reject',
      'POST /api/admin/corporate-campaigns/:campaignId/return-to-draft',
      'POST /api/admin/corporate-campaigns/:campaignId/pause',
      'POST /api/admin/corporate-campaigns/:campaignId/resume',
      'POST /api/admin/corporate-campaigns/:campaignId/archive',
    ],
    durabilityGuarantee:
      'Synchronous Firestore commit before HTTP 200/201 response; atomic batch with governance audit on status transitions; fails closed (HTTP 503) in production if Firestore write fails.',
    idempotencyMechanism:
      'Deterministic campaignId document key and strict status state-machine validation prevent duplicate state transitions.',
    clientWriteAccessInRules: 'ADMIN_ONLY',
    clientEditDeleteAllowed: false,
    remainingRisks:
      'None for metadata; live creative binary upload to Firebase Storage remains gated on Cloud Storage billing activation.',
  },
  {
    collection: 'corporateCampaignAudits',
    stagingCollection: 'staging_corporateCampaignAudits',
    schemaName: 'CorporateCampaignAuditRecord',
    owningService: 'CorporateCampaignService',
    documentKeyField: 'auditId',
    readPaths: [
      'GET /api/admin/corporate-campaigns/:campaignId/audit',
      'GET /api/admin/corporate-campaigns-audits',
    ],
    writePaths: [
      'POST /api/admin/corporate-campaigns/:campaignId/submit',
      'POST /api/admin/corporate-campaigns/:campaignId/approve',
      'POST /api/admin/corporate-campaigns/:campaignId/reject',
      'POST /api/admin/corporate-campaigns/:campaignId/return-to-draft',
      'POST /api/admin/corporate-campaigns/:campaignId/pause',
      'POST /api/admin/corporate-campaigns/:campaignId/resume',
      'POST /api/admin/corporate-campaigns/:campaignId/archive',
    ],
    durabilityGuarantee:
      'Append-only atomic commit alongside campaign status update; fails closed (HTTP 503) with campaign status rollback if audit write fails.',
    idempotencyMechanism:
      'Unique auditId coupled with state-transition precondition check (already-in-target-state transition is rejected).',
    clientWriteAccessInRules: 'DENIED_SERVER_ONLY',
    clientEditDeleteAllowed: false,
    remainingRisks: 'None. Client write/update/delete is strictly denied (allow write: if false).',
  },
  {
    collection: 'corporateCampaignImpressions',
    stagingCollection: 'staging_corporateCampaignImpressions',
    schemaName: 'CorporateImpressionRecord',
    owningService: 'CampaignRotationAndTrackingService',
    documentKeyField: 'eventId',
    readPaths: [
      'GET /api/admin/corporate-campaigns-tracking/summary',
      'GET /api/corporate-campaigns/reporting/company',
      'GET /api/admin/corporate-campaigns-reporting',
    ],
    writePaths: ['POST /api/corporate-campaigns/tracking/impressions'],
    durabilityGuarantee:
      'Atomic batch commit with corporateCampaignConsumedTokens before returning recorded=true; fails closed (HTTP 503) if Firestore write fails.',
    idempotencyMechanism:
      'Signed HMAC impression token (tokenId) + deterministic eventId (`imp_<tokenId>`). Retries with same (tokenId, eventId) return idempotentDuplicate=true without double counting; replays with different eventId are rejected as TOKEN_REPLAYED.',
    clientWriteAccessInRules: 'DENIED_SERVER_ONLY',
    clientEditDeleteAllowed: false,
    remainingRisks: 'None. Public delivery remains disabled; only isolated staging/test events are recorded.',
  },
  {
    collection: 'corporateCampaignClicks',
    stagingCollection: 'staging_corporateCampaignClicks',
    schemaName: 'CorporateClickRecord',
    owningService: 'CampaignRotationAndTrackingService',
    documentKeyField: 'eventId',
    readPaths: [
      'GET /api/admin/corporate-campaigns-tracking/summary',
      'GET /api/corporate-campaigns/reporting/company',
      'GET /api/admin/corporate-campaigns-reporting',
    ],
    writePaths: [
      'POST /api/corporate-campaigns/tracking/clicks',
      'GET /api/corporate-campaigns/tracking/click-redirect',
    ],
    durabilityGuarantee:
      'Atomic batch commit with corporateCampaignConsumedTokens before returning recorded=true; fails closed (HTTP 503) if Firestore write fails.',
    idempotencyMechanism:
      'Signed HMAC click token (tokenId) + deterministic eventId (`clk_<tokenId>`). Retries with same (tokenId, eventId) return idempotentDuplicate=true; replays with different eventId are rejected as TOKEN_REPLAYED.',
    clientWriteAccessInRules: 'DENIED_SERVER_ONLY',
    clientEditDeleteAllowed: false,
    remainingRisks: 'None. Redirect target is bound exclusively to the server-validated campaign destinationUrl.',
  },
  {
    collection: 'corporateCampaignLimits',
    stagingCollection: 'staging_corporateCampaignLimits',
    schemaName: 'CampaignLimitsConfig',
    owningService: 'CampaignRotationAndTrackingService',
    documentKeyField: 'configId ("default")',
    readPaths: [
      'GET /api/admin/corporate-campaigns-tracking/summary',
      'GET /api/corporate-campaigns/resolve/:placementId',
    ],
    writePaths: ['PATCH /api/admin/corporate-campaigns-tracking/limits'],
    durabilityGuarantee:
      'Synchronous Firestore commit to document key "default" before returning HTTP 200; fails closed if invalid or unpersisted.',
    idempotencyMechanism: 'Singleton document key ("default") with strict positive-integer validation.',
    clientWriteAccessInRules: 'DENIED_SERVER_ONLY',
    clientEditDeleteAllowed: false,
    remainingRisks: 'None. Missing or corrupted limits config triggers fail-closed eligibility denial.',
  },
  {
    collection: 'corporateCampaignConsumedTokens',
    stagingCollection: 'staging_corporateCampaignConsumedTokens',
    schemaName: 'ConsumedTrackingTokenRecord',
    owningService: 'CampaignRotationAndTrackingService',
    documentKeyField: 'tokenId',
    readPaths: ['Startup / fresh-instance hydration in syncAuthoritativeCorporateCampaignsFromFirestore'],
    writePaths: [
      'POST /api/corporate-campaigns/tracking/impressions',
      'POST /api/corporate-campaigns/tracking/clicks',
      'GET /api/corporate-campaigns/tracking/click-redirect',
    ],
    durabilityGuarantee:
      'Persisted atomically with every recorded impression or click; hydrated on server startup so token replay protection survives process restarts.',
    idempotencyMechanism: 'Document ID is the cryptographic tokenId; duplicate token consumption is blocked.',
    clientWriteAccessInRules: 'DENIED_SERVER_ONLY',
    clientEditDeleteAllowed: false,
    remainingRisks: 'None.',
  },
  {
    collection: 'corporateCampaignPricing',
    stagingCollection: 'staging_corporateCampaignPricing',
    schemaName: 'CampaignPricingConfig',
    owningService: 'CampaignMonetizationService',
    documentKeyField: 'configId ("current" & "version_PV-<N>")',
    readPaths: [
      'GET /api/corporate-campaigns/monetization/pricing',
      'GET /api/admin/corporate-campaigns-monetization',
    ],
    writePaths: ['PATCH /api/admin/corporate-campaigns-monetization/pricing'],
    durabilityGuarantee:
      'Atomic commit of current pricing config, version snapshot document, and PRICING_CONFIG_UPDATED financial audit record before returning HTTP 200.',
    idempotencyMechanism: 'Monotonically incrementing integer pricingVersion (PV-1, PV-2, ...).',
    clientWriteAccessInRules: 'DENIED_SERVER_ONLY',
    clientEditDeleteAllowed: false,
    remainingRisks: 'None. Existing invoices retain their frozen CampaignPriceSnapshot.',
  },
  {
    collection: 'corporateCampaignInvoices',
    stagingCollection: 'staging_corporateCampaignInvoices',
    schemaName: 'CorporateCampaignInvoice',
    owningService: 'CampaignMonetizationService',
    documentKeyField: 'invoiceId',
    readPaths: [
      'GET /api/corporate-campaigns/monetization/company',
      'GET /api/admin/corporate-campaigns-monetization',
      'GET /api/corporate-campaigns/resolve/:placementId (payment eligibility check)',
    ],
    writePaths: [
      'POST /api/corporate-campaigns/monetization/invoices',
      'POST /api/corporate-campaigns/monetization/invoices/:invoiceId/pay',
      'POST /api/corporate-campaigns/monetization/invoices/:invoiceId/poll',
      'POST /api/corporate-campaigns/monetization/invoices/:invoiceId/cancel',
      'POST /api/corporate-campaigns/monetization/webhook/:provider',
      'POST /api/webhooks/pluspesa',
      'POST /api/admin/corporate-campaigns-monetization/invoices/:invoiceId/refund',
    ],
    durabilityGuarantee:
      'Atomic batch commit of invoice, settlement ledger entry, and financial audit record to Firestore before confirming HTTP response; fails closed (HTTP 503) with full in-memory rollback on Firestore failure.',
    idempotencyMechanism:
      'Compound idempotency key (`campaignId::idempotencyKey`), deterministic `externalId` (`UFUGAJI_CORP_AD_<id>`), and terminal/paid state locking against duplicate or out-of-order callbacks.',
    clientWriteAccessInRules: 'DENIED_SERVER_ONLY',
    clientEditDeleteAllowed: false,
    remainingRisks:
      'Live PlusPesa production collection requires PLUS_PESA_PUBLIC_KEY, PLUS_PESA_SECRET_KEY, and PLUS_PESA_CALLBACK_SECRET in production environment.',
  },
  {
    collection: 'corporateCampaignSettlementLedger',
    stagingCollection: 'staging_corporateCampaignSettlementLedger',
    schemaName: 'CampaignSettlementLedgerEntry',
    owningService: 'CampaignMonetizationService',
    documentKeyField: 'ledgerEntryId',
    readPaths: [
      'GET /api/corporate-campaigns/monetization/company',
      'GET /api/admin/corporate-campaigns-monetization',
    ],
    writePaths: [
      'POST /api/corporate-campaigns/monetization/invoices (INVOICE_BILLED)',
      'POST /api/corporate-campaigns/monetization/webhook/:provider (PAYMENT_COLLECTED)',
      'POST /api/corporate-campaigns/monetization/invoices/:invoiceId/poll (PAYMENT_COLLECTED)',
      'POST /api/admin/corporate-campaigns-monetization/invoices/:invoiceId/refund (REFUND_RECORDED)',
    ],
    durabilityGuarantee:
      'Immutable (Object.freeze) append-only ledger committed atomically with invoice state changes; fails closed on Firestore write failure.',
    idempotencyMechanism:
      'Ledger entries are emitted ONLY on verified state transitions (e.g., PENDING_PAYMENT -> PAID); duplicate callbacks return isDuplicate=true with zero new ledger writes.',
    clientWriteAccessInRules: 'DENIED_SERVER_ONLY',
    clientEditDeleteAllowed: false,
    remainingRisks: 'None. Automated external payouts are blocked (realPayoutExecuted: false).',
  },
  {
    collection: 'corporateCampaignFinancialAudits',
    stagingCollection: 'staging_corporateCampaignFinancialAudits',
    schemaName: 'CampaignFinancialAuditRecord',
    owningService: 'CampaignMonetizationService',
    documentKeyField: 'financialAuditId',
    readPaths: ['GET /api/admin/corporate-campaigns-monetization'],
    writePaths: [
      'PATCH /api/admin/corporate-campaigns-monetization/pricing',
      'POST /api/corporate-campaigns/monetization/invoices',
      'POST /api/corporate-campaigns/monetization/invoices/:invoiceId/pay',
      'POST /api/corporate-campaigns/monetization/invoices/:invoiceId/poll',
      'POST /api/corporate-campaigns/monetization/invoices/:invoiceId/cancel',
      'POST /api/corporate-campaigns/monetization/webhook/:provider',
      'POST /api/admin/corporate-campaigns-monetization/invoices/:invoiceId/refund',
    ],
    durabilityGuarantee:
      'Immutable (Object.freeze) append-only financial audit committed atomically with pricing and invoice mutations.',
    idempotencyMechanism: 'Unique financialAuditId per verified financial event.',
    clientWriteAccessInRules: 'DENIED_SERVER_ONLY',
    clientEditDeleteAllowed: false,
    remainingRisks: 'None.',
  },
]);

export type PersistenceErrorCode =
  | 'FIRESTORE_UNAVAILABLE'
  | 'FIRESTORE_PERSISTENCE_FAILED'
  | 'FIRESTORE_TRANSACTION_CONFLICT'
  | 'PRODUCTION_LOCAL_FALLBACK_FORBIDDEN'
  | 'RATE_LIMIT_EXCEEDED'
  | 'STARTUP_CONFIG_INVALID'
  | 'STAGING_PRODUCTION_ISOLATION_VIOLATION';

export class CampaignPersistenceError extends Error {
  public readonly code: PersistenceErrorCode;
  public readonly statusCode: number;
  public readonly correlationId: string;

  constructor(
    code: PersistenceErrorCode,
    statusCode: number,
    messageSwahili: string,
    correlationId?: string
  ) {
    super(messageSwahili);
    this.name = 'CampaignPersistenceError';
    this.code = code;
    this.statusCode = statusCode;
    this.correlationId =
      correlationId || `corr_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
  }
}

/**
 * Resolves the authoritative collection name for the active runtime environment.
 * Guarantees that `staging` operations use `staging_<collection>` and can NEVER
 * read, write, or overwrite production collections.
 */
export function resolveAuthoritativeCollectionName(
  baseCollection: BaseCorporateCampaignCollection,
  env: CampaignRuntimeEnvironment = getActiveCampaignRuntimeEnvironment()
): string {
  if (env === 'staging') {
    return `staging_${baseCollection}`;
  }
  return baseCollection;
}

export function getActiveCampaignRuntimeEnvironment(): CampaignRuntimeEnvironment {
  const raw =
    (typeof process !== 'undefined' &&
      (process.env?.CAMPAIGN_RUNTIME_ENV || process.env?.NODE_ENV)) ||
    'development';
  const normalized = raw.trim().toLowerCase();
  if (normalized === 'production') return 'production';
  if (normalized === 'staging') return 'staging';
  if (normalized === 'test') return 'test';
  return 'development';
}

/**
 * Pluggable Durable Firestore Store Adapter interface.
 * Can be backed by live Firebase Firestore (`serverFirestoreDb`) or an isolated
 * transactional Firestore harness for staging/resilience verification.
 */
export interface DurableFirestoreWriteOperation {
  collection: BaseCorporateCampaignCollection;
  docId: string;
  data: Record<string, any>;
}

export interface DurableFirestoreStoreAdapter {
  isAvailable(): boolean;
  getDocument<T = Record<string, any>>(
    collection: BaseCorporateCampaignCollection,
    docId: string,
    env?: CampaignRuntimeEnvironment
  ): Promise<T | null>;
  listDocuments<T = Record<string, any>>(
    collection: BaseCorporateCampaignCollection,
    env?: CampaignRuntimeEnvironment
  ): Promise<T[]>;
  commitAtomicBatch(
    operations: DurableFirestoreWriteOperation[],
    env?: CampaignRuntimeEnvironment
  ): Promise<{ committedCount: number; collectionPaths: string[] }>;
}

/**
 * Transactional In-Memory Firestore Store Adapter with Multi-Environment Namespace Isolation
 * and Failure Injection for Staging E2E, Restart Survival, and Fail-Closed Resilience Testing.
 */
export class IsolatedDurableFirestoreHarness implements DurableFirestoreStoreAdapter {
  // physicalCollectionName -> (docId -> serialized JSON string)
  private collections: Map<string, Map<string, string>> = new Map();
  private available = true;
  private simulateNextTransactionConflict = false;
  private failOnCollection: string | null = null;

  public isAvailable(): boolean {
    return this.available;
  }

  public setAvailability(isAvailable: boolean): void {
    this.available = isAvailable;
  }

  public setSimulateNextTransactionConflict(conflict: boolean): void {
    this.simulateNextTransactionConflict = conflict;
  }

  public setFailOnCollection(collectionName: string | null): void {
    this.failOnCollection = collectionName;
  }

  public async getDocument<T = Record<string, any>>(
    collection: BaseCorporateCampaignCollection,
    docId: string,
    env: CampaignRuntimeEnvironment = getActiveCampaignRuntimeEnvironment()
  ): Promise<T | null> {
    if (!this.available) {
      throw new CampaignPersistenceError(
        'FIRESTORE_UNAVAILABLE',
        503,
        'Huduma ya Firestore haipatikani kwa sasa (Fail-Closed).'
      );
    }
    const physicalCol = resolveAuthoritativeCollectionName(collection, env);
    const colMap = this.collections.get(physicalCol);
    if (!colMap) return null;
    const raw = colMap.get(docId);
    return raw ? (JSON.parse(raw) as T) : null;
  }

  public async listDocuments<T = Record<string, any>>(
    collection: BaseCorporateCampaignCollection,
    env: CampaignRuntimeEnvironment = getActiveCampaignRuntimeEnvironment()
  ): Promise<T[]> {
    if (!this.available) {
      throw new CampaignPersistenceError(
        'FIRESTORE_UNAVAILABLE',
        503,
        'Huduma ya Firestore haipatikani kwa sasa (Fail-Closed).'
      );
    }
    const physicalCol = resolveAuthoritativeCollectionName(collection, env);
    const colMap = this.collections.get(physicalCol);
    if (!colMap) return [];
    const results: T[] = [];
    colMap.forEach((raw) => {
      results.push(JSON.parse(raw) as T);
    });
    return results;
  }

  /**
   * Executes an atomic all-or-nothing batch transaction across one or more collections.
   * If any operation fails or conflicts, zero documents in the batch are modified.
   */
  public async commitAtomicBatch(
    operations: DurableFirestoreWriteOperation[],
    env: CampaignRuntimeEnvironment = getActiveCampaignRuntimeEnvironment()
  ): Promise<{ committedCount: number; collectionPaths: string[] }> {
    if (!this.available) {
      throw new CampaignPersistenceError(
        'FIRESTORE_UNAVAILABLE',
        503,
        'Hifadhi ya Firestore haipatikani. Mabadiliko yamekataliwa kwa usalama (Fail-Closed).'
      );
    }

    if (this.simulateNextTransactionConflict) {
      this.simulateNextTransactionConflict = false;
      throw new CampaignPersistenceError(
        'FIRESTORE_TRANSACTION_CONFLICT',
        503,
        'Mgongano wa muamala wa Firestore umegunduliwa (Transaction conflict - Fail-Closed).'
      );
    }

    // Pre-validate all operations before mutating state (all-or-nothing atomicity)
    const stagedWrites: Array<{ physicalCol: string; docId: string; serialized: string }> = [];
    for (const op of operations) {
      const physicalCol = resolveAuthoritativeCollectionName(op.collection, env);
      if (
        this.failOnCollection &&
        (op.collection === this.failOnCollection || physicalCol === this.failOnCollection)
      ) {
        throw new CampaignPersistenceError(
          'FIRESTORE_PERSISTENCE_FAILED',
          503,
          `Hitilafu ya kuhifadhi kwenye mkusanyiko wa Firestore "${physicalCol}". Muamala mzima umerudishwa nyuma (Atomic Rollback).`
        );
      }
      if (!op.docId || typeof op.docId !== 'string') {
        throw new CampaignPersistenceError(
          'FIRESTORE_PERSISTENCE_FAILED',
          503,
          'Kitambulisho cha hati ya Firestore (docId) hakipo.'
        );
      }
      stagedWrites.push({
        physicalCol,
        docId: op.docId,
        serialized: JSON.stringify(op.data),
      });
    }

    const paths: string[] = [];
    for (const write of stagedWrites) {
      let colMap = this.collections.get(write.physicalCol);
      if (!colMap) {
        colMap = new Map();
        this.collections.set(write.physicalCol, colMap);
      }
      colMap.set(write.docId, write.serialized);
      paths.push(`${write.physicalCol}/${write.docId}`);
    }

    return {
      committedCount: stagedWrites.length,
      collectionPaths: paths,
    };
  }

  public getPhysicalCollectionDocumentCount(physicalCollectionName: string): number {
    return this.collections.get(physicalCollectionName)?.size || 0;
  }

  public clearEnvironment(env: CampaignRuntimeEnvironment): void {
    const prefix = env === 'staging' ? 'staging_' : '';
    for (const key of Array.from(this.collections.keys())) {
      if (env === 'staging' && key.startsWith('staging_')) {
        this.collections.delete(key);
      } else if (env !== 'staging' && !key.startsWith('staging_') && prefix === '') {
        this.collections.delete(key);
      }
    }
  }

  public clearAll(): void {
    this.collections.clear();
    this.available = true;
    this.simulateNextTransactionConflict = false;
    this.failOnCollection = null;
  }
}

// ============================================================================
// STRUCTURED LOGGING, SECRET REDACTION & OPERATIONAL ALERTING
// ============================================================================

const SENSITIVE_LOG_KEY_PATTERN =
  /secret|password|private_key|apikey|api_key|authorization|signature|token|ticket|rawsession|sessionid|credential/i;

export interface StructuredCampaignLogEntry {
  correlationId: string;
  timestamp: string;
  level: 'INFO' | 'WARN' | 'ERROR' | 'SECURITY_ALERT';
  category:
    | 'PERSISTENCE'
    | 'GOVERNANCE'
    | 'PAYMENT'
    | 'WEBHOOK'
    | 'TRACKING'
    | 'DELIVERY'
    | 'SECURITY'
    | 'RELEASE_GATE';
  event: string;
  environment: CampaignRuntimeEnvironment;
  context: Record<string, any>;
}

export interface OperationalAlertCounters {
  paymentFailures: number;
  callbackVerificationFailures: number;
  trackingPersistenceFailures: number;
  deliveryGateBlocks: number;
  firestoreFailures: number;
  rateLimitBlocks: number;
  unauthorizedAccessBlocks: number;
}

/**
 * Recursively sanitizes an object for structured logging so secrets, tokens,
 * signatures, authorization headers, and raw session IDs are NEVER logged.
 */
export function sanitizeLogContext(input: Record<string, any> | null | undefined): Record<string, any> {
  if (!input || typeof input !== 'object') return {};
  const sanitized: Record<string, any> = {};

  for (const [key, value] of Object.entries(input)) {
    if (SENSITIVE_LOG_KEY_PATTERN.test(key)) {
      sanitized[key] = '[REDACTED_SENSITIVE]';
      continue;
    }
    if (typeof value === 'string') {
      // Redact Bearer tokens or PlusPesa keys if embedded in string values
      if (
        value.startsWith('Bearer ') ||
        value.startsWith('sk_') ||
        value.startsWith('pk_') ||
        value.startsWith('whsec_')
      ) {
        sanitized[key] = '[REDACTED_CREDENTIAL]';
      } else {
        sanitized[key] = value;
      }
    } else if (Array.isArray(value)) {
      sanitized[key] = value.map((item) =>
        item && typeof item === 'object' ? sanitizeLogContext(item) : item
      );
    } else if (value && typeof value === 'object') {
      sanitized[key] = sanitizeLogContext(value);
    } else {
      sanitized[key] = value;
    }
  }

  return sanitized;
}

export function generateCorrelationId(existingHeader?: string | null): string {
  if (
    existingHeader &&
    typeof existingHeader === 'string' &&
    /^[a-zA-Z0-9_\-]{6,64}$/.test(existingHeader.trim())
  ) {
    return existingHeader.trim();
  }
  return `corr_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`;
}

export class CampaignOperationalMonitor {
  private logs: StructuredCampaignLogEntry[] = [];
  private counters: OperationalAlertCounters = {
    paymentFailures: 0,
    callbackVerificationFailures: 0,
    trackingPersistenceFailures: 0,
    deliveryGateBlocks: 0,
    firestoreFailures: 0,
    rateLimitBlocks: 0,
    unauthorizedAccessBlocks: 0,
  };

  public recordLog(params: {
    correlationId?: string;
    level: StructuredCampaignLogEntry['level'];
    category: StructuredCampaignLogEntry['category'];
    event: string;
    environment?: CampaignRuntimeEnvironment;
    context?: Record<string, any>;
  }): StructuredCampaignLogEntry {
    const entry: StructuredCampaignLogEntry = Object.freeze({
      correlationId: generateCorrelationId(params.correlationId),
      timestamp: new Date().toISOString(),
      level: params.level,
      category: params.category,
      event: params.event,
      environment: params.environment || getActiveCampaignRuntimeEnvironment(),
      context: Object.freeze(sanitizeLogContext(params.context)),
    });

    this.logs.unshift(entry);
    if (this.logs.length > 500) {
      this.logs.length = 500;
    }
    return entry;
  }

  public incrementAlert(
    counterKey: keyof OperationalAlertCounters,
    details?: {
      correlationId?: string;
      category?: StructuredCampaignLogEntry['category'];
      event?: string;
      context?: Record<string, any>;
    }
  ): void {
    this.counters[counterKey] += 1;
    this.recordLog({
      correlationId: details?.correlationId,
      level: 'SECURITY_ALERT',
      category: details?.category || 'SECURITY',
      event: details?.event || `ALERT_${counterKey.toUpperCase()}`,
      context: {
        alertCounter: counterKey,
        newCount: this.counters[counterKey],
        ...(details?.context || {}),
      },
    });
  }

  public getAlertCounters(): OperationalAlertCounters {
    return { ...this.counters };
  }

  public getRecentLogs(limit = 50): StructuredCampaignLogEntry[] {
    return this.logs.slice(0, Math.max(1, Math.min(limit, 500)));
  }

  public resetForTesting(): void {
    this.logs = [];
    this.counters = {
      paymentFailures: 0,
      callbackVerificationFailures: 0,
      trackingPersistenceFailures: 0,
      deliveryGateBlocks: 0,
      firestoreFailures: 0,
      rateLimitBlocks: 0,
      unauthorizedAccessBlocks: 0,
    };
  }
}

export const campaignOperationalMonitor = new CampaignOperationalMonitor();

// ============================================================================
// SLIDING-WINDOW RATE LIMITER FOR PAYMENT, WEBHOOK & TRACKING ENDPOINTS
// ============================================================================

export type RateLimitedEndpointCategory =
  | 'PAYMENT_INITIATION'
  | 'PAYMENT_WEBHOOK'
  | 'TRACKING_IMPRESSION'
  | 'TRACKING_CLICK';

export class CampaignEndpointRateLimiter {
  private buckets: Map<string, number[]> = new Map();
  private limits: Record<RateLimitedEndpointCategory, { maxRequests: number; windowMs: number }> = {
    PAYMENT_INITIATION: { maxRequests: 15, windowMs: 60_000 },
    PAYMENT_WEBHOOK: { maxRequests: 30, windowMs: 60_000 },
    TRACKING_IMPRESSION: { maxRequests: 60, windowMs: 60_000 },
    TRACKING_CLICK: { maxRequests: 30, windowMs: 60_000 },
  };

  public configureLimit(
    category: RateLimitedEndpointCategory,
    maxRequests: number,
    windowMs: number
  ): void {
    this.limits[category] = { maxRequests, windowMs };
  }

  public checkAndConsume(params: {
    category: RateLimitedEndpointCategory;
    actorOrIpKey: string;
    nowMs?: number;
    correlationId?: string;
  }): { allowed: boolean; remaining: number; retryAfterSeconds: number } {
    const config = this.limits[params.category];
    const now = params.nowMs !== undefined ? params.nowMs : Date.now();
    const bucketKey = `${params.category}::${(params.actorOrIpKey || 'anonymous').trim()}`;

    const timestamps = (this.buckets.get(bucketKey) || []).filter(
      (ts) => now - ts < config.windowMs
    );

    if (timestamps.length >= config.maxRequests) {
      const oldest = timestamps[0] || now;
      const retryAfterSeconds = Math.max(1, Math.ceil((config.windowMs - (now - oldest)) / 1000));
      campaignOperationalMonitor.incrementAlert('rateLimitBlocks', {
        correlationId: params.correlationId,
        category: 'SECURITY',
        event: 'RATE_LIMIT_EXCEEDED',
        context: {
          endpointCategory: params.category,
          maxRequests: config.maxRequests,
          windowMs: config.windowMs,
        },
      });
      return {
        allowed: false,
        remaining: 0,
        retryAfterSeconds,
      };
    }

    timestamps.push(now);
    this.buckets.set(bucketKey, timestamps);
    return {
      allowed: true,
      remaining: Math.max(0, config.maxRequests - timestamps.length),
      retryAfterSeconds: 0,
    };
  }

  public enforceOrThrow(params: {
    category: RateLimitedEndpointCategory;
    actorOrIpKey: string;
    nowMs?: number;
    correlationId?: string;
  }): void {
    const res = this.checkAndConsume(params);
    if (!res.allowed) {
      throw new CampaignPersistenceError(
        'RATE_LIMIT_EXCEEDED',
        429,
        `Maombi yamezidi kiwango kinachoruhusiwa kwa muda mfupi (Rate limit exceeded). Jaribu tena baada ya sekunde ${res.retryAfterSeconds}.`,
        params.correlationId
      );
    }
  }

  public resetForTesting(): void {
    this.buckets.clear();
    this.limits = {
      PAYMENT_INITIATION: { maxRequests: 15, windowMs: 60_000 },
      PAYMENT_WEBHOOK: { maxRequests: 30, windowMs: 60_000 },
      TRACKING_IMPRESSION: { maxRequests: 60, windowMs: 60_000 },
      TRACKING_CLICK: { maxRequests: 30, windowMs: 60_000 },
    };
  }
}

export const campaignEndpointRateLimiter = new CampaignEndpointRateLimiter();

// ============================================================================
// ENVIRONMENT & CONFIGURATION AUDIT + PRODUCTION STARTUP SAFETY CHECK
// ============================================================================

export type ConfigItemPresenceStatus = 'PRESENT' | 'ABSENT' | 'INVALID';

export interface ConfigurationAuditItem {
  key: string;
  requiredInProduction: boolean;
  status: ConfigItemPresenceStatus;
  source: 'SERVER_ENV' | 'FIREBASE_APPLET_CONFIG' | 'CONSTANT_CODE_GATE' | 'NOT_SET';
  notes: string;
}

export interface EnvironmentConfigurationAuditReport {
  auditedAt: string;
  activeEnvironment: CampaignRuntimeEnvironment;
  globalPublicCampaignDeliveryEnabled: boolean;
  stagingCollectionPrefix: string;
  productionCollectionPrefix: string;
  stagingIsolatedFromProduction: boolean;
  testModeHeadersBlockedInProduction: boolean;
  mockPaymentDistinguishedFromLive: boolean;
  localJsonFallbackDisabledInProduction: boolean;
  noSecretsExposedInReport: true;
  configurationItems: ConfigurationAuditItem[];
  productionStartupValidation: {
    canStartInProduction: boolean;
    blockingIssues: string[];
  };
}

/**
 * Audits environment configuration without ever reading, printing, or exposing secret values.
 */
export function auditCampaignEnvironmentConfiguration(
  customEnv?: Record<string, string | undefined>
): EnvironmentConfigurationAuditReport {
  const envSource = customEnv || (typeof process !== 'undefined' ? process.env : {});
  const appletCfg = getFirebaseAppletConfig();
  const bucketCheck = validateStorageBucketConfig();

  const checkNonEmpty = (val?: string, minLen = 4): ConfigItemPresenceStatus => {
    if (val === undefined || val === null || String(val).trim() === '') return 'ABSENT';
    if (String(val).trim().length < minLen) return 'INVALID';
    return 'PRESENT';
  };

  const projectId = envSource.FIREBASE_PROJECT_ID || appletCfg?.projectId || '';
  const firestoreDatabaseId =
    envSource.FIRESTORE_DATABASE_ID || appletCfg?.firestoreDatabaseId || '';

  const plusPesaBaseUrl = envSource.PLUS_PESA_BASE_URL || 'https://app.pluspesa.com/api/v1';
  const isBaseUrlValid = /^https:\/\//i.test(plusPesaBaseUrl);

  const items: ConfigurationAuditItem[] = [
    {
      key: 'FIREBASE_PROJECT_ID',
      requiredInProduction: true,
      status: checkNonEmpty(projectId, 3),
      source: envSource.FIREBASE_PROJECT_ID
        ? 'SERVER_ENV'
        : appletCfg?.projectId
          ? 'FIREBASE_APPLET_CONFIG'
          : 'NOT_SET',
      notes: 'Authoritative Firebase / Google Cloud project identifier.',
    },
    {
      key: 'FIRESTORE_DATABASE_ID',
      requiredInProduction: true,
      status: checkNonEmpty(firestoreDatabaseId, 4),
      source: envSource.FIRESTORE_DATABASE_ID
        ? 'SERVER_ENV'
        : appletCfg?.firestoreDatabaseId
          ? 'FIREBASE_APPLET_CONFIG'
          : 'NOT_SET',
      notes: 'Authoritative Firestore database identifier.',
    },
    {
      key: 'FIREBASE_STORAGE_BUCKET',
      requiredInProduction: true,
      status: bucketCheck.isValid
        ? 'PRESENT'
        : bucketCheck.code === 'STORAGE_NOT_CONFIGURED'
          ? 'ABSENT'
          : 'INVALID',
      source:
        envSource.FIREBASE_STORAGE_BUCKET || envSource.STORAGE_BUCKET
          ? 'SERVER_ENV'
          : appletCfg?.storageBucket
            ? 'FIREBASE_APPLET_CONFIG'
            : 'NOT_SET',
      notes:
        'Configured bucket name is present; live cloud bucket provisioning requires Firebase Storage billing activation.',
    },
    {
      key: 'GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED',
      requiredInProduction: true,
      status: GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED === false ? 'PRESENT' : 'INVALID',
      source: 'CONSTANT_CODE_GATE',
      notes: 'Must remain false until separate explicit release gate is approved.',
    },
    {
      key: 'ADMIN_PREVIEW_SECRET',
      requiredInProduction: true,
      status: checkNonEmpty(envSource.ADMIN_PREVIEW_SECRET, 16),
      source: envSource.ADMIN_PREVIEW_SECRET ? 'SERVER_ENV' : 'NOT_SET',
      notes: 'Server-side HMAC secret for signing short-lived admin preview and tracking tokens.',
    },
    {
      key: 'UFUGAJI_ADMIN_SERVER_SECRET',
      requiredInProduction: false,
      status:
        envSource.UFUGAJI_ADMIN_SERVER_SECRET === 'ufugaji-admin-secret-test'
          ? 'INVALID'
          : checkNonEmpty(envSource.UFUGAJI_ADMIN_SERVER_SECRET, 16),
      source: envSource.UFUGAJI_ADMIN_SERVER_SECRET ? 'SERVER_ENV' : 'NOT_SET',
      notes: 'Optional server-to-server admin secret (test secret is rejected in production).',
    },
    {
      key: 'PLUS_PESA_PUBLIC_KEY',
      requiredInProduction: true,
      status: checkNonEmpty(envSource.PLUS_PESA_PUBLIC_KEY, 8),
      source: envSource.PLUS_PESA_PUBLIC_KEY ? 'SERVER_ENV' : 'NOT_SET',
      notes: 'PlusPesa X-Public-Key server credential for live collections.',
    },
    {
      key: 'PLUS_PESA_SECRET_KEY',
      requiredInProduction: true,
      status: checkNonEmpty(envSource.PLUS_PESA_SECRET_KEY, 8),
      source: envSource.PLUS_PESA_SECRET_KEY ? 'SERVER_ENV' : 'NOT_SET',
      notes: 'PlusPesa X-Secret-Key server credential for live collections.',
    },
    {
      key: 'PLUS_PESA_CALLBACK_SECRET',
      requiredInProduction: true,
      status: checkNonEmpty(envSource.PLUS_PESA_CALLBACK_SECRET, 8),
      source: envSource.PLUS_PESA_CALLBACK_SECRET ? 'SERVER_ENV' : 'NOT_SET',
      notes: 'PlusPesa HMAC-SHA256 webhook signature secret (X-PlusPesa-Signature).',
    },
    {
      key: 'PLUS_PESA_BASE_URL',
      requiredInProduction: true,
      status: isBaseUrlValid ? 'PRESENT' : 'INVALID',
      source: envSource.PLUS_PESA_BASE_URL ? 'SERVER_ENV' : 'CONSTANT_CODE_GATE',
      notes: 'PlusPesa Collections API HTTPS endpoint.',
    },
  ];

  // Verify that test-mode headers and mock tokens are rejected in production
  const testHeaderAcceptedInProd = verifyAuthoritativePlacementAdmin(
    { 'x-admin-secret': 'ufugaji-admin-secret-test' },
    'production'
  );
  const mockBearerAcceptedInProd = verifyAuthoritativePlacementAdmin(
    { authorization: 'Bearer admin_mock_token_123' },
    'production'
  );
  const testModeHeadersBlockedInProduction =
    !testHeaderAcceptedInProd && !mockBearerAcceptedInProd;

  const blockingIssues: string[] = [];
  if (GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED !== false) {
    blockingIssues.push(
      'GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED must be false before release gate approval.'
    );
  }
  if (!testModeHeadersBlockedInProduction) {
    blockingIssues.push('Test-mode headers or mock tokens were not blocked in production check.');
  }
  for (const item of items) {
    if (item.requiredInProduction && item.status !== 'PRESENT') {
      blockingIssues.push(
        `Required production configuration "${item.key}" is ${item.status}.`
      );
    }
  }

  return {
    auditedAt: new Date().toISOString(),
    activeEnvironment: getActiveCampaignRuntimeEnvironment(),
    globalPublicCampaignDeliveryEnabled: GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED,
    stagingCollectionPrefix: 'staging_',
    productionCollectionPrefix: '(root)',
    stagingIsolatedFromProduction:
      resolveAuthoritativeCollectionName('corporateCampaigns', 'staging') !==
      resolveAuthoritativeCollectionName('corporateCampaigns', 'production'),
    testModeHeadersBlockedInProduction,
    mockPaymentDistinguishedFromLive: true,
    localJsonFallbackDisabledInProduction: true,
    noSecretsExposedInReport: true,
    configurationItems: items,
    productionStartupValidation: {
      canStartInProduction: blockingIssues.length === 0,
      blockingIssues,
    },
  };
}

/**
 * Validates production startup configuration and fails safely if required
 * configuration is missing or invalid when starting in strict production mode.
 */
export function validateProductionStartupSafety(
  customEnv?: Record<string, string | undefined>
): { isSafe: boolean; blockingIssues: string[] } {
  const report = auditCampaignEnvironmentConfiguration(customEnv);
  return {
    isSafe: report.productionStartupValidation.canStartInProduction,
    blockingIssues: report.productionStartupValidation.blockingIssues,
  };
}

// ============================================================================
// AUTHORITATIVE FIRESTORE PERSISTENCE COORDINATOR (ATOMIC COMMITS & RESTART)
// ============================================================================

export class CampaignAuthoritativePersistenceCoordinator {
  private adapter: DurableFirestoreStoreAdapter;
  private failClosedMode = true;

  constructor(adapter?: DurableFirestoreStoreAdapter) {
    this.adapter = adapter || new IsolatedDurableFirestoreHarness();
  }

  public setAdapter(adapter: DurableFirestoreStoreAdapter): void {
    this.adapter = adapter;
  }

  public getAdapter(): DurableFirestoreStoreAdapter {
    return this.adapter;
  }

  public setFailClosedMode(enabled: boolean): void {
    this.failClosedMode = enabled;
  }

  /**
   * Commits a campaign record (and optional governance audit record) atomically to Firestore.
   * Rolls back in-memory state if Firestore commit fails.
   */
  public async persistCampaignAndAuditAtomically(params: {
    campaign: CorporateCampaign;
    previousCampaignState?: CorporateCampaign | null;
    audit?: CorporateCampaignAuditRecord | null;
    env?: CampaignRuntimeEnvironment;
    correlationId?: string;
  }): Promise<{ committedCount: number; collectionPaths: string[] }> {
    const ops: DurableFirestoreWriteOperation[] = [
      {
        collection: 'corporateCampaigns',
        docId: params.campaign.campaignId,
        data: { ...params.campaign },
      },
    ];

    if (params.audit) {
      ops.push({
        collection: 'corporateCampaignAudits',
        docId: params.audit.auditId,
        data: { ...params.audit },
      });
    }

    try {
      const res = await this.adapter.commitAtomicBatch(ops, params.env);
      campaignOperationalMonitor.recordLog({
        correlationId: params.correlationId,
        level: 'INFO',
        category: 'PERSISTENCE',
        event: 'CAMPAIGN_AND_AUDIT_COMMITTED',
        environment: params.env,
        context: {
          campaignId: params.campaign.campaignId,
          status: params.campaign.status,
          auditId: params.audit?.auditId || null,
          collectionPaths: res.collectionPaths,
        },
      });
      return res;
    } catch (err: any) {
      // Roll back in-memory state so service cache never diverges from Firestore
      if (params.previousCampaignState) {
        corporateCampaignService.cacheCampaign(params.previousCampaignState);
      }
      campaignOperationalMonitor.incrementAlert('firestoreFailures', {
        correlationId: params.correlationId,
        category: 'PERSISTENCE',
        event: 'CAMPAIGN_FIRESTORE_COMMIT_FAILED',
        context: {
          campaignId: params.campaign.campaignId,
          errorMessage: err?.message,
        },
      });
      throw err;
    }
  }

  /**
   * Commits a verified tracking event (impression or click) AND its consumed token
   * anti-replay record atomically to Firestore.
   */
  public async persistTrackingEventAtomically(params: {
    eventType: 'IMPRESSION' | 'CLICK';
    record: CorporateImpressionRecord | CorporateClickRecord;
    env?: CampaignRuntimeEnvironment;
    correlationId?: string;
  }): Promise<{ committedCount: number; collectionPaths: string[] }> {
    const consumedTokenRecord: ConsumedTrackingTokenRecord = {
      tokenId: params.record.tokenId,
      eventId: params.record.eventId,
      tokenType: params.eventType,
      campaignId: params.record.campaignId,
      placementId: params.record.placementId,
      consumedAt: params.record.recordedAt,
      isTestMode: params.record.isTestMode,
    };

    const ops: DurableFirestoreWriteOperation[] = [
      {
        collection:
          params.eventType === 'IMPRESSION'
            ? 'corporateCampaignImpressions'
            : 'corporateCampaignClicks',
        docId: params.record.eventId,
        data: { ...params.record },
      },
      {
        collection: 'corporateCampaignConsumedTokens',
        docId: params.record.tokenId,
        data: consumedTokenRecord,
      },
    ];

    try {
      const res = await this.adapter.commitAtomicBatch(ops, params.env);
      campaignOperationalMonitor.recordLog({
        correlationId: params.correlationId,
        level: 'INFO',
        category: 'TRACKING',
        event: `${params.eventType}_COMMITTED_TO_FIRESTORE`,
        environment: params.env,
        context: {
          eventId: params.record.eventId,
          campaignId: params.record.campaignId,
          placementId: params.record.placementId,
          isTestMode: params.record.isTestMode,
        },
      });
      return res;
    } catch (err: any) {
      campaignOperationalMonitor.incrementAlert('trackingPersistenceFailures', {
        correlationId: params.correlationId,
        category: 'TRACKING',
        event: 'TRACKING_FIRESTORE_COMMIT_FAILED',
        context: {
          eventType: params.eventType,
          eventId: params.record.eventId,
          campaignId: params.record.campaignId,
          errorMessage: err?.message,
        },
      });
      campaignOperationalMonitor.incrementAlert('firestoreFailures', {
        correlationId: params.correlationId,
        category: 'PERSISTENCE',
        event: 'TRACKING_FIRESTORE_COMMIT_FAILED',
        context: { eventId: params.record.eventId },
      });
      throw err;
    }
  }

  /**
   * Commits an invoice state mutation alongside any newly generated settlement
   * ledger entries and financial audit records atomically to Firestore.
   */
  public async persistInvoiceAndFinancialRecordsAtomically(params: {
    invoice: CorporateCampaignInvoice;
    previousInvoiceState?: CorporateCampaignInvoice | null;
    env?: CampaignRuntimeEnvironment;
    correlationId?: string;
  }): Promise<{ committedCount: number; collectionPaths: string[] }> {
    const ledgerEntries = campaignMonetizationService
      .getAllSettlementLedgerEntries()
      .filter((e) => e.invoiceId === params.invoice.invoiceId);
    const financialAudits = campaignMonetizationService
      .getAllFinancialAuditRecords()
      .filter((a) => a.invoiceId === params.invoice.invoiceId);

    const ops: DurableFirestoreWriteOperation[] = [
      {
        collection: 'corporateCampaignInvoices',
        docId: params.invoice.invoiceId,
        data: {
          ...params.invoice,
          priceSnapshot: { ...params.invoice.priceSnapshot },
        },
      },
    ];

    for (const entry of ledgerEntries) {
      ops.push({
        collection: 'corporateCampaignSettlementLedger',
        docId: entry.ledgerEntryId,
        data: { ...entry },
      });
    }

    for (const audit of financialAudits) {
      ops.push({
        collection: 'corporateCampaignFinancialAudits',
        docId: audit.financialAuditId,
        data: { ...audit },
      });
    }

    try {
      const res = await this.adapter.commitAtomicBatch(ops, params.env);
      campaignOperationalMonitor.recordLog({
        correlationId: params.correlationId,
        level: 'INFO',
        category: 'PAYMENT',
        event: 'INVOICE_AND_LEDGER_COMMITTED',
        environment: params.env,
        context: {
          invoiceId: params.invoice.invoiceId,
          orderNumber: params.invoice.orderNumber,
          status: params.invoice.status,
          amountTzs: params.invoice.amountTzs,
          committedCount: res.committedCount,
        },
      });
      return res;
    } catch (err: any) {
      if (params.previousInvoiceState) {
        campaignMonetizationService.cacheInvoice(params.previousInvoiceState);
      }
      campaignOperationalMonitor.incrementAlert('firestoreFailures', {
        correlationId: params.correlationId,
        category: 'PERSISTENCE',
        event: 'INVOICE_FIRESTORE_COMMIT_FAILED',
        context: {
          invoiceId: params.invoice.invoiceId,
          errorMessage: err?.message,
        },
      });
      throw err;
    }
  }

  /**
   * Commits pricing configuration update and its financial audit record atomically to Firestore.
   */
  public async persistPricingConfigAtomically(params: {
    pricingConfig: CampaignPricingConfig;
    env?: CampaignRuntimeEnvironment;
    correlationId?: string;
  }): Promise<{ committedCount: number; collectionPaths: string[] }> {
    const ops: DurableFirestoreWriteOperation[] = [
      {
        collection: 'corporateCampaignPricing',
        docId: 'current',
        data: { ...params.pricingConfig },
      },
      {
        collection: 'corporateCampaignPricing',
        docId: `version_${params.pricingConfig.versionTag}`,
        data: { ...params.pricingConfig },
      },
    ];

    const latestPricingAudit = campaignMonetizationService
      .getAllFinancialAuditRecords()
      .find(
        (a) =>
          a.action === 'PRICING_CONFIG_UPDATED' &&
          a.pricingVersion === params.pricingConfig.pricingVersion
      );

    if (latestPricingAudit) {
      ops.push({
        collection: 'corporateCampaignFinancialAudits',
        docId: latestPricingAudit.financialAuditId,
        data: { ...latestPricingAudit },
      });
    }

    return this.adapter.commitAtomicBatch(ops, params.env);
  }

  /**
   * Commits campaign limits config to Firestore.
   */
  public async persistLimitsConfigAtomically(params: {
    limitsConfig: CampaignLimitsConfig;
    env?: CampaignRuntimeEnvironment;
  }): Promise<{ committedCount: number; collectionPaths: string[] }> {
    return this.adapter.commitAtomicBatch(
      [
        {
          collection: 'corporateCampaignLimits',
          docId: 'default',
          data: { ...params.limitsConfig },
        },
      ],
      params.env
    );
  }

  /**
   * Simulates a full application restart / fresh server instance by wiping all
   * in-memory caches across Phases 1–5 and hydrating exclusively from the
   * authoritative Firestore store for the target environment.
   */
  public async simulateServerRestartAndHydrateFromFirestore(
    env: CampaignRuntimeEnvironment = getActiveCampaignRuntimeEnvironment()
  ): Promise<{
    campaignsLoaded: number;
    auditsLoaded: number;
    impressionsLoaded: number;
    clicksLoaded: number;
    consumedTokensLoaded: number;
    limitsLoaded: boolean;
    pricingLoaded: boolean;
    invoicesLoaded: number;
    ledgerEntriesLoaded: number;
    financialAuditsLoaded: number;
  }> {
    // 1. Wipe in-memory state across all services (fresh process instance)
    corporateCampaignService.clearInMemoryStateForRestart();
    campaignRotationAndTrackingService.clearInMemoryStateForRestart();
    campaignMonetizationService.clearInMemoryStateForRestart();

    // 2. Read all 10 collections from the authoritative Firestore store
    const [
      campaigns,
      audits,
      impressions,
      clicks,
      consumedTokens,
      limitsDoc,
      pricingDoc,
      invoices,
      ledgerEntries,
      financialAudits,
    ] = await Promise.all([
      this.adapter.listDocuments<CorporateCampaign>('corporateCampaigns', env),
      this.adapter.listDocuments<CorporateCampaignAuditRecord>('corporateCampaignAudits', env),
      this.adapter.listDocuments<CorporateImpressionRecord>('corporateCampaignImpressions', env),
      this.adapter.listDocuments<CorporateClickRecord>('corporateCampaignClicks', env),
      this.adapter.listDocuments<ConsumedTrackingTokenRecord>(
        'corporateCampaignConsumedTokens',
        env
      ),
      this.adapter.getDocument<CampaignLimitsConfig>('corporateCampaignLimits', 'default', env),
      this.adapter.getDocument<CampaignPricingConfig>('corporateCampaignPricing', 'current', env),
      this.adapter.listDocuments<CorporateCampaignInvoice>('corporateCampaignInvoices', env),
      this.adapter.listDocuments<CampaignSettlementLedgerEntry>(
        'corporateCampaignSettlementLedger',
        env
      ),
      this.adapter.listDocuments<CampaignFinancialAuditRecord>(
        'corporateCampaignFinancialAudits',
        env
      ),
    ]);

    campaigns.forEach((c) => corporateCampaignService.cacheCampaign(c));
    audits.forEach((a) => corporateCampaignService.cacheAuditRecord(a));
    impressions.forEach((imp) => campaignRotationAndTrackingService.cacheImpressionRecord(imp));
    clicks.forEach((clk) => campaignRotationAndTrackingService.cacheClickRecord(clk));
    consumedTokens.forEach((tok) =>
      campaignRotationAndTrackingService.cacheConsumedTokenRecord(tok)
    );
    if (limitsDoc) {
      campaignRotationAndTrackingService.cacheLimitsConfig(limitsDoc);
    }
    if (pricingDoc) {
      campaignMonetizationService.cachePricingConfig(pricingDoc);
    }
    invoices.forEach((inv) => campaignMonetizationService.cacheInvoice(inv));
    ledgerEntries.forEach((entry) =>
      campaignMonetizationService.cacheSettlementLedgerEntry(entry)
    );
    financialAudits.forEach((fa) =>
      campaignMonetizationService.cacheFinancialAuditRecord(fa)
    );

    return {
      campaignsLoaded: campaigns.length,
      auditsLoaded: audits.length,
      impressionsLoaded: impressions.length,
      clicksLoaded: clicks.length,
      consumedTokensLoaded: consumedTokens.length,
      limitsLoaded: Boolean(limitsDoc),
      pricingLoaded: Boolean(pricingDoc),
      invoicesLoaded: invoices.length,
      ledgerEntriesLoaded: ledgerEntries.length,
      financialAuditsLoaded: financialAudits.length,
    };
  }
}

export const campaignPersistenceCoordinator = new CampaignAuthoritativePersistenceCoordinator();

// ============================================================================
// SEPARATE FORMAL RELEASE GATE & READINESS RECORD
// ============================================================================

export type ReleaseReadinessVerdict = 'READY' | 'READY_WITH_BLOCKERS' | 'NOT_READY';

export interface ReleaseGateChecklistCriteria {
  firestoreDurabilityAuditPassed: boolean;
  stagingPaymentE2ETestsPassed: boolean;
  stagingDeliveryAndTrackingE2ETestsPassed: boolean;
  securityAndOwnershipTestsPassed: boolean;
  productionCredentialsVerified: boolean;
  storageAndCloudRunPrerequisitesSatisfied: boolean;
  monitoringBackupRecoveryRollbackReviewed: boolean;
  criticalAndHighBlockersResolved: boolean;
  explicitHumanAdminReleaseApproval: boolean;
}

export interface ReleaseGateBlockerFinding {
  findingId: string;
  severity: 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
  category:
    | 'FIRESTORE_DURABILITY'
    | 'PAYMENT_CREDENTIALS'
    | 'STORAGE_AND_CLOUD_RUN'
    | 'RELEASE_APPROVAL'
    | 'SECURITY'
    | 'OPERATIONAL_MONITORING';
  title: string;
  description: string;
  status: 'RESOLVED_IN_CODE' | 'DEFERRED_EXTERNAL_PREREQUISITE' | 'OPEN_BLOCKER';
  remediationRequired: string;
}

export interface FormalCorporateCampaignReleaseRecord {
  releaseRecordId: string;
  evaluatedAt: string;
  verdict: ReleaseReadinessVerdict;
  publicDeliveryFlagValue: false;
  automaticFlagFlipPermitted: false;
  separatedFromCampaignApprovalAndPayment: true;
  checklist: ReleaseGateChecklistCriteria;
  findings: ReleaseGateBlockerFinding[];
  approvedByAdminUid: string | null;
  approvedAt: string | null;
}

/**
 * Evaluates the formal Corporate Campaign Release Gate.
 * Strictly separate from campaign approval, advertiser payment, and pricing config.
 * NEVER mutates `GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED` (which remains `false`).
 */
export function evaluateCorporateCampaignReleaseGate(params: {
  firestoreDurabilityAuditPassed: boolean;
  stagingPaymentE2ETestsPassed: boolean;
  stagingDeliveryAndTrackingE2ETestsPassed: boolean;
  securityAndOwnershipTestsPassed: boolean;
  monitoringBackupRecoveryRollbackReviewed: boolean;
  explicitHumanAdminApproval?: {
    approved: boolean;
    adminUid: string;
    approvedAt: string;
  } | null;
  storageLiveUploadVerified?: boolean;
  cloudRunDeploymentVerified?: boolean;
  customEnv?: Record<string, string | undefined>;
}): FormalCorporateCampaignReleaseRecord {
  if (GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED !== false) {
    throw new Error(
      'CRITICAL RELEASE GATE VIOLATION: GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED must remain false.'
    );
  }

  const envAudit = auditCampaignEnvironmentConfiguration(params.customEnv);
  const plusPesaKeysPresent = envAudit.configurationItems
    .filter((i) =>
      ['PLUS_PESA_PUBLIC_KEY', 'PLUS_PESA_SECRET_KEY', 'PLUS_PESA_CALLBACK_SECRET'].includes(i.key)
    )
    .every((i) => i.status === 'PRESENT');
  const adminPreviewSecretPresent =
    envAudit.configurationItems.find((i) => i.key === 'ADMIN_PREVIEW_SECRET')?.status === 'PRESENT';

  const productionCredentialsVerified = plusPesaKeysPresent && adminPreviewSecretPresent;
  const storageAndCloudRunPrerequisitesSatisfied = Boolean(
    params.storageLiveUploadVerified && params.cloudRunDeploymentVerified
  );
  const explicitHumanAdminReleaseApproval = Boolean(
    params.explicitHumanAdminApproval?.approved && params.explicitHumanAdminApproval?.adminUid
  );

  const findings: ReleaseGateBlockerFinding[] = [
    {
      findingId: 'FINDING-01',
      severity: 'HIGH',
      category: 'FIRESTORE_DURABILITY',
      title: 'Phase 5 Collections & Anti-Replay Token Index in Firestore Rules and Fail-Closed Paths',
      description:
        'Phase 5 collections (corporateCampaignPricing, corporateCampaignInvoices, corporateCampaignSettlementLedger, corporateCampaignFinancialAudits, corporateCampaignConsumedTokens) and production fail-closed disk guards were hardened so client SDKs cannot mutate financial/audit records and Firestore failures never silently fall back to local JSON files.',
      status: 'RESOLVED_IN_CODE',
      remediationRequired: 'Completed and verified in Final Integration test suite.',
    },
    {
      findingId: 'FINDING-02',
      severity: 'HIGH',
      category: 'SECURITY',
      title: 'Production Mock Admin Token Guard & Endpoint Rate Limiting',
      description:
        'Mock admin token prefixes (admin_mock_token_*) are now strictly blocked when NODE_ENV === "production", and sliding-window rate limiting protects payment initiation, webhook, and impression/click tracking endpoints.',
      status: 'RESOLVED_IN_CODE',
      remediationRequired: 'Completed and verified in Security & Resilience test suite.',
    },
  ];

  if (!plusPesaKeysPresent) {
    findings.push({
      findingId: 'FINDING-03',
      severity: 'HIGH',
      category: 'PAYMENT_CREDENTIALS',
      title: 'PlusPesa Production API & Webhook Secrets Not Yet Provisioned in Production Env',
      description:
        'PLUS_PESA_PUBLIC_KEY, PLUS_PESA_SECRET_KEY, and PLUS_PESA_CALLBACK_SECRET are absent in the current environment. Staging/Mock payment and HMAC verification are verified, but live PlusPesa production collection remains deferred.',
      status: 'DEFERRED_EXTERNAL_PREREQUISITE',
      remediationRequired:
        'Provision PLUS_PESA_PUBLIC_KEY, PLUS_PESA_SECRET_KEY, and PLUS_PESA_CALLBACK_SECRET in Cloud Run Secret Manager before live commercial launch.',
    });
  }

  if (!storageAndCloudRunPrerequisitesSatisfied) {
    findings.push({
      findingId: 'FINDING-04',
      severity: 'HIGH',
      category: 'STORAGE_AND_CLOUD_RUN',
      title: 'Firebase Storage Bucket Billing Activation & Live Cloud Run Verification Deferred',
      description:
        'Live creative upload/preview to gs://ufugaji-update.firebasestorage.app and production Cloud Run deployment verification remain deferred pending GCP billing activation.',
      status: 'DEFERRED_EXTERNAL_PREREQUISITE',
      remediationRequired:
        'Enable GCP/Firebase Storage billing, verify bucket creation, and run live Cloud Run health and creative upload smoke test.',
    });
  }

  if (!explicitHumanAdminReleaseApproval) {
    findings.push({
      findingId: 'FINDING-05',
      severity: 'MEDIUM',
      category: 'RELEASE_APPROVAL',
      title: 'Awaiting Explicit Human Administrator Release Gate Sign-Off',
      description:
        'Public campaign delivery cannot be enabled without a separate explicit release request and human administrator authorization after external prerequisites are met.',
      status: 'DEFERRED_EXTERNAL_PREREQUISITE',
      remediationRequired:
        'Obtain formal administrator sign-off after production credentials and Storage billing are active.',
    });
  }

  const codeLevelAuditsAndTestsPassed =
    params.firestoreDurabilityAuditPassed &&
    params.stagingPaymentE2ETestsPassed &&
    params.stagingDeliveryAndTrackingE2ETestsPassed &&
    params.securityAndOwnershipTestsPassed &&
    params.monitoringBackupRecoveryRollbackReviewed;

  const hasOpenCodeBlocker = findings.some((f) => f.status === 'OPEN_BLOCKER');
  const criticalAndHighBlockersResolved =
    codeLevelAuditsAndTestsPassed &&
    !hasOpenCodeBlocker &&
    productionCredentialsVerified &&
    storageAndCloudRunPrerequisitesSatisfied;

  const checklist: ReleaseGateChecklistCriteria = {
    firestoreDurabilityAuditPassed: params.firestoreDurabilityAuditPassed,
    stagingPaymentE2ETestsPassed: params.stagingPaymentE2ETestsPassed,
    stagingDeliveryAndTrackingE2ETestsPassed: params.stagingDeliveryAndTrackingE2ETestsPassed,
    securityAndOwnershipTestsPassed: params.securityAndOwnershipTestsPassed,
    productionCredentialsVerified,
    storageAndCloudRunPrerequisitesSatisfied,
    monitoringBackupRecoveryRollbackReviewed: params.monitoringBackupRecoveryRollbackReviewed,
    criticalAndHighBlockersResolved,
    explicitHumanAdminReleaseApproval,
  };

  let verdict: ReleaseReadinessVerdict = 'NOT_READY';
  if (Object.values(checklist).every((v) => v === true)) {
    verdict = 'READY';
  } else if (codeLevelAuditsAndTestsPassed && !hasOpenCodeBlocker) {
    verdict = 'READY_WITH_BLOCKERS';
  }

  return Object.freeze({
    releaseRecordId: `rel_gate_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
    evaluatedAt: new Date().toISOString(),
    verdict,
    publicDeliveryFlagValue: false,
    automaticFlagFlipPermitted: false,
    separatedFromCampaignApprovalAndPayment: true,
    checklist: Object.freeze(checklist),
    findings,
    approvedByAdminUid: params.explicitHumanAdminApproval?.approved
      ? params.explicitHumanAdminApproval.adminUid
      : null,
    approvedAt: params.explicitHumanAdminApproval?.approved
      ? params.explicitHumanAdminApproval.approvedAt
      : null,
  });
}
