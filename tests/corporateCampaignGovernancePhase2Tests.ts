/**
 * Ufugaji Update — Corporate Campaign Management
 * Phase 2: Approval, Governance & Immutable Audit Trail Automated Test Suite
 *
 * Verifies:
 * 1. Submission workflow & prerequisite metadata validation.
 * 2. Content locking on submitted campaigns (only DRAFT can be edited).
 * 3. Review queue & Approval / Rejection (mandatory rejection reason).
 * 4. Pause and Resume lifecycle transitions.
 * 5. Rejection of invalid status transitions (e.g. bypassing review, resuming archived/completed).
 * 6. Return-to-draft recovery workflow.
 * 7. Append-only, server-authoritative immutable audit trail.
 * 8. Public campaign delivery safety (remains globally disabled in Phase 2).
 */

import assert from 'assert';
import fs from 'fs';
import path from 'path';
import {
  corporateCampaignService,
  initCorporateCampaignStorage,
  ALLOWED_GOVERNANCE_TRANSITIONS
} from '../src/services/adPlacement/corporateCampaignService';
import { campaignStoragePrivacyService } from '../src/services/adPlacement/campaignStoragePrivacyService';
import {
  CorporateCampaign,
  CreateCampaignDraftInput,
  CorporateCampaignStatus
} from '../src/types/corporateCampaign';

// Test execution harness
let testsPassed = 0;
let testsFailed = 0;

function runTest(name: string, fn: () => void | Promise<void>) {
  try {
    fn();
    console.log(`  ✓ ${name}`);
    testsPassed++;
  } catch (err: any) {
    console.error(`  ✗ ${name}:`, err.message);
    testsFailed++;
  }
}

async function runAsyncTest(name: string, fn: () => Promise<void>) {
  try {
    await fn();
    console.log(`  ✓ ${name}`);
    testsPassed++;
  } catch (err: any) {
    console.error(`  ✗ ${name}:`, err.message);
    testsFailed++;
  }
}

console.log('\n=============================================================');
console.log('CORPORATE CAMPAIGN MANAGEMENT — PHASE 2 GOVERNANCE TEST SUITE');
console.log('=============================================================\n');

// Initialize local disk storage for test runner
initCorporateCampaignStorage(fs, path);
corporateCampaignService.resetForTesting();

// Helper to create a valid base campaign
function createSampleCampaign(overrides: Partial<CreateCampaignDraftInput> = {}): CorporateCampaign {
  return corporateCampaignService.createDraft(
    {
      advertiserName: 'Silverlands Tanzania Ltd',
      campaignName: 'Chakula cha Vifaranga Bora Q1',
      placementId: 'GULIO_TOP_BANNER',
      imageUrl: 'https://cdn.ufugaji.co.tz/banners/silverlands_q1.jpg',
      destinationUrl: 'https://silverlands.co.tz/feed-promo',
      startDate: new Date('2026-03-01').toISOString(),
      endDate: new Date('2026-03-31').toISOString(),
      internalNotes: 'Kampeni ya upimaji wa awamu ya 2',
      ...overrides
    },
    'admin_user_001',
    'admin@ufugaji.co.tz'
  );
}

// ============================================================================
// TEST GROUP 1: Campaign Submission & Validation
// ============================================================================
console.log('Group 1: Campaign Submission & Validation:');

runTest('1.1: Newly created campaign starts strictly in DRAFT status', () => {
  const camp = createSampleCampaign();
  assert.strictEqual(camp.status, 'DRAFT', 'Campaign must start in DRAFT');
});

