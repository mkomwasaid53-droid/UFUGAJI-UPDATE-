/**
 * Ufugaji Update — Corporate Campaign Management
 * Phase 3: Campaign Eligibility, Fair Rotation, Limits & Idempotent Tracking Service
 *
 * Enforces:
 * 1. Global Public Delivery Gate: Public campaign delivery remains globally disabled (false).
 *    Resolver and tracking operate in isolated test mode only until a separate release gate is approved.
 * 2. Strict Eligibility: Only APPROVED campaigns within active schedule, matching placement,
 *    valid creative/destination URL, and within impression/click/session limits are eligible.
 * 3. Deterministic Fair Rotation: Round-robin / least-recently-served rotation across eligible
 *    campaigns for a placement so the same campaign is not repeatedly selected when alternatives exist.
 * 4. Fail-Closed Limits: Validates advertiser active campaign limit, placement campaign limit,
 *    per-campaign impression cap, per-campaign click cap, and session frequency cap.
 * 5. Cryptographic Short-Lived Tracking Tokens: Server-issued HMAC tokens for impressions and clicks,
 *    bound to campaign, placement, destination, and anonymized session context hash.
 * 6. Idempotency & Anti-Replay: Prevents duplicate counting on retries while rejecting token replays,
 *    forgeries, expired tokens, mismatched parameters, and admin preview interactions.
 * 7. Privacy & Separation: Anonymizes session identifiers via SHA-256 and keeps analytics storage
 *    completely separate from the immutable governance audit trail.
 */

import crypto from 'crypto';
import { PlacementId } from '../../types/adPlacementTypes';
import {
  CorporateCampaign,
  CampaignLimitsConfig,
  CampaignEligibilityReasonCode,
  CampaignEligibilityEvaluation,
  GovernedTrackingTokenPayload,
  CorporateImpressionRecord,
  CorporateClickRecord,
  CampaignResolutionOutput,
  AdminCampaignTrackingSummaryItem
} from '../../types/corporateCampaign';
import { adPlacementRegistry, isValidPlacementId } from './adPlacementRegistry';
import {
  corporateCampaignService,
  validateSafeCampaignDestinationUrl
} from './corporateCampaignService';
import { getPersistentAdminTicketSecret } from './campaignStorageConfig';

export const CORPORATE_CAMPAIGN_TRACKING_STORAGE_FILE = 'data/corporate_campaign_tracking.json';
export const CORPORATE_CAMPAIGN_LIMITS_STORAGE_FILE = 'data/corporate_campaign_limits.json';

/**
 * Global Public Delivery Gate — MUST remain false in Phase 3.
 * Public campaign serving, public Storage access, and production redirects are disabled
 * until a separate explicit release gate is approved.
 */
export const GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED = false;

/**
 * Default short-lived tracking token TTL (15 minutes).
 */
export const TRACKING_TOKEN_TTL_MS = 15 * 60 * 1000;

/**
 * Authoritative Default Campaign & Placement Limits Configuration.
 */
export const DEFAULT_CAMPAIGN_LIMITS_CONFIG: CampaignLimitsConfig = {
  maxActiveCampaignsPerAdvertiser: 3,
  maxCampaignsPerPlacement: 5,
  defaultImpressionCapPerCampaign: 10000,
  defaultClickCapPerCampaign: 1000,
  maxImpressionsPerSessionPerCampaign: 3,
  updatedAt: '2026-01-01T00:00:00.000Z',
  updatedBy: 'system_default'
};

/**
 * Formal Data Retention & Cleanup Policy for Phase 3 Tracking & Governance.
 * Guarantee: Governance audit records and billing/contract-relevant records are NEVER deleted.
 */
export const CAMPAIGN_TRACKING_RETENTION_POLICY = {
  policyVersion: 'V3.0',
  governanceAuditTrailRetention: 'PERMANENT_IMMUTABLE_APPEND_ONLY',
  billingAndCampaignContractRetention: 'PERMANENT_NEVER_DELETED',
  rawSessionIdentifierStorage: 'PROHIBITED_ANONYMIZED_SHA256_ONLY',
  testModeTrackingRetentionDays: 90,
  canDeleteGovernanceAudits: false,
  canDeleteCampaignRecords: false,
  descriptionSwahili:
    'Kumbukumbu za ukaguzi wa utawala (Audit Trail) na mikataba ya kampeni hazifutwi kamwe. Vitambulisho vya vipindi vya watumiaji (session IDs) vinafichwa kwa SHA-256.'
} as const;

let fsModule: any = null;
let pathModule: any = null;

const isNodeEnv = typeof window === 'undefined';
if (isNodeEnv) {
  try {
    const nodeReq = (globalThis as any).require;
    if (typeof nodeReq === 'function') {
      fsModule = nodeReq('fs');
      pathModule = nodeReq('path');
    }
  } catch {}
}

export function initCampaignTrackingStorage(customFs?: any, customPath?: any): void {
  if (customFs && customPath) {
    fsModule = customFs;
    pathModule = customPath;
  }
  campaignRotationAndTrackingService.loadFromDisk();
}

/**
 * Anonymizes a raw session or request identifier using a salted SHA-256 hash.
 * Ensures raw session identifiers or sensitive user data are never persisted in tracking events.
 */
export function hashSessionContext(rawSessionOrContext?: string | null): string {
  const normalized = (rawSessionOrContext || 'anonymous_session').trim();
  const secret = getPersistentAdminTicketSecret();
  return crypto
    .createHmac('sha256', `session_privacy_salt:${secret}`)
    .update(normalized)
    .digest('hex')
    .substring(0, 32);
}

/**
 * Validates a CampaignLimitsConfig object.
 * Fails closed if any required limit is missing, non-numeric, <= 0, or NaN.
 */
export function validateCampaignLimitsConfig(
  config: CampaignLimitsConfig | null | undefined
): { isValid: boolean; errorSwahili?: string } {
  if (!config || typeof config !== 'object') {
    return {
      isValid: false,
      errorSwahili: 'Usanidi wa mipaka ya kampeni haupatikani (Limit configuration missing - Fail Closed).'
    };
  }

  const requiredPositiveIntegers: Array<{ key: keyof CampaignLimitsConfig; label: string }> = [
    { key: 'maxActiveCampaignsPerAdvertiser', label: 'maxActiveCampaignsPerAdvertiser' },
    { key: 'maxCampaignsPerPlacement', label: 'maxCampaignsPerPlacement' },
    { key: 'defaultImpressionCapPerCampaign', label: 'defaultImpressionCapPerCampaign' },
    { key: 'defaultClickCapPerCampaign', label: 'defaultClickCapPerCampaign' },
    { key: 'maxImpressionsPerSessionPerCampaign', label: 'maxImpressionsPerSessionPerCampaign' }
  ];

  for (const item of requiredPositiveIntegers) {
    const val = config[item.key];
    if (typeof val !== 'number' || !Number.isFinite(val) || !Number.isInteger(val) || val <= 0) {
      return {
        isValid: false,
        errorSwahili: `Thamani ya mpaka "${item.label}" si sahihi (${String(val)}). Mfumo umefungwa kwa usalama (Fail-Closed).`
      };
    }
  }

  return { isValid: true };
}

export type PaymentEligibilityValidatorFn = (
  campaign: CorporateCampaign,
  options?: { requirePayment?: boolean }
) => {
  isPaymentSatisfied: boolean;
  reasonSwahili?: string;
};

