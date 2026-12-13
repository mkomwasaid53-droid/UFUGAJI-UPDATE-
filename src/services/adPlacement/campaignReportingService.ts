/**
 * ============================================================================
 * UFUGAJI UPDATE — CORPORATE CAMPAIGN MANAGEMENT V1.0
 * PHASE 4: CORPORATE CAMPAIGN REPORTING SERVICE (COMPANY & ADMIN)
 * ============================================================================
 *
 * Security, Data Integrity & Privacy Guarantees:
 * 1. Server-Authoritative Ownership (Anti-IDOR):
 *    - Company reports are strictly scoped to campaigns owned by the authenticated
 *      user's verified server identity (`uid` / verified `email`).
 *    - Client-supplied `companyId`, `advertiserId`, or spoofed headers are never
 *      trusted to expand access. Unauthorized campaign or advertiser access
 *      requests are rejected with HTTP 403 (`COMPANY_OWNERSHIP_DENIED`).
 * 2. Admin-Only Global Reporting:
 *    - Global cross-company reporting and sensitive advertiser metadata
 *      (`internalNotes`, `advertiserOwnerUid`, `advertiserEmail`, `createdBy`,
 *      `reviewedBy`) are restricted strictly to verified administrators.
 * 3. Strict Separation of Test/Sandbox vs. Public Production Events:
 *    - Tracking events are filtered strictly by `environmentMode`
 *      (`TEST_SANDBOX` vs `PRODUCTION_PUBLIC`). They are NEVER mixed silently.
 *    - While `GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED === false`, responses
 *      prominently label metrics as `TEST_SANDBOX_DATA_ONLY`.
 * 4. Deduplication & Exclusion of Previews/Invalid Events:
 *    - Aggregates only verified tracking records, deduplicated by both `eventId`
 *      and `tokenId`.
 *    - Excludes any admin preview (`isPreview` / `isAdminPreview`) or malformed
 *      records. Never fabricates or infers missing metrics.
 * 5. Server-Side UTC Date Boundaries & Bounded Windows:
 *    - All daily trends and date filters use ISO-8601 UTC day boundaries
 *      (`00:00:00.000Z` to `23:59:59.999Z`, `YYYY-MM-DD`).
 *    - Enforces `MAX_REPORTING_WINDOW_DAYS = 90` and bounded pagination
 *      (`MAX_REPORTING_PAGE_SIZE = 100`).
 * 6. Privacy & Audit Separation:
 *    - Never exposes `sessionContextHash`, raw session IDs, `tokenId`, signed
 *      token payloads, or personal user data.
 *    - Read-only analytics: never modifies campaign governance state or audit trail.
 */

import { PlacementId } from '../../types/adPlacementTypes';
import {
  CorporateCampaign,
  CorporateCampaignStatus,
  CorporateImpressionRecord,
  CorporateClickRecord,
  ReportingEnvironmentMode,
  DailyPerformanceTrendPoint,
  PlacementPerformanceSummary,
  CompanyCampaignReportItem,
  AdminCampaignReportItem,
  ReportingDeliveryMetadata,
  CompanyCampaignReportResponse,
  AdminCampaignReportResponse
} from '../../types/corporateCampaign';
import { INITIAL_AD_PLACEMENTS, VALID_PLACEMENT_IDS, isValidPlacementId } from './adPlacementRegistry';
import { corporateCampaignService } from './corporateCampaignService';
import {
  campaignRotationAndTrackingService,
  GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED
} from './campaignRotationAndTrackingService';

export const REPORTING_TIMEZONE_CONVENTION = 'UTC' as const;
export const MAX_REPORTING_WINDOW_DAYS = 90;
export const DEFAULT_REPORTING_WINDOW_DAYS = 30;
export const DEFAULT_REPORTING_PAGE_SIZE = 20;
export const MAX_REPORTING_PAGE_SIZE = 100;

const VALID_CAMPAIGN_STATUSES: readonly CorporateCampaignStatus[] = [
  'DRAFT',
  'PENDING_APPROVAL',
  'APPROVED',
  'REJECTED',
  'PAUSED',
  'ARCHIVED',
  'COMPLETED'
] as const;

export type ReportingErrorCode =
  | 'AUTH_REQUIRED'
  | 'ADMIN_REQUIRED'
  | 'COMPANY_OWNERSHIP_DENIED'
  | 'INVALID_DATE_FORMAT'
  | 'INVALID_DATE_RANGE'
  | 'MAX_DATE_WINDOW_EXCEEDED'
  | 'INVALID_PAGINATION'
  | 'INVALID_FILTER_PARAMETER'
  | 'INVALID_ENVIRONMENT_MODE'
  | 'FIRESTORE_AUTHORITATIVE_REQUIRED';

export class CampaignReportingError extends Error {
  public readonly code: ReportingErrorCode;
  public readonly statusCode: number;