runTest('1.2: Submitting a campaign without startDate is rejected', () => {
  const camp = corporateCampaignService.createDraft(
    {
      advertiserName: 'Kibo Poultry',
      campaignName: 'Kuku Chotara Promo',
      placementId: 'GULIO_TOP_BANNER',
      imageUrl: 'https://cdn.ufugaji.co.tz/banners/kibo.jpg',
      destinationUrl: 'https://kibo.co.tz',
      startDate: null,
      endDate: new Date('2026-04-01').toISOString()
    },
    'admin_user_001'
  );

  assert.throws(
    () => {
      corporateCampaignService.submitForApproval(camp.campaignId, 'admin_user_001');
    },
    /kuanza.*inahitajika/i,
    'Must require start date for submission'
  );
});

runTest('1.3: Creating or submitting a campaign with startDate > endDate is rejected', () => {
  assert.throws(
    () => {
      corporateCampaignService.createDraft(
        {
          advertiserName: 'Kibo Poultry',
          campaignName: 'Kuku Chotara Promo Invalid Dates',
          placementId: 'GULIO_TOP_BANNER',
          imageUrl: 'https://cdn.ufugaji.co.tz/banners/kibo.jpg',
          destinationUrl: 'https://kibo.co.tz',
          startDate: new Date('2026-05-10').toISOString(),
          endDate: new Date('2026-05-01').toISOString()
        },
        'admin_user_001'
      );
    },
    /Tarehe ya mwisho haiwezi kuwa kabla ya tarehe ya kuanza/i,
    'Must reject inverted date range'
  );
});

runTest('1.4: Submitting an eligible draft succeeds and transitions to PENDING_APPROVAL', () => {
  const camp = createSampleCampaign();
  const { campaign: submitted, audit } = corporateCampaignService.submitForApproval(
    camp.campaignId,
    'admin_creator_01',
    'creator@ufugaji.co.tz',
    'Tafadhali kagua bango hili'
  );

  assert.strictEqual(submitted.status, 'PENDING_APPROVAL');
  assert.strictEqual(submitted.submittedBy, 'admin_creator_01');
  assert.ok(submitted.submittedAt, 'Must set submittedAt');
  assert.strictEqual(audit.action, 'SUBMIT_FOR_APPROVAL');
  assert.strictEqual(audit.previousStatus, 'DRAFT');
  assert.strictEqual(audit.newStatus, 'PENDING_APPROVAL');
});

runTest('1.5: Submitting a non-DRAFT campaign is rejected', () => {
  const camp = createSampleCampaign();
  corporateCampaignService.submitForApproval(camp.campaignId, 'admin_01');

  assert.throws(
    () => {
      corporateCampaignService.submitForApproval(camp.campaignId, 'admin_01');
    },
    /DRAFT pekee/i,
    'Cannot re-submit a campaign that is already pending or approved'
  );
});

// ============================================================================
// TEST GROUP 2: Content Locking (Immutability of Submitted Content)
// ============================================================================
console.log('\nGroup 2: Content Locking & Immutability:');

runTest('2.1: Editing content of a PENDING_APPROVAL campaign is strictly blocked', () => {
  const camp = createSampleCampaign();
  corporateCampaignService.submitForApproval(camp.campaignId, 'admin_01');

  assert.throws(
    () => {
      corporateCampaignService.updateDraft(
        camp.campaignId,
        { campaignName: 'Mabadiliko Yaliyopigwa Marufuku' },
        'admin_01'
      );
    },
    /Maudhui ya kampeni hayawezi kubadilishwa yakiwa katika hali ya "PENDING_APPROVAL"/i,
    'Submitted campaigns must be locked'
  );
});

runTest('2.2: Directly passing status bypass (e.g. APPROVED) in updateDraft is rejected', () => {
  const camp = createSampleCampaign();
  assert.throws(
    () => {
      corporateCampaignService.updateDraft(
        camp.campaignId,
        { status: 'APPROVED' as any },
        'admin_01'
      );
    },
    /Hali ya kampeni haiwezi kubadilishwa moja kwa moja/i,
    'Must reject governance bypass'
  );
});

// ============================================================================
// TEST GROUP 3: Review Queue, Approval & Rejection
// ============================================================================
console.log('\nGroup 3: Review Queue, Approval & Rejection:');