export class CampaignRotationAndTrackingService {
  private limitsConfig: CampaignLimitsConfig | null = { ...DEFAULT_CAMPAIGN_LIMITS_CONFIG };
  private impressions: Map<string, CorporateImpressionRecord> = new Map(); // eventId -> record
  private clicks: Map<string, CorporateClickRecord> = new Map(); // eventId -> record
  private consumedImpressionTokens: Map<string, string> = new Map(); // tokenId -> eventId
  private consumedClickTokens: Map<string, string> = new Map(); // tokenId -> eventId
  private paymentEligibilityValidator: PaymentEligibilityValidatorFn | null = null;

  // Deterministic rotation state per placement: campaignId -> rotation metadata
  private rotationState: Map<
    string,
    Map<string, { servedCount: number; lastServedSeq: number }>
  > = new Map();
  private rotationSequenceCounter = 0;

  constructor() {
    this.loadFromDisk();
  }

  public registerPaymentEligibilityValidator(validator: PaymentEligibilityValidatorFn): void {
    this.paymentEligibilityValidator = validator;
  }

  public isPublicDeliveryEnabled(): boolean {
    return GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED;
  }

  public getLimitsConfig(): CampaignLimitsConfig | null {
    return this.limitsConfig ? { ...this.limitsConfig } : null;
  }

  /**
   * Updates the campaign limits configuration authoritatively.
   * Rejects invalid configurations unless explicitly testing fail-closed behavior via setRawLimitsConfigForTesting.
   */
  public updateLimitsConfig(
    updates: Partial<Omit<CampaignLimitsConfig, 'updatedAt' | 'updatedBy'>>,
    actor: string
  ): CampaignLimitsConfig {
    const current = this.limitsConfig || { ...DEFAULT_CAMPAIGN_LIMITS_CONFIG };
    const candidate: CampaignLimitsConfig = {
      maxActiveCampaignsPerAdvertiser:
        updates.maxActiveCampaignsPerAdvertiser !== undefined
          ? updates.maxActiveCampaignsPerAdvertiser
          : current.maxActiveCampaignsPerAdvertiser,
      maxCampaignsPerPlacement:
        updates.maxCampaignsPerPlacement !== undefined
          ? updates.maxCampaignsPerPlacement
          : current.maxCampaignsPerPlacement,
      defaultImpressionCapPerCampaign:
        updates.defaultImpressionCapPerCampaign !== undefined
          ? updates.defaultImpressionCapPerCampaign
          : current.defaultImpressionCapPerCampaign,
      defaultClickCapPerCampaign:
        updates.defaultClickCapPerCampaign !== undefined
          ? updates.defaultClickCapPerCampaign
          : current.defaultClickCapPerCampaign,
      maxImpressionsPerSessionPerCampaign:
        updates.maxImpressionsPerSessionPerCampaign !== undefined
          ? updates.maxImpressionsPerSessionPerCampaign
          : current.maxImpressionsPerSessionPerCampaign,
      updatedAt: new Date().toISOString(),
      updatedBy: actor
    };

    const validation = validateCampaignLimitsConfig(candidate);
    if (!validation.isValid) {
      throw new Error(validation.errorSwahili || 'Usanidi wa mipaka ya kampeni si sahihi.');
    }

    this.limitsConfig = candidate;
    this.saveToDisk();
    return { ...candidate };
  }

  /**
   * For automated testing ONLY: allows injecting null or corrupted limit config to verify fail-closed behavior.
   */
  public setRawLimitsConfigForTesting(rawConfig: CampaignLimitsConfig | null): void {
    this.limitsConfig = rawConfig;
  }

  public isProductionRuntime(): boolean {
    return typeof process !== 'undefined' && process.env?.NODE_ENV === 'production';
  }

  public clearInMemoryStateForRestart(): void {
    this.limitsConfig = { ...DEFAULT_CAMPAIGN_LIMITS_CONFIG };
    this.impressions.clear();
    this.clicks.clear();
    this.consumedImpressionTokens.clear();
    this.consumedClickTokens.clear();
    this.rotationState.clear();
    this.rotationSequenceCounter = 0;
  }

  public getConsumedTokensSnapshot(): Array<{
    tokenId: string;
    eventId: string;
    tokenType: 'IMPRESSION' | 'CLICK';
  }> {
    const out: Array<{ tokenId: string; eventId: string; tokenType: 'IMPRESSION' | 'CLICK' }> = [];
    this.consumedImpressionTokens.forEach((eventId, tokenId) => {
      out.push({ tokenId, eventId, tokenType: 'IMPRESSION' });
    });
    this.consumedClickTokens.forEach((eventId, tokenId) => {
      out.push({ tokenId, eventId, tokenType: 'CLICK' });
    });
    return out;
  }

  public cacheConsumedTokenRecord(record: {
    tokenId: string;
    eventId: string;
    tokenType: 'IMPRESSION' | 'CLICK';
  }): void {
    if (!record || !record.tokenId || !record.eventId) return;
    if (record.tokenType === 'IMPRESSION') {
      this.consumedImpressionTokens.set(record.tokenId, record.eventId);
    } else if (record.tokenType === 'CLICK') {
      this.consumedClickTokens.set(record.tokenId, record.eventId);
    }
  }

  public loadFromDisk(): boolean {
    if (!fsModule || !pathModule || this.isProductionRuntime()) return false;
    try {
      const trackingPath = pathModule.resolve(process.cwd(), CORPORATE_CAMPAIGN_TRACKING_STORAGE_FILE);
      if (fsModule.existsSync(trackingPath)) {
        const raw = JSON.parse(fsModule.readFileSync(trackingPath, 'utf8'));
        if (raw && typeof raw === 'object') {
          this.impressions.clear();
          this.clicks.clear();
          this.consumedImpressionTokens.clear();
          this.consumedClickTokens.clear();

          if (Array.isArray(raw.impressions)) {
            raw.impressions.forEach((imp: CorporateImpressionRecord) => {
              if (imp && imp.eventId && imp.tokenId) {
                this.impressions.set(imp.eventId, imp);
                this.consumedImpressionTokens.set(imp.tokenId, imp.eventId);
              }
            });
          }
          if (Array.isArray(raw.clicks)) {
            raw.clicks.forEach((clk: CorporateClickRecord) => {
              if (clk && clk.eventId && clk.tokenId) {
                this.clicks.set(clk.eventId, clk);
                this.consumedClickTokens.set(clk.tokenId, clk.eventId);
              }
            });
          }
        }
      }

      const limitsPath = pathModule.resolve(process.cwd(), CORPORATE_CAMPAIGN_LIMITS_STORAGE_FILE);
      if (fsModule.existsSync(limitsPath)) {
        const rawLimits = JSON.parse(fsModule.readFileSync(limitsPath, 'utf8'));
        if (validateCampaignLimitsConfig(rawLimits).isValid) {
          this.limitsConfig = rawLimits;
        }
      }
      return true;
    } catch (err) {
      console.warn('[CampaignRotationAndTrackingService] Notice loading tracking store:', err);
    }
    return false;
  }

