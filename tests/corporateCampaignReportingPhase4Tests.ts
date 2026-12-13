import * as fs from 'fs';
import * as path from 'path';
import {
  corporateCampaignService,
  initCorporateCampaignStorage,
} from '../src/services/adPlacement/corporateCampaignService';
import {
  campaignRotationAndTrackingService,
  initCampaignTrackingStorage,
} from '../src/services/adPlacement/campaignRotationAndTrackingService';
import {
  campaignReportingService,
  CampaignReportingError,
  MAX_REPORTING_WINDOW_DAYS,
  calculateCtrPercentage,
  resolveAndValidateUtcDateWindow,
} from '../src/services/adPlacement/campaignReportingService';
import {
  CorporateImpressionRecord,
  CorporateClickRecord,
} from '../src/types/corporateCampaign';

let passed = 0;
let failed = 0;

function assert(condition: boolean, message: string) {
  if (condition) {
    console.log(`  ✅ PASS: ${message}`);
    passed++;
  } else {
    console.error(`  ❌ FAIL: ${message}`);
    failed++;
  }
}

async function assertThrowsReportingError(
  fn: () => unknown | Promise<unknown>,
  expectedCode: string,
  expectedStatus: number,
  message: string
) {
  try {
    await fn();
    console.error(`  ❌ FAIL: ${message} (Expected error ${expectedCode}, but succeeded)`);
    failed++;
  } catch (err: any) {
    if (
      err instanceof CampaignReportingError &&
      err.code === expectedCode &&
      err.statusCode === expectedStatus
    ) {
      console.log(`  ✅ PASS: ${message} (${err.code} / HTTP ${err.statusCode})`);
      passed++;
    } else {
      console.error(
        `  ❌ FAIL: ${message} (Got code=${err?.code}, status=${err?.statusCode}, message=${err?.message})`
      );
      failed++;
    }
  }
}

function resetTestStores() {
  initCorporateCampaignStorage(fs, path);
  corporateCampaignService.resetForTesting();
  initCampaignTrackingStorage(fs, path);
  campaignRotationAndTrackingService.resetForTesting();
}