  constructor(code: ReportingErrorCode, statusCode: number, messageSwahili: string) {
    super(messageSwahili);
    this.name = 'CampaignReportingError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

export interface VerifiedReportingActor {
  uid: string;
  email?: string | null;
  isAdmin: boolean;
}

export interface AuthoritativeReportingDataSnapshot {
  campaigns: CorporateCampaign[];
  impressions: CorporateImpressionRecord[];
  clicks: CorporateClickRecord[];
  authoritativeStore: 'DURABLE_FIRESTORE' | 'ISOLATED_TEST_MEMORY';
}

/**
 * Calculates Click-Through Rate (CTR = clicks / impressions * 100) rounded to 2 decimal places.
 * Safely returns 0 when impressions === 0 (never NaN or Infinity).
 */
export function calculateCtrPercentage(clicks: number, impressions: number): number {
  if (
    typeof impressions !== 'number' ||
    typeof clicks !== 'number' ||
    !Number.isFinite(impressions) ||
    !Number.isFinite(clicks) ||
    impressions <= 0 ||
    clicks <= 0
  ) {
    return 0;
  }
  return Number(((clicks / impressions) * 100).toFixed(2));
}

/**
 * Derives a deterministic advertiser identifier for a campaign when not explicitly set.
 */
export function resolveCampaignAdvertiserId(campaign: CorporateCampaign): string {
  if (campaign.advertiserId && typeof campaign.advertiserId === 'string' && campaign.advertiserId.trim()) {
    return campaign.advertiserId.trim();
  }
  const slug = (campaign.advertiserName || 'unknown')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return `adv_${slug || 'unknown'}`;
}

/**
 * Converts a date input (YYYY-MM-DD or ISO-8601 string) to a strict UTC `YYYY-MM-DD` key.
 */
export function parseToUtcDateKey(rawInput: string): string {
  if (!rawInput || typeof rawInput !== 'string') {
    throw new CampaignReportingError(
      'INVALID_DATE_FORMAT',
      400,
      'Muundo wa tarehe si sahihi. Tumia YYYY-MM-DD.'
    );
  }
  const trimmed = rawInput.trim();
  const isoDateMatch = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})(?:$|T)/);
  if (!isoDateMatch) {
    throw new CampaignReportingError(
      'INVALID_DATE_FORMAT',
      400,
      `Tarehe "${trimmed}" haitambuliki. Tumia muundo wa YYYY-MM-DD.`
    );
  }

  const y = Number(isoDateMatch[1]);
  const m = Number(isoDateMatch[2]);
  const d = Number(isoDateMatch[3]);
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (
    isNaN(dt.getTime()) ||
    dt.getUTCFullYear() !== y ||
    dt.getUTCMonth() + 1 !== m ||
    dt.getUTCDate() !== d
  ) {
    throw new CampaignReportingError(
      'INVALID_DATE_FORMAT',
      400,
      `Tarehe "${trimmed}" si halali kwenye kalenda.`
    );
  }

  if (trimmed.length === 10) {
    return trimmed;
  }

  const parsedMs = Date.parse(trimmed);
  if (isNaN(parsedMs)) {
    throw new CampaignReportingError(
      'INVALID_DATE_FORMAT',
      400,
      `Tarehe "${trimmed}" haitambuliki. Tumia muundo wa YYYY-MM-DD.`
    );
  }
  return new Date(parsedMs).toISOString().slice(0, 10);
}

/**
 * Validates and resolves the UTC date window (`startDateKey` .. `endDateKey`),
 * enforcing `startDate <= endDate` and `windowDays <= MAX_REPORTING_WINDOW_DAYS`.
 */
export function resolveAndValidateUtcDateWindow(
  startDateInput?: string | null,
  endDateInput?: string | null,
  referenceNowMs: number = Date.now()
): {
  startDateKey: string;
  endDateKey: string;
  startUtcMs: number;
  endUtcMs: number;
  windowDays: number;
  allDateKeys: string[];
} {
  let endDateKey: string;
  let startDateKey: string;

  if (endDateInput && String(endDateInput).trim().length > 0) {
    endDateKey = parseToUtcDateKey(String(endDateInput));
  } else {
    endDateKey = new Date(referenceNowMs).toISOString().slice(0, 10);
  }

  if (startDateInput && String(startDateInput).trim().length > 0) {
    startDateKey = parseToUtcDateKey(String(startDateInput));
  } else {
    const endMidnightMs = Date.parse(`${endDateKey}T00:00:00.000Z`);
    const defaultStartMs = endMidnightMs - (DEFAULT_REPORTING_WINDOW_DAYS - 1) * 24 * 60 * 60 * 1000;
    startDateKey = new Date(defaultStartMs).toISOString().slice(0, 10);
  }

  const startUtcMs = Date.parse(`${startDateKey}T00:00:00.000Z`);
  const endUtcMs = Date.parse(`${endDateKey}T23:59:59.999Z`);

  if (startUtcMs > endUtcMs) {
    throw new CampaignReportingError(
      'INVALID_DATE_RANGE',
      400,
      'Tarehe ya kuanza (startDate) haiwezi kuwa baada ya tarehe ya mwisho (endDate).'
    );
  }

  const startMidnightMs = Date.parse(`${startDateKey}T00:00:00.000Z`);
  const endMidnightMs = Date.parse(`${endDateKey}T00:00:00.000Z`);
  const windowDays = Math.round((endMidnightMs - startMidnightMs) / (24 * 60 * 60 * 1000)) + 1;

  if (windowDays > MAX_REPORTING_WINDOW_DAYS) {
    throw new CampaignReportingError(
      'MAX_DATE_WINDOW_EXCEEDED',
      400,
      `Dirisha la tarehe za ripoti (${windowDays} siku) limezidi kiwango cha juu kinachoruhusiwa cha siku ${MAX_REPORTING_WINDOW_DAYS}.`
    );
  }

  const allDateKeys: string[] = [];
  for (let i = 0; i < windowDays; i++) {
    const dayMs = startMidnightMs + i * 24 * 60 * 60 * 1000;
    allDateKeys.push(new Date(dayMs).toISOString().slice(0, 10));
  }

  return {
    startDateKey,
    endDateKey,
    startUtcMs,
    endUtcMs,
    windowDays,
    allDateKeys
  };
}