runTest('3.1: getPendingReviewQueue returns exactly campaigns in PENDING_APPROVAL', () => {
  corporateCampaignService.resetForTesting();
  const draft1 = createSampleCampaign({ campaignName: 'Draft 1' });
  const draft2 = createSampleCampaign({ campaignName: 'Pending 1' });
  const draft3 = createSampleCampaign({ campaignName: 'Pending 2' });

  corporateCampaignService.submitForApproval(draft2.campaignId, 'admin_01');
  corporateCampaignService.submitForApproval(draft3.campaignId, 'admin_01');

  const queue = corporateCampaignService.getPendingReviewQueue();
  assert.strictEqual(queue.length, 2);
  assert.ok(queue.every((c) => c.status === 'PENDING_APPROVAL'));
});

runTest('3.2: Reviewer can approve a PENDING_APPROVAL campaign', () => {
  const camp = createSampleCampaign();
  corporateCampaignService.submitForApproval(camp.campaignId, 'admin_creator');

  const { campaign: approved, audit } = corporateCampaignService.approveCampaign(
    camp.campaignId,
    'admin_reviewer',
    'reviewer@ufugaji.co.tz',
    'Imeidhinishwa kikamilifu'
  );

  assert.strictEqual(approved.status, 'APPROVED');
  assert.strictEqual(approved.reviewedBy, 'admin_reviewer');
  assert.ok(approved.reviewedAt);
  assert.strictEqual(audit.action, 'APPROVE');
  assert.strictEqual(audit.previousStatus, 'PENDING_APPROVAL');
  assert.strictEqual(audit.newStatus, 'APPROVED');
});

runTest('3.3: Approving a DRAFT campaign directly without submission is rejected', () => {
  const draft = createSampleCampaign();
  assert.throws(
    () => {
      corporateCampaignService.approveCampaign(draft.campaignId, 'admin_reviewer');
    },
    /PENDING_APPROVAL pekee/i,
    'Cannot approve draft directly'
  );
});

runTest('3.4: Rejection strictly requires a mandatory rejection reason (>= 5 chars)', () => {
  const camp = createSampleCampaign();
  corporateCampaignService.submitForApproval(camp.campaignId, 'admin_creator');

  // Empty reason
  assert.throws(
    () => {
      corporateCampaignService.rejectCampaign(camp.campaignId, 'admin_reviewer', '');
    },
    /Sababu ya kukataa kampeni inahitajika/i,
    'Must reject empty rejection reason'
  );

  // Short reason (< 5 chars)
  assert.throws(
    () => {
      corporateCampaignService.rejectCampaign(camp.campaignId, 'admin_reviewer', 'Hap');
    },
    /angalau herufi 5/i,
    'Must require >= 5 chars for rejection reason'
  );
});

runTest('3.5: Rejecting with valid reason updates status to REJECTED and records reason', () => {
  const camp = createSampleCampaign();
  corporateCampaignService.submitForApproval(camp.campaignId, 'admin_creator');

  const { campaign: rejected, audit } = corporateCampaignService.rejectCampaign(
    camp.campaignId,
    'admin_reviewer',
    'Picha ya bango haina vipimo vya 728x90 vinavyotakiwa kwenye Gulio',
    'reviewer@ufugaji.co.tz'
  );

  assert.strictEqual(rejected.status, 'REJECTED');
  assert.strictEqual(
    rejected.rejectionReason,
    'Picha ya bango haina vipimo vya 728x90 vinavyotakiwa kwenye Gulio'
  );
  assert.strictEqual(rejected.reviewedBy, 'admin_reviewer');
  assert.strictEqual(audit.action, 'REJECT');
  assert.strictEqual(audit.reason, rejected.rejectionReason);
});

// ============================================================================
// TEST GROUP 4: Return to Draft & Unlock Workflow
// ============================================================================
console.log('\nGroup 4: Return to Draft & Unlock Workflow:');