  public saveToDisk(): boolean {
    if (!fsModule || !pathModule || this.isProductionRuntime()) return false;
    try {
      const trackingPath = pathModule.resolve(process.cwd(), CORPORATE_CAMPAIGN_TRACKING_STORAGE_FILE);
      const dir = pathModule.dirname(trackingPath);
      if (!fsModule.existsSync(dir)) {
        fsModule.mkdirSync(dir, { recursive: true });
      }
      const payload = {
        impressions: Array.from(this.impressions.values()),
        clicks: Array.from(this.clicks.values()),
        updatedAt: new Date().toISOString()
      };
      fsModule.writeFileSync(trackingPath, JSON.stringify(payload, null, 2), 'utf8');

      if (this.limitsConfig && validateCampaignLimitsConfig(this.limitsConfig).isValid) {
        const limitsPath = pathModule.resolve(process.cwd(), CORPORATE_CAMPAIGN_LIMITS_STORAGE_FILE);
        fsModule.writeFileSync(limitsPath, JSON.stringify(this.limitsConfig, null, 2), 'utf8');
      }
      return true;
    } catch (err) {
      console.error('[CampaignRotationAndTrackingService] Error writing tracking store:', err);
      return false;
    }
  }

  /**
   * Returns impression count for a given campaign.
   */
  public getCampaignImpressionCount(campaignId: string): number {
    let count = 0;
    this.impressions.forEach((rec) => {
      if (rec.campaignId === campaignId) count++;
    });
    return count;
  }

  /**
   * Returns impression count for a given campaign and anonymized session hash.
   */
  public getSessionCampaignImpressionCount(campaignId: string, sessionContextHash: string): number {
    let count = 0;
    this.impressions.forEach((rec) => {
      if (rec.campaignId === campaignId && rec.sessionContextHash === sessionContextHash) {
        count++;
      }
    });
    return count;
  }

  /**
   * Returns click count for a given campaign.
   */
  public getCampaignClickCount(campaignId: string): number {
    let count = 0;
    this.clicks.forEach((rec) => {
      if (rec.campaignId === campaignId) count++;
    });
    return count;
  }

  public getAllImpressions(campaignId?: string): CorporateImpressionRecord[] {
    const all = Array.from(this.impressions.values());
    return campaignId ? all.filter((i) => i.campaignId === campaignId) : all;
  }

  public getAllClicks(campaignId?: string): CorporateClickRecord[] {
    const all = Array.from(this.clicks.values());
    return campaignId ? all.filter((c) => c.campaignId === campaignId) : all;
  }

  /**
   * Validates advertiser and placement capacity limits before campaign submission or approval.
   * Fails closed if limit configuration is missing or invalid.
   */
  public validateGovernanceCapacityLimits(
    campaign: CorporateCampaign,
    stage: 'SUBMISSION' | 'APPROVAL'
  ): {
    isValid: boolean;
    reasonCode: CampaignEligibilityReasonCode;
    errorSwahili?: string;
  } {
    const limitCheck = validateCampaignLimitsConfig(this.limitsConfig);
    if (!limitCheck.isValid || !this.limitsConfig) {
      return {
        isValid: false,
        reasonCode: 'LIMIT_CONFIG_INVALID',
        errorSwahili: limitCheck.errorSwahili || 'Usanidi wa mipaka ya kampeni si sahihi.'
      };
    }

    const allCampaigns = corporateCampaignService.getAllCampaigns();
    const normalizedAdvertiser = campaign.advertiserName.trim().toLowerCase();

    // Count active (APPROVED) campaigns for this advertiser (excluding the current campaign itself)
    const advertiserActiveCount = allCampaigns.filter(
      (c) =>
        c.campaignId !== campaign.campaignId &&
        c.advertiserName.trim().toLowerCase() === normalizedAdvertiser &&
        (stage === 'APPROVAL'
          ? c.status === 'APPROVED'
          : c.status === 'APPROVED' || c.status === 'PENDING_APPROVAL')
    ).length;

    if (advertiserActiveCount >= this.limitsConfig.maxActiveCampaignsPerAdvertiser) {
      return {
        isValid: false,
        reasonCode: 'ADVERTISER_ACTIVE_LIMIT_EXCEEDED',
        errorSwahili: `Mtangazaji "${campaign.advertiserName}" amefikia kiwango cha juu cha kampeni (${this.limitsConfig.maxActiveCampaignsPerAdvertiser}) zinazoruhusiwa kwa wakati mmoja.`
      };
    }

    // Count active (APPROVED) campaigns assigned to the target placement
    const placementActiveCount = allCampaigns.filter(
      (c) =>
        c.campaignId !== campaign.campaignId &&
        c.placementId === campaign.placementId &&
        c.status === 'APPROVED'
    ).length;

    if (placementActiveCount >= this.limitsConfig.maxCampaignsPerPlacement) {
      return {
        isValid: false,
        reasonCode: 'PLACEMENT_ACTIVE_LIMIT_EXCEEDED',
        errorSwahili: `Nafasi ya tangazo "${campaign.placementId}" imefikia kiwango cha juu cha kampeni (${this.limitsConfig.maxCampaignsPerPlacement}) zilizoidhinishwa.`
      };
    }

    return {
      isValid: true,
      reasonCode: 'ELIGIBLE'
    };
  }