/**
 * Validates pagination parameters (`page >= 1`, `1 <= pageSize <= MAX_REPORTING_PAGE_SIZE`).
 */
export function resolveAndValidatePagination(
  rawPage?: number | string | null,
  rawPageSize?: number | string | null
): { page: number; pageSize: number } {
  const page =
    rawPage !== undefined && rawPage !== null && String(rawPage).trim() !== ''
      ? Number(rawPage)
      : 1;
  const pageSize =
    rawPageSize !== undefined && rawPageSize !== null && String(rawPageSize).trim() !== ''
      ? Number(rawPageSize)
      : DEFAULT_REPORTING_PAGE_SIZE;

  if (!Number.isFinite(page) || !Number.isInteger(page) || page < 1) {
    throw new CampaignReportingError(
      'INVALID_PAGINATION',
      400,
      'Namba ya ukurasa (page) lazima iwe namba kamili kuanzia 1.'
    );
  }

  if (
    !Number.isFinite(pageSize) ||
    !Number.isInteger(pageSize) ||
    pageSize < 1 ||
    pageSize > MAX_REPORTING_PAGE_SIZE
  ) {
    throw new CampaignReportingError(
      'INVALID_PAGINATION',
      400,
      `Ukubwa wa ukurasa (pageSize) lazima uwe kati ya 1 na ${MAX_REPORTING_PAGE_SIZE}.`
    );
  }

  return { page, pageSize };
}

/**
 * Validates `environmentMode` ('TEST_SANDBOX' | 'PRODUCTION_PUBLIC').
 */
export function resolveAndValidateEnvironmentMode(
  rawMode?: string | null
): ReportingEnvironmentMode {
  if (!rawMode || String(rawMode).trim() === '') {
    return GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED ? 'PRODUCTION_PUBLIC' : 'TEST_SANDBOX';
  }
  const normalized = String(rawMode).trim().toUpperCase();
  if (normalized === 'TEST_SANDBOX' || normalized === 'PRODUCTION_PUBLIC') {
    return normalized;
  }
  throw new CampaignReportingError(
    'INVALID_ENVIRONMENT_MODE',
    400,
    'Aina ya mazingira ya ripoti (environmentMode) lazima iwe TEST_SANDBOX au PRODUCTION_PUBLIC.'
  );
}

/**
 * Authoritatively checks whether an authenticated company user owns a campaign.
 * Never trusts client-supplied company/advertiser IDs.
 */
export function isCampaignOwnedByCompanyActor(
  campaign: CorporateCampaign,
  actor: VerifiedReportingActor
): boolean {
  if (!actor || !actor.uid) return false;

  const actorUid = actor.uid.trim();
  const actorEmail = actor.email ? actor.email.trim().toLowerCase() : null;

  // 1. Explicit advertiserOwnerUid match
  if (campaign.advertiserOwnerUid && campaign.advertiserOwnerUid.trim() === actorUid) {
    return true;
  }

  // 2. Explicit advertiserEmail match
  if (
    actorEmail &&
    campaign.advertiserEmail &&
    campaign.advertiserEmail.trim().toLowerCase() === actorEmail
  ) {
    return true;
  }

  // 3. Creator UID match when created by a non-admin company account
  if (campaign.createdBy && campaign.createdBy.trim() === actorUid && !actor.isAdmin) {
    return true;
  }

  return false;
}

/**
 * Deduplicates and filters impression records strictly by:
 * - Valid structure & timestamp
 * - Exclusion of any preview flag (`isPreview` / `isAdminPreview`)
 * - Exact match on `environmentMode` (`isTestMode === true` for `TEST_SANDBOX`, `false` for `PRODUCTION_PUBLIC`)
 * - UTC date window (`startUtcMs <= recordedMs <= endUtcMs`)
 * - Unique `eventId` AND unique `tokenId`
 */
