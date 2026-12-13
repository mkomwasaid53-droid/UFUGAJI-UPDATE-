/**
 * Ufugaji Update — Corporate Campaign Management
 * Phase 1 & Phase 2: Campaign Foundation, Governance, Approval & Audit
 *
 * Strict boundary rules:
 * - Governs campaign definitions, metadata, placement association, submission,
 *   review queue, approval/rejection, pause/resume, archive, and append-only audit trail.
 * - Public delivery is globally disabled in Phase 2.
 * - Does NOT include payment status, paid impression quotas, pricing, or billing.
 * - Client-supplied role, actor UID, approval status, and audit fields are strictly rejected.
 */

import { PlacementId } from './adPlacementTypes';

export type CorporateCampaignStatus =
  | 'DRAFT'
  | 'PENDING_APPROVAL'
  | 'APPROVED'
  | 'REJECTED'
  | 'PAUSED'
  | 'ARCHIVED'
  | 'COMPLETED';

export type GovernanceAction =
  | 'SUBMIT_FOR_APPROVAL'
  | 'APPROVE'
  | 'REJECT'
  | 'RETURN_TO_DRAFT'
  | 'PAUSE'
  | 'RESUME'
  | 'ARCHIVE';

export interface CorporateCampaignAuditRecord {
  auditId: string;
  campaignId: string;
  action: GovernanceAction;
  previousStatus: CorporateCampaignStatus;
  newStatus: CorporateCampaignStatus;
  actorUid: string;
  actorEmail?: string;
  reason?: string | null;
  timestamp: string;
  metadata?: Record<string, any>;
}

export interface CorporateCampaign {
  campaignId: string;
  advertiserName: string;
  campaignName: string;
  placementId: PlacementId;
  imageUrl: string;
  storagePath?: string;
  destinationUrl: string;
  status: CorporateCampaignStatus;
  startDate?: string | null;
  endDate?: string | null;
  internalNotes?: string | null;
  version: 'V1.0' | 'V2.0' | 'V3.0';
  createdBy: string;
  updatedBy: string;
  createdAt: string;
  updatedAt: string;

  // Phase 2: Governance, Submission, Review & Lifecycle Tracking
  submittedAt?: string | null;
  submittedBy?: string | null;
  reviewedAt?: string | null;
  reviewedBy?: string | null;
  rejectionReason?: string | null;
  pausedAt?: string | null;
  pausedBy?: string | null;
  pauseReason?: string | null;
  resumedAt?: string | null;
  resumedBy?: string | null;

  // Phase 3: Optional Per-Campaign Limit Overrides
  impressionCap?: number | null;
  clickCap?: number | null;

  // Phase 4: Server-Authoritative Advertiser Ownership Binding
  advertiserId?: string;
  advertiserOwnerUid?: string | null;
  advertiserEmail?: string | null;

  // Phase 5: Commercial & Payment Coordination (Separate from Governance Status)
  paymentRequired?: boolean;
}

export interface CreateCampaignDraftInput {
  advertiserName: string;
  campaignName: string;
  placementId: PlacementId;
  imageUrl: string;
  storagePath?: string;
  destinationUrl: string;
  startDate?: string | null;
  endDate?: string | null;
  internalNotes?: string | null;
  impressionCap?: number | null;
  clickCap?: number | null;
  advertiserId?: string;
  advertiserOwnerUid?: string | null;
  advertiserEmail?: string | null;
  paymentRequired?: boolean;
}

export interface UpdateCampaignDraftInput {
  advertiserName?: string;
  campaignName?: string;
  placementId?: PlacementId;
  imageUrl?: string;
  storagePath?: string;
  destinationUrl?: string;
  startDate?: string | null;
  endDate?: string | null;
  internalNotes?: string | null;
  status?: CorporateCampaignStatus;
  impressionCap?: number | null;
  clickCap?: number | null;
  advertiserId?: string;
  advertiserOwnerUid?: string | null;
  advertiserEmail?: string | null;
  paymentRequired?: boolean;
}

export interface SubmitCampaignInput {
  notes?: string;
}

export interface ApproveCampaignInput {
  notes?: string;
}