  /**
   * Evaluates full eligibility of a single campaign for a target placement at a given timestamp.
   */
  public evaluateCampaignEligibility(
    campaign: CorporateCampaign,
    requestedPlacementId: PlacementId,
    options?: {
      referenceTimeMs?: number;
      rawSessionId?: string;
      requirePayment?: boolean;
    }
  ): CampaignEligibilityEvaluation {
    const configValidation = validateCampaignLimitsConfig(this.limitsConfig);
    const effectiveImpressionCap =
      typeof campaign.impressionCap === 'number' && campaign.impressionCap > 0
        ? campaign.impressionCap
        : this.limitsConfig?.defaultImpressionCapPerCampaign || 0;
    const effectiveClickCap =
      typeof campaign.clickCap === 'number' && campaign.clickCap > 0
        ? campaign.clickCap
        : this.limitsConfig?.defaultClickCapPerCampaign || 0;

    const impressionsCount = this.getCampaignImpressionCount(campaign.campaignId);
    const clicksCount = this.getCampaignClickCount(campaign.campaignId);

    // 1. Fail-closed limit config validation
    if (!configValidation.isValid || !this.limitsConfig) {
      return {
        campaignId: campaign.campaignId,
        isEligible: false,
        reasonCode: 'LIMIT_CONFIG_INVALID',
        reasonSwahili: configValidation.errorSwahili || 'Usanidi wa mipaka ya kampeni si sahihi.',
        impressionsCount,
        impressionCap: effectiveImpressionCap,
        clicksCount,
        clickCap: effectiveClickCap
      };
    }

    // 2. Placement validation and enabled check
    if (!isValidPlacementId(requestedPlacementId) || campaign.placementId !== requestedPlacementId) {
      return {
        campaignId: campaign.campaignId,
        isEligible: false,
        reasonCode: 'PLACEMENT_INVALID',
        reasonSwahili: `Kampeni haiendani na nafasi ya tangazo iliyoombwa (${requestedPlacementId}).`,
        impressionsCount,
        impressionCap: effectiveImpressionCap,
        clicksCount,
        clickCap: effectiveClickCap
      };
    }

    if (!adPlacementRegistry.isPlacementEnabled(requestedPlacementId)) {
      return {
        campaignId: campaign.campaignId,
        isEligible: false,
        reasonCode: 'PLACEMENT_DISABLED',
        reasonSwahili: `Nafasi ya tangazo "${requestedPlacementId}" imezimwa na msimamizi.`,
        impressionsCount,
        impressionCap: effectiveImpressionCap,
        clicksCount,
        clickCap: effectiveClickCap
      };
    }

    // 3. Status must be strictly APPROVED
    if (campaign.status !== 'APPROVED') {
      return {
        campaignId: campaign.campaignId,
        isEligible: false,
        reasonCode: 'STATUS_NOT_APPROVED',
        reasonSwahili: `Kampeni iko katika hali ya "${campaign.status}" (Inahitaji APPROVED).`,
        impressionsCount,
        impressionCap: effectiveImpressionCap,
        clicksCount,
        clickCap: effectiveClickCap
      };
    }

    // 3b. Phase 5: Commercial Payment Coordination Gate (Separate from Governance Status)
    if (this.paymentEligibilityValidator) {
      const paymentCheck = this.paymentEligibilityValidator(campaign, {
        requirePayment: options?.requirePayment
      });
      if (!paymentCheck.isPaymentSatisfied) {
        return {
          campaignId: campaign.campaignId,
          isEligible: false,
          reasonCode: 'PAYMENT_REQUIRED_NOT_PAID',
          reasonSwahili:
            paymentCheck.reasonSwahili ||
            'Kampeni imeidhinishwa lakini ankara ya malipo haijalipwa na kuthibitishwa (Inahitaji PAID).',
          impressionsCount,
          impressionCap: effectiveImpressionCap,
          clicksCount,
          clickCap: effectiveClickCap
        };
      }
    } else if (campaign.paymentRequired === true || options?.requirePayment === true) {
      return {
        campaignId: campaign.campaignId,
        isEligible: false,
        reasonCode: 'PAYMENT_REQUIRED_NOT_PAID',
        reasonSwahili:
          'Kampeni inahitaji uthibitisho wa malipo (PAID invoice) kabla ya kuruhusiwa kurushwa.',
        impressionsCount,
        impressionCap: effectiveImpressionCap,
        clicksCount,
        clickCap: effectiveClickCap
      };
    }

    // 4. Active Date Schedule validation
    if (!campaign.startDate || !campaign.endDate) {
      return {
        campaignId: campaign.campaignId,
        isEligible: false,
        reasonCode: 'MISSING_SCHEDULE',
        reasonSwahili: 'Kampeni haina tarehe kamili za kuanza na kumaliza.',
        impressionsCount,
        impressionCap: effectiveImpressionCap,
        clicksCount,
        clickCap: effectiveClickCap
      };
    }

    const nowMs = options?.referenceTimeMs !== undefined ? options.referenceTimeMs : Date.now();
    const startMs = Date.parse(campaign.startDate);
    const endMs = Date.parse(campaign.endDate);

    if (isNaN(startMs) || isNaN(endMs) || startMs > endMs) {
      return {
        campaignId: campaign.campaignId,
        isEligible: false,
        reasonCode: 'MISSING_SCHEDULE',
        reasonSwahili: 'Ratiba ya tarehe za kampeni si sahihi.',
        impressionsCount,
        impressionCap: effectiveImpressionCap,
        clicksCount,
        clickCap: effectiveClickCap
      };
    }

    if (nowMs < startMs) {
      return {
        campaignId: campaign.campaignId,
        isEligible: false,
        reasonCode: 'NOT_STARTED_YET',
        reasonSwahili: 'Muda wa kuanza kwa kampeni bado haujafika.',
        impressionsCount,
        impressionCap: effectiveImpressionCap,
        clicksCount,
        clickCap: effectiveClickCap
      };
    }

    if (nowMs > endMs) {
      return {
        campaignId: campaign.campaignId,
        isEligible: false,
        reasonCode: 'EXPIRED',
        reasonSwahili: 'Muda wa kampeni umekwisha pita.',
        impressionsCount,
        impressionCap: effectiveImpressionCap,
        clicksCount,
        clickCap: effectiveClickCap
      };
    }

    // 5. Creative & Safe Destination URL checks
    if (!campaign.imageUrl && !campaign.storagePath) {
      return {
        campaignId: campaign.campaignId,
        isEligible: false,
        reasonCode: 'MISSING_CREATIVE',
        reasonSwahili: 'Kampeni haina picha ya bango.',
        impressionsCount,
        impressionCap: effectiveImpressionCap,
        clicksCount,
        clickCap: effectiveClickCap
      };
    }

    const destValidation = validateSafeCampaignDestinationUrl(campaign.destinationUrl);
    if (!destValidation.isValid) {
      return {
        campaignId: campaign.campaignId,
        isEligible: false,
        reasonCode: 'UNSAFE_DESTINATION_URL',
        reasonSwahili: destValidation.error || 'URL ya marudio ya kampeni si salama.',
        impressionsCount,
        impressionCap: effectiveImpressionCap,
        clicksCount,
        clickCap: effectiveClickCap
      };
    }

    // 6. Per-Campaign Impression Cap check
    if (impressionsCount >= effectiveImpressionCap) {
      return {
        campaignId: campaign.campaignId,
        isEligible: false,
        reasonCode: 'IMPRESSION_CAP_REACHED',
        reasonSwahili: `Kampeni imefikia ukomo wa kuonekana (${impressionsCount}/${effectiveImpressionCap} impressions).`,
        impressionsCount,
        impressionCap: effectiveImpressionCap,
        clicksCount,
        clickCap: effectiveClickCap
      };
    }

    // 7. Per-Campaign Click Cap check
    if (clicksCount >= effectiveClickCap) {
      return {
        campaignId: campaign.campaignId,
        isEligible: false,
        reasonCode: 'CLICK_CAP_REACHED',
        reasonSwahili: `Kampeni imefikia ukomo wa kubofya (${clicksCount}/${effectiveClickCap} clicks).`,
        impressionsCount,
        impressionCap: effectiveImpressionCap,
        clicksCount,
        clickCap: effectiveClickCap
      };
    }

    // 8. Optional Session Frequency Cap check
    if (options?.rawSessionId) {
      const sessionHash = hashSessionContext(options.rawSessionId);
      const sessionImpressions = this.getSessionCampaignImpressionCount(campaign.campaignId, sessionHash);
      if (sessionImpressions >= this.limitsConfig.maxImpressionsPerSessionPerCampaign) {
        return {
          campaignId: campaign.campaignId,
          isEligible: false,
          reasonCode: 'SESSION_FREQUENCY_CAP_REACHED',
          reasonSwahili: `Kipindi hiki cha mtumiaji kimefikia ukomo wa kuona kampeni hii (${sessionImpressions}/${this.limitsConfig.maxImpressionsPerSessionPerCampaign}).`,
          impressionsCount,
          impressionCap: effectiveImpressionCap,
          clicksCount,
          clickCap: effectiveClickCap
        };
      }
    }

    return {
      campaignId: campaign.campaignId,
      isEligible: true,
      reasonCode: 'ELIGIBLE',
      reasonSwahili: 'Kampeni inakidhi vigezo vyote vya mzunguko (Eligible for rotation).',
      impressionsCount,
      impressionCap: effectiveImpressionCap,
      clicksCount,
      clickCap: effectiveClickCap
    };
  }