export function filterAndDeduplicateImpressions(
  records: CorporateImpressionRecord[],
  allowedCampaignIds: Set<string>,
  environmentMode: ReportingEnvironmentMode,
  startUtcMs: number,
  endUtcMs: number
): CorporateImpressionRecord[] {
  const seenEventIds = new Set<string>();
  const seenTokenIds = new Set<string>();
  const expectedTestMode = environmentMode === 'TEST_SANDBOX';
  const result: CorporateImpressionRecord[] = [];

  for (const rec of records) {
    if (!rec || typeof rec !== 'object') continue;
    if (!rec.eventId || !rec.tokenId || !rec.campaignId || !rec.placementId || !rec.recordedAt) {
      continue;
    }
    // Exclude any admin preview record
    if ((rec as any).isPreview === true || (rec as any).isAdminPreview === true) {
      continue;
    }
    // Strict separation of test-mode and public production events
    if (Boolean(rec.isTestMode) !== expectedTestMode) {
      continue;
    }
    if (!allowedCampaignIds.has(rec.campaignId)) {
      continue;
    }
    const recordedMs = Date.parse(rec.recordedAt);
    if (isNaN(recordedMs) || recordedMs < startUtcMs || recordedMs > endUtcMs) {
      continue;
    }
    // Deduplicate by both eventId and tokenId
    if (seenEventIds.has(rec.eventId) || seenTokenIds.has(rec.tokenId)) {
      continue;
    }
    seenEventIds.add(rec.eventId);
    seenTokenIds.add(rec.tokenId);
    result.push(rec);
  }

  return result;
}

/**
 * Deduplicates and filters click records strictly by:
 * - Valid structure & timestamp
 * - Exclusion of any preview flag (`isPreview` / `isAdminPreview`)
 * - Exact match on `environmentMode` (`isTestMode === true` for `TEST_SANDBOX`, `false` for `PRODUCTION_PUBLIC`)
 * - UTC date window (`startUtcMs <= recordedMs <= endUtcMs`)
 * - Unique `eventId` AND unique `tokenId`
 */
export function filterAndDeduplicateClicks(
  records: CorporateClickRecord[],
  allowedCampaignIds: Set<string>,
  environmentMode: ReportingEnvironmentMode,
  startUtcMs: number,
  endUtcMs: number
): CorporateClickRecord[] {
  const seenEventIds = new Set<string>();
  const seenTokenIds = new Set<string>();
  const expectedTestMode = environmentMode === 'TEST_SANDBOX';
  const result: CorporateClickRecord[] = [];

  for (const rec of records) {
    if (!rec || typeof rec !== 'object') continue;
    if (!rec.eventId || !rec.tokenId || !rec.campaignId || !rec.placementId || !rec.recordedAt) {
      continue;
    }
    // Exclude any admin preview record
    if ((rec as any).isPreview === true || (rec as any).isAdminPreview === true) {
      continue;
    }
    // Strict separation of test-mode and public production events
    if (Boolean(rec.isTestMode) !== expectedTestMode) {
      continue;
    }
    if (!allowedCampaignIds.has(rec.campaignId)) {
      continue;
    }
    const recordedMs = Date.parse(rec.recordedAt);
    if (isNaN(recordedMs) || recordedMs < startUtcMs || recordedMs > endUtcMs) {
      continue;
    }
    // Deduplicate by both eventId and tokenId
    if (seenEventIds.has(rec.eventId) || seenTokenIds.has(rec.tokenId)) {
      continue;
    }
    seenEventIds.add(rec.eventId);
    seenTokenIds.add(rec.tokenId);
    result.push(rec);
  }

  return result;
}

/**
 * Builds a daily performance trend array across all UTC dates in `allDateKeys` (or non-empty dates if `compact` is used).
 * We include every day in the requested date window (or compact per-campaign trend) with accurate CTR.
 */
function buildDailyTrendSeries(
  dateKeys: string[],
  impressions: CorporateImpressionRecord[],
  clicks: CorporateClickRecord[]
): DailyPerformanceTrendPoint[] {
  const impByDay = new Map<string, number>();
  const clkByDay = new Map<string, number>();

  for (const imp of impressions) {
    const dayKey = new Date(Date.parse(imp.recordedAt)).toISOString().slice(0, 10);
    impByDay.set(dayKey, (impByDay.get(dayKey) || 0) + 1);
  }

  for (const clk of clicks) {
    const dayKey = new Date(Date.parse(clk.recordedAt)).toISOString().slice(0, 10);
    clkByDay.set(dayKey, (clkByDay.get(dayKey) || 0) + 1);
  }

  return dateKeys.map((dateKey) => {
    const dayImpressions = impByDay.get(dateKey) || 0;
    const dayClicks = clkByDay.get(dateKey) || 0;
    return {
      dateKey,
      impressions: dayImpressions,
      clicks: dayClicks,
      ctr: calculateCtrPercentage(dayClicks, dayImpressions)
    };
  });
}

function buildPlacementBreakdown(
  campaigns: CorporateCampaign[],
  impressions: CorporateImpressionRecord[],
  clicks: CorporateClickRecord[]
): PlacementPerformanceSummary[] {
  return VALID_PLACEMENT_IDS.map((placementId) => {
    const placementCampaigns = campaigns.filter((c) => c.placementId === placementId);
    const activeApprovedCampaignCount = placementCampaigns.filter(
      (c) => c.status === 'APPROVED'
    ).length;
    const placementImpressions = impressions.filter((i) => i.placementId === placementId).length;
    const placementClicks = clicks.filter((c) => c.placementId === placementId).length;

    return {
      placementId,
      displayName: INITIAL_AD_PLACEMENTS[placementId]?.displayName || placementId,
      campaignCount: placementCampaigns.length,
      activeApprovedCampaignCount,
      impressions: placementImpressions,
      clicks: placementClicks,
      ctr: calculateCtrPercentage(placementClicks, placementImpressions)
    };
  });
}

