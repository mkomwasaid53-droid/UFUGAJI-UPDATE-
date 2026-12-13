/**
 * ============================================================================
 * UFUGAJI UPDATE — CORPORATE CAMPAIGN MANAGEMENT V1.0
 * PHASE 5: MONETIZATION, PRICING, INVOICING, PLUSPESA & SETTLEMENT GOVERNANCE
 * ============================================================================
 *
 * Commercial & Security Architecture:
 * 1. Currency & Monetary Representation:
 *    - Currency is strictly 'TZS' (Tanzanian Shilling).
 *    - All monetary amounts are validated safe non-negative integers in whole TZS
 *      (`INTEGER_TZS`, atomic unit = 1 TZS). Fractional, negative, NaN, or non-TZS
 *      values are strictly rejected.
 * 2. Versioned Server-Authoritative Pricing:
 *    - Supports 'FIXED_PACKAGE', 'CPM' (cost per 1,000 valid impressions), and
 *      'CPC' (cost per valid click).
 *    - While `GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED === false`, CPM and CPC are
 *      strictly sandbox-only (`isSandboxOnlyPricing = true`) and cannot generate
 *      real production charges or bill sandbox tracking events as real charges.
 *    - Every invoice captures an immutable `CampaignPriceSnapshot` at creation.
 *    - Admin-only pricing updates increment `pricingVersion` and record an
 *      append-only financial audit entry.
 * 3. Order & Invoice State Machine:
 *    - States: 'DRAFT' -> 'PENDING_PAYMENT' -> 'PAID' | 'FAILED' | 'CANCELLED',
 *      'FAILED' -> 'PENDING_PAYMENT' | 'CANCELLED', 'PAID' -> 'REFUNDED'.
 *    - Client inputs can never set 'PAID', provider references, paid timestamps,
 *      or override server-calculated prices (`CLIENT_SPOOFING_REJECTED`).
 * 4. PlusPesa & Provider Verification:
 *    - Reuses established `PaymentProvider` (`PlusPesaPaymentProvider` & `MockPaymentProvider`).
 *    - Verifies webhook signatures (`verifyPaymentCallback`) AND cross-verifies
 *      provider transaction status (`getPaymentStatus`) before marking 'PAID'.
 *    - Safely handles retries, duplicate callbacks (idempotent), and out-of-order
 *      callbacks (never downgrades 'PAID').
 * 5. Strict Separation of Governance Approval & Payment Status:
 *    - Paying an invoice NEVER auto-approves a campaign.
 *    - Approving a campaign NEVER auto-marks an invoice as paid.
 *    - Scheduling/delivery eligibility requires BOTH `campaign.status === 'APPROVED'`
 *      AND verified `'PAID'` invoice status whenever payment is required.
 *    - Global public delivery remains disabled (`GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED === false`).
 * 6. Immutable Settlement Ledger & Commercial Model:
 *    - Platform collects advertising fees from corporate advertisers
 *      (`PLATFORM_COLLECTS_FROM_ADVERTISER`); advertisers are not owed ad-network
 *      revenue-share payouts (`realPayoutExecuted: false`).
 *    - Refunds/adjustments are recorded immutably in the settlement ledger.
 */

import * as crypto from 'crypto';
import { PlacementId } from '../../types/adPlacementTypes';
import {
  CorporateCampaign,
  CampaignCurrency,
  CampaignPricingModel,
  CampaignInvoiceStatus,
  CampaignFixedPackageDefinition,
  CampaignPricingConfig,
  CampaignPriceSnapshot,
  CorporateCampaignInvoice,
  CampaignSettlementEntryType,
  CampaignSettlementStatus,
  CampaignSettlementLedgerEntry,
  CampaignFinancialAuditAction,
  CampaignFinancialAuditRecord,
} from '../../types/corporateCampaign';
import { isValidPlacementId } from './adPlacementRegistry';
import { corporateCampaignService } from './corporateCampaignService';
import {
  campaignRotationAndTrackingService,
  GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED,
} from './campaignRotationAndTrackingService';
import {
  VerifiedReportingActor,
  isCampaignOwnedByCompanyActor,
  resolveCampaignAdvertiserId,
} from './campaignReportingService';
import { PaymentProvider } from '../payment/paymentProviderInterface';
import { PlusPesaPaymentProvider } from '../payment/plusPesaPaymentProvider';
import { MockPaymentProvider } from '../payment/mockPaymentProvider';
import {
  normalizeTanzanianPhoneNumber,
  resolvePlusPesaProvider,
  generateCorporateCampaignPaymentExternalId,
} from '../payment/paymentUtils';

export const CORPORATE_CAMPAIGN_MONETIZATION_STORAGE_FILE =
  'data/corporate_campaign_monetization.json';

export const COMMERCIAL_SETTLEMENT_POLICY = Object.freeze({
  commercialModel: 'PLATFORM_COLLECTS_FROM_ADVERTISER' as const,
  currency: 'TZS' as const,
  unitRepresentation: 'INTEGER_TZS' as const,
  advertiserRevenueSharePayoutsApplicable: false as const,
  realAutomatedPayoutsEnabled: false as const,
  platformFeePercentage: 0,
  estimatedProviderCollectionFeeBps: 250, // 2.5% illustrative mobile money collection fee for net accounting
  policyStatementSwahili:
    'Ufugaji Update inakusanya ada za matangazo kutoka kwa makampuni yanayotangaza (Advertiser Collection Model). Mfumo haulipi gawio la mapato kwa watangazaji; marejesho ya fedha (refunds) yanarekodiwa kwenye daftari la uhasibu (Settlement Ledger) kwa uhakiki wa msimamizi pekee.',
});

export const DEFAULT_FIXED_PACKAGES: readonly CampaignFixedPackageDefinition[] = Object.freeze([
  Object.freeze({
    packageId: 'PKG_GULIO_7D',
    displayNameSw: 'Kifurushi cha Gulio Top Banner — Siku 7',
    placementId: 'GULIO_TOP_BANNER' as PlacementId,
    durationDays: 7,
    priceTzs: 50000,
    includedImpressionsCap: 15000,
    includedClicksCap: 1000,
    isActive: true,
  }),
  Object.freeze({
    packageId: 'PKG_GULIO_30D',
    displayNameSw: 'Kifurushi cha Gulio Top Banner — Siku 30',
    placementId: 'GULIO_TOP_BANNER' as PlacementId,
    durationDays: 30,
    priceTzs: 150000,
    includedImpressionsCap: 60000,
    includedClicksCap: 4000,
    isActive: true,
  }),
  Object.freeze({
    packageId: 'PKG_MARKETPLACE_7D',
    displayNameSw: 'Kifurushi cha Soko (Marketplace) Top Banner — Siku 7',
    placementId: 'MARKETPLACE_TOP_BANNER' as PlacementId,
    durationDays: 7,
    priceTzs: 40000,
    includedImpressionsCap: 12000,
    includedClicksCap: 800,
    isActive: true,
  }),
  Object.freeze({
    packageId: 'PKG_MARKETPLACE_30D',
    displayNameSw: 'Kifurushi cha Soko (Marketplace) Top Banner — Siku 30',
    placementId: 'MARKETPLACE_TOP_BANNER' as PlacementId,
    durationDays: 30,
    priceTzs: 120000,
    includedImpressionsCap: 50000,
    includedClicksCap: 3500,
    isActive: true,
  }),
]);

export const DEFAULT_CAMPAIGN_PRICING_CONFIG: CampaignPricingConfig = {
  pricingVersion: 1,
  versionTag: 'PV-1',
  currency: 'TZS',
  unitRepresentation: 'INTEGER_TZS',
  enabledModels: ['FIXED_PACKAGE', 'CPM', 'CPC'],
  defaultModel: 'FIXED_PACKAGE',
  fixedPackages: DEFAULT_FIXED_PACKAGES.map((p) => ({ ...p })),
  cpmRateTzsPerThousand: {
    GULIO_TOP_BANNER: 5000,
    MARKETPLACE_TOP_BANNER: 4000,
  },
  cpcRateTzsPerClick: {
    GULIO_TOP_BANNER: 250,
    MARKETPLACE_TOP_BANNER: 200,
  },
  minimumOrderAmountTzs: 5000,
  maximumOrderAmountTzs: 50000000,
  defaultInvoiceDueDays: 7,
  enforcePaymentOnAllApprovedCampaigns: false,
  updatedAt: '2026-01-01T00:00:00.000Z',
  updatedBy: 'SYSTEM_DEFAULT',
  changeReason: 'Usanidi wa awali wa bei za kampeni za makampuni (Phase 5 Default).',
};

export type CampaignMonetizationErrorCode =
  | 'AUTH_REQUIRED'
  | 'ADMIN_REQUIRED'
  | 'COMPANY_OWNERSHIP_DENIED'
  | 'CLIENT_SPOOFING_REJECTED'
  | 'INVALID_PRICING_CONFIG'
  | 'INVALID_PRICING_INPUT'
  | 'SANDBOX_PRICING_MODEL_CHARGE_BLOCKED'
  | 'CAMPAIGN_NOT_FOUND'
  | 'INVOICE_NOT_FOUND'
  | 'INVALID_INVOICE_TRANSITION'
  | 'INVALID_PHONE_OR_NETWORK'
  | 'PROVIDER_COLLECTION_FAILED'
  | 'SIGNATURE_VERIFICATION_FAILED'
  | 'PROVIDER_STATUS_VERIFICATION_FAILED'
  | 'AMOUNT_MISMATCH'
  | 'CURRENCY_MISMATCH'
  | 'PAYOUT_NOT_SUPPORTED_IN_COMMERCIAL_MODEL'
  | 'FIRESTORE_AUTHORITATIVE_REQUIRED';

export class CampaignMonetizationError extends Error {
  public readonly code: CampaignMonetizationErrorCode;
  public readonly statusCode: number;