  /**
   * Resolves and rotates an eligible campaign for a placement.
   *
   * SAFETY RULE:
   * - If `isolatedTestMode` is NOT true, and `GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED` is false,
   *   immediately returns `{ hasCampaign: false, reasonCode: 'PUBLIC_DELIVERY_DISABLED' }`.
   * - In `isolatedTestMode: true`, evaluates all eligibility, cap, and fair rotation rules
   *   and issues signed short-lived impression and click tokens.
   */
  public resolveCampaignForPlacement(params: {
    placementId: PlacementId;
    isolatedTestMode?: boolean;
    rawSessionId?: string;
    referenceTimeMs?: number;
    requirePayment?: boolean;
  }): CampaignResolutionOutput {
    const isTestMode = Boolean(params.isolatedTestMode);

    // 1. Global Public Delivery Safety Gate
    if (!isTestMode && !this.isPublicDeliveryEnabled()) {
      return {
        hasCampaign: false,
        reasonCode: 'PUBLIC_DELIVERY_DISABLED',
        reasonSwahili:
          'Usambazaji wa matangazo hadharani umezimwa kimfumo katika awamu hii (Public delivery is globally disabled).',
        publicDeliveryEnabled: false,
        isolatedTestMode: false,
        campaign: null
      };
    }

    // 2. Validate Limit Configuration (Fail-Closed)
    const configValidation = validateCampaignLimitsConfig(this.limitsConfig);
    if (!configValidation.isValid || !this.limitsConfig) {
      return {
        hasCampaign: false,
        reasonCode: 'LIMIT_CONFIG_INVALID',
        reasonSwahili: configValidation.errorSwahili || 'Usanidi wa mipaka ya kampeni si sahihi (Fail-Closed).',
        publicDeliveryEnabled: this.isPublicDeliveryEnabled(),
        isolatedTestMode: isTestMode,
        campaign: null
      };
    }

    // 3. Validate Placement
    if (!isValidPlacementId(params.placementId)) {
      return {
        hasCampaign: false,
        reasonCode: 'PLACEMENT_INVALID',
        reasonSwahili: `Nafasi ya tangazo "${params.placementId}" haitambuliki.`,
        publicDeliveryEnabled: this.isPublicDeliveryEnabled(),
        isolatedTestMode: isTestMode,
        campaign: null
      };
    }

    if (!adPlacementRegistry.isPlacementEnabled(params.placementId)) {
      return {
        hasCampaign: false,
        reasonCode: 'PLACEMENT_DISABLED',
        reasonSwahili: `Nafasi ya tangazo "${params.placementId}" imezimwa na msimamizi.`,
        publicDeliveryEnabled: this.isPublicDeliveryEnabled(),
        isolatedTestMode: isTestMode,
        campaign: null
      };
    }

    // 4. Filter eligible campaigns for this placement
    const allPlacementCampaigns = corporateCampaignService
      .getAllCampaigns()
      .filter((c) => c.placementId === params.placementId);

    const eligibleCampaigns: CorporateCampaign[] = [];
    for (const camp of allPlacementCampaigns) {
      const evalResult = this.evaluateCampaignEligibility(camp, params.placementId, {
        referenceTimeMs: params.referenceTimeMs,
        rawSessionId: params.rawSessionId,
        requirePayment: params.requirePayment
      });
      if (evalResult.isEligible) {
        eligibleCampaigns.push(camp);
      }
    }

    // Enforce placement cap on how many eligible campaigns can enter the rotation pool
    // Sort deterministically by createdAt ascending then campaignId so earliest approved campaigns take precedence up to maxCampaignsPerPlacement
    eligibleCampaigns.sort((a, b) => {
      const timeDiff = Date.parse(a.createdAt) - Date.parse(b.createdAt);
      if (timeDiff !== 0) return timeDiff;
      return a.campaignId.localeCompare(b.campaignId);
    });

    const cappedPool = eligibleCampaigns.slice(0, this.limitsConfig.maxCampaignsPerPlacement);

    if (cappedPool.length === 0) {
      return {
        hasCampaign: false,
        reasonCode: 'NO_ELIGIBLE_CAMPAIGN',
        reasonSwahili: 'Hakuna kampeni iliyoidhinishwa na inayokidhi vigezo kwa nafasi hii kwa sasa.',
        publicDeliveryEnabled: this.isPublicDeliveryEnabled(),
        isolatedTestMode: isTestMode,
        campaign: null
      };
    }

    // 5. Deterministic Fair Rotation (Least-Recently-Served / Lowest Served Count with deterministic tie-breaking)
    if (!this.rotationState.has(params.placementId)) {
      this.rotationState.set(params.placementId, new Map());
    }
    const placementRotationMap = this.rotationState.get(params.placementId)!;

    const sortedForRotation = [...cappedPool].sort((a, b) => {
      const metaA = placementRotationMap.get(a.campaignId) || { servedCount: 0, lastServedSeq: 0 };
      const metaB = placementRotationMap.get(b.campaignId) || { servedCount: 0, lastServedSeq: 0 };

      if (metaA.servedCount !== metaB.servedCount) {
        return metaA.servedCount - metaB.servedCount;
      }
      if (metaA.lastServedSeq !== metaB.lastServedSeq) {
        return metaA.lastServedSeq - metaB.lastServedSeq;
      }
      return a.campaignId.localeCompare(b.campaignId);
    });

    const selected = sortedForRotation[0];
    this.rotationSequenceCounter++;
    const prevMeta = placementRotationMap.get(selected.campaignId) || { servedCount: 0, lastServedSeq: 0 };
    placementRotationMap.set(selected.campaignId, {
      servedCount: prevMeta.servedCount + 1,
      lastServedSeq: this.rotationSequenceCounter
    });

    // 6. Issue short-lived signed Impression & Click Tokens
    const sessionContextHash = hashSessionContext(params.rawSessionId);
    const impressionToken = this.issueTrackingToken({
      tokenType: 'IMPRESSION',
      campaignId: selected.campaignId,
      placementId: selected.placementId,
      sessionContextHash,
      isPreview: false,
      nowMs: params.referenceTimeMs
    });

    const clickToken = this.issueTrackingToken({
      tokenType: 'CLICK',
      campaignId: selected.campaignId,
      placementId: selected.placementId,
      destinationUrl: selected.destinationUrl,
      sessionContextHash,
      isPreview: false,
      nowMs: params.referenceTimeMs
    });

    const clickTrackingUrl = `/api/corporate-campaigns/tracking/click-redirect?token=${encodeURIComponent(clickToken)}&campaignId=${encodeURIComponent(selected.campaignId)}&placementId=${encodeURIComponent(selected.placementId)}`;

    return {
      hasCampaign: true,
      reasonCode: 'ELIGIBLE',
      reasonSwahili: 'Kampeni imechaguliwa kwa mzunguko wa haki (Fair rotation).',
      publicDeliveryEnabled: this.isPublicDeliveryEnabled(),
      isolatedTestMode: isTestMode,
      campaign: {
        campaignId: selected.campaignId,
        creativeId: `cr_${selected.campaignId}`,
        placementId: selected.placementId,
        imageUrl: selected.imageUrl,
        destinationUrl: selected.destinationUrl,
        clickTrackingUrl,
        impressionToken,
        clickToken,
        disclosureText: 'Tangazo Rasmi'
      }
    };
  }

  /**
   * Issues a cryptographically signed, short-lived tracking token.
   */
  public issueTrackingToken(params: {
    tokenType: 'IMPRESSION' | 'CLICK';
    campaignId: string;
    placementId: PlacementId;
    destinationUrl?: string;
    sessionContextHash: string;
    isPreview?: boolean;
    ttlMs?: number;
    nowMs?: number;
  }): string {
    const tokenId = `trk_${Date.now().toString(36)}_${crypto.randomBytes(6).toString('hex')}`;
    const issuedAt = params.nowMs !== undefined ? params.nowMs : Date.now();
    const ttl = params.ttlMs !== undefined ? params.ttlMs : TRACKING_TOKEN_TTL_MS;
    const expiresAt = issuedAt + ttl;
    const isPreview = Boolean(params.isPreview);

    const canonical = [
      tokenId,
      params.tokenType,
      params.campaignId,
      params.placementId,
      params.destinationUrl || '',
      params.sessionContextHash,
      isPreview ? 'PREVIEW' : 'LIVE',
      String(issuedAt),
      String(expiresAt)
    ].join('|');

    const secret = getPersistentAdminTicketSecret();
    const signature = crypto.createHmac('sha256', secret).update(canonical).digest('hex');

    const payload: GovernedTrackingTokenPayload = {
      tokenId,
      tokenType: params.tokenType,
      campaignId: params.campaignId,
      placementId: params.placementId,
      destinationUrl: params.destinationUrl,
      sessionContextHash: params.sessionContextHash,
      isPreview,
      issuedAt,
      expiresAt,
      signature
    };

    return Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  }