function buildDeliveryMetadata(
  environmentMode: ReportingEnvironmentMode,
  dateWindow: { startDateKey: string; endDateKey: string; windowDays: number },
  authoritativeStore: 'DURABLE_FIRESTORE' | 'ISOLATED_TEST_MEMORY'
): ReportingDeliveryMetadata {
  const publicDeliveryEnabled = campaignRotationAndTrackingService.isPublicDeliveryEnabled();
  const isSandboxTestDataOnly = !publicDeliveryEnabled || environmentMode === 'TEST_SANDBOX';

  return {
    publicDeliveryEnabled,
    environmentMode,
    isSandboxTestDataOnly,
    dataClassificationLabel: isSandboxTestDataOnly
      ? 'TEST_SANDBOX_DATA_ONLY'
      : 'PUBLIC_PRODUCTION_DATA',
    bannerNoticeSwahili: !publicDeliveryEnabled
      ? 'Usambazaji wa matangazo hadharani umezimwa (Public delivery is globally disabled). Takwimu hizi ni za majaribio pekee (Test/Sandbox Data Only) na hazionyeshi utendaji halisi wa matangazo kwa umma.'
      : environmentMode === 'TEST_SANDBOX'
        ? 'Unaangalia takwimu za mazingira ya majaribio (Test/Sandbox Mode Only).'
        : 'Takwimu rasmi za uzalishaji kwa umma (Public Production Data).',
    timezoneConvention: REPORTING_TIMEZONE_CONVENTION,
    dateWindow: {
      startDateKey: dateWindow.startDateKey,
      endDateKey: dateWindow.endDateKey,
      windowDays: dateWindow.windowDays,
      maxAllowedWindowDays: MAX_REPORTING_WINDOW_DAYS
    },
    authoritativeStore
  };
}

export class CampaignReportingService {
  /**
   * Resolves the authoritative dataset to aggregate from.
   * - In production (`NODE_ENV === 'production'`), requires an explicit Firestore snapshot
   *   so local JSON files are never treated as authoritative in production.
   * - In isolated automated tests or local dev fallback, uses the in-memory service state.
   */
  private resolveSnapshot(
    providedSnapshot?: AuthoritativeReportingDataSnapshot,
    nodeEnv: string = (typeof process !== 'undefined' && process.env?.NODE_ENV) || 'development'
  ): AuthoritativeReportingDataSnapshot {
    if (providedSnapshot) {
      return providedSnapshot;
    }

    if (nodeEnv === 'production') {
      throw new CampaignReportingError(
        'FIRESTORE_AUTHORITATIVE_REQUIRED',
        503,
        'Katika mazingira ya uzalishaji (production), ripoti za kampeni lazima zitokane na hifadhi rasmi ya Firestore pekee.'
      );
    }

    return {
      campaigns: corporateCampaignService.getAllCampaigns(),
      impressions: campaignRotationAndTrackingService.getAllImpressions(),
      clicks: campaignRotationAndTrackingService.getAllClicks(),
      authoritativeStore: 'ISOLATED_TEST_MEMORY'
    };
  }

