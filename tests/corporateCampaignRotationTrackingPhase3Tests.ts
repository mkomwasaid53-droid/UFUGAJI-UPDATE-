/**
 * ============================================================================
 * UFUGAJI UPDATE — CORPORATE CAMPAIGN MANAGEMENT V1.0
 * PHASE 3: ROTATION, LIMITS & TRACKING VERIFICATION SUITE
 * ============================================================================
 *
 * Covers:
 * 1. Global public delivery gate remains disabled by default (fail-safe).
 * 2. Campaign eligibility across all statuses (DRAFT, PENDING_APPROVAL,
 *    APPROVED, REJECTED, PAUSED, ARCHIVED, COMPLETED) and date boundaries.
 * 3. Deterministic fair rotation among multiple eligible campaigns.
 * 4. Campaign & placement limits (advertiser active limit, placement active
 *    limit, impression cap, click cap, session frequency cap, and fail-closed
 *    validation when limit config is missing/invalid).
 * 5. Impression tracking: HMAC-signed token issuance, idempotent retry,
 *    anti-replay rejection, token expiry, forged signature rejection, and
 *    campaign/placement mismatch rejection.
 * 6. Click tracking: server-validated destination URL, open-redirect blocking,
 *    idempotent retry, anti-replay, and click cap enforcement.
 * 7. Admin preview isolation: admin preview tokens/requests never increment
 *    impression or click counts.
 * 8. Privacy & audit separation: SHA-256 anonymized session context hash,
 *    retention policy documentation, and strict separation from governance
 *    append-only audit logs.
 */

import * as fs from 'fs';
import * as path from 'path';
import {
  corporateCampaignService,
  initCorporateCampaignStorage
} from '../src/services/adPlacement/corporateCampaignService';
import {
  campaignRotationAndTrackingService,
  initCampaignTrackingStorage,
  GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED,
  DEFAULT_CAMPAIGN_LIMITS_CONFIG,
  CAMPAIGN_TRACKING_RETENTION_POLICY,
  hashSessionContext
} from '../src/services/adPlacement/campaignRotationAndTrackingService';
import { CorporateCampaign, CorporateCampaignStatus } from '../src/types/corporateCampaign';

let passed = 0;
let failed = 0;

function assert(condition: boolean, testName: string, details?: string) {
  if (condition) {
    console.log(`  ✅ PASS: ${testName}`);
    passed++;
  } else {
    console.error(`  ❌ FAIL: ${testName}${details ? ` — ${details}` : ''}`);
    failed++;
  }
}

function assertThrows(fn: () => any, expectedPattern: RegExp, testName: string) {
  try {
    fn();
    console.error(`  ❌ FAIL: ${testName} — Expected error matching ${expectedPattern}, but succeeded.`);
    failed++;
  } catch (err: any) {
    const msg = err?.message || String(err);
    if (expectedPattern.test(msg)) {
      console.log(`  ✅ PASS: ${testName}`);
      passed++;
    } else {
      console.error(`  ❌ FAIL: ${testName} — Error "${msg}" did not match ${expectedPattern}`);
      failed++;
    }
  }
}

function createAndApproveCampaign(options: {
  advertiserName: string;
  campaignName: string;
  placementId?: 'GULIO_TOP_BANNER' | 'MARKETPLACE_TOP_BANNER';
  destinationUrl?: string;
  startDate?: string;
  endDate?: string;
  impressionCap?: number | null;
  clickCap?: number | null;
}): CorporateCampaign {
  const now = Date.now();
  const start = options.startDate ?? new Date(now - 24 * 60 * 60 * 1000).toISOString();
  const end = options.endDate ?? new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString();

  const draft = corporateCampaignService.createDraft(
    {
      advertiserName: options.advertiserName,
      campaignName: options.campaignName,
      placementId: options.placementId || 'GULIO_TOP_BANNER',
      imageUrl: 'https://ufugaji.co.tz/assets/banners/test-banner.jpg',
      storagePath: 'campaigns/test/banner.jpg',
      destinationUrl: options.destinationUrl || 'https://ufugaji.co.tz/gulio',
      startDate: start,
      endDate: end,
      impressionCap: options.impressionCap ?? null,
      clickCap: options.clickCap ?? null,
      internalNotes: 'Phase 3 automated test campaign'
    },
    'admin_creator_1'
  );

  corporateCampaignService.submitForApproval(
    draft.campaignId,
    'admin_creator_1',
    'creator@ufugaji.co.tz',
    'Submitting for Phase 3 test'
  );

  const { campaign: approved } = corporateCampaignService.approveCampaign(
    draft.campaignId,
    'admin_reviewer_1',
    'reviewer@ufugaji.co.tz',
    'Approved for Phase 3 test'
  );

  return approved;
}