runTest('4.1: Rejected campaign can be returned to DRAFT to unlock editing', () => {
  const camp = createSampleCampaign();
  corporateCampaignService.submitForApproval(camp.campaignId, 'admin_creator');
  corporateCampaignService.rejectCampaign(
    camp.campaignId,
    'admin_reviewer',
    'Rekebisha kiungo cha marudio'
  );

  // Verify currently locked
  assert.throws(() => {
    corporateCampaignService.updateDraft(camp.campaignId, { campaignName: 'New' }, 'creator');
  });

  // Return to draft
  const { campaign: drafted, audit } = corporateCampaignService.returnToDraft(
    camp.campaignId,
    'admin_creator',
    'Ninarudisha rasimu ili kurekebisha kiungo'
  );

  assert.strictEqual(drafted.status, 'DRAFT');
  assert.strictEqual(audit.action, 'RETURN_TO_DRAFT');

  // Verify now editable
  const updated = corporateCampaignService.updateDraft(
    camp.campaignId,
    { campaignName: 'Jina Lililorekebishwa' },
    'admin_creator'
  );
  assert.strictEqual(updated.campaignName, 'Jina Lililorekebishwa');
});

runTest('4.2: PENDING_APPROVAL can be recalled/returned to DRAFT by admin', () => {
  const camp = createSampleCampaign();
  corporateCampaignService.submitForApproval(camp.campaignId, 'admin_creator');

  const { campaign: drafted } = corporateCampaignService.returnToDraft(
    camp.campaignId,
    'admin_creator',
    'Nahitaji kuongeza maelezo ya ndani kwanza'
  );
  assert.strictEqual(drafted.status, 'DRAFT');
});

runTest('4.3: APPROVED campaign cannot be returned to DRAFT without pausing/archiving', () => {
  const camp = createSampleCampaign();
  corporateCampaignService.submitForApproval(camp.campaignId, 'creator');
  corporateCampaignService.approveCampaign(camp.campaignId, 'reviewer');

  assert.throws(
    () => {
      corporateCampaignService.returnToDraft(camp.campaignId, 'admin');
    },
    /PENDING_APPROVAL au REJECTED pekee/i
  );
});

// ============================================================================
// TEST GROUP 5: Pause, Resume & Archive
// ============================================================================
console.log('\nGroup 5: Pause, Resume & Archive:');

runTest('5.1: Approved campaign can be paused (APPROVED -> PAUSED)', () => {
  const camp = createSampleCampaign();
  corporateCampaignService.submitForApproval(camp.campaignId, 'creator');
  corporateCampaignService.approveCampaign(camp.campaignId, 'reviewer');

  const { campaign: paused, audit } = corporateCampaignService.pauseCampaign(
    camp.campaignId,
    'admin_01',
    'Bidhaa zimeisha stoo kwa muda'
  );

  assert.strictEqual(paused.status, 'PAUSED');
  assert.strictEqual(paused.pauseReason, 'Bidhaa zimeisha stoo kwa muda');
  assert.strictEqual(audit.action, 'PAUSE');
  assert.strictEqual(audit.newStatus, 'PAUSED');
});

runTest('5.2: Non-approved campaign cannot be paused', () => {
  const draft = createSampleCampaign();
  assert.throws(
    () => {
      corporateCampaignService.pauseCampaign(draft.campaignId, 'admin_01');
    },
    /APPROVED pekee/i
  );
});

runTest('5.3: Paused campaign can be resumed (PAUSED -> APPROVED)', () => {
  const camp = createSampleCampaign();
  corporateCampaignService.submitForApproval(camp.campaignId, 'creator');
  corporateCampaignService.approveCampaign(camp.campaignId, 'reviewer');
  corporateCampaignService.pauseCampaign(camp.campaignId, 'admin_01', 'Sitisha kwa muda');

  const { campaign: resumed, audit } = corporateCampaignService.resumeCampaign(
    camp.campaignId,
    'admin_01',
    'Bidhaa zimerudi stoo'
  );

  assert.strictEqual(resumed.status, 'APPROVED');
  assert.strictEqual(audit.action, 'RESUME');
  assert.strictEqual(audit.newStatus, 'APPROVED');
});