  /**
   * Verifies a signed tracking token against expected parameters.
   */
  public verifyTrackingToken(
    rawToken: string,
    expected: {
      tokenType: 'IMPRESSION' | 'CLICK';
      campaignId: string;
      placementId: PlacementId;
      destinationUrl?: string;
      nowMs?: number;
    }
  ): {
    isValid: boolean;
    payload?: GovernedTrackingTokenPayload;
    code:
      | 'VALID'
      | 'TOKEN_MISSING'
      | 'TOKEN_FORGED_OR_MALFORMED'
      | 'TOKEN_EXPIRED'
      | 'TOKEN_MISMATCH'
      | 'ADMIN_PREVIEW_NOT_COUNTED';
    errorSwahili?: string;
  } {
    if (!rawToken || typeof rawToken !== 'string') {
      return {
        isValid: false,
        code: 'TOKEN_MISSING',
        errorSwahili: 'Tokeni ya ufuatiliaji inahitajika (Tracking token required).'
      };
    }

    let decoded: GovernedTrackingTokenPayload;
    try {
      const jsonStr = Buffer.from(rawToken, 'base64url').toString('utf8');
      decoded = JSON.parse(jsonStr);
    } catch {
      return {
        isValid: false,
        code: 'TOKEN_FORGED_OR_MALFORMED',
        errorSwahili: 'Muundo wa tokeni ya ufuatiliaji si sahihi.'
      };
    }

    if (
      !decoded ||
      typeof decoded.tokenId !== 'string' ||
      typeof decoded.signature !== 'string' ||
      typeof decoded.campaignId !== 'string' ||
      typeof decoded.placementId !== 'string' ||
      typeof decoded.expiresAt !== 'number'
    ) {
      return {
        isValid: false,
        code: 'TOKEN_FORGED_OR_MALFORMED',
        errorSwahili: 'Tokeni ya ufuatiliaji imekosa taarifa za msingi.'
      };
    }

    // Recompute HMAC signature
    const canonical = [
      decoded.tokenId,
      decoded.tokenType,
      decoded.campaignId,
      decoded.placementId,
      decoded.destinationUrl || '',
      decoded.sessionContextHash,
      decoded.isPreview ? 'PREVIEW' : 'LIVE',
      String(decoded.issuedAt),
      String(decoded.expiresAt)
    ].join('|');

    const secret = getPersistentAdminTicketSecret();
    const expectedSignature = crypto.createHmac('sha256', secret).update(canonical).digest('hex');

    try {
      const sigBuf = Buffer.from(decoded.signature, 'hex');
      const expBuf = Buffer.from(expectedSignature, 'hex');
      if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
        return {
          isValid: false,
          code: 'TOKEN_FORGED_OR_MALFORMED',
          errorSwahili: 'Sahihi ya kidijitali ya tokeni imegushiwa au si sahihi (Forged token rejected).'
        };
      }
    } catch {
      return {
        isValid: false,
        code: 'TOKEN_FORGED_OR_MALFORMED',
        errorSwahili: 'Sahihi ya kidijitali ya tokeni si sahihi.'
      };
    }

    // Reject admin preview tokens before counting
    if (decoded.isPreview) {
      return {
        isValid: false,
        code: 'ADMIN_PREVIEW_NOT_COUNTED',
        errorSwahili: 'Hakikisho la msimamizi halihesabiwi kama tangazo la umma (Admin preview excluded).'
      };
    }

    // Check token type, campaign, placement, and destination match
    if (
      decoded.tokenType !== expected.tokenType ||
      decoded.campaignId !== expected.campaignId ||
      decoded.placementId !== expected.placementId
    ) {
      return {
        isValid: false,
        code: 'TOKEN_MISMATCH',
        errorSwahili: 'Tokeni haiendani na kampeni au nafasi ya tangazo iliyotajwa (Parameter mismatch).'
      };
    }

    if (
      expected.tokenType === 'CLICK' &&
      expected.destinationUrl !== undefined &&
      decoded.destinationUrl !== expected.destinationUrl
    ) {
      return {
        isValid: false,
        code: 'TOKEN_MISMATCH',
        errorSwahili: 'URL ya marudio haiendani na ile iliyoidhinishwa kwenye tokeni.'
      };
    }

    // Check expiration
    const nowMs = expected.nowMs !== undefined ? expected.nowMs : Date.now();
    if (nowMs > decoded.expiresAt) {
      return {
        isValid: false,
        code: 'TOKEN_EXPIRED',
        errorSwahili: 'Tokeni ya ufuatiliaji imekwisha muda wake (Expired tracking token).'
      };
    }