async function runTests() {
  console.log('============================================================================');
  console.log('UFUGAJI UPDATE — CORPORATE CAMPAIGN PHASE 3: ROTATION & TRACKING TESTS');
  console.log('============================================================================\n');

  const resetAllTestState = () => {
    initCorporateCampaignStorage(fs, path);
    corporateCampaignService.resetForTesting();
    initCampaignTrackingStorage(fs, path);
    campaignRotationAndTrackingService.resetForTesting();
  };

  resetAllTestState();

  try {
    // ==========================================================================
    // SECTION 1: GLOBAL PUBLIC DELIVERY GATE (SAFETY BOUNDARY)
    // ==========================================================================
    console.log('--- 1. Global Public Campaign Delivery Safety Gate ---');

    assert(
      GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED === false &&
        campaignRotationAndTrackingService.isPublicDeliveryEnabled() === false,
      '1.1 Global public campaign delivery flag is strictly disabled (false)'
    );

    const publicGateCamp = createAndApproveCampaign({
      advertiserName: 'Silverlands Feeds',
      campaignName: 'Silverlands Public Gate Check'
    });

    const publicResolution = campaignRotationAndTrackingService.resolveCampaignForPlacement({
      placementId: 'GULIO_TOP_BANNER',
      rawSessionId: 'public_user_session_01',
      isolatedTestMode: false
    });

    assert(
      publicResolution.hasCampaign === false &&
        publicResolution.campaign === null &&
        publicResolution.reasonCode === 'PUBLIC_DELIVERY_DISABLED',
      '1.2 Resolver returns no campaign (PUBLIC_DELIVERY_DISABLED) when isolatedTestMode is false'
    );

    const testModeResolution = campaignRotationAndTrackingService.resolveCampaignForPlacement({
      placementId: 'GULIO_TOP_BANNER',
      rawSessionId: 'test_user_session_01',
      isolatedTestMode: true
    });

    assert(
      testModeResolution.hasCampaign === true &&
        testModeResolution.campaign?.campaignId === publicGateCamp.campaignId &&
        typeof testModeResolution.campaign?.impressionToken === 'string' &&
        typeof testModeResolution.campaign?.clickToken === 'string',
      '1.3 Resolver resolves approved campaign and issues signed tokens when isolatedTestMode is true'
    );

    // ==========================================================================
    // SECTION 2: CAMPAIGN ELIGIBILITY ACROSS ALL STATUSES & DATE BOUNDARIES
    // ==========================================================================
    console.log('\n--- 2. Campaign Eligibility Across All Statuses & Date Boundaries ---');
    resetAllTestState();

    const nowMs = Date.now();
    const activeStart = new Date(nowMs - 2 * 24 * 60 * 60 * 1000).toISOString();
    const activeEnd = new Date(nowMs + 5 * 24 * 60 * 60 * 1000).toISOString();

    // 2.1 DRAFT status
    const draftCamp = corporateCampaignService.createDraft(
      {
        advertiserName: 'Kibo Poultry',
        campaignName: 'Draft Status Test',
        placementId: 'GULIO_TOP_BANNER',
        imageUrl: 'https://ufugaji.co.tz/b1.jpg',
        destinationUrl: 'https://ufugaji.co.tz/gulio',
        startDate: activeStart,
        endDate: activeEnd
      },
      'admin_1'
    );
    const evalDraft = campaignRotationAndTrackingService.evaluateCampaignEligibility(
      draftCamp,
      'GULIO_TOP_BANNER',
      { referenceTimeMs: nowMs }
    );
    assert(
      !evalDraft.isEligible && evalDraft.reasonCode === 'STATUS_NOT_APPROVED',
      '2.1 DRAFT campaign is excluded (STATUS_NOT_APPROVED)'
    );

    // 2.2 PENDING_APPROVAL status
    const { campaign: pendingCamp } = corporateCampaignService.submitForApproval(
      draftCamp.campaignId,
      'admin_1',
      'admin@ufugaji.co.tz'
    );
    const evalPending = campaignRotationAndTrackingService.evaluateCampaignEligibility(
      pendingCamp,
      'GULIO_TOP_BANNER',
      { referenceTimeMs: nowMs }
    );
    assert(
      !evalPending.isEligible && evalPending.reasonCode === 'STATUS_NOT_APPROVED',
      '2.2 PENDING_APPROVAL campaign is excluded (STATUS_NOT_APPROVED)'
    );

    // 2.3 REJECTED status
    const { campaign: rejectedCamp } = corporateCampaignService.rejectCampaign(
      pendingCamp.campaignId,
      'admin_1',
      'Picha haina ubora unaokubalika.',
      'admin@ufugaji.co.tz'
    );
    const evalRejected = campaignRotationAndTrackingService.evaluateCampaignEligibility(
      rejectedCamp,
      'GULIO_TOP_BANNER',
      { referenceTimeMs: nowMs }
    );
    assert(
      !evalRejected.isEligible && evalRejected.reasonCode === 'STATUS_NOT_APPROVED',
      '2.3 REJECTED campaign is excluded (STATUS_NOT_APPROVED)'
    );

    // 2.4 APPROVED status
    corporateCampaignService.returnToDraft(
      rejectedCamp.campaignId,
      'admin_1',
      'Rekebisha na uidhinishe',
      'admin@ufugaji.co.tz'
    );
    corporateCampaignService.submitForApproval(
      rejectedCamp.campaignId,
      'admin_1',
      'admin@ufugaji.co.tz'
    );
    const { campaign: approvedCamp } = corporateCampaignService.approveCampaign(
      rejectedCamp.campaignId,
      'admin_1',
      'admin@ufugaji.co.tz'
    );
    const evalApproved = campaignRotationAndTrackingService.evaluateCampaignEligibility(
      approvedCamp,
      'GULIO_TOP_BANNER',
      { referenceTimeMs: nowMs }
    );
    assert(
      evalApproved.isEligible && evalApproved.reasonCode === 'ELIGIBLE',
      '2.4 APPROVED campaign within active dates is ELIGIBLE'
    );

    // 2.5 PAUSED status
    const { campaign: pausedCamp } = corporateCampaignService.pauseCampaign(
      approvedCamp.campaignId,
      'admin_1',
      'Imesitishwa kwa muda',
      'admin@ufugaji.co.tz'
    );
    const evalPaused = campaignRotationAndTrackingService.evaluateCampaignEligibility(
      pausedCamp,
      'GULIO_TOP_BANNER',
      { referenceTimeMs: nowMs }
    );
    assert(
      !evalPaused.isEligible && evalPaused.reasonCode === 'STATUS_NOT_APPROVED',
      '2.5 PAUSED campaign is excluded (STATUS_NOT_APPROVED)'
    );

    // 2.6 ARCHIVED status
    const archivedCamp = corporateCampaignService.archiveCampaign(
      pausedCamp.campaignId,
      'admin_1',
      'admin@ufugaji.co.tz',
      'Imehifadhiwa kwenye kumbukumbu'
    );
    const evalArchived = campaignRotationAndTrackingService.evaluateCampaignEligibility(
      archivedCamp,
      'GULIO_TOP_BANNER',
      { referenceTimeMs: nowMs }
    );
    assert(
      !evalArchived.isEligible && evalArchived.reasonCode === 'STATUS_NOT_APPROVED',
      '2.6 ARCHIVED campaign is excluded (STATUS_NOT_APPROVED)'
    );

    // 2.7 COMPLETED status
    const completedSimulated: CorporateCampaign = {
      ...approvedCamp,
      status: 'COMPLETED' as CorporateCampaignStatus
    };
    const evalCompleted = campaignRotationAndTrackingService.evaluateCampaignEligibility(
      completedSimulated,
      'GULIO_TOP_BANNER',
      { referenceTimeMs: nowMs }
    );
    assert(
      !evalCompleted.isEligible && evalCompleted.reasonCode === 'STATUS_NOT_APPROVED',
      '2.7 COMPLETED campaign is excluded (STATUS_NOT_APPROVED)'
    );

    // 2.8 Date boundaries: Future start date & Expired end date
    const futureStart = new Date(nowMs + 2 * 24 * 60 * 60 * 1000).toISOString();
    const futureEnd = new Date(nowMs + 10 * 24 * 60 * 60 * 1000).toISOString();
    const futureCamp = createAndApproveCampaign({
      advertiserName: 'Future Agro Ltd',
      campaignName: 'Future Scheduled Campaign',
      startDate: futureStart,
      endDate: futureEnd
    });

    const evalFuture = campaignRotationAndTrackingService.evaluateCampaignEligibility(
      futureCamp,
      'GULIO_TOP_BANNER',
      { referenceTimeMs: nowMs }
    );
    assert(
      !evalFuture.isEligible && evalFuture.reasonCode === 'NOT_STARTED_YET',
      '2.8 Campaign before startDate is excluded (NOT_STARTED_YET)'
    );

    const pastStart = new Date(nowMs - 10 * 24 * 60 * 60 * 1000).toISOString();
    const pastEnd = new Date(nowMs - 1 * 24 * 60 * 60 * 1000).toISOString();
    const expiredCamp = createAndApproveCampaign({
      advertiserName: 'Past Agro Ltd',
      campaignName: 'Expired Campaign',
      startDate: pastStart,
      endDate: pastEnd
    });

    const evalExpired = campaignRotationAndTrackingService.evaluateCampaignEligibility(
      expiredCamp,
      'GULIO_TOP_BANNER',
      { referenceTimeMs: nowMs }
    );
    assert(
      !evalExpired.isEligible && evalExpired.reasonCode === 'EXPIRED',
      '2.9 Campaign after endDate is excluded (EXPIRED)'
    );

    // 2.10 Placement mismatch check
    const evalWrongPlacement = campaignRotationAndTrackingService.evaluateCampaignEligibility(
      approvedCamp,
      'MARKETPLACE_TOP_BANNER',
      { referenceTimeMs: nowMs }
    );
    assert(
      !evalWrongPlacement.isEligible && evalWrongPlacement.reasonCode === 'PLACEMENT_INVALID',
      '2.10 Campaign assigned to GULIO_TOP_BANNER is excluded for MARKETPLACE_TOP_BANNER (PLACEMENT_INVALID)'
    );

    // ==========================================================================
    // SECTION 3: DETERMINISTIC FAIR ROTATION
    // ==========================================================================
    console.log('\n--- 3. Deterministic Fair Rotation Among Eligible Campaigns ---');
    resetAllTestState();

    const rotCampA = createAndApproveCampaign({
      advertiserName: 'Advertiser Alpha',
      campaignName: 'Rotation Alpha',
      placementId: 'GULIO_TOP_BANNER'
    });
    const rotCampB = createAndApproveCampaign({
      advertiserName: 'Advertiser Beta',
      campaignName: 'Rotation Beta',
      placementId: 'GULIO_TOP_BANNER'
    });
    const rotCampC = createAndApproveCampaign({
      advertiserName: 'Advertiser Gamma',
      campaignName: 'Rotation Gamma',
      placementId: 'GULIO_TOP_BANNER'
    });

    const selectedSequence: string[] = [];
    for (let i = 0; i < 6; i++) {
      const res = campaignRotationAndTrackingService.resolveCampaignForPlacement({
        placementId: 'GULIO_TOP_BANNER',
        rawSessionId: `rot_session_${i}`,
        isolatedTestMode: true
      });
      if (res.campaign) {
        selectedSequence.push(res.campaign.campaignId);
      }
    }

    const firstCycle = new Set(selectedSequence.slice(0, 3));
    const secondCycle = new Set(selectedSequence.slice(3, 6));
    assert(
      firstCycle.size === 3 &&
        firstCycle.has(rotCampA.campaignId) &&
        firstCycle.has(rotCampB.campaignId) &&
        firstCycle.has(rotCampC.campaignId),
      '3.1 First 3 resolutions select all 3 distinct eligible campaigns without repeating one'
    );
    assert(
      secondCycle.size === 3 &&
        selectedSequence[0] === selectedSequence[3] &&
        selectedSequence[1] === selectedSequence[4] &&
        selectedSequence[2] === selectedSequence[5],
      '3.2 Second cycle rotates deterministically in the same fair round-robin order'
    );

    // Disabled placement returns PLACEMENT_DISABLED
    const disabledPlacementRes = campaignRotationAndTrackingService.resolveCampaignForPlacement({
      placementId: 'MARKETPLACE_TOP_BANNER',
      rawSessionId: 'rot_session_disabled',
      isolatedTestMode: true
    });
    assert(
      disabledPlacementRes.hasCampaign === false &&
        disabledPlacementRes.reasonCode === 'PLACEMENT_DISABLED',
      '3.3 Disabled placement (MARKETPLACE_TOP_BANNER default) cleanly returns PLACEMENT_DISABLED'
    );

    // Enabled placement with no eligible campaigns returns NO_ELIGIBLE_CAMPAIGN
    resetAllTestState();
    const emptyPlacementRes = campaignRotationAndTrackingService.resolveCampaignForPlacement({
      placementId: 'GULIO_TOP_BANNER',
      rawSessionId: 'rot_session_empty',
      isolatedTestMode: true
    });
    assert(
      emptyPlacementRes.hasCampaign === false &&
        emptyPlacementRes.reasonCode === 'NO_ELIGIBLE_CAMPAIGN',
      '3.4 Enabled placement with no eligible campaigns cleanly returns NO_ELIGIBLE_CAMPAIGN'
    );

    // ==========================================================================
    // SECTION 4: CAMPAIGN & PLACEMENT LIMITS + FAIL-CLOSED CONFIG VALIDATION
    // ==========================================================================
    console.log('\n--- 4. Campaign & Placement Limits + Fail-Closed Validation ---');
    resetAllTestState();

    // Configure tight limits for testing: max 2 per advertiser, max 3 per placement
    campaignRotationAndTrackingService.updateLimitsConfig(
      {
        maxActiveCampaignsPerAdvertiser: 2,
        maxCampaignsPerPlacement: 3,
        defaultImpressionCapPerCampaign: 100,
        defaultClickCapPerCampaign: 50,
        maxImpressionsPerSessionPerCampaign: 2
      },
      'admin_1'
    );

    createAndApproveCampaign({
      advertiserName: 'Tanfeeds Ltd',
      campaignName: 'Tanfeeds Active 1',
      placementId: 'GULIO_TOP_BANNER'
    });
    createAndApproveCampaign({
      advertiserName: 'Tanfeeds Ltd',
      campaignName: 'Tanfeeds Active 2',
      placementId: 'MARKETPLACE_TOP_BANNER'
    });

    const thirdTanfeedsDraft = corporateCampaignService.createDraft(
      {
        advertiserName: 'Tanfeeds Ltd',
        campaignName: 'Tanfeeds Exceeding Active 3',
        placementId: 'MARKETPLACE_TOP_BANNER',
        imageUrl: 'https://ufugaji.co.tz/b3.jpg',
        destinationUrl: 'https://ufugaji.co.tz/marketplace',
        startDate: activeStart,
        endDate: activeEnd
      },
      'admin_1'
    );

    assertThrows(
      () =>
        corporateCampaignService.submitForApproval(
          thirdTanfeedsDraft.campaignId,
          'admin_1',
          'admin@ufugaji.co.tz'
        ),
      /amefikia kiwango cha juu cha kampeni/i,
      '4.1 Exceeding maxActiveCampaignsPerAdvertiser blocks campaign submission'
    );

    // Test maxCampaignsPerPlacement enforcement
    campaignRotationAndTrackingService.updateLimitsConfig(
      {
        maxActiveCampaignsPerAdvertiser: 5,
        maxCampaignsPerPlacement: 2
      },
      'admin_1'
    );

    createAndApproveCampaign({
      advertiserName: 'Other Feeds Co',
      campaignName: 'Gulio Slot 2',
      placementId: 'GULIO_TOP_BANNER'
    });

    const gulioSlot3Draft = corporateCampaignService.createDraft(
      {
        advertiserName: 'Third Company Co',
        campaignName: 'Gulio Slot 3 Exceeding',
        placementId: 'GULIO_TOP_BANNER',
        imageUrl: 'https://ufugaji.co.tz/b4.jpg',
        destinationUrl: 'https://ufugaji.co.tz/gulio',
        startDate: activeStart,
        endDate: activeEnd
      },
      'admin_1'
    );

    assertThrows(
      () =>
        corporateCampaignService.submitForApproval(
          gulioSlot3Draft.campaignId,
          'admin_1',
          'admin@ufugaji.co.tz'
        ),
      /imefikia kiwango cha juu cha kampeni/i,
      '4.2 Exceeding maxCampaignsPerPlacement blocks campaign submission/approval'
    );

    // Test fail-closed when limit configuration is invalid/corrupted
    campaignRotationAndTrackingService.setRawLimitsConfigForTesting(null);

    const corruptedResolve = campaignRotationAndTrackingService.resolveCampaignForPlacement({
      placementId: 'GULIO_TOP_BANNER',
      rawSessionId: 'session_corrupt_test',
      isolatedTestMode: true
    });

    assert(
      corruptedResolve.hasCampaign === false &&
        corruptedResolve.reasonCode === 'LIMIT_CONFIG_INVALID',
      '4.3 Resolver fails closed (LIMIT_CONFIG_INVALID) when limit configuration is invalid or missing'
    );

    const draftDuringCorrupt = corporateCampaignService.createDraft(
      {
        advertiserName: 'Safe Co',
        campaignName: 'Draft During Invalid Config',
        placementId: 'MARKETPLACE_TOP_BANNER',
        imageUrl: 'https://ufugaji.co.tz/b5.jpg',
        destinationUrl: 'https://ufugaji.co.tz/marketplace',
        startDate: activeStart,
        endDate: activeEnd
      },
      'admin_1'
    );

    assertThrows(
      () =>
        corporateCampaignService.submitForApproval(
          draftDuringCorrupt.campaignId,
          'admin_1',
          'admin@ufugaji.co.tz'
        ),
      /Fail Closed|Usanidi wa mipaka/i,
      '4.4 Governance submission fails closed when limit config is corrupted or missing'
    );

    // Restore valid limits
    campaignRotationAndTrackingService.updateLimitsConfig(DEFAULT_CAMPAIGN_LIMITS_CONFIG, 'admin_1');

    // ==========================================================================
    // SECTION 5: IMPRESSION TRACKING, IDEMPOTENCY, ANTI-REPLAY & CAPS
    // ==========================================================================
    console.log('\n--- 5. Impression Tracking: Signed Tokens, Idempotency, Anti-Replay & Caps ---');
    resetAllTestState();

    // Set session frequency cap = 2, campaign impression cap = 3
    campaignRotationAndTrackingService.updateLimitsConfig(
      {
        ...DEFAULT_CAMPAIGN_LIMITS_CONFIG,
        maxImpressionsPerSessionPerCampaign: 2
      },
      'admin_1'
    );

    const impCamp = createAndApproveCampaign({
      advertiserName: 'Hillcrest Poultry',
      campaignName: 'Hillcrest Chick Promo',
      placementId: 'GULIO_TOP_BANNER',
      impressionCap: 3,
      clickCap: 2
    });

    const session1 = 'farmer_session_alpha_99';
    const res1 = campaignRotationAndTrackingService.resolveCampaignForPlacement({
      placementId: 'GULIO_TOP_BANNER',
      rawSessionId: session1,
      isolatedTestMode: true
    });

    const impToken1 = res1.campaign?.impressionToken || '';
    assert(
      res1.hasCampaign && impToken1.length > 0,
      '5.1 Resolver issues signed impressionToken for eligible campaign'
    );

    // Record first impression
    const rec1 = campaignRotationAndTrackingService.recordGovernedImpression({
      campaignId: impCamp.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      impressionToken: impToken1,
      eventId: 'evt_imp_001',
      isolatedTestMode: true
    });

    assert(
      rec1.recorded === true &&
        rec1.idempotentDuplicate === false &&
        campaignRotationAndTrackingService.getCampaignImpressionCount(impCamp.campaignId) === 1,
      '5.2 First valid impression is recorded and increments count to 1'
    );

    // Idempotent retry with same token and same eventId
    const rec1Retry = campaignRotationAndTrackingService.recordGovernedImpression({
      campaignId: impCamp.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      impressionToken: impToken1,
      eventId: 'evt_imp_001',
      isolatedTestMode: true
    });

    assert(
      rec1Retry.recorded === true &&
        rec1Retry.idempotentDuplicate === true &&
        campaignRotationAndTrackingService.getCampaignImpressionCount(impCamp.campaignId) === 1,
      '5.3 Retrying same impressionToken + eventId is idempotent and does not double-count'
    );

    // Replay attack: same consumed token with a DIFFERENT eventId
    const rec1Replay = campaignRotationAndTrackingService.recordGovernedImpression({
      campaignId: impCamp.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      impressionToken: impToken1,
      eventId: 'evt_imp_999_replay',
      isolatedTestMode: true
    });

    assert(
      rec1Replay.recorded === false &&
        rec1Replay.code === 'TOKEN_REPLAYED' &&
        campaignRotationAndTrackingService.getCampaignImpressionCount(impCamp.campaignId) === 1,
      '5.4 Replaying consumed impressionToken with a new eventId is rejected (TOKEN_REPLAYED)'
    );

    // Forged signature rejection
    const forgedToken = impToken1.slice(0, -6) + 'abcdef';
    const recForged = campaignRotationAndTrackingService.recordGovernedImpression({
      campaignId: impCamp.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      impressionToken: forgedToken,
      eventId: 'evt_imp_forged',
      isolatedTestMode: true
    });
    assert(
      recForged.recorded === false && recForged.code === 'TOKEN_FORGED_OR_MALFORMED',
      '5.5 Forged impressionToken signature is rejected (TOKEN_FORGED_OR_MALFORMED)'
    );

    // Expired token rejection
    const expiredNow = Date.now() - 20 * 60 * 1000;
    const expiredToken = campaignRotationAndTrackingService.issueTrackingToken({
      tokenType: 'IMPRESSION',
      campaignId: impCamp.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      sessionContextHash: hashSessionContext(session1),
      nowMs: expiredNow
    });
    const recExpired = campaignRotationAndTrackingService.recordGovernedImpression({
      campaignId: impCamp.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      impressionToken: expiredToken,
      eventId: 'evt_imp_expired',
      isolatedTestMode: true
    });
    assert(
      recExpired.recorded === false && recExpired.code === 'TOKEN_EXPIRED',
      '5.6 Expired impressionToken is rejected (TOKEN_EXPIRED)'
    );

    // Placement mismatch rejection
    const res2 = campaignRotationAndTrackingService.resolveCampaignForPlacement({
      placementId: 'GULIO_TOP_BANNER',
      rawSessionId: session1,
      isolatedTestMode: true
    });
    const impToken2 = res2.campaign?.impressionToken || '';
    const recMismatch = campaignRotationAndTrackingService.recordGovernedImpression({
      campaignId: impCamp.campaignId,
      placementId: 'MARKETPLACE_TOP_BANNER',
      impressionToken: impToken2,
      eventId: 'evt_imp_mismatch',
      isolatedTestMode: true
    });
    assert(
      recMismatch.recorded === false && recMismatch.code === 'TOKEN_MISMATCH',
      '5.7 Placement mismatch against signed impressionToken is rejected (TOKEN_MISMATCH)'
    );

    // Record second impression for session1 (reaching session frequency cap of 2)
    const rec2 = campaignRotationAndTrackingService.recordGovernedImpression({
      campaignId: impCamp.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      impressionToken: impToken2,
      eventId: 'evt_imp_002',
      isolatedTestMode: true
    });
    assert(
      rec2.recorded === true &&
        campaignRotationAndTrackingService.getCampaignImpressionCount(impCamp.campaignId) === 2,
      '5.8 Second valid impression for session1 is recorded (count = 2)'
    );

    // Session 1 should now hit SESSION_FREQUENCY_CAP_REACHED on resolver
    const resSessionCapped = campaignRotationAndTrackingService.resolveCampaignForPlacement({
      placementId: 'GULIO_TOP_BANNER',
      rawSessionId: session1,
      isolatedTestMode: true
    });
    assert(
      resSessionCapped.hasCampaign === false,
      '5.9 Session 1 is prevented from receiving the same campaign once maxImpressionsPerSessionPerCampaign (2) is reached'
    );

    // Different session (session2) can still resolve and record the 3rd impression (reaching campaign impressionCap = 3)
    const session2 = 'farmer_session_beta_88';
    const res3 = campaignRotationAndTrackingService.resolveCampaignForPlacement({
      placementId: 'GULIO_TOP_BANNER',
      rawSessionId: session2,
      isolatedTestMode: true
    });
    assert(
      res3.hasCampaign === true && res3.campaign?.campaignId === impCamp.campaignId,
      '5.10 Another session (session2) can still resolve campaign before total impressionCap is reached'
    );

    const rec3 = campaignRotationAndTrackingService.recordGovernedImpression({
      campaignId: impCamp.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      impressionToken: res3.campaign!.impressionToken,
      eventId: 'evt_imp_003',
      isolatedTestMode: true
    });
    assert(
      rec3.recorded === true &&
        campaignRotationAndTrackingService.getCampaignImpressionCount(impCamp.campaignId) === 3,
      '5.11 Third impression is recorded, reaching campaign impressionCap (3)'
    );

    // Now campaign impressionCap (3) is reached -> even a brand new session3 cannot resolve it
    const evalCapped = campaignRotationAndTrackingService.evaluateCampaignEligibility(
      impCamp,
      'GULIO_TOP_BANNER',
      { rawSessionId: 'farmer_session_gamma_77' }
    );
    assert(
      evalCapped.isEligible === false && evalCapped.reasonCode === 'IMPRESSION_CAP_REACHED',
      '5.12 Campaign is excluded with IMPRESSION_CAP_REACHED once impressionCap is met'
    );

    // ==========================================================================
    // SECTION 6: CLICK TRACKING, OPEN-REDIRECT PROTECTION & CLICK CAPS
    // ==========================================================================
    console.log('\n--- 6. Click Tracking, Destination Validation, Open-Redirect Guard & Click Caps ---');
    resetAllTestState();

    const clickCamp = createAndApproveCampaign({
      advertiserName: 'VetCare Tanzania',
      campaignName: 'Newcastle Vaccine Campaign',
      placementId: 'GULIO_TOP_BANNER',
      destinationUrl: 'https://vetcare.co.tz/newcastle-promo',
      impressionCap: 100,
      clickCap: 2
    });

    const clickSession = 'buyer_session_click_01';
    const clickRes1 = campaignRotationAndTrackingService.resolveCampaignForPlacement({
      placementId: 'GULIO_TOP_BANNER',
      rawSessionId: clickSession,
      isolatedTestMode: true
    });
    const clickToken1 = clickRes1.campaign!.clickToken;

    // 6.1 Attempt open redirect to unauthorized external domain
    const openRedirectAttempt = campaignRotationAndTrackingService.recordGovernedClick({
      campaignId: clickCamp.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      clickToken: clickToken1,
      requestedDestinationUrl: 'https://malicious-phishing.example.com/steal',
      eventId: 'evt_clk_phish',
      isolatedTestMode: true
    });

    assert(
      openRedirectAttempt.recorded === false &&
        openRedirectAttempt.code === 'UNSAFE_OR_MISMATCHED_DESTINATION' &&
        !openRedirectAttempt.safeDestinationUrl,
      '6.1 Open-redirect attempt to mismatched destination URL is blocked (UNSAFE_OR_MISMATCHED_DESTINATION)'
    );

    // 6.2 Valid click recording
    const validClick1 = campaignRotationAndTrackingService.recordGovernedClick({
      campaignId: clickCamp.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      clickToken: clickToken1,
      requestedDestinationUrl: 'https://vetcare.co.tz/newcastle-promo',
      eventId: 'evt_clk_001',
      isolatedTestMode: true
    });

    assert(
      validClick1.recorded === true &&
        validClick1.idempotentDuplicate === false &&
        validClick1.safeDestinationUrl === 'https://vetcare.co.tz/newcastle-promo' &&
        campaignRotationAndTrackingService.getCampaignClickCount(clickCamp.campaignId) === 1,
      '6.2 Valid click records event and returns server-validated destination URL'
    );

    // 6.3 Idempotent retry of same click
    const validClick1Retry = campaignRotationAndTrackingService.recordGovernedClick({
      campaignId: clickCamp.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      clickToken: clickToken1,
      requestedDestinationUrl: 'https://vetcare.co.tz/newcastle-promo',
      eventId: 'evt_clk_001',
      isolatedTestMode: true
    });

    assert(
      validClick1Retry.recorded === true &&
        validClick1Retry.idempotentDuplicate === true &&
        campaignRotationAndTrackingService.getCampaignClickCount(clickCamp.campaignId) === 1,
      '6.3 Retrying same clickToken + eventId is idempotent and does not double-count'
    );

    // 6.4 Replay of consumed clickToken with different eventId
    const replayClick = campaignRotationAndTrackingService.recordGovernedClick({
      campaignId: clickCamp.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      clickToken: clickToken1,
      requestedDestinationUrl: 'https://vetcare.co.tz/newcastle-promo',
      eventId: 'evt_clk_replay_99',
      isolatedTestMode: true
    });

    assert(
      replayClick.recorded === false &&
        replayClick.code === 'TOKEN_REPLAYED' &&
        campaignRotationAndTrackingService.getCampaignClickCount(clickCamp.campaignId) === 1,
      '6.4 Replaying consumed clickToken with a different eventId is rejected (TOKEN_REPLAYED)'
    );

    // 6.5 Second valid click reaches clickCap (2)
    const clickRes2 = campaignRotationAndTrackingService.resolveCampaignForPlacement({
      placementId: 'GULIO_TOP_BANNER',
      rawSessionId: 'buyer_session_click_02',
      isolatedTestMode: true
    });
    const validClick2 = campaignRotationAndTrackingService.recordGovernedClick({
      campaignId: clickCamp.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      clickToken: clickRes2.campaign!.clickToken,
      eventId: 'evt_clk_002',
      isolatedTestMode: true
    });
    assert(
      validClick2.recorded === true &&
        campaignRotationAndTrackingService.getCampaignClickCount(clickCamp.campaignId) === 2,
      '6.5 Second valid click reaches campaign clickCap (2)'
    );

    const evalClickCapped = campaignRotationAndTrackingService.evaluateCampaignEligibility(
      clickCamp,
      'GULIO_TOP_BANNER'
    );
    assert(
      evalClickCapped.isEligible === false && evalClickCapped.reasonCode === 'CLICK_CAP_REACHED',
      '6.6 Campaign is excluded with CLICK_CAP_REACHED once clickCap is met'
    );

    // ==========================================================================
    // SECTION 7: ADMIN PREVIEW ISOLATION (NEVER COUNTED AS PUBLIC TRAFFIC)
    // ==========================================================================
    console.log('\n--- 7. Admin Preview Isolation (Never Counted as Impressions or Clicks) ---');
    resetAllTestState();

    const previewCamp = createAndApproveCampaign({
      advertiserName: 'Preview Test Co',
      campaignName: 'Admin Preview Isolation Campaign',
      placementId: 'GULIO_TOP_BANNER'
    });

    const previewRes = campaignRotationAndTrackingService.resolveCampaignForPlacement({
      placementId: 'GULIO_TOP_BANNER',
      rawSessionId: 'admin_session_preview',
      isolatedTestMode: true
    });

    // 7.1 Explicit isAdminPreview flag on impression
    const adminImp1 = campaignRotationAndTrackingService.recordGovernedImpression({
      campaignId: previewCamp.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      impressionToken: previewRes.campaign!.impressionToken,
      isAdminPreview: true,
      isolatedTestMode: true
    });

    assert(
      adminImp1.recorded === false &&
        adminImp1.code === 'ADMIN_PREVIEW_NOT_COUNTED' &&
        campaignRotationAndTrackingService.getCampaignImpressionCount(previewCamp.campaignId) === 0,
      '7.1 Impression request with isAdminPreview=true is rejected (ADMIN_PREVIEW_NOT_COUNTED) with 0 count'
    );

    // 7.2 Token issued with isPreview=true
    const previewSignedToken = campaignRotationAndTrackingService.issueTrackingToken({
      tokenType: 'IMPRESSION',
      campaignId: previewCamp.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      sessionContextHash: hashSessionContext('admin_session_preview'),
      isPreview: true
    });

    const adminImp2 = campaignRotationAndTrackingService.recordGovernedImpression({
      campaignId: previewCamp.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      impressionToken: previewSignedToken,
      isolatedTestMode: true
    });

    assert(
      adminImp2.recorded === false &&
        adminImp2.code === 'ADMIN_PREVIEW_NOT_COUNTED' &&
        campaignRotationAndTrackingService.getCampaignImpressionCount(previewCamp.campaignId) === 0,
      '7.2 Impression token signed with isPreview=true is rejected (ADMIN_PREVIEW_NOT_COUNTED)'
    );

    // 7.3 Admin preview click is never counted
    const adminClick1 = campaignRotationAndTrackingService.recordGovernedClick({
      campaignId: previewCamp.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      clickToken: previewRes.campaign!.clickToken,
      isAdminPreview: true,
      isolatedTestMode: true
    });

    assert(
      adminClick1.recorded === false &&
        adminClick1.code === 'ADMIN_PREVIEW_NOT_COUNTED' &&
        campaignRotationAndTrackingService.getCampaignClickCount(previewCamp.campaignId) === 0,
      '7.3 Click request with isAdminPreview=true is rejected (ADMIN_PREVIEW_NOT_COUNTED) with 0 count'
    );

    // ==========================================================================
    // SECTION 8: PRIVACY, RETENTION POLICY & AUDIT SEPARATION
    // ==========================================================================
    console.log('\n--- 8. Session Anonymization, Retention Policy & Audit Separation ---');

    const rawSecretSession = 'sensitive_raw_cookie_or_uid_12345';
    const validRes = campaignRotationAndTrackingService.resolveCampaignForPlacement({
      placementId: 'GULIO_TOP_BANNER',
      rawSessionId: rawSecretSession,
      isolatedTestMode: true
    });

    const auditCountBeforeTracking = corporateCampaignService.getAuditHistory(previewCamp.campaignId).length;

    campaignRotationAndTrackingService.recordGovernedImpression({
      campaignId: previewCamp.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      impressionToken: validRes.campaign!.impressionToken,
      eventId: 'evt_privacy_imp_1',
      isolatedTestMode: true
    });

    campaignRotationAndTrackingService.recordGovernedClick({
      campaignId: previewCamp.campaignId,
      placementId: 'GULIO_TOP_BANNER',
      clickToken: validRes.campaign!.clickToken,
      eventId: 'evt_privacy_clk_1',
      isolatedTestMode: true
    });

    const auditCountAfterTracking = corporateCampaignService.getAuditHistory(previewCamp.campaignId).length;
    assert(
      auditCountBeforeTracking === auditCountAfterTracking && auditCountBeforeTracking === 2,
      '8.1 Recording impressions and clicks does NOT mutate or pollute the governance append-only audit trail'
    );

    const storedImpressions = campaignRotationAndTrackingService.getAllImpressions(previewCamp.campaignId);
    const storedClicks = campaignRotationAndTrackingService.getAllClicks(previewCamp.campaignId);

    assert(
      storedImpressions.length === 1 &&
        storedImpressions[0].sessionContextHash.length === 32 &&
        !JSON.stringify(storedImpressions[0]).includes(rawSecretSession),
      '8.2 Stored impression records contain only one-way SHA-256 sessionContextHash and never raw session IDs'
    );

    assert(
      storedClicks.length === 1 &&
        storedClicks[0].sessionContextHash.length === 32 &&
        !JSON.stringify(storedClicks[0]).includes(rawSecretSession),
      '8.3 Stored click records contain only one-way SHA-256 sessionContextHash and never raw session IDs'
    );

    assert(
      CAMPAIGN_TRACKING_RETENTION_POLICY.testModeTrackingRetentionDays === 90 &&
        CAMPAIGN_TRACKING_RETENTION_POLICY.canDeleteGovernanceAudits === false &&
        CAMPAIGN_TRACKING_RETENTION_POLICY.rawSessionIdentifierStorage ===
          'PROHIBITED_ANONYMIZED_SHA256_ONLY',
      '8.4 Retention and privacy policy is explicitly defined and enforced'
    );

    const summary = campaignRotationAndTrackingService.getAdminTrackingAndLimitsSummary();
    const summaryItem = summary.campaignsSummary.find((c) => c.campaignId === previewCamp.campaignId);
    assert(
      summary.publicDeliveryEnabled === false &&
        !!summaryItem &&
        summaryItem.impressions === 1 &&
        summaryItem.clicks === 1 &&
        summaryItem.isEligibleInTestResolver === true,
      '8.5 Admin tracking & limits summary accurately reports test impressions, clicks, eligibility, and disabled public delivery'
    );
  } finally {
    resetAllTestState();
  }

  console.log('\n============================================================================');
  console.log(`PHASE 3 ROTATION & TRACKING SUMMARY: ${passed} PASSED, ${failed} FAILED`);
  console.log('============================================================================');

  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Unhandled error in Phase 3 test suite:', err);
  process.exit(1);
});