export interface RejectCampaignInput {
  rejectionReason: string;
}

export interface PauseCampaignInput {
  reason?: string;
}

export interface ResumeCampaignInput {
  reason?: string;
}

export interface ReturnToDraftInput {
  reason?: string;
}

export interface CampaignValidationResult {
  isValid: boolean;
  errors: Record<string, string>;
  sanitized?: Partial<CorporateCampaign>;
}

// ============================================================================
// PHASE 3: CAMPAIGN LIMITS, ROTATION & TRACKING TYPES
// ============================================================================

export interface CampaignLimitsConfig {
  maxActiveCampaignsPerAdvertiser: number;
  maxCampaignsPerPlacement: number;
  defaultImpressionCapPerCampaign: number;
  defaultClickCapPerCampaign: number;
  maxImpressionsPerSessionPerCampaign: number;
  updatedAt: string;
  updatedBy: string;
}

export type CampaignEligibilityReasonCode =
  | 'ELIGIBLE'
  | 'PUBLIC_DELIVERY_DISABLED'
  | 'LIMIT_CONFIG_INVALID'
  | 'PLACEMENT_INVALID'
  | 'PLACEMENT_DISABLED'
  | 'STATUS_NOT_APPROVED'
  | 'PAYMENT_REQUIRED_NOT_PAID'
  | 'MISSING_SCHEDULE'
  | 'NOT_STARTED_YET'
  | 'EXPIRED'
  | 'UNSAFE_DESTINATION_URL'
  | 'MISSING_CREATIVE'
  | 'IMPRESSION_CAP_REACHED'
  | 'CLICK_CAP_REACHED'
  | 'SESSION_FREQUENCY_CAP_REACHED'
  | 'ADVERTISER_ACTIVE_LIMIT_EXCEEDED'
  | 'PLACEMENT_ACTIVE_LIMIT_EXCEEDED';

export interface CampaignEligibilityEvaluation {
  campaignId: string;
  isEligible: boolean;
  reasonCode: CampaignEligibilityReasonCode;
  reasonSwahili: string;
  impressionsCount: number;
  impressionCap: number;
  clicksCount: number;
  clickCap: number;
}

export interface GovernedTrackingTokenPayload {
  tokenId: string;
  tokenType: 'IMPRESSION' | 'CLICK';
  campaignId: string;
  placementId: PlacementId;
  destinationUrl?: string;
  sessionContextHash: string;
  isPreview: boolean;
  issuedAt: number;
  expiresAt: number;
  signature: string;
}

export interface CorporateImpressionRecord {
  eventId: string;
  tokenId: string;
  campaignId: string;
  placementId: PlacementId;
  sessionContextHash: string; // Anonymized one-way hash; raw session ID is never stored
  viewport: 'mobile' | 'desktop';
  recordedAt: string; // Server-authoritative timestamp
  isTestMode: boolean;
}

export interface CorporateClickRecord {
  eventId: string;
  tokenId: string;
  campaignId: string;
  placementId: PlacementId;
  destinationUrl: string;
  sessionContextHash: string; // Anonymized one-way hash; raw session ID is never stored
  recordedAt: string; // Server-authoritative timestamp
  isTestMode: boolean;
  isSaleOrLeadProof: false;
}

export interface CampaignResolutionOutput {
  hasCampaign: boolean;
  reasonCode: CampaignEligibilityReasonCode | 'NO_ELIGIBLE_CAMPAIGN';
  reasonSwahili: string;
  publicDeliveryEnabled: boolean;
  isolatedTestMode: boolean;
  campaign?: {
    campaignId: string;
    creativeId: string;
    placementId: PlacementId;
    imageUrl: string;
    destinationUrl: string;
    clickTrackingUrl: string;
    impressionToken: string;
    clickToken: string;
    disclosureText: string;
  } | null;
}

export interface AdminCampaignTrackingSummaryItem {
  campaignId: string;
  campaignName: string;
  advertiserName: string;
  placementId: PlacementId;
  status: CorporateCampaignStatus;
  isEligibleInTestResolver: boolean;
  eligibilityReasonCode: CampaignEligibilityReasonCode;
  eligibilityReasonSwahili: string;
  impressions: number;
  impressionCap: number;
  clicks: number;
  clickCap: number;
  startDate: string | null;
  endDate: string | null;
}