async function runPhase4ReportingTests() {
  console.log('================================================================');
  console.log('CORPORATE CAMPAIGN MANAGEMENT — PHASE 4: REPORTING TEST SUITE');
  console.log('================================================================\n');

  resetTestStores();

  const now = new Date();
  const yesterdayIso = new Date(now.getTime() - 24 * 60 * 60 * 1000).toISOString();
  const nextMonthIso = new Date(now.getTime() + 30 * 24 * 60 * 60 * 1000).toISOString();
  const todayUtcDate = now.toISOString().slice(0, 10);

  // Actors
  const adminActor = {
    uid: 'admin-super-1',
    email: 'admin@ufugaji.co.tz',
    isAdmin: true,
  };

  const companyAActor = {
    uid: 'company-a-uid',
    email: 'marketing@companya.co.tz',
    isAdmin: false,
  };

  const companyBActor = {
    uid: 'company-b-uid',
    email: 'ads@companyb.co.tz',
    isAdmin: false,
  };

  const companyCNoCampaignsActor = {
    uid: 'company-c-uid',
    email: 'new@companyc.co.tz',
    isAdmin: false,
  };

  // Create campaigns for Company A and Company B
  console.log('--- Setup: Creating & Approving Campaigns for Company A and Company B ---');

  const draftA1 = corporateCampaignService.createDraft(
    {
      campaignName: 'Company A Poultry Feed Promo',
      advertiserName: 'Company A Feeds Ltd',
      advertiserId: 'adv-company-a',
      advertiserOwnerUid: companyAActor.uid,
      advertiserEmail: companyAActor.email,
      placementId: 'GULIO_TOP_BANNER',
      imageUrl: 'https://ufugaji.co.tz/assets/banners/a1-banner.png',
      storagePath: 'campaigns/a1/banner.png',
      destinationUrl: 'https://companya.co.tz/poultry-feed',
      startDate: yesterdayIso,
      endDate: nextMonthIso,
      internalNotes: 'CONFIDENTIAL ADMIN NOTE FOR COMPANY A1',
    },
    adminActor.uid
  );

  const draftA2 = corporateCampaignService.createDraft(
    {
      campaignName: 'Company A Marketplace Special',
      advertiserName: 'Company A Feeds Ltd',
      advertiserId: 'adv-company-a',
      advertiserOwnerUid: companyAActor.uid,
      advertiserEmail: companyAActor.email,
      placementId: 'MARKETPLACE_TOP_BANNER',
      imageUrl: 'https://ufugaji.co.tz/assets/banners/a2-banner.png',
      storagePath: 'campaigns/a2/banner.png',
      destinationUrl: 'https://companya.co.tz/marketplace',
      startDate: yesterdayIso,
      endDate: nextMonthIso,
      internalNotes: 'CONFIDENTIAL ADMIN NOTE FOR COMPANY A2',
    },
    adminActor.uid
  );

  const draftB1 = corporateCampaignService.createDraft(
    {
      campaignName: 'Company B Vaccines Campaign',
      advertiserName: 'Company B Vet Care',
      advertiserId: 'adv-company-b',
      advertiserOwnerUid: companyBActor.uid,
      advertiserEmail: companyBActor.email,
      placementId: 'GULIO_TOP_BANNER',
      imageUrl: 'https://ufugaji.co.tz/assets/banners/b1-banner.png',
      storagePath: 'campaigns/b1/banner.png',
      destinationUrl: 'https://companyb.co.tz/vaccines',
      startDate: yesterdayIso,
      endDate: nextMonthIso,
      internalNotes: 'CONFIDENTIAL ADMIN NOTE FOR COMPANY B1',
    },
    adminActor.uid
  );

  // Submit & Approve A1 and B1; keep A2 in DRAFT to verify zero-impression reporting
  corporateCampaignService.submitForApproval(
    draftA1.campaignId,
    adminActor.uid,
    adminActor.email,
    'Submit A1'
  );
  corporateCampaignService.approveCampaign(
    draftA1.campaignId,
    adminActor.uid,
    adminActor.email,
    'Approve A1'
  );

  corporateCampaignService.submitForApproval(
    draftB1.campaignId,
    adminActor.uid,
    adminActor.email,
    'Submit B1'
  );
  corporateCampaignService.approveCampaign(
    draftB1.campaignId,
    adminActor.uid,
    adminActor.email,
    'Approve B1'
  );

  // Record valid sandbox impressions and clicks via Phase 3 rotation/tracking service
  const res1 = campaignRotationAndTrackingService.resolveCampaignForPlacement({
    placementId: 'GULIO_TOP_BANNER',
    isolatedTestMode: true,
    rawSessionId: 'user-session-alpha-123',
  });
  const res2 = campaignRotationAndTrackingService.resolveCampaignForPlacement({
    placementId: 'GULIO_TOP_BANNER',
    isolatedTestMode: true,
    rawSessionId: 'user-session-beta-456',
  });
  const res3 = campaignRotationAndTrackingService.resolveCampaignForPlacement({
    placementId: 'GULIO_TOP_BANNER',
    isolatedTestMode: true,
    rawSessionId: 'user-session-gamma-789',
  });

  let idx = 1;
  for (const r of [res1, res2, res3]) {
    if (r.hasCampaign && r.campaign?.impressionToken) {
      const imp = campaignRotationAndTrackingService.recordGovernedImpression({
        campaignId: r.campaign.campaignId,
        placementId: 'GULIO_TOP_BANNER',
        impressionToken: r.campaign.impressionToken,
        eventId: `evt_phase4_imp_${idx++}`,
        isolatedTestMode: true,
      });
      assert(
        imp.recorded === true,
        `Recorded valid sandbox impression for campaign ${r.campaign.campaignId}`
      );
    }
  }

  // Record a click on whichever campaign was resolved first
  if (res1.hasCampaign && res1.campaign?.clickToken) {
    const clk = campaignRotationAndTrackingService.recordGovernedClick({
      campaignId: res1.campaign.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      clickToken: res1.campaign.clickToken,
      eventId: 'evt_phase4_clk_1',
      isolatedTestMode: true,
    });
    assert(
      clk.recorded === true,
      `Recorded valid sandbox click for campaign ${res1.campaign.campaignId}`
    );
  }

  // ---------------------------------------------------------------------------
  // 1. COMPANY ISOLATION & UNAUTHORIZED ACCESS (ANTI-IDOR)
  // ---------------------------------------------------------------------------
  console.log('\n--- 1. Company Isolation & Unauthorized Access (Anti-IDOR) ---');

  await assertThrowsReportingError(
    () => campaignReportingService.generateCompanyReport({ actor: null }),
    'AUTH_REQUIRED',
    401,
    'Unauthenticated actor is rejected with 401 AUTH_REQUIRED'
  );

  const companyAReport = campaignReportingService.generateCompanyReport({
    actor: companyAActor,
    environmentMode: 'TEST_SANDBOX',
  });

  assert(
    companyAReport.campaigns.length === 2 &&
      companyAReport.campaigns.every(
        c => c.campaignId === draftA1.campaignId || c.campaignId === draftA2.campaignId
      ),
    'Company A report contains ONLY Company A campaigns (A1 and A2) and zero Company B campaigns'
  );

  const companyBReport = campaignReportingService.generateCompanyReport({
    actor: companyBActor,
    environmentMode: 'TEST_SANDBOX',
  });

  assert(
    companyBReport.campaigns.length === 1 &&
      companyBReport.campaigns[0].campaignId === draftB1.campaignId,
    'Company B report contains ONLY Company B campaign (B1) and zero Company A campaigns'
  );

  // Company A tries to query Company B's campaignId directly (IDOR attempt)
  await assertThrowsReportingError(
    () =>
      campaignReportingService.generateCompanyReport({
        actor: companyAActor,
        campaignId: draftB1.campaignId,
        environmentMode: 'TEST_SANDBOX',
      }),
    'COMPANY_OWNERSHIP_DENIED',
    403,
    'Company A requesting Company B campaignId is blocked with 403 COMPANY_OWNERSHIP_DENIED'
  );

  // Company A tries to pass Company B's advertiserId in query (IDOR attempt)
  await assertThrowsReportingError(
    () =>
      campaignReportingService.generateCompanyReport({
        actor: companyAActor,
        requestedAdvertiserId: 'adv-company-b',
        environmentMode: 'TEST_SANDBOX',
      }),
    'COMPANY_OWNERSHIP_DENIED',
    403,
    'Company A requesting Company B advertiserId is blocked with 403 COMPANY_OWNERSHIP_DENIED'
  );

  // Verify Company A report strips confidential admin notes and internal UIDs
  const serializedCompanyAReport = JSON.stringify(companyAReport);
  assert(
    !serializedCompanyAReport.includes('CONFIDENTIAL ADMIN NOTE') &&
      !serializedCompanyAReport.includes('internalNotes'),
    'Company report never exposes confidential admin internalNotes'
  );

  // ---------------------------------------------------------------------------
  // 2. ADMIN-ONLY ACCESS TO GLOBAL REPORTS
  // ---------------------------------------------------------------------------
  console.log('\n--- 2. Admin-Only Access to Global Reports ---');

  await assertThrowsReportingError(
    () => campaignReportingService.generateAdminReport({ actor: null }),
    'AUTH_REQUIRED',
    401,
    'Unauthenticated user is rejected from Admin Report with 401 AUTH_REQUIRED'
  );

  await assertThrowsReportingError(
    () => campaignReportingService.generateAdminReport({ actor: companyAActor }),
    'ADMIN_REQUIRED',
    403,
    'Non-admin company user is rejected from Admin Report with 403 ADMIN_REQUIRED'
  );

  const adminReportAll = campaignReportingService.generateAdminReport({
    actor: adminActor,
    environmentMode: 'TEST_SANDBOX',
  });

  assert(
    adminReportAll.campaigns.length === 3,
    'Authorized Admin sees all 3 campaigns across Company A and Company B'
  );

  const adminFilteredByAdvB = campaignReportingService.generateAdminReport({
    actor: adminActor,
    advertiser: 'Company B Vet',
    environmentMode: 'TEST_SANDBOX',
  });
  assert(
    adminFilteredByAdvB.campaigns.length === 1 &&
      adminFilteredByAdvB.campaigns[0].campaignId === draftB1.campaignId &&
      adminFilteredByAdvB.campaigns[0].internalNotes === 'CONFIDENTIAL ADMIN NOTE FOR COMPANY B1',
    'Admin can filter by advertiser name and view admin-restricted internalNotes'
  );

  // ---------------------------------------------------------------------------
  // 3. DATE FILTERING, UTC BOUNDARIES, MAX WINDOW & PAGINATION
  // ---------------------------------------------------------------------------
  console.log('\n--- 3. Date Filtering, UTC Boundaries, Max Window & Pagination ---');

  const validWindow = resolveAndValidateUtcDateWindow('2026-03-01', '2026-03-15');
  assert(
    validWindow.startUtcMs === Date.parse('2026-03-01T00:00:00.000Z') &&
      validWindow.endUtcMs === Date.parse('2026-03-15T23:59:59.999Z') &&
      validWindow.allDateKeys.length === 15,
    'UTC date window resolves exact 00:00:00.000Z to 23:59:59.999Z boundaries and 15 UTC days'
  );

  await assertThrowsReportingError(
    () =>
      campaignReportingService.generateCompanyReport({
        actor: companyAActor,
        startDate: '03/01/2026',
        endDate: '2026-03-15',
      }),
    'INVALID_DATE_FORMAT',
    400,
    'Invalid date format (MM/DD/YYYY) is rejected with 400 INVALID_DATE_FORMAT'
  );

  await assertThrowsReportingError(
    () =>
      campaignReportingService.generateCompanyReport({
        actor: companyAActor,
        startDate: '2026-02-30',
        endDate: '2026-03-05',
      }),
    'INVALID_DATE_FORMAT',
    400,
    'Non-existent calendar date (2026-02-30) is rejected with 400 INVALID_DATE_FORMAT'
  );

  await assertThrowsReportingError(
    () =>
      campaignReportingService.generateCompanyReport({
        actor: companyAActor,
        startDate: '2026-03-20',
        endDate: '2026-03-10',
      }),
    'INVALID_DATE_RANGE',
    400,
    'Inverted date range (startDate > endDate) is rejected with 400 INVALID_DATE_RANGE'
  );

  await assertThrowsReportingError(
    () =>
      campaignReportingService.generateCompanyReport({
        actor: companyAActor,
        startDate: '2026-01-01',
        endDate: '2026-06-01',
      }),
    'MAX_DATE_WINDOW_EXCEEDED',
    400,
    `Date range exceeding ${MAX_REPORTING_WINDOW_DAYS} days is rejected with 400 MAX_DATE_WINDOW_EXCEEDED`
  );

  await assertThrowsReportingError(
    () =>
      campaignReportingService.generateAdminReport({
        actor: adminActor,
        page: 0,
      }),
    'INVALID_PAGINATION',
    400,
    'Pagination page < 1 is rejected with 400 INVALID_PAGINATION'
  );

  await assertThrowsReportingError(
    () =>
      campaignReportingService.generateAdminReport({
        actor: adminActor,
        pageSize: 500,
      }),
    'INVALID_PAGINATION',
    400,
    'Unbounded pageSize > 100 is rejected with 400 INVALID_PAGINATION'
  );

  const pagedAdmin = campaignReportingService.generateAdminReport({
    actor: adminActor,
    page: 1,
    pageSize: 2,
    environmentMode: 'TEST_SANDBOX',
  });
  assert(
    pagedAdmin.campaigns.length === 2 &&
      pagedAdmin.pagination.totalItems === 3 &&
      pagedAdmin.pagination.totalPages === 2 &&
      pagedAdmin.pagination.hasNextPage === true &&
      pagedAdmin.pagination.hasPreviousPage === false,
    'Bounded pagination accurately slices results and computes pagination metadata'
  );

  // ---------------------------------------------------------------------------
  // 4. CTR CALCULATIONS, ZERO-IMPRESSION HANDLING & DEDUPLICATION
  // ---------------------------------------------------------------------------
  console.log('\n--- 4. CTR Calculations, Zero-Impression Handling & Deduplication ---');

  assert(
    calculateCtrPercentage(0, 0) === 0 && calculateCtrPercentage(5, 0) === 0,
    'CTR calculation returns 0 when impressions === 0 (never NaN or Infinity)'
  );
  assert(
    calculateCtrPercentage(1, 3) === 33.33 && calculateCtrPercentage(15, 200) === 7.5,
    'CTR calculation rounds (clicks / impressions * 100) accurately to 2 decimal places'
  );

  // Check zero-impression draft campaign A2 in Company A report
  const a2ReportItem = companyAReport.campaigns.find(c => c.campaignId === draftA2.campaignId);
  assert(
    a2ReportItem !== undefined &&
      a2ReportItem.impressions === 0 &&
      a2ReportItem.clicks === 0 &&
      a2ReportItem.ctr === 0 &&
      Number.isFinite(a2ReportItem.ctr),
    'Zero-impression campaign (A2) reports 0 impressions, 0 clicks, and finite 0% CTR'
  );

  // Test idempotent event deduplication using synthetic snapshot with duplicate eventId and tokenId
  const baseCampaign = corporateCampaignService.getCampaignById(draftA1.campaignId)!;
  const eventTimestamp = `${todayUtcDate}T12:00:00.000Z`;
  const syntheticImpressions: CorporateImpressionRecord[] = [
    {
      eventId: 'imp_unique_1',
      tokenId: 'tok_unique_1',
      campaignId: draftA1.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      viewport: 'desktop',
      recordedAt: eventTimestamp,
      isTestMode: true,
      sessionContextHash: 'hash_secret_111',
    },
    // Duplicate eventId
    {
      eventId: 'imp_unique_1',
      tokenId: 'tok_unique_2',
      campaignId: draftA1.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      viewport: 'desktop',
      recordedAt: eventTimestamp,
      isTestMode: true,
      sessionContextHash: 'hash_secret_111',
    },
    // Duplicate tokenId
    {
      eventId: 'imp_unique_2',
      tokenId: 'tok_unique_1',
      campaignId: draftA1.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      viewport: 'desktop',
      recordedAt: eventTimestamp,
      isTestMode: true,
      sessionContextHash: 'hash_secret_111',
    },
    // Second genuinely distinct impression
    {
      eventId: 'imp_unique_3',
      tokenId: 'tok_unique_3',
      campaignId: draftA1.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      viewport: 'mobile',
      recordedAt: eventTimestamp,
      isTestMode: true,
      sessionContextHash: 'hash_secret_222',
    },
  ];

  const syntheticClicks: CorporateClickRecord[] = [
    {
      eventId: 'clk_unique_1',
      tokenId: 'tok_unique_1',
      campaignId: draftA1.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      destinationUrl: baseCampaign.destinationUrl,
      recordedAt: eventTimestamp,
      isTestMode: true,
      isSaleOrLeadProof: false,
      sessionContextHash: 'hash_secret_111',
    },
    // Duplicate tokenId click replay
    {
      eventId: 'clk_unique_2',
      tokenId: 'tok_unique_1',
      campaignId: draftA1.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      destinationUrl: baseCampaign.destinationUrl,
      recordedAt: eventTimestamp,
      isTestMode: true,
      isSaleOrLeadProof: false,
      sessionContextHash: 'hash_secret_111',
    },
  ];

  const dedupReport = campaignReportingService.generateCompanyReport({
    actor: companyAActor,
    startDate: todayUtcDate,
    endDate: todayUtcDate,
    environmentMode: 'TEST_SANDBOX',
    snapshot: {
      campaigns: [baseCampaign],
      impressions: syntheticImpressions,
      clicks: syntheticClicks,
      authoritativeStore: 'ISOLATED_TEST_MEMORY',
    },
  });

  assert(
    dedupReport.summary.totalImpressions === 2 &&
      dedupReport.summary.totalClicks === 1 &&
      dedupReport.summary.overallCtr === 50,
    'Duplicate eventIds and tokenIds are strictly deduplicated (2 unique impressions, 1 unique click, 50% CTR)'
  );

  // ---------------------------------------------------------------------------
  // 5. SEPARATION OF TEST-MODE AND PRODUCTION EVENTS
  // ---------------------------------------------------------------------------
  console.log(
    '\n--- 5. Separation of Test-Mode (TEST_SANDBOX) and Production (PRODUCTION_PUBLIC) Events ---'
  );

  const mixedModeImpressions: CorporateImpressionRecord[] = [
    ...syntheticImpressions,
    {
      eventId: 'imp_prod_1',
      tokenId: 'tok_prod_1',
      campaignId: draftA1.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      viewport: 'desktop',
      recordedAt: eventTimestamp,
      isTestMode: false, // Production event
      sessionContextHash: 'hash_prod_999',
    },
  ];

  const sandboxOnlyReport = campaignReportingService.generateCompanyReport({
    actor: companyAActor,
    startDate: todayUtcDate,
    endDate: todayUtcDate,
    environmentMode: 'TEST_SANDBOX',
    snapshot: {
      campaigns: [baseCampaign],
      impressions: mixedModeImpressions,
      clicks: syntheticClicks,
      authoritativeStore: 'ISOLATED_TEST_MEMORY',
    },
  });

  const prodOnlyReport = campaignReportingService.generateCompanyReport({
    actor: companyAActor,
    startDate: todayUtcDate,
    endDate: todayUtcDate,
    environmentMode: 'PRODUCTION_PUBLIC',
    snapshot: {
      campaigns: [baseCampaign],
      impressions: mixedModeImpressions,
      clicks: syntheticClicks,
      authoritativeStore: 'ISOLATED_TEST_MEMORY',
    },
  });

  assert(
    sandboxOnlyReport.summary.totalImpressions === 2 &&
      sandboxOnlyReport.summary.totalClicks === 1 &&
      prodOnlyReport.summary.totalImpressions === 1 &&
      prodOnlyReport.summary.totalClicks === 0,
    'TEST_SANDBOX and PRODUCTION_PUBLIC events are strictly isolated and never mixed silently'
  );

  await assertThrowsReportingError(
    () =>
      campaignReportingService.generateCompanyReport({
        actor: companyAActor,
        environmentMode: 'ALL_MIXED',
      }),
    'INVALID_ENVIRONMENT_MODE',
    400,
    'Invalid or mixed environmentMode is rejected with 400 INVALID_ENVIRONMENT_MODE'
  );

  // ---------------------------------------------------------------------------
  // 6. EXCLUSION OF ADMIN PREVIEWS & INVALID/REJECTED EVENTS
  // ---------------------------------------------------------------------------
  console.log('\n--- 6. Exclusion of Admin Previews & Invalid/Rejected Events ---');

  // Attempt to track an admin preview impression via Phase 3 service
  const previewImpAttempt = campaignRotationAndTrackingService.recordGovernedImpression({
    campaignId: draftA1.campaignId,
    placementId: 'GULIO_TOP_BANNER',
    impressionToken: 'preview_token_not_valid',
    eventId: 'evt_preview_001',
    isAdminPreview: true,
    isolatedTestMode: true,
  });
  assert(
    previewImpAttempt.recorded === false &&
      previewImpAttempt.code === 'ADMIN_PREVIEW_NOT_COUNTED',
    'Phase 3 tracking rejects admin preview impressions at ingestion (ADMIN_PREVIEW_NOT_COUNTED)'
  );

  // Even if a preview or malformed event record exists in storage, Phase 4 filter must exclude it
  const pollutedImpressions: CorporateImpressionRecord[] = [
    ...syntheticImpressions,
    {
      eventId: 'imp_preview_polluted',
      tokenId: 'tok_preview_polluted',
      campaignId: draftA1.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      viewport: 'desktop',
      recordedAt: eventTimestamp,
      isTestMode: true,
      isAdminPreview: true, // Admin preview flag on polluted raw document
      sessionContextHash: 'hash_preview',
    } as unknown as CorporateImpressionRecord,
    {
      eventId: '', // Missing eventId (invalid)
      tokenId: 'tok_invalid_1',
      campaignId: draftA1.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      viewport: 'desktop',
      recordedAt: eventTimestamp,
      isTestMode: true,
      sessionContextHash: 'hash_invalid',
    },
  ];

  const cleanReport = campaignReportingService.generateCompanyReport({
    actor: companyAActor,
    startDate: todayUtcDate,
    endDate: todayUtcDate,
    environmentMode: 'TEST_SANDBOX',
    snapshot: {
      campaigns: [baseCampaign],
      impressions: pollutedImpressions,
      clicks: syntheticClicks,
      authoritativeStore: 'ISOLATED_TEST_MEMORY',
    },
  });

  assert(
    cleanReport.summary.totalImpressions === 2,
    'Phase 4 reporting strictly excludes any record with isAdminPreview=true or missing eventId/tokenId'
  );

  // ---------------------------------------------------------------------------
  // 7. PRIVACY, AUDIT SEPARATION & PRODUCTION FIRESTORE AUTHORITY
  // ---------------------------------------------------------------------------
  console.log('\n--- 7. Privacy, Audit Separation & Production Firestore Authority ---');

  const fullCompanyJson = JSON.stringify(cleanReport);
  const fullAdminJson = JSON.stringify(adminReportAll);

  assert(
    !fullCompanyJson.includes('sessionContextHash') &&
      !fullCompanyJson.includes('hash_secret_111') &&
      !fullCompanyJson.includes('tok_unique_1') &&
      !fullAdminJson.includes('sessionContextHash') &&
      !fullAdminJson.includes('tok_unique_1'),
    'Neither Company nor Admin report responses expose sessionContextHash, raw session IDs, or tokenIds'
  );

  const auditsBefore = corporateCampaignService.getAuditHistory(draftA1.campaignId).length;
  campaignReportingService.generateAdminReport({
    actor: adminActor,
    campaignId: draftA1.campaignId,
  });
  const auditsAfter = corporateCampaignService.getAuditHistory(draftA1.campaignId).length;
  assert(
    auditsBefore === auditsAfter && auditsBefore >= 2,
    'Reporting queries are strictly read-only and keep governance audit records separate'
  );

  // Verify production authority check rejects local JSON fallback when nodeEnv === 'production'
  await assertThrowsReportingError(
    () =>
      campaignReportingService.generateAdminReport({
        actor: adminActor,
        snapshot: undefined, // No Firestore snapshot supplied
        nodeEnv: 'production',
      }),
    'FIRESTORE_AUTHORITATIVE_REQUIRED',
    503,
    'In production mode, missing Firestore snapshot fails closed with 503 FIRESTORE_AUTHORITATIVE_REQUIRED (never falls back to local JSON)'
  );

  // ---------------------------------------------------------------------------
  // 8. PUBLIC-DELIVERY-DISABLED LABELS & EMPTY STATES
  // ---------------------------------------------------------------------------
  console.log('\n--- 8. Public-Delivery-Disabled Labels & Empty States ---');

  assert(
    companyAReport.deliveryMetadata.publicDeliveryEnabled === false &&
      companyAReport.deliveryMetadata.isSandboxTestDataOnly === true &&
      companyAReport.deliveryMetadata.dataClassificationLabel === 'TEST_SANDBOX_DATA_ONLY' &&
      companyAReport.deliveryMetadata.bannerNoticeSwahili.includes(
        'Public delivery is globally disabled'
      ),
    'Report includes explicit publicDeliveryEnabled=false and TEST_SANDBOX_DATA_ONLY labels'
  );

  const emptyCompanyReport = campaignReportingService.generateCompanyReport({
    actor: companyCNoCampaignsActor,
    startDate: todayUtcDate,
    endDate: todayUtcDate,
    environmentMode: 'TEST_SANDBOX',
  });

  assert(
    emptyCompanyReport.campaigns.length === 0 &&
      emptyCompanyReport.summary.totalCampaigns === 0 &&
      emptyCompanyReport.summary.totalImpressions === 0 &&
      emptyCompanyReport.summary.totalClicks === 0 &&
      emptyCompanyReport.summary.overallCtr === 0 &&
      emptyCompanyReport.dailyTrend.length === 1 &&
      emptyCompanyReport.dailyTrend[0].impressions === 0,
    'Company with 0 campaigns receives a clean, accurate empty report without fabricated metrics'
  );

  resetTestStores();

  console.log('\n================================================================');
  console.log(`PHASE 4 REPORTING TEST SUMMARY: ${passed} PASSED, ${failed} FAILED`);
  console.log('================================================================');

  if (failed > 0) {
    process.exit(1);
  }
}

runPhase4ReportingTests().catch(err => {
  console.error('Unhandled error in Phase 4 tests:', err);
  process.exit(1);
});