  constructor(code: CampaignMonetizationErrorCode, statusCode: number, messageSwahili: string) {
    super(messageSwahili);
    this.name = 'CampaignMonetizationError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

let fsModule: any = null;
let pathModule: any = null;

export function initCampaignMonetizationStorage(fs: any, path: any): void {
  fsModule = fs;
  pathModule = path;
}

if (typeof window === 'undefined') {
  try {
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    fsModule = require('fs');
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    pathModule = require('path');
  } catch {
    // Browser bundle fallback
  }
}

/**
 * Validates that an amount is a safe integer in whole TZS (`integer TZS`).
 */
export function isValidIntegerTzsAmount(
  value: unknown,
  options?: { allowZero?: boolean; min?: number; max?: number }
): value is number {
  if (typeof value !== 'number' || !Number.isFinite(value) || !Number.isSafeInteger(value)) {
    return false;
  }
  const minAllowed = options?.min !== undefined ? options.min : options?.allowZero ? 0 : 1;
  if (value < minAllowed) return false;
  if (options?.max !== undefined && value > options.max) return false;
  return true;
}

/**
 * Validates a full `CampaignPricingConfig` candidate.
 */
export function validateCampaignPricingConfig(config: unknown): {
  isValid: boolean;
  errorSwahili?: string;
} {
  if (!config || typeof config !== 'object') {
    return { isValid: false, errorSwahili: 'Usanidi wa bei haupo au si kitu halali.' };
  }
  const c = config as CampaignPricingConfig;

  if (c.currency !== 'TZS') {
    return {
      isValid: false,
      errorSwahili: `Sarafu "${c.currency}" hairuhusiwi. Lazima iwe TZS pekee.`,
    };
  }

  if (c.unitRepresentation !== 'INTEGER_TZS') {
    return {
      isValid: false,
      errorSwahili: 'Muundo wa kiasi cha fedha lazima uwe INTEGER_TZS (namba kamili ya TZS).',
    };
  }

  if (!isValidIntegerTzsAmount(c.pricingVersion, { min: 1 })) {
    return { isValid: false, errorSwahili: 'Toleo la bei (pricingVersion) lazima liwe namba kamili >= 1.' };
  }

  if (!Array.isArray(c.enabledModels) || c.enabledModels.length === 0) {
    return { isValid: false, errorSwahili: 'Lazima kuwe na angalau mfumo mmoja wa bei uliowashwa.' };
  }

  const validModels: CampaignPricingModel[] = ['FIXED_PACKAGE', 'CPM', 'CPC'];
  for (const m of c.enabledModels) {
    if (!validModels.includes(m)) {
      return { isValid: false, errorSwahili: `Mfumo wa bei "${m}" hautambuliki.` };
    }
  }

  if (!validModels.includes(c.defaultModel) || !c.enabledModels.includes(c.defaultModel)) {
    return {
      isValid: false,
      errorSwahili: 'Mfumo chaguomsingi wa bei (defaultModel) lazima uwe miongoni mwa mifumo iliyowashwa.',
    };
  }

  if (!isValidIntegerTzsAmount(c.minimumOrderAmountTzs, { min: 100 })) {
    return {
      isValid: false,
      errorSwahili: 'Kiwango cha chini cha oda (minimumOrderAmountTzs) lazima kiwe namba kamili >= 100 TZS.',
    };
  }

  if (
    !isValidIntegerTzsAmount(c.maximumOrderAmountTzs, { min: c.minimumOrderAmountTzs }) ||
    c.minimumOrderAmountTzs > c.maximumOrderAmountTzs
  ) {
    return {
      isValid: false,
      errorSwahili: 'Kiwango cha juu cha oda lazima kiwe kikubwa au sawa na kiwango cha chini cha oda.',
    };
  }

  if (!isValidIntegerTzsAmount(c.defaultInvoiceDueDays, { min: 1, max: 90 })) {
    return {
      isValid: false,
      errorSwahili: 'Siku za kulipa ankara (defaultInvoiceDueDays) lazima ziwe kati ya 1 na 90.',
    };
  }

  // Validate CPM & CPC rates for both placements
  const requiredPlacements: PlacementId[] = ['GULIO_TOP_BANNER', 'MARKETPLACE_TOP_BANNER'];
  if (!c.cpmRateTzsPerThousand || typeof c.cpmRateTzsPerThousand !== 'object') {
    return { isValid: false, errorSwahili: 'Viwango vya CPM havipo.' };
  }
  if (!c.cpcRateTzsPerClick || typeof c.cpcRateTzsPerClick !== 'object') {
    return { isValid: false, errorSwahili: 'Viwango vya CPC havipo.' };
  }

  for (const pId of requiredPlacements) {
    if (!isValidIntegerTzsAmount(c.cpmRateTzsPerThousand[pId], { min: 100, max: c.maximumOrderAmountTzs })) {
      return {
        isValid: false,
        errorSwahili: `Kiwango cha CPM kwa ${pId} lazima kiwe namba kamili ya TZS (>= 100).`,
      };
    }
    if (!isValidIntegerTzsAmount(c.cpcRateTzsPerClick[pId], { min: 10, max: c.maximumOrderAmountTzs })) {
      return {
        isValid: false,
        errorSwahili: `Kiwango cha CPC kwa ${pId} lazima kiwe namba kamili ya TZS (>= 10).`,
      };
    }
  }

  // Validate Fixed Packages
  if (!Array.isArray(c.fixedPackages) || c.fixedPackages.length === 0) {
    return { isValid: false, errorSwahili: 'Lazima kuwe na angalau kifurushi kimoja cha bei maalum (fixedPackages).' };
  }

  const seenPkgIds = new Set<string>();
  for (const pkg of c.fixedPackages) {
    if (!pkg || !pkg.packageId || typeof pkg.packageId !== 'string' || !pkg.packageId.trim()) {
      return { isValid: false, errorSwahili: 'Kila kifurushi lazima kiwe na packageId halali.' };
    }
    if (seenPkgIds.has(pkg.packageId)) {
      return { isValid: false, errorSwahili: `packageId "${pkg.packageId}" imejirudia.` };
    }
    seenPkgIds.add(pkg.packageId);

    if (!isValidPlacementId(pkg.placementId)) {
      return { isValid: false, errorSwahili: `Nafasi ya tangazo "${pkg.placementId}" kwenye kifurushi si sahihi.` };
    }
    if (!isValidIntegerTzsAmount(pkg.durationDays, { min: 1, max: 365 })) {
      return { isValid: false, errorSwahili: `Muda wa kifurushi "${pkg.packageId}" lazima uwe kati ya siku 1 na 365.` };
    }
    if (
      !isValidIntegerTzsAmount(pkg.priceTzs, {
        min: c.minimumOrderAmountTzs,
        max: c.maximumOrderAmountTzs,
      })
    ) {
      return {
        isValid: false,
        errorSwahili: `Bei ya kifurushi "${pkg.packageId}" (${pkg.priceTzs} TZS) lazima iwe namba kamili kati ya ${c.minimumOrderAmountTzs} na ${c.maximumOrderAmountTzs} TZS.`,
      };
    }
    if (!isValidIntegerTzsAmount(pkg.includedImpressionsCap, { min: 100 })) {
      return {
        isValid: false,
        errorSwahili: `Ukomo wa kuonekana (includedImpressionsCap) kwenye "${pkg.packageId}" si sahihi.`,
      };
    }
    if (!isValidIntegerTzsAmount(pkg.includedClicksCap, { min: 10 })) {
      return {
        isValid: false,
        errorSwahili: `Ukomo wa kubofya (includedClicksCap) kwenye "${pkg.packageId}" si sahihi.`,
      };
    }
  }

  return { isValid: true };
}

/**
 * Defines valid state transitions for `CorporateCampaignInvoice`.
 */
const ALLOWED_INVOICE_STATE_TRANSITIONS: Record<
  CampaignInvoiceStatus,
  readonly CampaignInvoiceStatus[]
> = Object.freeze({
  DRAFT: Object.freeze(['PENDING_PAYMENT', 'CANCELLED'] as const),
  PENDING_PAYMENT: Object.freeze(['PAID', 'FAILED', 'CANCELLED'] as const),
  FAILED: Object.freeze(['PENDING_PAYMENT', 'CANCELLED'] as const),
  PAID: Object.freeze(['REFUNDED'] as const),
  CANCELLED: Object.freeze([] as const),
  REFUNDED: Object.freeze([] as const),
});

export function isValidInvoiceStatusTransition(
  fromStatus: CampaignInvoiceStatus,
  toStatus: CampaignInvoiceStatus
): boolean {
  const allowed = ALLOWED_INVOICE_STATE_TRANSITIONS[fromStatus];
  return Array.isArray(allowed) && allowed.includes(toStatus);
}

export class CampaignMonetizationService {
  private pricingConfig: CampaignPricingConfig = {
    ...DEFAULT_CAMPAIGN_PRICING_CONFIG,
    fixedPackages: DEFAULT_FIXED_PACKAGES.map((p) => ({ ...p })),
    cpmRateTzsPerThousand: { ...DEFAULT_CAMPAIGN_PRICING_CONFIG.cpmRateTzsPerThousand },
    cpcRateTzsPerClick: { ...DEFAULT_CAMPAIGN_PRICING_CONFIG.cpcRateTzsPerClick },
  };
  private pricingHistory: CampaignPricingConfig[] = [];
  private invoices: Map<string, CorporateCampaignInvoice> = new Map();
  private externalIdToInvoiceId: Map<string, string> = new Map();
  private providerRefToInvoiceId: Map<string, string> = new Map();
  private idempotencyKeyToInvoiceId: Map<string, string> = new Map();
  private settlementLedger: CampaignSettlementLedgerEntry[] = [];
  private financialAudits: CampaignFinancialAuditRecord[] = [];
  private orderSequenceCounter = 0;

  private providers: Map<string, PaymentProvider> = new Map();
  private defaultProviderName: 'PLUSPESA' | 'MOCK_PROVIDER' = 'PLUSPESA';

  constructor() {
    const plusPesa = new PlusPesaPaymentProvider();
    const mock = new MockPaymentProvider();
    this.registerProvider(plusPesa);
    this.registerProvider(mock);

    this.loadFromDisk();

    // Register payment eligibility hook with Phase 3 Rotation & Tracking Service
    campaignRotationAndTrackingService.registerPaymentEligibilityValidator(
      (campaign, options) => this.evaluateCampaignPaymentEligibilityForDelivery(campaign, options)
    );
  }

  public registerProvider(provider: PaymentProvider): void {
    this.providers.set(provider.providerName.toUpperCase(), provider);
  }

  public getProvider(name?: string | null): PaymentProvider {
    const target = (name || this.defaultProviderName).toUpperCase();
    const found = this.providers.get(target);
    if (found) return found;
    const fallback = this.providers.get('PLUSPESA') || Array.from(this.providers.values())[0];
    if (!fallback) {
      throw new Error(`Hakuna mtoa huduma wa malipo aliyesajiliwa: ${target}`);
    }
    return fallback;
  }

  public setDefaultProvider(name: 'PLUSPESA' | 'MOCK_PROVIDER'): void {
    this.defaultProviderName = name;
  }

  public isLivePlusPesaConfigured(): boolean {
    const plusPesa = this.providers.get('PLUSPESA');
    return Boolean(plusPesa && plusPesa.isConfigured);
  }

  public getProviderStatusSummary() {
    const plusPesa = this.providers.get('PLUSPESA') as PlusPesaPaymentProvider | undefined;
    const safeCfg = plusPesa?.getSafeConfig ? plusPesa.getSafeConfig() : null;
    const isLiveReady = Boolean(plusPesa && plusPesa.isConfigured);
    const publicDeliveryEnabled = campaignRotationAndTrackingService.isPublicDeliveryEnabled();

    return {
      defaultProvider: this.defaultProviderName,
      plusPesaConfigured: isLiveReady,
      livePaymentVerificationDeferred: !isLiveReady,
      publicDeliveryEnabled,
      cpmAndCpcSandboxOnly: !publicDeliveryEnabled,
      safePlusPesaConfig: safeCfg,
      commercialSettlementPolicy: COMMERCIAL_SETTLEMENT_POLICY,
      statusNoticeSwahili: !isLiveReady
        ? 'Uthibitishaji wa malipo ya moja kwa moja (Live PlusPesa) umeahirishwa hadi funguo za uzalishaji na malipo ya mradi (billing) vitakapowashwa. Mfumo unatumia hali salama ya majaribio (Sandbox/Mock Mode).'
        : 'PlusPesa imeunganishwa kwa uthibitishaji wa malipo ya ankara za kampeni.',
    };
  }

  public isProductionRuntime(): boolean {
    return typeof process !== 'undefined' && process.env?.NODE_ENV === 'production';
  }

  public clearInMemoryStateForRestart(): void {
    this.pricingConfig = {
      ...DEFAULT_CAMPAIGN_PRICING_CONFIG,
      fixedPackages: DEFAULT_FIXED_PACKAGES.map((p) => ({ ...p })),
      cpmRateTzsPerThousand: { ...DEFAULT_CAMPAIGN_PRICING_CONFIG.cpmRateTzsPerThousand },
      cpcRateTzsPerClick: { ...DEFAULT_CAMPAIGN_PRICING_CONFIG.cpcRateTzsPerClick },
    };
    this.pricingHistory = [];
    this.invoices.clear();
    this.externalIdToInvoiceId.clear();
    this.providerRefToInvoiceId.clear();
    this.idempotencyKeyToInvoiceId.clear();
    this.settlementLedger = [];
    this.financialAudits = [];
    this.orderSequenceCounter = 0;
  }

  public cachePricingConfig(cfg: CampaignPricingConfig): void {
    if (cfg && validateCampaignPricingConfig(cfg).isValid) {
      this.pricingConfig = {
        ...cfg,
        fixedPackages: cfg.fixedPackages.map((p) => ({ ...p })),
        cpmRateTzsPerThousand: { ...cfg.cpmRateTzsPerThousand },
        cpcRateTzsPerClick: { ...cfg.cpcRateTzsPerClick },
      };
    }
  }

  public cacheInvoice(inv: CorporateCampaignInvoice): void {
    if (!inv || !inv.invoiceId) return;
    const cloned: CorporateCampaignInvoice = {
      ...inv,
      priceSnapshot: Object.freeze({ ...inv.priceSnapshot }),
    };
    this.invoices.set(cloned.invoiceId, cloned);
    if (cloned.externalId) this.externalIdToInvoiceId.set(cloned.externalId, cloned.invoiceId);
    if (cloned.providerReference) this.providerRefToInvoiceId.set(cloned.providerReference, cloned.invoiceId);
    if (cloned.providerUuid) this.providerRefToInvoiceId.set(cloned.providerUuid, cloned.invoiceId);
    if (cloned.idempotencyKey) {
      this.idempotencyKeyToInvoiceId.set(
        `${cloned.campaignId}::${cloned.idempotencyKey}`,
        cloned.invoiceId
      );
    }
  }

  public cacheSettlementLedgerEntry(entry: CampaignSettlementLedgerEntry): void {
    if (!entry || !entry.ledgerEntryId) return;
    if (!this.settlementLedger.some((e) => e.ledgerEntryId === entry.ledgerEntryId)) {
      this.settlementLedger.unshift(Object.freeze({ ...entry }));
    }
  }

  public cacheFinancialAuditRecord(audit: CampaignFinancialAuditRecord): void {
    if (!audit || !audit.financialAuditId) return;
    if (!this.financialAudits.some((a) => a.financialAuditId === audit.financialAuditId)) {
      this.financialAudits.unshift(Object.freeze({ ...audit }));
    }
  }

  public getAllInvoices(): CorporateCampaignInvoice[] {
    return Array.from(this.invoices.values()).map((inv) => ({ ...inv }));
  }

  public getAllSettlementLedgerEntries(): CampaignSettlementLedgerEntry[] {
    return [...this.settlementLedger];
  }

  public getAllFinancialAuditRecords(): CampaignFinancialAuditRecord[] {
    return [...this.financialAudits];
  }

  public loadFromDisk(): boolean {
    if (!fsModule || !pathModule || this.isProductionRuntime()) return false;
    try {
      const fullPath = pathModule.resolve(process.cwd(), CORPORATE_CAMPAIGN_MONETIZATION_STORAGE_FILE);
      if (!fsModule.existsSync(fullPath)) return false;

      const raw = JSON.parse(fsModule.readFileSync(fullPath, 'utf8'));
      if (!raw || typeof raw !== 'object') return false;

      if (raw.pricingConfig && validateCampaignPricingConfig(raw.pricingConfig).isValid) {
        this.pricingConfig = raw.pricingConfig;
      }
      if (Array.isArray(raw.pricingHistory)) {
        this.pricingHistory = raw.pricingHistory;
      }

      this.invoices.clear();
      this.externalIdToInvoiceId.clear();
      this.providerRefToInvoiceId.clear();
      this.idempotencyKeyToInvoiceId.clear();

      if (Array.isArray(raw.invoices)) {
        raw.invoices.forEach((inv: CorporateCampaignInvoice) => {
          this.cacheInvoice(inv);
        });
      }

      if (Array.isArray(raw.settlementLedger)) {
        this.settlementLedger = raw.settlementLedger.map((entry: CampaignSettlementLedgerEntry) =>
          Object.freeze({ ...entry })
        );
      }

      if (Array.isArray(raw.financialAudits)) {
        this.financialAudits = raw.financialAudits.map((audit: CampaignFinancialAuditRecord) =>
          Object.freeze({ ...audit })
        );
      }

      if (typeof raw.orderSequenceCounter === 'number') {
        this.orderSequenceCounter = raw.orderSequenceCounter;
      }

      return true;
    } catch (err) {
      console.warn('[CampaignMonetizationService] Notice loading monetization store:', err);
      return false;
    }
  }

  public saveToDisk(): boolean {
    if (!fsModule || !pathModule || this.isProductionRuntime()) return false;
    try {
      const fullPath = pathModule.resolve(process.cwd(), CORPORATE_CAMPAIGN_MONETIZATION_STORAGE_FILE);
      const dir = pathModule.dirname(fullPath);
      if (!fsModule.existsSync(dir)) {
        fsModule.mkdirSync(dir, { recursive: true });
      }
      const payload = {
        pricingConfig: this.pricingConfig,
        pricingHistory: this.pricingHistory,
        invoices: Array.from(this.invoices.values()),
        settlementLedger: this.settlementLedger,
        financialAudits: this.financialAudits,
        orderSequenceCounter: this.orderSequenceCounter,
        updatedAt: new Date().toISOString(),
      };
      fsModule.writeFileSync(fullPath, JSON.stringify(payload, null, 2), 'utf8');
      return true;
    } catch (err) {
      console.error('[CampaignMonetizationService] Failed to save monetization store:', err);
      return false;
    }
  }

  public resetForTesting(): void {
    this.pricingConfig = {
      ...DEFAULT_CAMPAIGN_PRICING_CONFIG,
      fixedPackages: DEFAULT_FIXED_PACKAGES.map((p) => ({ ...p })),
      cpmRateTzsPerThousand: { ...DEFAULT_CAMPAIGN_PRICING_CONFIG.cpmRateTzsPerThousand },
      cpcRateTzsPerClick: { ...DEFAULT_CAMPAIGN_PRICING_CONFIG.cpcRateTzsPerClick },
    };
    this.pricingHistory = [];
    this.invoices.clear();
    this.externalIdToInvoiceId.clear();
    this.providerRefToInvoiceId.clear();
    this.idempotencyKeyToInvoiceId.clear();
    this.settlementLedger = [];
    this.financialAudits = [];
    this.orderSequenceCounter = 0;
    this.defaultProviderName = 'PLUSPESA';

    const mock = this.providers.get('MOCK_PROVIDER') as MockPaymentProvider | undefined;
    if (mock && typeof mock.reset === 'function') {
      mock.reset();
    }

    if (fsModule && pathModule) {
      try {
        const fullPath = pathModule.resolve(process.cwd(), CORPORATE_CAMPAIGN_MONETIZATION_STORAGE_FILE);
        if (fsModule.existsSync(fullPath)) {
          fsModule.unlinkSync(fullPath);
        }
      } catch {
        // ignore cleanup error
      }
    }
  }

  /**
   * Appends an immutable record to the financial audit log.
   * Strictly separated from campaign governance audits and analytics events.
   */
  private appendFinancialAudit(params: {
    action: CampaignFinancialAuditAction;
    invoiceId?: string | null;
    campaignId?: string | null;
    advertiserId?: string | null;
    previousStatus?: CampaignInvoiceStatus | null;
    newStatus?: CampaignInvoiceStatus | null;
    amountTzs?: number | null;
    pricingVersion?: number;
    actorUid: string;
    actorRole: 'ADMIN' | 'COMPANY_ADVERTISER' | 'PAYMENT_WEBHOOK' | 'SYSTEM';
    reason?: string | null;
    metadata?: Record<string, any>;
  }): CampaignFinancialAuditRecord {
    const record: CampaignFinancialAuditRecord = Object.freeze({
      financialAuditId: `faudit_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      action: params.action,
      invoiceId: params.invoiceId ?? null,
      campaignId: params.campaignId ?? null,
      advertiserId: params.advertiserId ?? null,
      previousStatus: params.previousStatus ?? null,
      newStatus: params.newStatus ?? null,
      amountTzs: params.amountTzs ?? null,
      currency: 'TZS',
      pricingVersion: params.pricingVersion ?? this.pricingConfig.pricingVersion,
      actorUid: params.actorUid,
      actorRole: params.actorRole,
      reason: params.reason ? params.reason.trim() : null,
      timestamp: new Date().toISOString(),
      metadata: params.metadata ? { ...params.metadata } : undefined,
    });

    this.financialAudits.unshift(record);
    return record;
  }

  /**
   * Appends an immutable entry to the settlement & accounting ledger.
   * Enforces `realPayoutExecuted: false` and documents the collection-only commercial model.
   */
  private appendSettlementLedgerEntry(params: {
    invoice: CorporateCampaignInvoice;
    entryType: CampaignSettlementEntryType;
    commercialDirection: 'ADVERTISER_TO_PLATFORM' | 'PLATFORM_TO_ADVERTISER_REFUND';
    grossAmountTzs: number;
    providerFeeTzs: number;
    platformNetAmountTzs: number;
    amountOwedByAdvertiserTzs: number;
    amountOwedToAdvertiserTzs: number;
    settlementStatus: CampaignSettlementStatus;
    recordedBy: string;
    notes: string;
  }): CampaignSettlementLedgerEntry {
    const entry: CampaignSettlementLedgerEntry = Object.freeze({
      ledgerEntryId: `ledg_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      invoiceId: params.invoice.invoiceId,
      orderNumber: params.invoice.orderNumber,
      campaignId: params.invoice.campaignId,
      advertiserId: params.invoice.advertiserId,
      advertiserName: params.invoice.advertiserName,
      advertiserOwnerUid: params.invoice.advertiserOwnerUid,
      entryType: params.entryType,
      commercialDirection: params.commercialDirection,
      grossAmountTzs: params.grossAmountTzs,
      providerFeeTzs: params.providerFeeTzs,
      platformNetAmountTzs: params.platformNetAmountTzs,
      amountOwedByAdvertiserTzs: params.amountOwedByAdvertiserTzs,
      amountOwedToAdvertiserTzs: params.amountOwedToAdvertiserTzs,
      currency: 'TZS',
      settlementStatus: params.settlementStatus,
      isSandboxEntry: params.invoice.isSandboxTransaction || params.invoice.priceSnapshot.isSandboxOnlyPricing,
      realPayoutExecuted: false,
      providerReference: params.invoice.providerReference,
      pricingVersion: params.invoice.priceSnapshot.pricingVersion,
      recordedBy: params.recordedBy,
      notes: params.notes,
      createdAt: new Date().toISOString(),
    });

    this.settlementLedger.unshift(entry);
    return entry;
  }

  // ==========================================================================
  // 1. PRICING CONFIGURATION & VERSIONED SNAPSHOT CALCULATION
  // ==========================================================================

  public getPricingConfig(): CampaignPricingConfig {
    return {
      ...this.pricingConfig,
      fixedPackages: this.pricingConfig.fixedPackages.map((p) => ({ ...p })),
      cpmRateTzsPerThousand: { ...this.pricingConfig.cpmRateTzsPerThousand },
      cpcRateTzsPerClick: { ...this.pricingConfig.cpcRateTzsPerClick },
    };
  }

  public getPricingVersionHistory(): CampaignPricingConfig[] {
    return [this.getPricingConfig(), ...this.pricingHistory.map((h) => ({ ...h }))];
  }

  /**
   * Updates the campaign pricing configuration.
   * Strictly requires Admin authorization, validates integer TZS constraints,
   * increments `pricingVersion`, and logs an immutable financial audit record.
   */
  public updatePricingConfig(
    actor: VerifiedReportingActor | null,
    updates: Partial<{
      currency: CampaignCurrency;
      enabledModels: CampaignPricingModel[];
      defaultModel: CampaignPricingModel;
      fixedPackages: CampaignFixedPackageDefinition[];
      cpmRateTzsPerThousand: Record<PlacementId, number>;
      cpcRateTzsPerClick: Record<PlacementId, number>;
      minimumOrderAmountTzs: number;
      maximumOrderAmountTzs: number;
      defaultInvoiceDueDays: number;
      enforcePaymentOnAllApprovedCampaigns: boolean;
      changeReason: string;
    }>
  ): CampaignPricingConfig {
    if (!actor || !actor.uid) {
      throw new CampaignMonetizationError(
        'AUTH_REQUIRED',
        401,
        'Uthibitishaji unahitajika ili kubadilisha usanidi wa bei.'
      );
    }
    if (!actor.isAdmin) {
      throw new CampaignMonetizationError(
        'ADMIN_REQUIRED',
        403,
        'Mamlaka ya Msimamizi (Admin) inahitajika kubadilisha bei za matangazo ya makampuni.'
      );
    }

    const previousSnapshot = this.getPricingConfig();
    const nextVersion = this.pricingConfig.pricingVersion + 1;

    const candidate: CampaignPricingConfig = {
      pricingVersion: nextVersion,
      versionTag: `PV-${nextVersion}`,
      currency: updates.currency !== undefined ? updates.currency : this.pricingConfig.currency,
      unitRepresentation: 'INTEGER_TZS',
      enabledModels:
        updates.enabledModels !== undefined
          ? [...updates.enabledModels]
          : [...this.pricingConfig.enabledModels],
      defaultModel:
        updates.defaultModel !== undefined ? updates.defaultModel : this.pricingConfig.defaultModel,
      fixedPackages:
        updates.fixedPackages !== undefined
          ? updates.fixedPackages.map((p) => ({ ...p }))
          : this.pricingConfig.fixedPackages.map((p) => ({ ...p })),
      cpmRateTzsPerThousand:
        updates.cpmRateTzsPerThousand !== undefined
          ? { ...updates.cpmRateTzsPerThousand }
          : { ...this.pricingConfig.cpmRateTzsPerThousand },
      cpcRateTzsPerClick:
        updates.cpcRateTzsPerClick !== undefined
          ? { ...updates.cpcRateTzsPerClick }
          : { ...this.pricingConfig.cpcRateTzsPerClick },
      minimumOrderAmountTzs:
        updates.minimumOrderAmountTzs !== undefined
          ? updates.minimumOrderAmountTzs
          : this.pricingConfig.minimumOrderAmountTzs,
      maximumOrderAmountTzs:
        updates.maximumOrderAmountTzs !== undefined
          ? updates.maximumOrderAmountTzs
          : this.pricingConfig.maximumOrderAmountTzs,
      defaultInvoiceDueDays:
        updates.defaultInvoiceDueDays !== undefined
          ? updates.defaultInvoiceDueDays
          : this.pricingConfig.defaultInvoiceDueDays,
      enforcePaymentOnAllApprovedCampaigns:
        updates.enforcePaymentOnAllApprovedCampaigns !== undefined
          ? Boolean(updates.enforcePaymentOnAllApprovedCampaigns)
          : this.pricingConfig.enforcePaymentOnAllApprovedCampaigns,
      updatedAt: new Date().toISOString(),
      updatedBy: actor.uid,
      changeReason: updates.changeReason ? updates.changeReason.trim() : null,
    };

    const validation = validateCampaignPricingConfig(candidate);
    if (!validation.isValid) {
      throw new CampaignMonetizationError(
        'INVALID_PRICING_CONFIG',
        400,
        validation.errorSwahili || 'Usanidi wa bei si sahihi.'
      );
    }

    this.pricingHistory.unshift(previousSnapshot);
    this.pricingConfig = candidate;

    this.appendFinancialAudit({
      action: 'PRICING_CONFIG_UPDATED',
      pricingVersion: candidate.pricingVersion,
      actorUid: actor.uid,
      actorRole: 'ADMIN',
      reason: candidate.changeReason || 'Marekebisho ya bei za kampeni za makampuni',
      metadata: {
        previousVersion: previousSnapshot.pricingVersion,
        newVersion: candidate.pricingVersion,
        enforcePaymentOnAllApprovedCampaigns: candidate.enforcePaymentOnAllApprovedCampaigns,
        cpmRateTzsPerThousand: candidate.cpmRateTzsPerThousand,
        cpcRateTzsPerClick: candidate.cpcRateTzsPerClick,
      },
    });

    this.saveToDisk();
    return this.getPricingConfig();
  }

  /**
   * Computes an authoritative `CampaignPriceSnapshot` from the current `pricingConfig`.
   * Never trusts client-supplied unit rates or total amounts.
   */
  public calculatePriceSnapshot(params: {
    placementId: PlacementId;
    pricingModel?: CampaignPricingModel;
    packageId?: string | null;
    targetImpressions?: number | null;
    targetClicks?: number | null;
  }): CampaignPriceSnapshot {
    if (!isValidPlacementId(params.placementId)) {
      throw new CampaignMonetizationError(
        'INVALID_PRICING_INPUT',
        400,
        `Nafasi ya tangazo "${params.placementId}" haitambuliki.`
      );
    }

    const model: CampaignPricingModel = params.pricingModel || this.pricingConfig.defaultModel;
    if (!this.pricingConfig.enabledModels.includes(model)) {
      throw new CampaignMonetizationError(
        'INVALID_PRICING_INPUT',
        400,
        `Mfumo wa bei "${model}" haujawashwa kwa sasa.`
      );
    }

    const publicDeliveryEnabled = campaignRotationAndTrackingService.isPublicDeliveryEnabled();
    const nowIso = new Date().toISOString();

    if (model === 'FIXED_PACKAGE') {
      const candidatePackages = this.pricingConfig.fixedPackages.filter(
        (p) => p.isActive && p.placementId === params.placementId
      );

      const selectedPkg = params.packageId
        ? this.pricingConfig.fixedPackages.find((p) => p.packageId === params.packageId)
        : candidatePackages[0];

      if (!selectedPkg || !selectedPkg.isActive) {
        throw new CampaignMonetizationError(
          'INVALID_PRICING_INPUT',
          400,
          `Kifurushi cha bei "${params.packageId || 'default'}" hakipatikani au kimezimwa.`
        );
      }

      if (selectedPkg.placementId !== params.placementId) {
        throw new CampaignMonetizationError(
          'INVALID_PRICING_INPUT',
          400,
          `Kifurushi "${selectedPkg.packageId}" ni cha nafasi ya "${selectedPkg.placementId}", si "${params.placementId}".`
        );
      }

      const totalAmountTzs = selectedPkg.priceTzs;
      return Object.freeze({
        pricingVersion: this.pricingConfig.pricingVersion,
        versionTag: this.pricingConfig.versionTag,
        pricingModel: 'FIXED_PACKAGE',
        placementId: params.placementId,
        packageId: selectedPkg.packageId,
        packageNameSw: selectedPkg.displayNameSw,
        durationDays: selectedPkg.durationDays,
        unitRateTzs: selectedPkg.priceTzs,
        quantityUnits: 1,
        subtotalAmountTzs: totalAmountTzs,
        taxAmountTzs: 0,
        totalAmountTzs,
        currency: 'TZS',
        unitRepresentation: 'INTEGER_TZS',
        publicDeliveryEnabledAtCapture: publicDeliveryEnabled,
        isSandboxOnlyPricing: false,
        capturedAt: nowIso,
      });
    }

    if (model === 'CPM') {
      const targetImpressions = params.targetImpressions;
      if (!isValidIntegerTzsAmount(targetImpressions, { min: 1000, max: 100000000 })) {
        throw new CampaignMonetizationError(
          'INVALID_PRICING_INPUT',
          400,
          'Kwa mfumo wa CPM, idadi ya kuonekana (targetImpressions) lazima iwe namba kamili >= 1,000.'
        );
      }

      const cpmRate = this.pricingConfig.cpmRateTzsPerThousand[params.placementId];
      const computedTotal = Math.ceil((targetImpressions / 1000) * cpmRate);
      const totalAmountTzs = Math.max(this.pricingConfig.minimumOrderAmountTzs, computedTotal);

      if (totalAmountTzs > this.pricingConfig.maximumOrderAmountTzs) {
        throw new CampaignMonetizationError(
          'INVALID_PRICING_INPUT',
          400,
          `Kiasi cha CPM (${totalAmountTzs} TZS) kimezidi ukomo wa juu wa oda (${this.pricingConfig.maximumOrderAmountTzs} TZS).`
        );
      }

      return Object.freeze({
        pricingVersion: this.pricingConfig.pricingVersion,
        versionTag: this.pricingConfig.versionTag,
        pricingModel: 'CPM',
        placementId: params.placementId,
        packageId: null,
        packageNameSw: `CPM (${cpmRate.toLocaleString()} TZS kwa kila Impressions 1,000)`,
        durationDays: null,
        unitRateTzs: cpmRate,
        quantityUnits: targetImpressions,
        subtotalAmountTzs: totalAmountTzs,
        taxAmountTzs: 0,
        totalAmountTzs,
        currency: 'TZS',
        unitRepresentation: 'INTEGER_TZS',
        publicDeliveryEnabledAtCapture: publicDeliveryEnabled,
        // Crucial rule: If public delivery is disabled, CPM remains sandbox-only and cannot generate real charges
        isSandboxOnlyPricing: !publicDeliveryEnabled,
        capturedAt: nowIso,
      });
    }

    // model === 'CPC'
    const targetClicks = params.targetClicks;
    if (!isValidIntegerTzsAmount(targetClicks, { min: 10, max: 10000000 })) {
      throw new CampaignMonetizationError(
        'INVALID_PRICING_INPUT',
        400,
        'Kwa mfumo wa CPC, idadi ya kubofya (targetClicks) lazima iwe namba kamili >= 10.'
      );
    }

    const cpcRate = this.pricingConfig.cpcRateTzsPerClick[params.placementId];
    const computedTotal = targetClicks * cpcRate;
    const totalAmountTzs = Math.max(this.pricingConfig.minimumOrderAmountTzs, computedTotal);

    if (totalAmountTzs > this.pricingConfig.maximumOrderAmountTzs) {
      throw new CampaignMonetizationError(
        'INVALID_PRICING_INPUT',
        400,
        `Kiasi cha CPC (${totalAmountTzs} TZS) kimezidi ukomo wa juu wa oda (${this.pricingConfig.maximumOrderAmountTzs} TZS).`
      );
    }

    return Object.freeze({
      pricingVersion: this.pricingConfig.pricingVersion,
      versionTag: this.pricingConfig.versionTag,
      pricingModel: 'CPC',
      placementId: params.placementId,
      packageId: null,
      packageNameSw: `CPC (${cpcRate.toLocaleString()} TZS kwa kila Bofyo 1 halali)`,
      durationDays: null,
      unitRateTzs: cpcRate,
      quantityUnits: targetClicks,
      subtotalAmountTzs: totalAmountTzs,
      taxAmountTzs: 0,
      totalAmountTzs,
      currency: 'TZS',
      unitRepresentation: 'INTEGER_TZS',
      publicDeliveryEnabledAtCapture: publicDeliveryEnabled,
      // Crucial rule: If public delivery is disabled, CPC remains sandbox-only and cannot generate real charges
      isSandboxOnlyPricing: !publicDeliveryEnabled,
      capturedAt: nowIso,
    });
  }

  // ==========================================================================
  // 2. ORDERS & INVOICES LIFECYCLE
  // ==========================================================================

  private assertNoClientPaymentSpoofing(
    rawInput: Record<string, any> | undefined | null,
    actor: VerifiedReportingActor
  ): void {
    if (!rawInput || typeof rawInput !== 'object') return;

    const forbiddenPaymentFields = [
      'status',
      'paidAt',
      'providerReference',
      'providerUuid',
      'verifiedBySource',
      'receiptNumber',
      'priceSnapshot',
    ];

    for (const field of forbiddenPaymentFields) {
      if (rawInput[field] !== undefined && rawInput[field] !== null) {
        this.appendFinancialAudit({
          action: 'SPOOFING_OR_TAMPER_REJECTED',
          campaignId: rawInput.campaignId || null,
          actorUid: actor.uid,
          actorRole: actor.isAdmin ? 'ADMIN' : 'COMPANY_ADVERTISER',
          reason: `Client attempted to supply server-controlled field "${field}".`,
          metadata: { rejectedField: field },
        });
        throw new CampaignMonetizationError(
          'CLIENT_SPOOFING_REJECTED',
          400,
          `Uwanja wa "${field}" unadhibitiwa na seva pekee na hauwezi kutumwa na mteja (Client spoofing rejected).`
        );
      }
    }

    if (
      rawInput.currency !== undefined &&
      rawInput.currency !== null &&
      String(rawInput.currency).toUpperCase() !== 'TZS'
    ) {
      this.appendFinancialAudit({
        action: 'SPOOFING_OR_TAMPER_REJECTED',
        campaignId: rawInput.campaignId || null,
        actorUid: actor.uid,
        actorRole: actor.isAdmin ? 'ADMIN' : 'COMPANY_ADVERTISER',
        reason: `Client attempted to supply non-TZS currency "${rawInput.currency}".`,
      });
      throw new CampaignMonetizationError(
        'CURRENCY_MISMATCH',
        400,
        `Sarafu "${rawInput.currency}" hairuhusiwi. Mfumo unakubali TZS pekee.`
      );
    }

    if (rawInput.amountTzs !== undefined || rawInput.amount !== undefined || rawInput.totalAmountTzs !== undefined) {
      this.appendFinancialAudit({
        action: 'SPOOFING_OR_TAMPER_REJECTED',
        campaignId: rawInput.campaignId || null,
        actorUid: actor.uid,
        actorRole: actor.isAdmin ? 'ADMIN' : 'COMPANY_ADVERTISER',
        reason: 'Client attempted to override server-authoritative invoice amount.',
      });
      throw new CampaignMonetizationError(
        'CLIENT_SPOOFING_REJECTED',
        400,
        'Kiasi cha malipo (amount) kinakokotolewa na seva pekee. Mteja haruhusiwi kupanga bei.'
      );
    }

    if (rawInput.billFromSandboxEvents === true) {
      throw new CampaignMonetizationError(
        'SANDBOX_PRICING_MODEL_CHARGE_BLOCKED',
        400,
        'Matukio ya majaribio (Sandbox CPM/CPC events) hayawezi kutengeneza malipo halisi.'
      );
    }
  }

  /**
   * Creates a campaign order/invoice (`DRAFT` or `PENDING_PAYMENT` state).
   * - Enforces authentication and advertiser ownership (or admin).
   * - Rejects client spoofing of price, status, provider reference, or ownership.
   * - Enforces idempotency via `idempotencyKey`.
   * - Binds the campaign to require payment (`paymentRequired = true`) without
   *   changing the campaign's governance approval status.
   */
  public createCampaignInvoice(params: {
    actor: VerifiedReportingActor | null;
    campaignId: string;
    pricingModel?: CampaignPricingModel;
    packageId?: string | null;
    targetImpressions?: number | null;
    targetClicks?: number | null;
    idempotencyKey?: string | null;
    requestedAdvertiserId?: string | null;
    rawClientBody?: Record<string, any>;
  }): {
    invoice: CorporateCampaignInvoice;
    isIdempotentDuplicate: boolean;
  } {
    if (!params.actor || !params.actor.uid) {
      throw new CampaignMonetizationError(
        'AUTH_REQUIRED',
        401,
        'Uthibitishaji wa mtumiaji unahitajika ili kuunda ankara ya kampeni.'
      );
    }

    const actor = params.actor;
    this.assertNoClientPaymentSpoofing(params.rawClientBody, actor);

    const campaign = corporateCampaignService.getCampaignById(params.campaignId);
    if (!campaign) {
      throw new CampaignMonetizationError(
        'CAMPAIGN_NOT_FOUND',
        404,
        `Kampeni "${params.campaignId}" haijapatikana.`
      );
    }

    // Ownership check (Anti-IDOR): Non-admin callers can only create invoices for their own company's campaigns
    if (!actor.isAdmin && !isCampaignOwnedByCompanyActor(campaign, actor)) {
      throw new CampaignMonetizationError(
        'COMPANY_OWNERSHIP_DENIED',
        403,
        'Huna idhini ya kuunda ankara kwa kampeni inayomilikiwa na kampuni nyingine (IDOR blocked).'
      );
    }

    const campaignAdvertiserId = resolveCampaignAdvertiserId(campaign);
    if (
      params.requestedAdvertiserId &&
      params.requestedAdvertiserId.trim() !== '' &&
      params.requestedAdvertiserId.trim().toLowerCase() !== campaignAdvertiserId.toLowerCase() &&
      !actor.isAdmin
    ) {
      throw new CampaignMonetizationError(
        'COMPANY_OWNERSHIP_DENIED',
        403,
        'Utambulisho wa kampuni uliotumwa haulingani na mmiliki halisi wa kampeni.'
      );
    }

    const normalizedIdempKey =
      params.idempotencyKey && params.idempotencyKey.trim().length > 0
        ? params.idempotencyKey.trim()
        : `default_inv_${campaign.campaignId}_${params.pricingModel || this.pricingConfig.defaultModel}_${params.packageId || ''}`;

    const compositeIdempKey = `${campaign.campaignId}::${normalizedIdempKey}`;
    if (this.idempotencyKeyToInvoiceId.has(compositeIdempKey)) {
      const existingInvId = this.idempotencyKeyToInvoiceId.get(compositeIdempKey)!;
      const existingInv = this.invoices.get(existingInvId);
      if (existingInv && existingInv.status !== 'CANCELLED') {
        return {
          invoice: { ...existingInv, priceSnapshot: { ...existingInv.priceSnapshot } },
          isIdempotentDuplicate: true,
        };
      }
    }

    // Calculate authoritative price snapshot
    const priceSnapshot = this.calculatePriceSnapshot({
      placementId: campaign.placementId,
      pricingModel: params.pricingModel,
      packageId: params.packageId,
      targetImpressions: params.targetImpressions,
      targetClicks: params.targetClicks,
    });

    const nowMs = Date.now();
    const nowIso = new Date(nowMs).toISOString();
    const dueMs = nowMs + this.pricingConfig.defaultInvoiceDueDays * 24 * 60 * 60 * 1000;
    const dueDateIso = new Date(dueMs).toISOString();

    this.orderSequenceCounter += 1;
    const year = new Date(nowMs).getUTCFullYear();
    const seqPadded = String(this.orderSequenceCounter).padStart(4, '0');
    const randHex = crypto.randomBytes(3).toString('hex');
    const invoiceId = `inv_cmp_${nowMs.toString(36)}_${randHex}`;
    const orderNumber = `UFU-INV-${year}-${seqPadded}`;
    const externalId = generateCorporateCampaignPaymentExternalId(invoiceId);

    const ownerUid =
      campaign.advertiserOwnerUid && campaign.advertiserOwnerUid.trim().length > 0
        ? campaign.advertiserOwnerUid.trim()
        : actor.uid;

    const invoice: CorporateCampaignInvoice = {
      invoiceId,
      orderNumber,
      campaignId: campaign.campaignId,
      campaignName: campaign.campaignName,
      placementId: campaign.placementId,
      advertiserId: campaignAdvertiserId,
      advertiserName: campaign.advertiserName,
      advertiserOwnerUid: ownerUid,
      advertiserEmail: campaign.advertiserEmail || actor.email || null,
      status: 'DRAFT',
      priceSnapshot,
      amountTzs: priceSnapshot.totalAmountTzs,
      currency: 'TZS',
      dueDate: dueDateIso,
      idempotencyKey: normalizedIdempKey,
      externalId,
      paymentProvider: null,
      providerReference: null,
      providerUuid: null,
      customerPhone: null,
      providerNetwork: null,
      checkoutUrl: null,
      paymentInstructions: null,
      isSandboxTransaction: priceSnapshot.isSandboxOnlyPricing,
      paidAt: null,
      verifiedBySource: null,
      receiptNumber: null,
      failureReason: null,
      cancelledAt: null,
      cancelledBy: null,
      cancelReason: null,
      refundedAt: null,
      refundedBy: null,
      refundReason: null,
      createdAt: nowIso,
      updatedAt: nowIso,
      createdBy: actor.uid,
    };

    this.invoices.set(invoiceId, invoice);
    this.externalIdToInvoiceId.set(externalId, invoiceId);
    this.idempotencyKeyToInvoiceId.set(compositeIdempKey, invoiceId);

    // Mark campaign as requiring payment for delivery coordination (without changing governance status!)
    corporateCampaignService.setCampaignPaymentRequired(campaign.campaignId, true);

    // Record immutable ledger entry (INVOICE_BILLED) and financial audit
    this.appendSettlementLedgerEntry({
      invoice,
      entryType: 'INVOICE_BILLED',
      commercialDirection: 'ADVERTISER_TO_PLATFORM',
      grossAmountTzs: invoice.amountTzs,
      providerFeeTzs: 0,
      platformNetAmountTzs: 0,
      amountOwedByAdvertiserTzs: invoice.amountTzs,
      amountOwedToAdvertiserTzs: 0,
      settlementStatus: 'OPEN_RECEIVABLE',
      recordedBy: actor.uid,
      notes: `Ankara ${orderNumber} imeundwa kwa mfumo wa ${priceSnapshot.pricingModel} (${priceSnapshot.versionTag}).`,
    });

    this.appendFinancialAudit({
      action: 'INVOICE_CREATED',
      invoiceId: invoice.invoiceId,
      campaignId: invoice.campaignId,
      advertiserId: invoice.advertiserId,
      previousStatus: null,
      newStatus: 'DRAFT',
      amountTzs: invoice.amountTzs,
      pricingVersion: priceSnapshot.pricingVersion,
      actorUid: actor.uid,
      actorRole: actor.isAdmin ? 'ADMIN' : 'COMPANY_ADVERTISER',
      reason: `Ankara ${orderNumber} imeundwa.`,
      metadata: {
        orderNumber,
        pricingModel: priceSnapshot.pricingModel,
        packageId: priceSnapshot.packageId,
        isSandboxOnlyPricing: priceSnapshot.isSandboxOnlyPricing,
      },
    });

    this.saveToDisk();

    return {
      invoice: { ...invoice, priceSnapshot: { ...invoice.priceSnapshot } },
      isIdempotentDuplicate: false,
    };
  }

  /**
   * Transitions an invoice from `DRAFT` (or `FAILED` on retry) to `PENDING_PAYMENT`
   * and initiates a payment collection request via PlusPesa or MockProvider.
   *
   * Security & Sandbox Rules:
   * - While `GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED === false`, `CPM` and `CPC`
   *   invoices are strictly sandbox-only and CANNOT initiate real/live PlusPesa
   *   charges (`SANDBOX_PRICING_MODEL_CHARGE_BLOCKED`).
   * - Never marks an invoice as `PAID` during payment initiation!
   */
  public async initiateInvoicePayment(params: {
    actor: VerifiedReportingActor | null;
    invoiceId: string;
    customerPhone: string;
    providerName?: 'PLUSPESA' | 'MOCK_PROVIDER';
    providerNetwork?: string;
    sandboxTestMode?: boolean;
    rawClientBody?: Record<string, any>;
  }): Promise<{
    invoice: CorporateCampaignInvoice;
    checkoutUrl: string | null;
    paymentInstructions: string | null;
    livePaymentVerificationDeferred: boolean;
  }> {
    if (!params.actor || !params.actor.uid) {
      throw new CampaignMonetizationError(
        'AUTH_REQUIRED',
        401,
        'Uthibitishaji unahitajika ili kuanzisha malipo ya ankara.'
      );
    }

    const actor = params.actor;
    this.assertNoClientPaymentSpoofing(params.rawClientBody, actor);

    const invoice = this.invoices.get(params.invoiceId);
    if (!invoice) {
      throw new CampaignMonetizationError(
        'INVOICE_NOT_FOUND',
        404,
        `Ankara "${params.invoiceId}" haijapatikana.`
      );
    }

    const campaign = corporateCampaignService.getCampaignById(invoice.campaignId);
    if (!actor.isAdmin) {
      const ownsInvoice =
        invoice.advertiserOwnerUid === actor.uid ||
        (actor.email &&
          invoice.advertiserEmail &&
          actor.email.toLowerCase() === invoice.advertiserEmail.toLowerCase()) ||
        (campaign ? isCampaignOwnedByCompanyActor(campaign, actor) : false);

      if (!ownsInvoice) {
        throw new CampaignMonetizationError(
          'COMPANY_OWNERSHIP_DENIED',
          403,
          'Huna idhini ya kulipia ankara ya kampuni nyingine (IDOR blocked).'
        );
      }
    }

    // Check valid transition to PENDING_PAYMENT
    if (
      invoice.status !== 'DRAFT' &&
      invoice.status !== 'FAILED' &&
      invoice.status !== 'PENDING_PAYMENT'
    ) {
      throw new CampaignMonetizationError(
        'INVALID_INVOICE_TRANSITION',
        400,
        `Ankara iliyo katika hali ya "${invoice.status}" haiwezi kuanzishiwa malipo mapya.`
      );
    }

    const publicDeliveryEnabled = campaignRotationAndTrackingService.isPublicDeliveryEnabled();
    const isCpmOrCpc =
      invoice.priceSnapshot.pricingModel === 'CPM' || invoice.priceSnapshot.pricingModel === 'CPC';

    // CRITICAL PHASE 5 GATE:
    // If public delivery is disabled, CPM/CPC must remain sandbox-only and must not generate real charges.
    if (!publicDeliveryEnabled && isCpmOrCpc) {
      if (params.providerName === 'PLUSPESA' || params.sandboxTestMode === false) {
        throw new CampaignMonetizationError(
          'SANDBOX_PRICING_MODEL_CHARGE_BLOCKED',
          400,
          `Mfumo wa bei wa ${invoice.priceSnapshot.pricingModel} uko kwenye hali ya majaribio pekee (Sandbox-Only) kwa sababu usambazaji wa matangazo hadharani umezimwa. Malipo halisi (real charges) kupitia PlusPesa hayaruhusiwi kwa CPM/CPC katika awamu hii.`
        );
      }
    }

    // Determine effective provider
    const livePlusPesaReady = this.isLivePlusPesaConfigured();
    let effectiveProviderName: 'PLUSPESA' | 'MOCK_PROVIDER';

    if (params.providerName) {
      effectiveProviderName = params.providerName;
    } else if (!publicDeliveryEnabled && isCpmOrCpc) {
      effectiveProviderName = 'MOCK_PROVIDER';
    } else if (params.sandboxTestMode === true || !livePlusPesaReady) {
      effectiveProviderName = 'MOCK_PROVIDER';
    } else {
      effectiveProviderName = 'PLUSPESA';
    }

    // Validate Tanzanian Phone & Network
    const phoneValidation = normalizeTanzanianPhoneNumber(params.customerPhone);
    if (!phoneValidation.isValid || !phoneValidation.normalizedPhone) {
      throw new CampaignMonetizationError(
        'INVALID_PHONE_OR_NETWORK',
        400,
        phoneValidation.error || 'Namba ya simu ya Tanzania si sahihi.'
      );
    }

    const networkResolution = resolvePlusPesaProvider(
      params.customerPhone,
      params.providerNetwork
    );
    if (!networkResolution.isValid || !networkResolution.provider) {
      throw new CampaignMonetizationError(
        'INVALID_PHONE_OR_NETWORK',
        400,
        networkResolution.error || 'Mtandao wa simu haujatambuliwa.'
      );
    }

    const provider = this.getProvider(effectiveProviderName);
    const previousStatus = invoice.status;

    const providerReqResult = await provider.createPaymentRequest({
      paymentId: invoice.invoiceId,
      externalId: invoice.externalId,
      paymentIntentId: invoice.invoiceId,
      userId: invoice.advertiserOwnerUid,
      customerName: invoice.advertiserName,
      planId: invoice.priceSnapshot.packageId || `CORP_${invoice.priceSnapshot.pricingModel}`,
      amount: invoice.amountTzs,
      currency: 'TZS',
      customerPhone: phoneValidation.normalizedPhone,
      providerNetwork: networkResolution.provider,
      customerEmail: invoice.advertiserEmail || undefined,
      description: `Malipo ya Tangazo la Kampuni (${invoice.orderNumber}) - ${invoice.campaignName}`,
      metadata: {
        productType: 'CORPORATE_CAMPAIGN_AD',
        invoiceId: invoice.invoiceId,
        orderNumber: invoice.orderNumber,
        campaignId: invoice.campaignId,
        pricingVersion: invoice.priceSnapshot.pricingVersion,
      },
    });

    if (!providerReqResult.success) {
      throw new CampaignMonetizationError(
        'PROVIDER_COLLECTION_FAILED',
        502,
        providerReqResult.errorMessage || 'Mtoa huduma wa malipo ameshindwa kuanzisha ombi la malipo.'
      );
    }

    const nowIso = new Date().toISOString();
    invoice.status = 'PENDING_PAYMENT';
    invoice.paymentProvider = effectiveProviderName;
    invoice.providerReference = providerReqResult.providerReference || null;
    invoice.providerUuid = providerReqResult.providerUuid || null;
    invoice.customerPhone = phoneValidation.normalizedPhone;
    invoice.providerNetwork = networkResolution.provider;
    invoice.checkoutUrl = providerReqResult.checkoutUrl || null;
    invoice.paymentInstructions = providerReqResult.paymentInstructions || null;
    invoice.isSandboxTransaction =
      effectiveProviderName === 'MOCK_PROVIDER' ||
      Boolean(params.sandboxTestMode) ||
      invoice.priceSnapshot.isSandboxOnlyPricing;
    invoice.failureReason = null;
    invoice.updatedAt = nowIso;

    if (invoice.providerReference) {
      this.providerRefToInvoiceId.set(invoice.providerReference, invoice.invoiceId);
    }
    if (invoice.providerUuid) {
      this.providerRefToInvoiceId.set(invoice.providerUuid, invoice.invoiceId);
    }

    this.appendFinancialAudit({
      action: 'PAYMENT_COLLECTION_INITIATED',
      invoiceId: invoice.invoiceId,
      campaignId: invoice.campaignId,
      advertiserId: invoice.advertiserId,
      previousStatus,
      newStatus: 'PENDING_PAYMENT',
      amountTzs: invoice.amountTzs,
      pricingVersion: invoice.priceSnapshot.pricingVersion,
      actorUid: actor.uid,
      actorRole: actor.isAdmin ? 'ADMIN' : 'COMPANY_ADVERTISER',
      reason: `Ombi la malipo limeanzishwa kupitia ${effectiveProviderName} (${networkResolution.provider}).`,
      metadata: {
        provider: effectiveProviderName,
        providerReference: invoice.providerReference,
        isSandboxTransaction: invoice.isSandboxTransaction,
      },
    });

    this.saveToDisk();

    return {
      invoice: { ...invoice, priceSnapshot: { ...invoice.priceSnapshot } },
      checkoutUrl: invoice.checkoutUrl,
      paymentInstructions: invoice.paymentInstructions,
      livePaymentVerificationDeferred: !livePlusPesaReady,
    };
  }

  /**
   * Processes and verifies an incoming payment callback/webhook from PlusPesa or MockProvider.
   *
   * Security & Integrity Guarantees:
   * 1. Verifies webhook signature via `provider.verifyPaymentCallback`.
   * 2. Verifies amount (`=== invoice.amountTzs`) and currency (`=== 'TZS'`).
   * 3. Handles duplicate callbacks idempotently (`isDuplicate: true`).
   * 4. Handles out-of-order callbacks safely (never downgrades a `PAID` invoice to `FAILED` or `PENDING_PAYMENT`).
   * 5. Cross-verifies status with `provider.getPaymentStatus(ref)` before marking `PAID`.
   * 6. Never auto-approves the campaign when the invoice becomes `PAID`.
   */
  public async processPaymentWebhook(params: {
    providerName: string;
    payload: any;
    headers?: Record<string, string | string[] | undefined>;
    rawBody?: any;
  }): Promise<{
    success: boolean;
    isDuplicate: boolean;
    isOutOfOrderIgnored: boolean;
    invoice?: CorporateCampaignInvoice;
    errorCode?: CampaignMonetizationErrorCode;
    error?: string;
  }> {
    const provider = this.getProvider(params.providerName);

    const verification = await provider.verifyPaymentCallback(
      params.payload,
      params.headers,
      params.rawBody
    );

    if (!verification.isValid) {
      this.appendFinancialAudit({
        action: 'PAYMENT_WEBHOOK_VERIFIED',
        actorUid: `WEBHOOK_${provider.providerName}`,
        actorRole: 'PAYMENT_WEBHOOK',
        reason: verification.errorMessage || 'Sahihi ya webhook si sahihi.',
        metadata: { isValid: false, provider: provider.providerName },
      });
      return {
        success: false,
        isDuplicate: false,
        isOutOfOrderIgnored: false,
        errorCode: 'SIGNATURE_VERIFICATION_FAILED',
        error: verification.errorMessage || 'Uthibitishaji wa sahihi ya webhook umeshindwa.',
      };
    }

    // Resolve matching invoice
    let invoice: CorporateCampaignInvoice | undefined;
    if (verification.externalId && this.externalIdToInvoiceId.has(verification.externalId)) {
      invoice = this.invoices.get(this.externalIdToInvoiceId.get(verification.externalId)!);
    } else if (
      verification.providerReference &&
      this.providerRefToInvoiceId.has(verification.providerReference)
    ) {
      invoice = this.invoices.get(this.providerRefToInvoiceId.get(verification.providerReference)!);
    } else if (
      verification.providerUuid &&
      this.providerRefToInvoiceId.has(verification.providerUuid)
    ) {
      invoice = this.invoices.get(this.providerRefToInvoiceId.get(verification.providerUuid)!);
    } else if (
      verification.internalPaymentId &&
      this.invoices.has(verification.internalPaymentId)
    ) {
      invoice = this.invoices.get(verification.internalPaymentId);
    }

    if (!invoice) {
      return {
        success: false,
        isDuplicate: false,
        isOutOfOrderIgnored: false,
        errorCode: 'INVOICE_NOT_FOUND',
        error: 'Ankara ya kampeni inayolingana na webhook hii haijapatikana.',
      };
    }

    // Validate currency
    if (verification.currency && verification.currency.toUpperCase() !== 'TZS') {
      this.appendFinancialAudit({
        action: 'SPOOFING_OR_TAMPER_REJECTED',
        invoiceId: invoice.invoiceId,
        campaignId: invoice.campaignId,
        advertiserId: invoice.advertiserId,
        actorUid: `WEBHOOK_${provider.providerName}`,
        actorRole: 'PAYMENT_WEBHOOK',
        reason: `Sarafu ya webhook (${verification.currency}) hailingani na TZS.`,
      });
      return {
        success: false,
        isDuplicate: false,
        isOutOfOrderIgnored: false,
        invoice,
        errorCode: 'CURRENCY_MISMATCH',
        error: `Sarafu ya malipo (${verification.currency}) si sahihi. Lazima iwe TZS.`,
      };
    }

    // Validate amount
    if (
      verification.amount !== undefined &&
      (!isValidIntegerTzsAmount(verification.amount) || verification.amount !== invoice.amountTzs)
    ) {
      this.appendFinancialAudit({
        action: 'SPOOFING_OR_TAMPER_REJECTED',
        invoiceId: invoice.invoiceId,
        campaignId: invoice.campaignId,
        advertiserId: invoice.advertiserId,
        amountTzs: verification.amount,
        actorUid: `WEBHOOK_${provider.providerName}`,
        actorRole: 'PAYMENT_WEBHOOK',
        reason: `Kiasi cha webhook (${verification.amount}) hakilingani na ankara (${invoice.amountTzs} TZS).`,
      });
      return {
        success: false,
        isDuplicate: false,
        isOutOfOrderIgnored: false,
        invoice,
        errorCode: 'AMOUNT_MISMATCH',
        error: `Kiasi kilicholipwa (${verification.amount}) hakilingani na kiasi cha ankara (${invoice.amountTzs} TZS).`,
      };
    }

    const incomingStatus = verification.normalizedStatus;

    // Duplicate callback check: already PAID and incoming is SUCCESS
    if (invoice.status === 'PAID' && incomingStatus === 'SUCCESS') {
      return {
        success: true,
        isDuplicate: true,
        isOutOfOrderIgnored: false,
        invoice: { ...invoice, priceSnapshot: { ...invoice.priceSnapshot } },
      };
    }

    // Out-of-order event protection: if already PAID or REFUNDED or CANCELLED, ignore late FAILED/PENDING callbacks
    if (
      invoice.status === 'PAID' ||
      invoice.status === 'REFUNDED' ||
      invoice.status === 'CANCELLED'
    ) {
      return {
        success: true,
        isDuplicate: false,
        isOutOfOrderIgnored: true,
        invoice: { ...invoice, priceSnapshot: { ...invoice.priceSnapshot } },
      };
    }

    if (incomingStatus === 'SUCCESS') {
      // Cross-verify payment status directly with provider before marking PAID
      const refToVerify =
        verification.providerReference || invoice.providerReference || invoice.externalId;
      if (refToVerify) {
        const statusCheck = await provider.getPaymentStatus(refToVerify);
        if (
          statusCheck.success &&
          statusCheck.normalizedStatus !== 'SUCCESS' &&
          statusCheck.normalizedStatus !== 'UNKNOWN'
        ) {
          return {
            success: false,
            isDuplicate: false,
            isOutOfOrderIgnored: false,
            invoice,
            errorCode: 'PROVIDER_STATUS_VERIFICATION_FAILED',
            error: `Uhakiki wa moja kwa moja kwa mtoa huduma umerudisha hali ya "${statusCheck.normalizedStatus}" badala ya SUCCESS.`,
          };
        }
      }

      // Block live non-sandbox CPM/CPC settlement when public delivery is disabled
      if (
        !campaignRotationAndTrackingService.isPublicDeliveryEnabled() &&
        (invoice.priceSnapshot.pricingModel === 'CPM' ||
          invoice.priceSnapshot.pricingModel === 'CPC') &&
        provider.providerName === 'PLUSPESA' &&
        !invoice.isSandboxTransaction
      ) {
        return {
          success: false,
          isDuplicate: false,
          isOutOfOrderIgnored: false,
          invoice,
          errorCode: 'SANDBOX_PRICING_MODEL_CHARGE_BLOCKED',
          error: 'Malipo halisi ya CPM/CPC yamezuiwa wakati usambazaji wa matangazo hadharani umezimwa.',
        };
      }

      this.applyVerifiedInvoicePaymentSuccess(
        invoice,
        `WEBHOOK_${provider.providerName}`,
        verification.providerReference || invoice.providerReference,
        verification.providerUuid || invoice.providerUuid
      );

      return {
        success: true,
        isDuplicate: false,
        isOutOfOrderIgnored: false,
        invoice: { ...invoice, priceSnapshot: { ...invoice.priceSnapshot } },
      };
    }

    if (
      incomingStatus === 'FAILED' ||
      incomingStatus === 'CANCELLED' ||
      incomingStatus === 'EXPIRED'
    ) {
      const previousStatus = invoice.status;
      invoice.status = 'FAILED';
      invoice.failureReason =
        verification.failureReason || `Malipo yameshindikana (${verification.providerStatus}).`;
      invoice.updatedAt = new Date().toISOString();
      if (verification.providerReference) {
        invoice.providerReference = verification.providerReference;
      }

      this.appendFinancialAudit({
        action: 'INVOICE_MARKED_FAILED',
        invoiceId: invoice.invoiceId,
        campaignId: invoice.campaignId,
        advertiserId: invoice.advertiserId,
        previousStatus,
        newStatus: 'FAILED',
        amountTzs: invoice.amountTzs,
        pricingVersion: invoice.priceSnapshot.pricingVersion,
        actorUid: `WEBHOOK_${provider.providerName}`,
        actorRole: 'PAYMENT_WEBHOOK',
        reason: invoice.failureReason,
      });

      this.saveToDisk();
    }

    return {
      success: true,
      isDuplicate: false,
      isOutOfOrderIgnored: false,
      invoice: { ...invoice, priceSnapshot: { ...invoice.priceSnapshot } },
    };
  }

  /**
   * Polls the payment provider to reconcile a `PENDING_PAYMENT` invoice.
   */
  public async pollInvoicePaymentStatus(params: {
    actor: VerifiedReportingActor | null;
    invoiceId: string;
  }): Promise<{
    invoice: CorporateCampaignInvoice;
    polledFromProvider: boolean;
    transitionedToPaid: boolean;
  }> {
    if (!params.actor || !params.actor.uid) {
      throw new CampaignMonetizationError('AUTH_REQUIRED', 401, 'Uthibitishaji unahitajika.');
    }

    const invoice = this.invoices.get(params.invoiceId);
    if (!invoice) {
      throw new CampaignMonetizationError('INVOICE_NOT_FOUND', 404, 'Ankara haijapatikana.');
    }

    if (!params.actor.isAdmin && invoice.advertiserOwnerUid !== params.actor.uid) {
      throw new CampaignMonetizationError(
        'COMPANY_OWNERSHIP_DENIED',
        403,
        'Huna idhini ya kukagua ankara ya kampuni nyingine.'
      );
    }

    if (invoice.status !== 'PENDING_PAYMENT') {
      return {
        invoice: { ...invoice, priceSnapshot: { ...invoice.priceSnapshot } },
        polledFromProvider: false,
        transitionedToPaid: false,
      };
    }

    const provider = this.getProvider(invoice.paymentProvider || this.defaultProviderName);
    const refToQuery = invoice.providerReference || invoice.externalId;
    const statusResult = await provider.getPaymentStatus(refToQuery);

    this.appendFinancialAudit({
      action: 'PAYMENT_STATUS_POLLED',
      invoiceId: invoice.invoiceId,
      campaignId: invoice.campaignId,
      advertiserId: invoice.advertiserId,
      previousStatus: invoice.status,
      newStatus: invoice.status,
      amountTzs: invoice.amountTzs,
      pricingVersion: invoice.priceSnapshot.pricingVersion,
      actorUid: params.actor.uid,
      actorRole: params.actor.isAdmin ? 'ADMIN' : 'COMPANY_ADVERTISER',
      reason: `Status poll returned ${statusResult.normalizedStatus}`,
    });

    if (statusResult.success && statusResult.normalizedStatus === 'SUCCESS') {
      if (statusResult.amount !== undefined && statusResult.amount !== invoice.amountTzs) {
        throw new CampaignMonetizationError(
          'AMOUNT_MISMATCH',
          400,
          'Kiasi kilichothibitishwa na mtoa huduma hakilingani na ankara.'
        );
      }

      this.applyVerifiedInvoicePaymentSuccess(
        invoice,
        `POLL_${provider.providerName}`,
        statusResult.providerReference || invoice.providerReference,
        statusResult.providerUuid || invoice.providerUuid
      );

      return {
        invoice: { ...invoice, priceSnapshot: { ...invoice.priceSnapshot } },
        polledFromProvider: true,
        transitionedToPaid: true,
      };
    }

    if (
      statusResult.success &&
      (statusResult.normalizedStatus === 'FAILED' ||
        statusResult.normalizedStatus === 'CANCELLED' ||
        statusResult.normalizedStatus === 'EXPIRED')
    ) {
      const prev = invoice.status;
      invoice.status = 'FAILED';
      invoice.failureReason =
        statusResult.errorMessage || `Malipo yameshindikana (${statusResult.providerStatus}).`;
      invoice.updatedAt = new Date().toISOString();

      this.appendFinancialAudit({
        action: 'INVOICE_MARKED_FAILED',
        invoiceId: invoice.invoiceId,
        campaignId: invoice.campaignId,
        advertiserId: invoice.advertiserId,
        previousStatus: prev,
        newStatus: 'FAILED',
        amountTzs: invoice.amountTzs,
        pricingVersion: invoice.priceSnapshot.pricingVersion,
        actorUid: params.actor.uid,
        actorRole: params.actor.isAdmin ? 'ADMIN' : 'COMPANY_ADVERTISER',
        reason: invoice.failureReason,
      });
      this.saveToDisk();
    }

    return {
      invoice: { ...invoice, priceSnapshot: { ...invoice.priceSnapshot } },
      polledFromProvider: true,
      transitionedToPaid: false,
    };
  }

  /**
   * Internal helper that transitions an invoice to `PAID` after cryptographic/provider verification.
   * NEVER alters campaign governance status (`DRAFT`, `PENDING_APPROVAL`, `APPROVED`, etc.).
   */
  private applyVerifiedInvoicePaymentSuccess(
    invoice: CorporateCampaignInvoice,
    verifiedBySource: string,
    providerReference: string | null,
    providerUuid: string | null
  ): void {
    if (invoice.status === 'PAID') return;

    const previousStatus = invoice.status;
    const nowIso = new Date().toISOString();
    const receiptSuffix = invoice.invoiceId.replace(/^inv_cmp_/, '').toUpperCase();

    invoice.status = 'PAID';
    invoice.paidAt = nowIso;
    invoice.verifiedBySource = verifiedBySource;
    invoice.receiptNumber = `RCP-UFU-${receiptSuffix}`;
    if (providerReference) {
      invoice.providerReference = providerReference;
      this.providerRefToInvoiceId.set(providerReference, invoice.invoiceId);
    }
    if (providerUuid) {
      invoice.providerUuid = providerUuid;
      this.providerRefToInvoiceId.set(providerUuid, invoice.invoiceId);
    }
    invoice.failureReason = null;
    invoice.updatedAt = nowIso;

    // Compute provider collection fee & net platform settlement in integer TZS
    const providerFeeTzs = Math.floor(
      (invoice.amountTzs * COMMERCIAL_SETTLEMENT_POLICY.estimatedProviderCollectionFeeBps) / 10000
    );
    const platformNetAmountTzs = invoice.amountTzs - providerFeeTzs;

    this.appendSettlementLedgerEntry({
      invoice,
      entryType: 'PAYMENT_COLLECTED',
      commercialDirection: 'ADVERTISER_TO_PLATFORM',
      grossAmountTzs: invoice.amountTzs,
      providerFeeTzs,
      platformNetAmountTzs,
      amountOwedByAdvertiserTzs: 0,
      amountOwedToAdvertiserTzs: 0,
      settlementStatus: 'SETTLED_TO_PLATFORM',
      recordedBy: verifiedBySource,
      notes: `Malipo ya ankara ${invoice.orderNumber} yamethibitishwa (${verifiedBySource}). Risiti: ${invoice.receiptNumber}.`,
    });

    this.appendFinancialAudit({
      action: 'INVOICE_MARKED_PAID',
      invoiceId: invoice.invoiceId,
      campaignId: invoice.campaignId,
      advertiserId: invoice.advertiserId,
      previousStatus,
      newStatus: 'PAID',
      amountTzs: invoice.amountTzs,
      pricingVersion: invoice.priceSnapshot.pricingVersion,
      actorUid: verifiedBySource,
      actorRole: 'PAYMENT_WEBHOOK',
      reason: `Malipo yamethibitishwa rasmi (${verifiedBySource}).`,
      metadata: {
        receiptNumber: invoice.receiptNumber,
        providerReference: invoice.providerReference,
        isSandboxTransaction: invoice.isSandboxTransaction,
      },
    });

    this.saveToDisk();
  }

  /**
   * Cancels an unpaid invoice (`DRAFT`, `PENDING_PAYMENT`, or `FAILED` -> `CANCELLED`).
   */
  public cancelInvoice(params: {
    actor: VerifiedReportingActor | null;
    invoiceId: string;
    reason: string;
  }): CorporateCampaignInvoice {
    if (!params.actor || !params.actor.uid) {
      throw new CampaignMonetizationError('AUTH_REQUIRED', 401, 'Uthibitishaji unahitajika.');
    }

    const invoice = this.invoices.get(params.invoiceId);
    if (!invoice) {
      throw new CampaignMonetizationError('INVOICE_NOT_FOUND', 404, 'Ankara haijapatikana.');
    }

    if (!params.actor.isAdmin && invoice.advertiserOwnerUid !== params.actor.uid) {
      throw new CampaignMonetizationError(
        'COMPANY_OWNERSHIP_DENIED',
        403,
        'Huna idhini ya kufuta ankara ya kampuni nyingine.'
      );
    }

    if (!isValidInvoiceStatusTransition(invoice.status, 'CANCELLED')) {
      throw new CampaignMonetizationError(
        'INVALID_INVOICE_TRANSITION',
        400,
        `Ankara iliyo katika hali ya "${invoice.status}" haiwezi kufutwa (CANCELLED).`
      );
    }

    if (!params.reason || !params.reason.trim()) {
      throw new CampaignMonetizationError(
        'INVALID_PRICING_INPUT',
        400,
        'Sababu ya kufuta ankara inahitajika.'
      );
    }

    const previousStatus = invoice.status;
    const nowIso = new Date().toISOString();
    invoice.status = 'CANCELLED';
    invoice.cancelledAt = nowIso;
    invoice.cancelledBy = params.actor.uid;
    invoice.cancelReason = params.reason.trim();
    invoice.updatedAt = nowIso;

    this.appendSettlementLedgerEntry({
      invoice,
      entryType: 'CREDIT_ADJUSTMENT',
      commercialDirection: 'ADVERTISER_TO_PLATFORM',
      grossAmountTzs: 0,
      providerFeeTzs: 0,
      platformNetAmountTzs: 0,
      amountOwedByAdvertiserTzs: 0,
      amountOwedToAdvertiserTzs: 0,
      settlementStatus: 'CANCELLED_VOID',
      recordedBy: params.actor.uid,
      notes: `Ankara ${invoice.orderNumber} imefutwa: ${invoice.cancelReason}`,
    });

    this.appendFinancialAudit({
      action: 'INVOICE_CANCELLED',
      invoiceId: invoice.invoiceId,
      campaignId: invoice.campaignId,
      advertiserId: invoice.advertiserId,
      previousStatus,
      newStatus: 'CANCELLED',
      amountTzs: invoice.amountTzs,
      pricingVersion: invoice.priceSnapshot.pricingVersion,
      actorUid: params.actor.uid,
      actorRole: params.actor.isAdmin ? 'ADMIN' : 'COMPANY_ADVERTISER',
      reason: invoice.cancelReason,
    });

    this.saveToDisk();
    return { ...invoice, priceSnapshot: { ...invoice.priceSnapshot } };
  }

  /**
   * Refunds a `PAID` invoice (`PAID` -> `REFUNDED`).
   * Strictly restricted to Admins. Records an immutable `REFUND_RECORDED` ledger entry
   * without initiating any unverified automated external payout.
   */
  public refundInvoice(params: {
    actor: VerifiedReportingActor | null;
    invoiceId: string;
    reason: string;
  }): CorporateCampaignInvoice {
    if (!params.actor || !params.actor.uid) {
      throw new CampaignMonetizationError('AUTH_REQUIRED', 401, 'Uthibitishaji unahitajika.');
    }
    if (!params.actor.isAdmin) {
      throw new CampaignMonetizationError(
        'ADMIN_REQUIRED',
        403,
        'Mamlaka ya Msimamizi (Admin) pekee ndiyo yanaruhusiwa kurudisha malipo (Refund).'
      );
    }

    const invoice = this.invoices.get(params.invoiceId);
    if (!invoice) {
      throw new CampaignMonetizationError('INVOICE_NOT_FOUND', 404, 'Ankara haijapatikana.');
    }

    if (!isValidInvoiceStatusTransition(invoice.status, 'REFUNDED')) {
      throw new CampaignMonetizationError(
        'INVALID_INVOICE_TRANSITION',
        400,
        `Ankara iliyo katika hali ya "${invoice.status}" haiwezi kuwekwa REFUNDED (inahitaji kuwa PAID).`
      );
    }

    if (!params.reason || !params.reason.trim()) {
      throw new CampaignMonetizationError(
        'INVALID_PRICING_INPUT',
        400,
        'Sababu ya kurejesha malipo (refundReason) inahitajika.'
      );
    }

    const previousStatus = invoice.status;
    const nowIso = new Date().toISOString();
    invoice.status = 'REFUNDED';
    invoice.refundedAt = nowIso;
    invoice.refundedBy = params.actor.uid;
    invoice.refundReason = params.reason.trim();
    invoice.updatedAt = nowIso;

    this.appendSettlementLedgerEntry({
      invoice,
      entryType: 'REFUND_RECORDED',
      commercialDirection: 'PLATFORM_TO_ADVERTISER_REFUND',
      grossAmountTzs: invoice.amountTzs,
      providerFeeTzs: 0,
      platformNetAmountTzs: -invoice.amountTzs,
      amountOwedByAdvertiserTzs: 0,
      amountOwedToAdvertiserTzs: invoice.amountTzs,
      settlementStatus: 'REFUND_OWED_MANUAL_SETTLEMENT_PENDING',
      recordedBy: params.actor.uid,
      notes: `Marejesho ya ankara ${invoice.orderNumber} yamerekodiwa: ${invoice.refundReason}. Hakuna malipo ya kiotomatiki yaliyotumwa nje ya mfumo.`,
    });

    this.appendFinancialAudit({
      action: 'INVOICE_REFUNDED',
      invoiceId: invoice.invoiceId,
      campaignId: invoice.campaignId,
      advertiserId: invoice.advertiserId,
      previousStatus,
      newStatus: 'REFUNDED',
      amountTzs: invoice.amountTzs,
      pricingVersion: invoice.priceSnapshot.pricingVersion,
      actorUid: params.actor.uid,
      actorRole: 'ADMIN',
      reason: invoice.refundReason,
    });

    this.saveToDisk();
    return { ...invoice, priceSnapshot: { ...invoice.priceSnapshot } };
  }

  /**
   * Explicitly blocks any attempt to execute an automated advertiser payout, as
   * Ufugaji Update operates an Advertiser Collection model and has no verified
   * external payout provider configured.
   */
  public initiateAdvertiserPayout(): never {
    throw new CampaignMonetizationError(
      'PAYOUT_NOT_SUPPORTED_IN_COMMERCIAL_MODEL',
      400,
      COMMERCIAL_SETTLEMENT_POLICY.policyStatementSwahili
    );
  }

  // ==========================================================================
  // 3. APPROVAL & PAYMENT COORDINATION FOR DELIVERY ELIGIBILITY
  // ==========================================================================

  public getInvoicesByCampaign(campaignId: string): CorporateCampaignInvoice[] {
    return Array.from(this.invoices.values())
      .filter((inv) => inv.campaignId === campaignId)
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
  }

  public hasVerifiedPaidInvoice(campaignId: string): boolean {
    for (const inv of this.invoices.values()) {
      if (inv.campaignId === campaignId && inv.status === 'PAID') {
        return true;
      }
    }
    return false;
  }

  /**
   * Evaluates whether a campaign satisfies commercial payment requirements for delivery.
   * Called automatically by `campaignRotationAndTrackingService.evaluateCampaignEligibility`.
   *
   * Payment is required when ANY of the following holds:
   * 1. `options?.requirePayment === true`
   * 2. `campaign.paymentRequired === true`
   * 3. `this.pricingConfig.enforcePaymentOnAllApprovedCampaigns === true`
   * 4. One or more invoices have been created for `campaign.campaignId`
   */
  public evaluateCampaignPaymentEligibilityForDelivery(
    campaign: CorporateCampaign,
    options?: { requirePayment?: boolean }
  ): {
    isPaymentRequired: boolean;
    isPaymentSatisfied: boolean;
    paidInvoiceId: string | null;
    latestInvoiceStatus: CampaignInvoiceStatus | 'NO_INVOICE';
    reasonSwahili?: string;
  } {
    const campaignInvoices = this.getInvoicesByCampaign(campaign.campaignId);
    const paidInvoice = campaignInvoices.find((inv) => inv.status === 'PAID') || null;
    const latestInvoiceStatus: CampaignInvoiceStatus | 'NO_INVOICE' =
      campaignInvoices.length > 0 ? campaignInvoices[0].status : 'NO_INVOICE';

    const isPaymentRequired =
      Boolean(options?.requirePayment) ||
      Boolean(campaign.paymentRequired) ||
      Boolean(this.pricingConfig.enforcePaymentOnAllApprovedCampaigns) ||
      campaignInvoices.length > 0;

    if (!isPaymentRequired) {
      return {
        isPaymentRequired: false,
        isPaymentSatisfied: true,
        paidInvoiceId: paidInvoice ? paidInvoice.invoiceId : null,
        latestInvoiceStatus,
      };
    }

    if (paidInvoice) {
      return {
        isPaymentRequired: true,
        isPaymentSatisfied: true,
        paidInvoiceId: paidInvoice.invoiceId,
        latestInvoiceStatus: 'PAID',
      };
    }

    return {
      isPaymentRequired: true,
      isPaymentSatisfied: false,
      paidInvoiceId: null,
      latestInvoiceStatus,
      reasonSwahili:
        latestInvoiceStatus === 'NO_INVOICE'
          ? 'Kampeni inahitaji ankara iliyolipwa (PAID invoice) kabla ya kurushwa.'
          : `Kampeni imeidhinishwa lakini ankara yake iko katika hali ya "${latestInvoiceStatus}" (Inahitaji PAID).`,
    };
  }

  // ==========================================================================
  // 4. COMPANY-SCOPED & ADMIN QUERIES
  // ==========================================================================

  /**
   * Returns company-scoped billing summary, pricing, invoices, and ledger entries
   * for the authenticated advertiser's own campaigns only.
   */
  public getCompanyBillingOverview(params: {
    actor: VerifiedReportingActor | null;
    campaignId?: string | null;
    requestedAdvertiserId?: string | null;
  }) {
    if (!params.actor || !params.actor.uid) {
      throw new CampaignMonetizationError(
        'AUTH_REQUIRED',
        401,
        'Uthibitishaji wa mtumiaji unahitajika ili kuona ankara na malipo ya kampuni.'
      );
    }

    const actor = params.actor;
    const allCampaigns = corporateCampaignService.getAllCampaigns();
    const ownedCampaigns = allCampaigns.filter((c) => isCampaignOwnedByCompanyActor(c, actor));
    const ownedCampaignIds = new Set(ownedCampaigns.map((c) => c.campaignId));

    // Anti-IDOR checks
    if (params.campaignId && params.campaignId.trim() !== '') {
      const targetId = params.campaignId.trim();
      const existsInAll = allCampaigns.some((c) => c.campaignId === targetId);
      if (!ownedCampaignIds.has(targetId) && existsInAll && !actor.isAdmin) {
        throw new CampaignMonetizationError(
          'COMPANY_OWNERSHIP_DENIED',
          403,
          'Huna idhini ya kuona ankara za kampeni inayomilikiwa na kampuni nyingine (IDOR blocked).'
        );
      }
    }

    if (params.requestedAdvertiserId && params.requestedAdvertiserId.trim() !== '' && !actor.isAdmin) {
      const reqAdv = params.requestedAdvertiserId.trim().toLowerCase();
      const ownedAdvIds = new Set(
        ownedCampaigns.map((c) => resolveCampaignAdvertiserId(c).toLowerCase())
      );
      if (!ownedAdvIds.has(reqAdv)) {
        throw new CampaignMonetizationError(
          'COMPANY_OWNERSHIP_DENIED',
          403,
          'Huna idhini ya kuona taarifa za malipo za kampuni nyingine (IDOR blocked).'
        );
      }
    }

    const companyInvoices = Array.from(this.invoices.values())
      .filter((inv) => {
        const matchesOwner =
          ownedCampaignIds.has(inv.campaignId) ||
          inv.advertiserOwnerUid === actor.uid ||
          (actor.email &&
            inv.advertiserEmail &&
            actor.email.toLowerCase() === inv.advertiserEmail.toLowerCase());
        if (!matchesOwner) return false;
        if (params.campaignId && inv.campaignId !== params.campaignId.trim()) return false;
        return true;
      })
      .sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt))
      .map((inv) => ({ ...inv, priceSnapshot: { ...inv.priceSnapshot } }));

    const companyLedger = this.settlementLedger.filter((entry) => {
      const matchesOwner =
        ownedCampaignIds.has(entry.campaignId) || entry.advertiserOwnerUid === actor.uid;
      if (!matchesOwner) return false;
      if (params.campaignId && entry.campaignId !== params.campaignId.trim()) return false;
      return true;
    });

    const totalBilledTzs = companyInvoices
      .filter((i) => i.status !== 'CANCELLED')
      .reduce((acc, i) => acc + i.amountTzs, 0);
    const totalPaidTzs = companyInvoices
      .filter((i) => i.status === 'PAID')
      .reduce((acc, i) => acc + i.amountTzs, 0);
    const totalPendingTzs = companyInvoices
      .filter((i) => i.status === 'DRAFT' || i.status === 'PENDING_PAYMENT' || i.status === 'FAILED')
      .reduce((acc, i) => acc + i.amountTzs, 0);
    const totalRefundedTzs = companyInvoices
      .filter((i) => i.status === 'REFUNDED')
      .reduce((acc, i) => acc + i.amountTzs, 0);

    return {
      success: true as const,
      scope: 'COMPANY_SCOPED' as const,
      pricingConfig: this.getPricingConfig(),
      providerStatus: this.getProviderStatusSummary(),
      summary: {
        totalInvoices: companyInvoices.length,
        paidInvoicesCount: companyInvoices.filter((i) => i.status === 'PAID').length,
        pendingInvoicesCount: companyInvoices.filter(
          (i) => i.status === 'DRAFT' || i.status === 'PENDING_PAYMENT' || i.status === 'FAILED'
        ).length,
        totalBilledTzs,
        totalPaidTzs,
        totalPendingTzs,
        totalRefundedTzs,
        currency: 'TZS' as const,
      },
      campaigns: ownedCampaigns.map((c) => {
        const payEval = this.evaluateCampaignPaymentEligibilityForDelivery(c);
        return {
          campaignId: c.campaignId,
          campaignName: c.campaignName,
          advertiserName: c.advertiserName,
          placementId: c.placementId,
          governanceStatus: c.status,
          paymentRequired: Boolean(c.paymentRequired),
          paymentStatus: payEval.latestInvoiceStatus,
          isPaymentSatisfiedForDelivery: payEval.isPaymentSatisfied,
        };
      }),
      invoices: companyInvoices,
      settlementLedger: companyLedger,
    };
  }