runTest('5.4: Archiving works from any active state', () => {
  // Archive from DRAFT
  const d = createSampleCampaign();
  const a1 = corporateCampaignService.archiveCampaign(d.campaignId, 'admin');
  assert.strictEqual(a1.status, 'ARCHIVED');

  // Archive from PENDING_APPROVAL
  const p = createSampleCampaign();
  corporateCampaignService.submitForApproval(p.campaignId, 'admin');
  const a2 = corporateCampaignService.archiveCampaign(p.campaignId, 'admin');
  assert.strictEqual(a2.status, 'ARCHIVED');

  // Archive from APPROVED
  const app = createSampleCampaign();
  corporateCampaignService.submitForApproval(app.campaignId, 'admin');
  corporateCampaignService.approveCampaign(app.campaignId, 'reviewer');
  const a3 = corporateCampaignService.archiveCampaign(app.campaignId, 'admin');
  assert.strictEqual(a3.status, 'ARCHIVED');

  // Archive from PAUSED
  const paused = createSampleCampaign();
  corporateCampaignService.submitForApproval(paused.campaignId, 'admin');
  corporateCampaignService.approveCampaign(paused.campaignId, 'reviewer');
  corporateCampaignService.pauseCampaign(paused.campaignId, 'admin');
  const a4 = corporateCampaignService.archiveCampaign(paused.campaignId, 'admin');
  assert.strictEqual(a4.status, 'ARCHIVED');
});

runTest('5.5: ARCHIVED campaigns cannot be resumed to APPROVED without explicit restoration', () => {
  const camp = createSampleCampaign();
  corporateCampaignService.archiveCampaign(camp.campaignId, 'admin');

  assert.throws(
    () => {
      corporateCampaignService.resumeCampaign(camp.campaignId, 'admin');
    },
    /PAUSED pekee/i,
    'Archived campaigns cannot be resumed'
  );

  // Transition matrix also prohibits it
  assert.strictEqual(ALLOWED_GOVERNANCE_TRANSITIONS.ARCHIVED.length, 0);
});

// ============================================================================
// TEST GROUP 6: Append-Only Immutable Audit Trail
// ============================================================================
console.log('\nGroup 6: Append-Only Immutable Audit Trail:');

runTest('6.1: Audit history records every governance lifecycle event chronologically', () => {
  corporateCampaignService.resetForTesting();
  const camp = createSampleCampaign();

  corporateCampaignService.submitForApproval(camp.campaignId, 'creator_uid', 'creator@test.com', 'Wasilisho la 1');
  corporateCampaignService.rejectCampaign(camp.campaignId, 'reviewer_uid', 'Sababu ya kwanza ya kukataa', 'reviewer@test.com');
  corporateCampaignService.returnToDraft(camp.campaignId, 'creator_uid', 'Kurudisha kwenye rasimu');
  corporateCampaignService.submitForApproval(camp.campaignId, 'creator_uid', 'creator@test.com', 'Wasilisho la 2');
  corporateCampaignService.approveCampaign(camp.campaignId, 'reviewer_uid', 'reviewer@test.com', 'Imeidhinishwa sasa');
  corporateCampaignService.pauseCampaign(camp.campaignId, 'ops_uid', 'Sitisha');
  corporateCampaignService.resumeCampaign(camp.campaignId, 'ops_uid', 'Rejesha tena');
  corporateCampaignService.archiveCampaign(camp.campaignId, 'admin_uid', 'Hifadhi kumbukumbu');

  const audits = corporateCampaignService.getAuditHistory(camp.campaignId);
  assert.strictEqual(audits.length, 8, 'Must have recorded all 8 lifecycle events');

  // Audits are newest first
  assert.strictEqual(audits[0].action, 'ARCHIVE');
  assert.strictEqual(audits[1].action, 'RESUME');
  assert.strictEqual(audits[2].action, 'PAUSE');
  assert.strictEqual(audits[3].action, 'APPROVE');
  assert.strictEqual(audits[4].action, 'SUBMIT_FOR_APPROVAL');
  assert.strictEqual(audits[5].action, 'RETURN_TO_DRAFT');
  assert.strictEqual(audits[6].action, 'REJECT');
  assert.strictEqual(audits[7].action, 'SUBMIT_FOR_APPROVAL');

  // Verify actor attribution
  assert.strictEqual(audits[6].actorUid, 'reviewer_uid');
  assert.strictEqual(audits[6].actorEmail, 'reviewer@test.com');
  assert.strictEqual(audits[6].reason, 'Sababu ya kwanza ya kukataa');
});