    return {
      isValid: true,
      payload: decoded,
      code: 'VALID'
    };
  }

  /**
   * Records a verified campaign impression idempotently.
   *
   * Rules:
   * - Rejects admin previews (`isAdminPreview: true`) immediately.
   * - Requires a valid, non-expired `impressionToken` matching `campaignId` and `placementId`.
   * - If the exact same `(tokenId, eventId)` is submitted again (client retry), returns
   *   `{ recorded: true, idempotentDuplicate: true }` WITHOUT incrementing the counter again.
   * - If a consumed `impressionToken` is replayed with a new `eventId`, rejects with `TOKEN_REPLAYED`.
   */
  public recordGovernedImpression(params: {
    impressionToken: string;
    campaignId: string;
    placementId: PlacementId;
    eventId?: string;
    viewport?: 'mobile' | 'desktop';
    isAdminPreview?: boolean;
    isolatedTestMode?: boolean;
    nowMs?: number;
  }): {
    recorded: boolean;
    idempotentDuplicate?: boolean;
    eventId?: string;
    record?: CorporateImpressionRecord;
    code:
      | 'RECORDED'
      | 'IDEMPOTENT_DUPLICATE'
      | 'PUBLIC_DELIVERY_DISABLED'
      | 'ADMIN_PREVIEW_NOT_COUNTED'
      | 'TOKEN_MISSING'
      | 'TOKEN_FORGED_OR_MALFORMED'
      | 'TOKEN_EXPIRED'
      | 'TOKEN_MISMATCH'
      | 'TOKEN_REPLAYED'
      | 'CAMPAIGN_NOT_ELIGIBLE';
    errorSwahili?: string;
  } {
    // 1. Do not count admin previews or internal review screens
    if (params.isAdminPreview) {
      return {
        recorded: false,
        code: 'ADMIN_PREVIEW_NOT_COUNTED',
        errorSwahili: 'Hakikisho la msimamizi au skrini ya ukaguzi haihesabiwi kama impression.'
      };
    }

    // 2. Public delivery gate check
    const isTestMode = Boolean(params.isolatedTestMode);
    if (!isTestMode && !this.isPublicDeliveryEnabled()) {
      return {
        recorded: false,
        code: 'PUBLIC_DELIVERY_DISABLED',
        errorSwahili: 'Usambazaji wa matangazo hadharani umezimwa.'
      };
    }

    // 3. Verify impression token
    const tokenVerification = this.verifyTrackingToken(params.impressionToken, {
      tokenType: 'IMPRESSION',
      campaignId: params.campaignId,
      placementId: params.placementId,
      nowMs: params.nowMs
    });

    if (!tokenVerification.isValid || !tokenVerification.payload) {
      return {
        recorded: false,
        code: tokenVerification.code as any,
        errorSwahili: tokenVerification.errorSwahili
      };
    }

    const tokenPayload = tokenVerification.payload;
    const requestedEventId = (params.eventId || `imp_${tokenPayload.tokenId}`).trim();

    // 4. Atomic Idempotency & Anti-Replay check
    const existingEventIdForToken = this.consumedImpressionTokens.get(tokenPayload.tokenId);
    if (existingEventIdForToken) {
      if (params.eventId && existingEventIdForToken === requestedEventId) {
        const existingRec = this.impressions.get(existingEventIdForToken);
        return {
          recorded: true,
          idempotentDuplicate: true,
          eventId: existingEventIdForToken,
          record: existingRec,
          code: 'IDEMPOTENT_DUPLICATE'
        };
      }
      return {
        recorded: false,
        code: 'TOKEN_REPLAYED',
        errorSwahili: 'Tokeni hii ya impression tayari imetumika (Replay attack blocked).'
      };
    }

    if (this.impressions.has(requestedEventId)) {
      const existingRec = this.impressions.get(requestedEventId)!;
      if (existingRec.campaignId === params.campaignId && existingRec.placementId === params.placementId) {
        return {
          recorded: true,
          idempotentDuplicate: true,
          eventId: requestedEventId,
          record: existingRec,
          code: 'IDEMPOTENT_DUPLICATE'
        };
      }
    }

    // 5. Verify campaign is still eligible and within caps on the server
    const campaign = corporateCampaignService.getCampaignById(params.campaignId);
    if (!campaign) {
      return {
        recorded: false,
        code: 'CAMPAIGN_NOT_ELIGIBLE',
        errorSwahili: 'Kampeni haikupatikana kwenye mfumo.'
      };
    }

    const eligibility = this.evaluateCampaignEligibility(campaign, params.placementId, {
      referenceTimeMs: params.nowMs
    });
    if (!eligibility.isEligible) {
      return {
        recorded: false,
        code: 'CAMPAIGN_NOT_ELIGIBLE',
        errorSwahili: eligibility.reasonSwahili
      };
    }

    // 6. Record authoritative impression event
    const record: CorporateImpressionRecord = {
      eventId: requestedEventId,
      tokenId: tokenPayload.tokenId,
      campaignId: campaign.campaignId,
      placementId: campaign.placementId,
      sessionContextHash: tokenPayload.sessionContextHash,
      viewport: params.viewport === 'desktop' ? 'desktop' : 'mobile',
      recordedAt: new Date(params.nowMs !== undefined ? params.nowMs : Date.now()).toISOString(),
      isTestMode
    };

    this.consumedImpressionTokens.set(tokenPayload.tokenId, requestedEventId);
    this.impressions.set(requestedEventId, record);
    this.saveToDisk();

    return {
      recorded: true,
      idempotentDuplicate: false,
      eventId: requestedEventId,
      record,
      code: 'RECORDED'
    };
  }

  /**
   * Records a verified campaign click idempotently and returns the validated safe destination URL.
   *
   * Rules:
   * - Rejects admin preview clicks (`isAdminPreview: true`) immediately.
   * - Validates campaign, placement, clickToken, and destination URL.
   * - Prevents open redirects: only allows the campaign's previously validated destination URL.
   * - Idempotent on same `(tokenId, eventId)` retry; rejects replay with different `eventId`.
   */
  public recordGovernedClick(params: {
    clickToken: string;
    campaignId: string;
    placementId: PlacementId;
    requestedDestinationUrl?: string;
    eventId?: string;
    isAdminPreview?: boolean;
    isolatedTestMode?: boolean;
    nowMs?: number;
  }): {
    recorded: boolean;
    idempotentDuplicate?: boolean;
    eventId?: string;
    safeDestinationUrl?: string;
    record?: CorporateClickRecord;
    code:
      | 'RECORDED'
      | 'IDEMPOTENT_DUPLICATE'
      | 'PUBLIC_DELIVERY_DISABLED'
      | 'ADMIN_PREVIEW_NOT_COUNTED'
      | 'TOKEN_MISSING'
      | 'TOKEN_FORGED_OR_MALFORMED'
      | 'TOKEN_EXPIRED'
      | 'TOKEN_MISMATCH'
      | 'TOKEN_REPLAYED'
      | 'UNSAFE_OR_MISMATCHED_DESTINATION'
      | 'CAMPAIGN_NOT_ELIGIBLE';
    errorSwahili?: string;
  } {
    // 1. Do not count admin preview clicks as public campaign clicks
    if (params.isAdminPreview) {
      return {
        recorded: false,
        code: 'ADMIN_PREVIEW_NOT_COUNTED',
        errorSwahili: 'Mbofyo kwenye hakikisho la msimamizi hauhesabiwi kama click ya kampeni.'
      };
    }

    // 2. Public delivery gate check
    const isTestMode = Boolean(params.isolatedTestMode);
    if (!isTestMode && !this.isPublicDeliveryEnabled()) {
      return {
        recorded: false,
        code: 'PUBLIC_DELIVERY_DISABLED',
        errorSwahili: 'Usambazaji wa matangazo hadharani umezimwa.'
      };
    }

    // 3. Look up authoritative campaign first to verify its registered destinationUrl
    const campaign = corporateCampaignService.getCampaignById(params.campaignId);
    if (!campaign) {
      return {
        recorded: false,
        code: 'CAMPAIGN_NOT_ELIGIBLE',
        errorSwahili: 'Kampeni haikupatikana kwenye mfumo.'
      };
    }

    // Open-redirect guard: if caller supplied a destinationUrl, it MUST match the campaign's authoritative destinationUrl
    if (
      params.requestedDestinationUrl !== undefined &&
      params.requestedDestinationUrl.trim() !== campaign.destinationUrl.trim()
    ) {
      return {
        recorded: false,
        code: 'UNSAFE_OR_MISMATCHED_DESTINATION',
        errorSwahili:
          'URL ya marudio iliyoombwa haiendani na URL rasmi iliyohifadhiwa kwenye kampeni (Open redirect blocked).'
      };
    }

    const urlValidation = validateSafeCampaignDestinationUrl(campaign.destinationUrl);
    if (!urlValidation.isValid || !urlValidation.sanitizedUrl) {
      return {
        recorded: false,
        code: 'UNSAFE_OR_MISMATCHED_DESTINATION',
        errorSwahili: urlValidation.error || 'URL ya marudio si salama.'
      };
    }

    // 4. Verify signed click token
    const tokenVerification = this.verifyTrackingToken(params.clickToken, {
      tokenType: 'CLICK',
      campaignId: params.campaignId,
      placementId: params.placementId,
      destinationUrl: campaign.destinationUrl,
      nowMs: params.nowMs
    });

    if (!tokenVerification.isValid || !tokenVerification.payload) {
      return {
        recorded: false,
        code: tokenVerification.code as any,
        errorSwahili: tokenVerification.errorSwahili
      };
    }

    const tokenPayload = tokenVerification.payload;
    const requestedEventId = (params.eventId || `clk_${tokenPayload.tokenId}`).trim();

    // 5. Atomic Idempotency & Anti-Replay check
    const existingEventIdForToken = this.consumedClickTokens.get(tokenPayload.tokenId);
    if (existingEventIdForToken) {
      if (params.eventId && existingEventIdForToken === requestedEventId) {
        const existingRec = this.clicks.get(existingEventIdForToken);
        return {
          recorded: true,
          idempotentDuplicate: true,
          eventId: existingEventIdForToken,
          safeDestinationUrl: urlValidation.sanitizedUrl,
          record: existingRec,
          code: 'IDEMPOTENT_DUPLICATE'
        };
      }
      return {
        recorded: false,
        code: 'TOKEN_REPLAYED',
        errorSwahili: 'Tokeni hii ya click tayari imetumika (Replay attack blocked).'
      };
    }

    // 6. Verify campaign eligibility (status, schedule, click cap)
    const eligibility = this.evaluateCampaignEligibility(campaign, params.placementId, {
      referenceTimeMs: params.nowMs
    });
    if (!eligibility.isEligible) {
      return {
        recorded: false,
        code: 'CAMPAIGN_NOT_ELIGIBLE',
        errorSwahili: eligibility.reasonSwahili
      };
    }

    // 7. Record authoritative click event
    const record: CorporateClickRecord = {
      eventId: requestedEventId,
      tokenId: tokenPayload.tokenId,
      campaignId: campaign.campaignId,
      placementId: campaign.placementId,
      destinationUrl: urlValidation.sanitizedUrl,
      sessionContextHash: tokenPayload.sessionContextHash,
      recordedAt: new Date(params.nowMs !== undefined ? params.nowMs : Date.now()).toISOString(),
      isTestMode,
      isSaleOrLeadProof: false
    };

    this.consumedClickTokens.set(tokenPayload.tokenId, requestedEventId);
    this.clicks.set(requestedEventId, record);
    this.saveToDisk();

    return {
      recorded: true,
      idempotentDuplicate: false,
      eventId: requestedEventId,
      safeDestinationUrl: urlValidation.sanitizedUrl,
      record,
      code: 'RECORDED'
    };
  }

  /**
   * Generates an admin-only summary of campaign limits, eligibility status, and test tracking metrics.
   */
  public getAdminTrackingAndLimitsSummary(referenceTimeMs?: number): {
    publicDeliveryEnabled: boolean;
    limitsConfig: CampaignLimitsConfig | null;
    limitsValid: boolean;
    limitsValidationError?: string;
    retentionPolicy: typeof CAMPAIGN_TRACKING_RETENTION_POLICY;
    placementUsage: Record<
      string,
      { activeApprovedCount: number; maxAllowed: number; isPlacementEnabled: boolean }
    >;
    campaignsSummary: AdminCampaignTrackingSummaryItem[];
    campaigns: AdminCampaignTrackingSummaryItem[];
    totalTestImpressions: number;
    totalTestClicks: number;
  } {
    const configCheck = validateCampaignLimitsConfig(this.limitsConfig);
    const allCampaigns = corporateCampaignService.getAllCampaigns();

    const placementUsage: Record<
      string,
      { activeApprovedCount: number; maxAllowed: number; isPlacementEnabled: boolean }
    > = {
      GULIO_TOP_BANNER: {
        activeApprovedCount: allCampaigns.filter(
          (c) => c.placementId === 'GULIO_TOP_BANNER' && c.status === 'APPROVED'
        ).length,
        maxAllowed: this.limitsConfig?.maxCampaignsPerPlacement || 0,
        isPlacementEnabled: adPlacementRegistry.isPlacementEnabled('GULIO_TOP_BANNER')
      },
      MARKETPLACE_TOP_BANNER: {
        activeApprovedCount: allCampaigns.filter(
          (c) => c.placementId === 'MARKETPLACE_TOP_BANNER' && c.status === 'APPROVED'
        ).length,
        maxAllowed: this.limitsConfig?.maxCampaignsPerPlacement || 0,
        isPlacementEnabled: adPlacementRegistry.isPlacementEnabled('MARKETPLACE_TOP_BANNER')
      }
    };

    const campaignsSummary: AdminCampaignTrackingSummaryItem[] = allCampaigns.map((camp) => {
      const evalResult = this.evaluateCampaignEligibility(camp, camp.placementId, {
        referenceTimeMs
      });
      return {
        campaignId: camp.campaignId,
        campaignName: camp.campaignName,
        advertiserName: camp.advertiserName,
        placementId: camp.placementId,
        status: camp.status,
        isEligibleInTestResolver: evalResult.isEligible,
        eligibilityReasonCode: evalResult.reasonCode,
        eligibilityReasonSwahili: evalResult.reasonSwahili,
        impressions: evalResult.impressionsCount,
        impressionCap: evalResult.impressionCap,
        clicks: evalResult.clicksCount,
        clickCap: evalResult.clickCap,
        startDate: camp.startDate || null,
        endDate: camp.endDate || null
      };
    });

    return {
      publicDeliveryEnabled: this.isPublicDeliveryEnabled(),
      limitsConfig: this.getLimitsConfig(),
      limitsValid: configCheck.isValid,
      limitsValidationError: configCheck.errorSwahili,
      retentionPolicy: CAMPAIGN_TRACKING_RETENTION_POLICY,
      placementUsage,
      campaignsSummary,
      campaigns: campaignsSummary,
      totalTestImpressions: this.impressions.size,
      totalTestClicks: this.clicks.size
    };
  }

  public cacheImpressionRecord(rec: CorporateImpressionRecord): void {
    if (rec && rec.eventId && rec.tokenId) {
      this.impressions.set(rec.eventId, rec);
      this.consumedImpressionTokens.set(rec.tokenId, rec.eventId);
    }
  }

  public cacheClickRecord(rec: CorporateClickRecord): void {
    if (rec && rec.eventId && rec.tokenId) {
      this.clicks.set(rec.eventId, rec);
      this.consumedClickTokens.set(rec.tokenId, rec.eventId);
    }
  }

  public cacheLimitsConfig(cfg: CampaignLimitsConfig): void {
    if (validateCampaignLimitsConfig(cfg).isValid) {
      this.limitsConfig = { ...cfg };
    }
  }

  /**
   * Resets tracking and rotation state for isolated automated tests.
   * NEVER touches governance audit records in CorporateCampaignService.
   */
  public resetForTesting(): void {
    this.limitsConfig = { ...DEFAULT_CAMPAIGN_LIMITS_CONFIG };
    this.impressions.clear();
    this.clicks.clear();
    this.consumedImpressionTokens.clear();
    this.consumedClickTokens.clear();
    this.rotationState.clear();
    this.rotationSequenceCounter = 0;

    if (isNodeEnv || (fsModule && pathModule)) {
      try {
        const trackingPath = pathModule.resolve(process.cwd(), CORPORATE_CAMPAIGN_TRACKING_STORAGE_FILE);
        if (fsModule.existsSync(trackingPath)) {
          fsModule.unlinkSync(trackingPath);
        }
        const limitsPath = pathModule.resolve(process.cwd(), CORPORATE_CAMPAIGN_LIMITS_STORAGE_FILE);
        if (fsModule.existsSync(limitsPath)) {
          fsModule.unlinkSync(limitsPath);
        }
      } catch {}
    }
  }
}

export const campaignRotationAndTrackingService = new CampaignRotationAndTrackingService();

// Register server-side capacity limits validator into CorporateCampaignService
corporateCampaignService.registerCapacityLimitsValidator((campaign, stage) =>
  campaignRotationAndTrackingService.validateGovernanceCapacityLimits(campaign, stage)
);