  /**
   * Generates a Company-Scoped Campaign Performance Report.
   *
   * Security & Anti-IDOR checks:
   * - Requires an authenticated `actor` (`uid`).
   * - Filters campaigns strictly to those owned by `actor` on the server.
   * - If `requestedCampaignId` or `requestedAdvertiserId` is provided and belongs to another
   *   company, immediately throws HTTP 403 (`COMPANY_OWNERSHIP_DENIED`).
   * - Strips all admin-internal fields (`internalNotes`, `reviewedBy`, `sessionContextHash`, `tokenId`).
   */
  public generateCompanyReport(params: {
    actor: VerifiedReportingActor | null;
    campaignId?: string | null;
    requestedAdvertiserId?: string | null;
    placementId?: string | null;
    status?: string | null;
    startDate?: string | null;
    endDate?: string | null;
    environmentMode?: string | null;
    page?: number | string | null;
    pageSize?: number | string | null;
    referenceNowMs?: number;
    snapshot?: AuthoritativeReportingDataSnapshot;
    nodeEnv?: string;
  }): CompanyCampaignReportResponse {
    if (!params.actor || !params.actor.uid || !params.actor.uid.trim()) {
      throw new CampaignReportingError(
        'AUTH_REQUIRED',
        401,
        'Uthibitishaji wa mtumiaji unahitajika ili kuona ripoti za kampuni (Authentication required).'
      );
    }

    const actor = params.actor;
    const dataSnapshot = this.resolveSnapshot(params.snapshot, params.nodeEnv);
    const dateWindow = resolveAndValidateUtcDateWindow(
      params.startDate,
      params.endDate,
      params.referenceNowMs
    );
    const { page, pageSize } = resolveAndValidatePagination(params.page, params.pageSize);
    const environmentMode = resolveAndValidateEnvironmentMode(params.environmentMode);

    // Validate optional placement filter
    let placementFilter: PlacementId | null = null;
    if (params.placementId && String(params.placementId).trim() !== '') {
      const pId = String(params.placementId).trim();
      if (!isValidPlacementId(pId)) {
        throw new CampaignReportingError(
          'INVALID_FILTER_PARAMETER',
          400,
          `Nafasi ya tangazo "${pId}" haitambuliki.`
        );
      }
      placementFilter = pId;
    }

    // Validate optional status filter
    let statusFilter: CorporateCampaignStatus | null = null;
    if (params.status && String(params.status).trim() !== '') {
      const st = String(params.status).trim().toUpperCase() as CorporateCampaignStatus;
      if (!VALID_CAMPAIGN_STATUSES.includes(st)) {
        throw new CampaignReportingError(
          'INVALID_FILTER_PARAMETER',
          400,
          `Hadhi ya kampeni "${st}" haitambuliki.`
        );
      }
      statusFilter = st;
    }

    // Identify all campaigns owned by this authenticated company actor
    const ownedCampaigns = dataSnapshot.campaigns.filter((c) =>
      isCampaignOwnedByCompanyActor(c, actor)
    );

    // Anti-IDOR Check 1: If caller requested a specific campaignId, verify ownership
    if (params.campaignId && String(params.campaignId).trim() !== '') {
      const targetId = String(params.campaignId).trim();
      const targetExistsInAll = dataSnapshot.campaigns.find((c) => c.campaignId === targetId);
      const targetOwned = ownedCampaigns.find((c) => c.campaignId === targetId);

      if (!targetOwned) {
        if (targetExistsInAll) {
          throw new CampaignReportingError(
            'COMPANY_OWNERSHIP_DENIED',
            403,
            'Huna idhini ya kuona ripoti ya kampeni inayomilikiwa na kampuni nyingine (IDOR blocked).'
          );
        }
        throw new CampaignReportingError(
          'COMPANY_OWNERSHIP_DENIED',
          403,
          'Kampeni iliyoombwa haikupatikana kwenye akaunti ya kampuni yako.'
        );
      }
    }

    // Anti-IDOR Check 2: If caller supplied an advertiserId/companyId parameter that does not match their owned campaigns
    if (params.requestedAdvertiserId && String(params.requestedAdvertiserId).trim() !== '') {
      const reqAdvId = String(params.requestedAdvertiserId).trim().toLowerCase();
      const ownedAdvIds = new Set(
        ownedCampaigns.map((c) => resolveCampaignAdvertiserId(c).toLowerCase())
      );
      const ownedAdvNames = new Set(
        ownedCampaigns.map((c) => c.advertiserName.trim().toLowerCase())
      );
      if (!ownedAdvIds.has(reqAdvId) && !ownedAdvNames.has(reqAdvId)) {
        throw new CampaignReportingError(
          'COMPANY_OWNERSHIP_DENIED',
          403,
          'Huruhusiwi kuomba ripoti ya kampuni au mtangazaji mwingine (Company isolation enforced).'
        );
      }
    }

    // Apply filters within owned campaigns
    let filteredCampaigns = [...ownedCampaigns];
    if (params.campaignId && String(params.campaignId).trim() !== '') {
      const targetId = String(params.campaignId).trim();
      filteredCampaigns = filteredCampaigns.filter((c) => c.campaignId === targetId);
    }
    if (placementFilter) {
      filteredCampaigns = filteredCampaigns.filter((c) => c.placementId === placementFilter);
    }
    if (statusFilter) {
      filteredCampaigns = filteredCampaigns.filter((c) => c.status === statusFilter);
    }

    // Sort deterministically by updatedAt DESC, then campaignId ASC
    filteredCampaigns.sort((a, b) => {
      const timeDiff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
      if (timeDiff !== 0) return timeDiff;
      return a.campaignId.localeCompare(b.campaignId);
    });

    const allowedCampaignIds = new Set(filteredCampaigns.map((c) => c.campaignId));
    const dedupImpressions = filterAndDeduplicateImpressions(
      dataSnapshot.impressions,
      allowedCampaignIds,
      environmentMode,
      dateWindow.startUtcMs,
      dateWindow.endUtcMs
    );
    const dedupClicks = filterAndDeduplicateClicks(
      dataSnapshot.clicks,
      allowedCampaignIds,
      environmentMode,
      dateWindow.startUtcMs,
      dateWindow.endUtcMs
    );

    // Build per-campaign report items (strictly sanitized — no internalNotes or admin fields)
    const allReportItems: CompanyCampaignReportItem[] = filteredCampaigns.map((camp) => {
      const campImpressions = dedupImpressions.filter((i) => i.campaignId === camp.campaignId);
      const campClicks = dedupClicks.filter((c) => c.campaignId === camp.campaignId);
      const impCount = campImpressions.length;
      const clkCount = campClicks.length;

      return {
        campaignId: camp.campaignId,
        campaignName: camp.campaignName,
        advertiserName: camp.advertiserName,
        advertiserId: resolveCampaignAdvertiserId(camp),
        placementId: camp.placementId,
        status: camp.status,
        startDate: camp.startDate || null,
        endDate: camp.endDate || null,
        destinationUrl: camp.destinationUrl,
        impressions: impCount,
        clicks: clkCount,
        ctr: calculateCtrPercentage(clkCount, impCount),
        dailyTrend: buildDailyTrendSeries(dateWindow.allDateKeys, campImpressions, campClicks)
      };
    });

    const totalItems = allReportItems.length;
    const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
    const startIdx = (page - 1) * pageSize;
    const pagedCampaigns = allReportItems.slice(startIdx, startIdx + pageSize);

    const totalImpressions = dedupImpressions.length;
    const totalClicks = dedupClicks.length;
    const activeApprovedCampaigns = filteredCampaigns.filter((c) => c.status === 'APPROVED').length;
    const advertiserNames = Array.from(new Set(ownedCampaigns.map((c) => c.advertiserName)));

    return {
      success: true,
      reportScope: 'COMPANY_SCOPED',
      companyIdentity: {
        advertiserOwnerUid: actor.uid,
        advertiserEmail: actor.email ? actor.email.toLowerCase() : null,
        advertiserNames
      },
      deliveryMetadata: buildDeliveryMetadata(
        environmentMode,
        dateWindow,
        dataSnapshot.authoritativeStore
      ),
      summary: {
        totalCampaigns: totalItems,
        activeApprovedCampaigns,
        totalImpressions,
        totalClicks,
        overallCtr: calculateCtrPercentage(totalClicks, totalImpressions)
      },
      placementBreakdown: buildPlacementBreakdown(
        filteredCampaigns,
        dedupImpressions,
        dedupClicks
      ),
      dailyTrend: buildDailyTrendSeries(dateWindow.allDateKeys, dedupImpressions, dedupClicks),
      campaigns: pagedCampaigns,
      pagination: {
        page,
        pageSize,
        totalItems,
        totalPages,
        hasNextPage: page < totalPages,
        hasPreviousPage: page > 1
      }
    };
  }