  /**
   * Returns admin-wide monetization overview: pricing config, version history,
   * all invoices, immutable settlement ledger, and financial audit trail.
   */
  public getAdminMonetizationOverview(params: {
    actor: VerifiedReportingActor | null;
    campaignId?: string | null;
    status?: CampaignInvoiceStatus | null;
  }) {
    if (!params.actor || !params.actor.uid) {
      throw new CampaignMonetizationError('AUTH_REQUIRED', 401, 'Uthibitishaji unahitajika.');
    }
    if (!params.actor.isAdmin) {
      throw new CampaignMonetizationError(
        'ADMIN_REQUIRED',
        403,
        'Mamlaka ya Msimamizi (Admin) inahitajika kuona mfumo mkuu wa malipo na uhasibu wa kampeni.'
      );
    }

    let allInvoices = Array.from(this.invoices.values()).sort(
      (a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt)
    );
    if (params.campaignId && params.campaignId.trim() !== '') {
      allInvoices = allInvoices.filter((i) => i.campaignId === params.campaignId!.trim());
    }
    if (params.status) {
      allInvoices = allInvoices.filter((i) => i.status === params.status);
    }

    const totalGrossCollectedTzs = this.settlementLedger
      .filter((e) => e.entryType === 'PAYMENT_COLLECTED')
      .reduce((acc, e) => acc + e.grossAmountTzs, 0);
    const totalPlatformNetTzs = this.settlementLedger
      .filter((e) => e.entryType === 'PAYMENT_COLLECTED' || e.entryType === 'REFUND_RECORDED')
      .reduce((acc, e) => acc + e.platformNetAmountTzs, 0);
    const totalRefundsRecordedTzs = this.settlementLedger
      .filter((e) => e.entryType === 'REFUND_RECORDED')
      .reduce((acc, e) => acc + e.amountOwedToAdvertiserTzs, 0);

    return {
      success: true as const,
      scope: 'ADMIN_GLOBAL' as const,
      pricingConfig: this.getPricingConfig(),
      pricingVersionHistory: this.getPricingVersionHistory(),
      providerStatus: this.getProviderStatusSummary(),
      summary: {
        totalInvoices: allInvoices.length,
        paidInvoicesCount: allInvoices.filter((i) => i.status === 'PAID').length,
        pendingPaymentCount: allInvoices.filter((i) => i.status === 'PENDING_PAYMENT').length,
        draftInvoicesCount: allInvoices.filter((i) => i.status === 'DRAFT').length,
        failedInvoicesCount: allInvoices.filter((i) => i.status === 'FAILED').length,
        refundedInvoicesCount: allInvoices.filter((i) => i.status === 'REFUNDED').length,
        totalGrossCollectedTzs,
        totalPlatformNetTzs,
        totalRefundsRecordedTzs,
        currency: 'TZS' as const,
      },
      invoices: allInvoices.map((inv) => ({ ...inv, priceSnapshot: { ...inv.priceSnapshot } })),
      settlementLedger: [...this.settlementLedger],
      financialAudits: [...this.financialAudits],
    };
  }

  public getInvoiceByIdForActor(
    actor: VerifiedReportingActor | null,
    invoiceId: string
  ): CorporateCampaignInvoice {
    if (!actor || !actor.uid) {
      throw new CampaignMonetizationError('AUTH_REQUIRED', 401, 'Uthibitishaji unahitajika.');
    }
    const invoice = this.invoices.get(invoiceId);
    if (!invoice) {
      throw new CampaignMonetizationError('INVOICE_NOT_FOUND', 404, 'Ankara haijapatikana.');
    }
    if (!actor.isAdmin && invoice.advertiserOwnerUid !== actor.uid) {
      const camp = corporateCampaignService.getCampaignById(invoice.campaignId);
      if (!camp || !isCampaignOwnedByCompanyActor(camp, actor)) {
        throw new CampaignMonetizationError(
          'COMPANY_OWNERSHIP_DENIED',
          403,
          'Huna idhini ya kuona ankara ya kampuni nyingine (IDOR blocked).'
        );
      }
    }
    return { ...invoice, priceSnapshot: { ...invoice.priceSnapshot } };
  }
}

export const campaignMonetizationService = new CampaignMonetizationService();