// ============================================================================
// PHASE 4: CORPORATE CAMPAIGN REPORTING TYPES (COMPANY & ADMIN)
// ============================================================================

export type ReportingEnvironmentMode = 'TEST_SANDBOX' | 'PRODUCTION_PUBLIC';

export interface DailyPerformanceTrendPoint {
  dateKey: string; // YYYY-MM-DD in server UTC timezone
  impressions: number;
  clicks: number;
  ctr: number; // Percentage: (clicks / impressions) * 100, rounded to 2 decimal places (0 when impressions === 0)
}

export interface PlacementPerformanceSummary {
  placementId: PlacementId;
  displayName: string;
  campaignCount: number;
  activeApprovedCampaignCount: number;
  impressions: number;
  clicks: number;
  ctr: number;
}

export interface CompanyCampaignReportItem {
  campaignId: string;
  campaignName: string;
  advertiserName: string;
  advertiserId: string;
  placementId: PlacementId;
  status: CorporateCampaignStatus;
  startDate: string | null;
  endDate: string | null;
  destinationUrl: string;
  impressions: number;
  clicks: number;
  ctr: number;
  dailyTrend: DailyPerformanceTrendPoint[];
}

export interface AdminCampaignReportItem extends CompanyCampaignReportItem {
  // Admin-only sensitive governance & ownership metadata (never exposed in company-scoped reports)
  advertiserOwnerUid: string | null;
  advertiserEmail: string | null;
  internalNotes: string | null;
  createdBy: string;
  reviewedBy: string | null;
  impressionCap: number;
  clickCap: number;
}