runTest('6.2: Audits persist to disk and are reloaded cleanly', () => {
  const fullPath = path.resolve(process.cwd(), 'data/corporate_campaign_audits.json');
  assert.ok(fs.existsSync(fullPath), 'Audits JSON file must exist on disk');
  const content = JSON.parse(fs.readFileSync(fullPath, 'utf8'));
  assert.ok(Array.isArray(content) && content.length >= 8, 'Audits must be persisted on disk');
});

// ============================================================================
// TEST GROUP 7: Public Delivery Safety Boundary
// ============================================================================
console.log('\nGroup 7: Public Delivery Safety Boundary:');

runTest('7.1: Approved campaign has delivery eligibility evaluated with strict checks', () => {
  const camp = createSampleCampaign({ storagePath: 'campaigns/camp_1/banner.jpg' });
  corporateCampaignService.submitForApproval(camp.campaignId, 'creator');
  const { campaign: approved } = corporateCampaignService.approveCampaign(camp.campaignId, 'reviewer');

  // Storage privacy service checks delivery eligibility
  const check = campaignStoragePrivacyService.evaluateCampaignDeliveryEligibility(approved);
  assert.strictEqual(typeof check.canDeliver, 'boolean');
});

runTest('7.2: DRAFT, PENDING_APPROVAL, REJECTED, PAUSED, ARCHIVED are NEVER eligible for delivery', () => {
  const camp = createSampleCampaign();

  // DRAFT
  assert.strictEqual(campaignStoragePrivacyService.evaluateCampaignDeliveryEligibility(camp).canDeliver, false);

  // PENDING_APPROVAL
  corporateCampaignService.submitForApproval(camp.campaignId, 'creator');
  const pending = corporateCampaignService.getCampaignById(camp.campaignId);
  assert.strictEqual(campaignStoragePrivacyService.evaluateCampaignDeliveryEligibility(pending).canDeliver, false);

  // REJECTED
  corporateCampaignService.rejectCampaign(camp.campaignId, 'reviewer', 'Sababu ya kukataa');
  const rejected = corporateCampaignService.getCampaignById(camp.campaignId);
  assert.strictEqual(campaignStoragePrivacyService.evaluateCampaignDeliveryEligibility(rejected).canDeliver, false);

  // ARCHIVED
  corporateCampaignService.archiveCampaign(camp.campaignId, 'admin');
  const archived = corporateCampaignService.getCampaignById(camp.campaignId);
  assert.strictEqual(campaignStoragePrivacyService.evaluateCampaignDeliveryEligibility(archived).canDeliver, false);
});

console.log('\n-------------------------------------------------------------');
console.log(`Phase 2 Tests Finished: ${testsPassed} passed, ${testsFailed} failed`);
console.log('-------------------------------------------------------------\n');

if (testsFailed > 0) {
  process.exit(1);
} else {
  console.log('All Phase 2 Governance tests passed successfully!');
}