  /**
   * Generates an Admin-Wide Corporate Campaign Performance Report.
   *
   * Security checks:
   * - Strictly requires `actor.isAdmin === true` (verified server-side).
   * - Supports filtering by `campaignId`, `advertiser` (name or ID), `placementId`,
   *   `status`, `startDate`, `endDate`, and `environmentMode`.
   * - Never exposes raw session IDs, `sessionContextHash`, or `tokenId`.
   */
  public generateAdminReport(params: {
    actor: VerifiedReportingActor | null;
    campaignId?: string | null;
    advertiser?: string | null;
    placementId?: string | null;
    status?: string | null;
    startDate?: string | null;
    endDate?: string | null;
    environmentMode?: string | null;
    page?: number | string | null;
    pageSize?: number | string | null;
    referenceNowMs?: number;
    snapshot?: AuthoritativeReportingDataSnapshot;
    nodeEnv?: string;
  }): AdminCampaignReportResponse {
    if (!params.actor || !params.actor.uid) {
      throw new CampaignReportingError(
        'AUTH_REQUIRED',
        401,
        'Uthibitishaji unahitajika (Authentication required).'
      );
    }

    if (!params.actor.isAdmin) {
      throw new CampaignReportingError(
        'ADMIN_REQUIRED',
        403,
        'Mamlaka ya msimamizi (Admin) inahitajika kuona ripoti kuu ya kampeni zote.'
      );
    }

    const dataSnapshot = this.resolveSnapshot(params.snapshot, params.nodeEnv);
    const dateWindow = resolveAndValidateUtcDateWindow(
      params.startDate,
      params.endDate,
      params.referenceNowMs
    );
    const { page, pageSize } = resolveAndValidatePagination(params.page, params.pageSize);
    const environmentMode = resolveAndValidateEnvironmentMode(params.environmentMode);

    let placementFilter: PlacementId | null = null;
    if (params.placementId && String(params.placementId).trim() !== '') {
      const pId = String(params.placementId).trim();
      if (!isValidPlacementId(pId)) {
        throw new CampaignReportingError(
          'INVALID_FILTER_PARAMETER',
          400,
          `Nafasi ya tangazo "${pId}" haitambuliki.`
        );
      }
      placementFilter = pId;
    }

    let statusFilter: CorporateCampaignStatus | null = null;
    if (params.status && String(params.status).trim() !== '') {
      const st = String(params.status).trim().toUpperCase() as CorporateCampaignStatus;
      if (!VALID_CAMPAIGN_STATUSES.includes(st)) {
        throw new CampaignReportingError(
          'INVALID_FILTER_PARAMETER',
          400,
          `Hadhi ya kampeni "${st}" haitambuliki.`
        );
      }
      statusFilter = st;
    }

    const campaignIdFilter =
      params.campaignId && String(params.campaignId).trim() !== ''
        ? String(params.campaignId).trim()
        : null;
    const advertiserFilter =
      params.advertiser && String(params.advertiser).trim() !== ''
        ? String(params.advertiser).trim()
        : null;

    let filteredCampaigns = [...dataSnapshot.campaigns];

    if (campaignIdFilter) {
      filteredCampaigns = filteredCampaigns.filter((c) => c.campaignId === campaignIdFilter);
    }
    if (advertiserFilter) {
      const advQuery = advertiserFilter.toLowerCase();
      filteredCampaigns = filteredCampaigns.filter(
        (c) =>
          c.advertiserName.toLowerCase().includes(advQuery) ||
          resolveCampaignAdvertiserId(c).toLowerCase() === advQuery ||
          (c.advertiserOwnerUid && c.advertiserOwnerUid.toLowerCase() === advQuery) ||
          (c.advertiserEmail && c.advertiserEmail.toLowerCase() === advQuery)
      );
    }
    if (placementFilter) {
      filteredCampaigns = filteredCampaigns.filter((c) => c.placementId === placementFilter);
    }
    if (statusFilter) {
      filteredCampaigns = filteredCampaigns.filter((c) => c.status === statusFilter);
    }

    filteredCampaigns.sort((a, b) => {
      const timeDiff = Date.parse(b.updatedAt) - Date.parse(a.updatedAt);
      if (timeDiff !== 0) return timeDiff;
      return a.campaignId.localeCompare(b.campaignId);
    });

    const allowedCampaignIds = new Set(filteredCampaigns.map((c) => c.campaignId));
    const dedupImpressions = filterAndDeduplicateImpressions(
      dataSnapshot.impressions,
      allowedCampaignIds,
      environmentMode,
      dateWindow.startUtcMs,
      dateWindow.endUtcMs
    );
    const dedupClicks = filterAndDeduplicateClicks(
      dataSnapshot.clicks,
      allowedCampaignIds,
      environmentMode,
      dateWindow.startUtcMs,
      dateWindow.endUtcMs
    );

    const limitsConfig = campaignRotationAndTrackingService.getLimitsConfig();
    const defaultImpCap = limitsConfig?.defaultImpressionCapPerCampaign || 10000;
    const defaultClkCap = limitsConfig?.defaultClickCapPerCampaign || 1000;

    const allAdminItems: AdminCampaignReportItem[] = filteredCampaigns.map((camp) => {
      const campImpressions = dedupImpressions.filter((i) => i.campaignId === camp.campaignId);
      const campClicks = dedupClicks.filter((c) => c.campaignId === camp.campaignId);
      const impCount = campImpressions.length;
      const clkCount = campClicks.length;

      return {
        campaignId: camp.campaignId,
        campaignName: camp.campaignName,
        advertiserName: camp.advertiserName,
        advertiserId: resolveCampaignAdvertiserId(camp),
        placementId: camp.placementId,
        status: camp.status,
        startDate: camp.startDate || null,
        endDate: camp.endDate || null,
        destinationUrl: camp.destinationUrl,
        impressions: impCount,
        clicks: clkCount,
        ctr: calculateCtrPercentage(clkCount, impCount),
        dailyTrend: buildDailyTrendSeries(dateWindow.allDateKeys, campImpressions, campClicks),
        advertiserOwnerUid: camp.advertiserOwnerUid || null,
        advertiserEmail: camp.advertiserEmail || null,
        internalNotes: camp.internalNotes || null,
        createdBy: camp.createdBy,
        reviewedBy: camp.reviewedBy || null,
        impressionCap:
          typeof camp.impressionCap === 'number' && camp.impressionCap > 0
            ? camp.impressionCap
            : defaultImpCap,
        clickCap:
          typeof camp.clickCap === 'number' && camp.clickCap > 0 ? camp.clickCap : defaultClkCap
      };
    });

    const totalItems = allAdminItems.length;
    const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));
    const startIdx = (page - 1) * pageSize;
    const pagedCampaigns = allAdminItems.slice(startIdx, startIdx + pageSize);

    const totalImpressions = dedupImpressions.length;
    const totalClicks = dedupClicks.length;
    const activeApprovedCampaigns = filteredCampaigns.filter((c) => c.status === 'APPROVED').length;
    const distinctAdvertisersCount = new Set(
      filteredCampaigns.map((c) => resolveCampaignAdvertiserId(c))
    ).size;

    return {
      success: true,
      reportScope: 'ADMIN_GLOBAL',
      deliveryMetadata: buildDeliveryMetadata(
        environmentMode,
        dateWindow,
        dataSnapshot.authoritativeStore
      ),
      appliedFilters: {
        campaignId: campaignIdFilter,
        advertiser: advertiserFilter,
        placementId: placementFilter,
        status: statusFilter,
        startDateKey: dateWindow.startDateKey,
        endDateKey: dateWindow.endDateKey,
        environmentMode
      },
      summary: {
        totalCampaignsMatching: totalItems,
        activeApprovedCampaigns,
        totalImpressions,
        totalClicks,
        overallCtr: calculateCtrPercentage(totalClicks, totalImpressions),
        distinctAdvertisersCount
      },
      placementComparisons: buildPlacementBreakdown(
        filteredCampaigns,
        dedupImpressions,
        dedupClicks
      ),
      dailyTrend: buildDailyTrendSeries(dateWindow.allDateKeys, dedupImpressions, dedupClicks),
      campaigns: pagedCampaigns,
      pagination: {
        page,
        pageSize,
        totalItems,
        totalPages,
        hasNextPage: page < totalPages,
        hasPreviousPage: page > 1
      }
    };
  }
}

export const campaignReportingService = new CampaignReportingService();