export interface ReportingPaginationMetadata {
  page: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

export interface ReportingDeliveryMetadata {
  publicDeliveryEnabled: boolean;
  environmentMode: ReportingEnvironmentMode;
  isSandboxTestDataOnly: boolean;
  dataClassificationLabel: 'TEST_SANDBOX_DATA_ONLY' | 'PUBLIC_PRODUCTION_DATA';
  bannerNoticeSwahili: string;
  timezoneConvention: 'UTC';
  dateWindow: {
    startDateKey: string; // YYYY-MM-DD
    endDateKey: string;   // YYYY-MM-DD
    windowDays: number;
    maxAllowedWindowDays: number;
  };
  authoritativeStore: 'DURABLE_FIRESTORE' | 'ISOLATED_TEST_MEMORY';
}

export interface CompanyCampaignReportResponse {
  success: true;
  reportScope: 'COMPANY_SCOPED';
  companyIdentity: {
    advertiserOwnerUid: string;
    advertiserEmail: string | null;
    advertiserNames: string[];
  };
  deliveryMetadata: ReportingDeliveryMetadata;
  summary: {
    totalCampaigns: number;
    activeApprovedCampaigns: number;
    totalImpressions: number;
    totalClicks: number;
    overallCtr: number;
  };
  placementBreakdown: PlacementPerformanceSummary[];
  dailyTrend: DailyPerformanceTrendPoint[];
  campaigns: CompanyCampaignReportItem[];
  pagination: ReportingPaginationMetadata;
}

export interface AdminCampaignReportResponse {
  success: true;
  reportScope: 'ADMIN_GLOBAL';
  deliveryMetadata: ReportingDeliveryMetadata;
  appliedFilters: {
    campaignId: string | null;
    advertiser: string | null;
    placementId: PlacementId | null;
    status: CorporateCampaignStatus | null;
    startDateKey: string;
    endDateKey: string;
    environmentMode: ReportingEnvironmentMode;
  };
  summary: {
    totalCampaignsMatching: number;
    activeApprovedCampaigns: number;
    totalImpressions: number;
    totalClicks: number;
    overallCtr: number;
    distinctAdvertisersCount: number;
  };
  placementComparisons: PlacementPerformanceSummary[];
  dailyTrend: DailyPerformanceTrendPoint[];
  campaigns: AdminCampaignReportItem[];
  pagination: ReportingPaginationMetadata;
}

// ============================================================================
// PHASE 5: CORPORATE CAMPAIGN MONETIZATION, PRICING, INVOICING & LEDGER TYPES
// ============================================================================
// Currency & Monetary Representation Convention:
// - Currency is strictly 'TZS' (Tanzanian Shilling).
// - All monetary amounts are represented as validated non-negative safe integers
//   in whole TZS (`integer TZS`, atomic unit = 1 TZS). Fractional amounts,
//   decimals, negative values, NaN, and non-TZS currencies are rejected.
// ============================================================================

export type CampaignCurrency = 'TZS';

export type CampaignPricingModel = 'FIXED_PACKAGE' | 'CPM' | 'CPC';

export type CampaignInvoiceStatus =
  | 'DRAFT'
  | 'PENDING_PAYMENT'
  | 'PAID'
  | 'FAILED'
  | 'CANCELLED'
  | 'REFUNDED';

export interface CampaignFixedPackageDefinition {
  packageId: string;
  displayNameSw: string;
  placementId: PlacementId;
  durationDays: number;
  priceTzs: number; // Integer TZS
  includedImpressionsCap: number;
  includedClicksCap: number;
  isActive: boolean;
}

export interface CampaignPricingConfig {
  pricingVersion: number;
  versionTag: string; // e.g. 'PV-1'
  currency: CampaignCurrency;
  unitRepresentation: 'INTEGER_TZS';
  enabledModels: CampaignPricingModel[];
  defaultModel: CampaignPricingModel;
  fixedPackages: CampaignFixedPackageDefinition[];
  cpmRateTzsPerThousand: Record<PlacementId, number>; // Integer TZS per 1,000 valid impressions
  cpcRateTzsPerClick: Record<PlacementId, number>;    // Integer TZS per valid click
  minimumOrderAmountTzs: number;
  maximumOrderAmountTzs: number;
  defaultInvoiceDueDays: number;
  enforcePaymentOnAllApprovedCampaigns: boolean;
  updatedAt: string;
  updatedBy: string;
  changeReason?: string | null;
}

export interface CampaignPriceSnapshot {
  pricingVersion: number;
  versionTag: string;
  pricingModel: CampaignPricingModel;
  placementId: PlacementId;
  packageId?: string | null;
  packageNameSw?: string | null;
  durationDays?: number | null;
  unitRateTzs: number; // Fixed package price, CPM rate per 1k, or CPC rate per click (integer TZS)
  quantityUnits: number; // 1 for FIXED_PACKAGE, target impressions for CPM, target clicks for CPC
  subtotalAmountTzs: number;
  taxAmountTzs: number;
  totalAmountTzs: number;
  currency: CampaignCurrency;
  unitRepresentation: 'INTEGER_TZS';
  publicDeliveryEnabledAtCapture: boolean;
  isSandboxOnlyPricing: boolean;
  capturedAt: string;
}

export interface CorporateCampaignInvoice {
  invoiceId: string;
  orderNumber: string; // e.g. UFU-INV-2026-0001
  campaignId: string;
  campaignName: string;
  placementId: PlacementId;
  advertiserId: string;
  advertiserName: string;
  advertiserOwnerUid: string;
  advertiserEmail: string | null;
  status: CampaignInvoiceStatus;
  priceSnapshot: CampaignPriceSnapshot;
  amountTzs: number; // Integer TZS (authoritative server-computed total)
  currency: CampaignCurrency;
  dueDate: string;
  idempotencyKey: string;
  externalId: string; // UFUGAJI_CORP_AD_<invoiceId>
  paymentProvider: 'PLUSPESA' | 'MOCK_PROVIDER' | null;
  providerReference: string | null;
  providerUuid: string | null;
  customerPhone: string | null;
  providerNetwork: string | null;
  checkoutUrl: string | null;
  paymentInstructions: string | null;
  isSandboxTransaction: boolean;
  paidAt: string | null;
  verifiedBySource: string | null; // e.g. 'WEBHOOK_PLUSPESA' | 'POLL_PLUSPESA' | 'WEBHOOK_MOCK_PROVIDER'
  receiptNumber: string | null;
  failureReason: string | null;
  cancelledAt: string | null;
  cancelledBy: string | null;
  cancelReason: string | null;
  refundedAt: string | null;
  refundedBy: string | null;
  refundReason: string | null;
  createdAt: string;
  updatedAt: string;
  createdBy: string;
}

export type CampaignSettlementEntryType =
  | 'INVOICE_BILLED'
  | 'PAYMENT_COLLECTED'
  | 'CREDIT_ADJUSTMENT'
  | 'REFUND_RECORDED';

export type CampaignSettlementStatus =
  | 'OPEN_RECEIVABLE'
  | 'SETTLED_TO_PLATFORM'
  | 'ADJUSTED'
  | 'REFUND_OWED_MANUAL_SETTLEMENT_PENDING'
  | 'CANCELLED_VOID';

/**
 * Immutable Accounting & Settlement Ledger Entry.
 * Commercial Model Documentation:
 * - Ufugaji Update operates a direct Advertiser-to-Platform Collection Model
 *   ('PLATFORM_COLLECTS_FROM_ADVERTISER').
 * - Advertisers pay the platform for ad campaigns; the platform does NOT owe
 *   ad-network revenue-share payouts to advertisers.
 * - Amounts owed back to an advertiser only arise on authorized refunds/adjustments,
 *   which are recorded as 'REFUND_OWED_MANUAL_SETTLEMENT_PENDING' without
 *   triggering automated external payouts.
 */
export interface CampaignSettlementLedgerEntry {
  readonly ledgerEntryId: string;
  readonly invoiceId: string;
  readonly orderNumber: string;
  readonly campaignId: string;
  readonly advertiserId: string;
  readonly advertiserName: string;
  readonly advertiserOwnerUid: string;
  readonly entryType: CampaignSettlementEntryType;
  readonly commercialDirection: 'ADVERTISER_TO_PLATFORM' | 'PLATFORM_TO_ADVERTISER_REFUND';
  readonly grossAmountTzs: number;
  readonly providerFeeTzs: number;
  readonly platformNetAmountTzs: number;
  readonly amountOwedByAdvertiserTzs: number;
  readonly amountOwedToAdvertiserTzs: number;
  readonly currency: CampaignCurrency;
  readonly settlementStatus: CampaignSettlementStatus;
  readonly isSandboxEntry: boolean;
  readonly realPayoutExecuted: false; // Real payouts are strictly disabled unless a verified payout provider & authorization exist
  readonly providerReference: string | null;
  readonly pricingVersion: number;
  readonly recordedBy: string;
  readonly notes: string;
  readonly createdAt: string;
}

export type CampaignFinancialAuditAction =
  | 'PRICING_CONFIG_UPDATED'
  | 'INVOICE_CREATED'
  | 'INVOICE_SUBMITTED_FOR_PAYMENT'
  | 'PAYMENT_COLLECTION_INITIATED'
  | 'PAYMENT_WEBHOOK_VERIFIED'
  | 'PAYMENT_STATUS_POLLED'
  | 'INVOICE_MARKED_PAID'
  | 'INVOICE_MARKED_FAILED'
  | 'INVOICE_CANCELLED'
  | 'INVOICE_REFUNDED'
  | 'CREDIT_ADJUSTMENT_RECORDED'
  | 'SPOOFING_OR_TAMPER_REJECTED';

export interface CampaignFinancialAuditRecord {
  readonly financialAuditId: string;
  readonly action: CampaignFinancialAuditAction;
  readonly invoiceId: string | null;
  readonly campaignId: string | null;
  readonly advertiserId: string | null;
  readonly previousStatus: CampaignInvoiceStatus | null;
  readonly newStatus: CampaignInvoiceStatus | null;
  readonly amountTzs: number | null;
  readonly currency: CampaignCurrency;
  readonly pricingVersion: number;
  readonly actorUid: string;
  readonly actorRole: 'ADMIN' | 'COMPANY_ADVERTISER' | 'PAYMENT_WEBHOOK' | 'SYSTEM';
  readonly reason: string | null;
  readonly timestamp: string;
  readonly metadata?: Record<string, any>;
}


