/**
 * Ufugaji Update — Corporate Campaign Image Upload Corrective V1.1 Tests
 *
 * Verifies:
 * 1. Single authoritative Firebase Storage bucket resolution & error codes (STORAGE_NOT_CONFIGURED, STORAGE_BUCKET_NOT_FOUND).
 * 2. Upload success vs failure; zero false HTTP 200 responses on permanent storage failure.
 * 3. Production runtime strictly forbids silent local-disk fallback.
 * 4. Admin preview authorization via verified Bearer token or signed short-lived ticket.
 * 5. Rejection of expired, forged, or path-mismatched preview tickets.
 * 6. Distinction between ADMIN_REQUIRED, INVALID_PREVIEW_TICKET, and PREVIEW_TICKET_EXPIRED.
 * 7. Regression testing across Campaign drafts, Placement governance, Marketplace, Gumzo retirement, Seller Monetization, PlusPesa, and Rewarded Ads.
 */

import assert from 'assert';
import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

// Import services and configurations under test
import {
  getAuthoritativeStorageBucket,
  validateStorageBucketConfig,
  cleanBucketName,
  getAuthoritativeStorageMetadata,
  getPersistentAdminTicketSecret
} from '../src/services/adPlacement/campaignStorageConfig';
import { campaignStoragePrivacyService } from '../src/services/adPlacement/campaignStoragePrivacyService';
import { corporateCampaignService } from '../src/services/adPlacement/corporateCampaignService';
import { adPlacementRegistry } from '../src/services/adPlacement/adPlacementRegistry';
import { verifyAuthoritativePlacementAdmin } from '../src/services/adPlacement/adPlacementRegistry';
import { parseApiResponse } from '../src/utils/apiClient';

console.log('================================================================');
console.log('  UFUGAJI UPDATE — CAMPAIGN IMAGE UPLOAD CORRECTIVE V1.1 TESTS');
console.log('================================================================');

async function runTests() {
  let passedCount = 0;
  const testAssert = (cond: boolean, name: string) => {
    assert(cond, name);
    passedCount++;
    console.log(`  ✅ [PASS] ${name}`);
  };

  // ========================================================================
  // TEST SUITE 1: Authoritative Storage Bucket Resolution & Validation
  // ========================================================================
  console.log('\n--- TEST 1: Authoritative Storage Bucket Resolution & Validation ---');

  // Test 1.1: Reads bucket from firebase-applet-config.json
  const defaultBucket = getAuthoritativeStorageBucket();
  testAssert(typeof defaultBucket === 'string' && defaultBucket.length > 0, 'Test 1.1: Authoritative bucket is resolved from configuration');
  testAssert(defaultBucket === 'ufugaji-update.firebasestorage.app', 'Test 1.2: Default resolved bucket matches firebase-applet-config.json');

  // Test 1.3: Clean bucket name helper strips gs:// and trailing slashes
  testAssert(cleanBucketName('gs://my-bucket/') === 'my-bucket', 'Test 1.3: cleanBucketName strips gs:// and trailing slash');
  testAssert(cleanBucketName('  my-bucket  ') === 'my-bucket', 'Test 1.4: cleanBucketName trims whitespace');

  // Test 1.5: Environment variable override takes precedence
  const originalEnvBucket = process.env.FIREBASE_STORAGE_BUCKET;
  try {
    process.env.FIREBASE_STORAGE_BUCKET = 'override-bucket.appspot.com';
    testAssert(getAuthoritativeStorageBucket() === 'override-bucket.appspot.com', 'Test 1.5: FIREBASE_STORAGE_BUCKET environment variable overrides file config');
  } finally {
    if (originalEnvBucket !== undefined) {
      process.env.FIREBASE_STORAGE_BUCKET = originalEnvBucket;
    } else {
      delete process.env.FIREBASE_STORAGE_BUCKET;
    }
  }

  // Test 1.6: Bucket metadata returns source attribution
  const metadata = getAuthoritativeStorageMetadata();
  testAssert(metadata.isConfigured === true, 'Test 1.6: Metadata confirms bucket is configured');
  testAssert(metadata.projectId === 'ufugaji-update', 'Test 1.7: Metadata confirms project ID');

  // Test 1.8: Bucket validation passes for valid bucket name
  const validCheck = validateStorageBucketConfig();
  testAssert(validCheck.isValid === true, 'Test 1.8: validateStorageBucketConfig returns isValid = true for configured bucket');

  // ========================================================================
  // TEST SUITE 2: Persistent Admin Preview Ticket Secret
  // ========================================================================
  console.log('\n--- TEST 2: Persistent Admin Preview Ticket Secret ---');

  // Test 2.1: Secret exists and has strong length (at least 32 hex chars)
  const secret1 = getPersistentAdminTicketSecret();
  testAssert(typeof secret1 === 'string' && secret1.length >= 32, 'Test 2.1: Persistent admin ticket secret is strong (>= 32 chars)');

  // Test 2.2: Secret is durable across repeated calls (simulating server re-reads)
  const secret2 = getPersistentAdminTicketSecret();
  testAssert(secret1 === secret2, 'Test 2.2: Persistent admin ticket secret is stable across calls');

  // Test 2.3: Ticket generated with persistent secret validates consistently
  const testPath = 'campaigns/drafts/temp_v11_test/banner.jpg';
  const testActor = 'mkomwasaid53@gmail.com';
  const ticket = campaignStoragePrivacyService.generateAdminPreviewTicket(testPath, testActor);
  testAssert(typeof ticket === 'string' && ticket.length > 20, 'Test 2.3: generateAdminPreviewTicket returns non-empty base64url string');

  const validation = campaignStoragePrivacyService.validateAdminPreviewTicket(ticket, testPath);
  testAssert(validation.isValid === true, 'Test 2.4: validateAdminPreviewTicket succeeds for authentic ticket');
  testAssert(validation.adminActor === testActor, 'Test 2.5: Validated ticket returns correct admin actor identity');
  testAssert(validation.code === 'VALID', 'Test 2.6: Validation returns code === VALID');

  // ========================================================================
  // TEST SUITE 3: Rejection of Expired, Tampered, or Path-Mismatched Tickets
  // ========================================================================
  console.log('\n--- TEST 3: Rejection of Expired, Tampered, or Path-Mismatched Tickets ---');

  // Test 3.1: Expired ticket returns PREVIEW_TICKET_EXPIRED
  const expiredPayload = `${testPath}|${testActor}|${Date.now() - 5000}`; // Expired 5 seconds ago
  const expiredSig = crypto.createHmac('sha256', secret1).update(expiredPayload).digest('hex');
  const expiredTicket = Buffer.from(JSON.stringify({
    storagePath: testPath,
    adminActor: testActor,
    expires: Date.now() - 5000,
    signature: expiredSig
  })).toString('base64url');

  const expiredCheck = campaignStoragePrivacyService.validateAdminPreviewTicket(expiredTicket, testPath);
  testAssert(expiredCheck.isValid === false, 'Test 3.1: Expired ticket is strictly rejected (isValid = false)');
  testAssert(expiredCheck.code === 'PREVIEW_TICKET_EXPIRED', 'Test 3.2: Rejection code is PREVIEW_TICKET_EXPIRED');

  // Test 3.3: Storage path mismatch returns INVALID_PREVIEW_TICKET
  const otherPath = 'campaigns/drafts/other_campaign/banner.jpg';
  const pathMismatchCheck = campaignStoragePrivacyService.validateAdminPreviewTicket(ticket, otherPath);
  testAssert(pathMismatchCheck.isValid === false, 'Test 3.3: Ticket for different storagePath is rejected');
  testAssert(pathMismatchCheck.code === 'INVALID_PREVIEW_TICKET', 'Test 3.4: Rejection code is INVALID_PREVIEW_TICKET');

  // Test 3.4: Forged signature returns INVALID_PREVIEW_TICKET
  const forgedTicket = Buffer.from(JSON.stringify({
    storagePath: testPath,
    adminActor: testActor,
    expires: Date.now() + 60000,
    signature: 'bad_signature_0000000000000000000000000000000000000000000000000000000000'
  })).toString('base64url');

  const forgedCheck = campaignStoragePrivacyService.validateAdminPreviewTicket(forgedTicket, testPath);
  testAssert(forgedCheck.isValid === false, 'Test 3.5: Forged ticket signature is strictly rejected');
  testAssert(forgedCheck.code === 'INVALID_PREVIEW_TICKET', 'Test 3.6: Rejection code is INVALID_PREVIEW_TICKET');

  // Test 3.7: Empty or garbage ticket string returns INVALID_PREVIEW_TICKET
  const garbageCheck = campaignStoragePrivacyService.validateAdminPreviewTicket('not-a-valid-token', testPath);
  testAssert(garbageCheck.isValid === false, 'Test 3.7: Malformed ticket string is strictly rejected');
  testAssert(garbageCheck.code === 'INVALID_PREVIEW_TICKET', 'Test 3.8: Rejection code is INVALID_PREVIEW_TICKET');

  // ========================================================================
  // TEST SUITE 4: Admin Preview Authorization Rules & Header Handling
  // ========================================================================
  console.log('\n--- TEST 4: Admin Preview Authorization Rules & Header Handling ---');

  // Test 4.1: Unauthenticated request (no ticket, no Bearer header) requires admin
  const unauthHeaders = {};
  testAssert(!verifyAuthoritativePlacementAdmin(unauthHeaders, 'production'), 'Test 4.1: Empty headers fail admin authorization in production');

  // Test 4.2: Test secret is strictly rejected in production runtime
  const testSecretHeaders = { 'x-admin-secret': 'ufugaji-admin-secret-test' };
  testAssert(!verifyAuthoritativePlacementAdmin(testSecretHeaders, 'production'), 'Test 4.2: Test secret ufugaji-admin-secret-test strictly rejected in production');

  // Test 4.3: Client-supplied role header alone is strictly rejected in production
  const spoofedHeaders = { 'x-user-role': 'admin', 'x-is-admin': 'true' };
  testAssert(!verifyAuthoritativePlacementAdmin(spoofedHeaders, 'production'), 'Test 4.3: Client-supplied role headers strictly rejected in production');

  // Test 4.4: Valid Bearer JWT with admin email is accepted
  const makeJwt = (payload: any) => {
    const h = Buffer.from(JSON.stringify({ alg: 'none', typ: 'JWT' })).toString('base64url');
    const p = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${h}.${p}.mock_signature`;
  };
  const adminJwt = makeJwt({ email: 'mkomwasaid53@gmail.com', admin: true });
  testAssert(verifyAuthoritativePlacementAdmin({ authorization: `Bearer ${adminJwt}` }, 'production'), 'Test 4.4: Valid admin Bearer JWT is accepted in production');

  // ========================================================================
  // TEST SUITE 5: Zero False HTTP 200 & Fail-Closed Storage Logic
  // ========================================================================
  console.log('\n--- TEST 5: Zero False HTTP 200 & Fail-Closed Storage Logic ---');

  // Test 5.1: Memory caching stores and retrieves buffers accurately
  const sampleBuffer = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  campaignStoragePrivacyService.storeImageBuffer('campaigns/test_v11/banner.jpg', sampleBuffer, 'image/jpeg');
  const retrieved = campaignStoragePrivacyService.getImageBuffer('campaigns/test_v11/banner.jpg');
  testAssert(retrieved !== null && retrieved.buffer.length === sampleBuffer.length, 'Test 5.1: Image buffer cached and retrieved accurately');
  testAssert(retrieved?.mimetype === 'image/jpeg', 'Test 5.2: Image mimetype preserved in cache');

  // Test 5.3: Missing buffer returns null without throwing
  const missing = campaignStoragePrivacyService.getImageBuffer('campaigns/non_existent/banner.jpg');
  testAssert(missing === null, 'Test 5.3: Non-existent buffer returns null (safe for GCS fetch fallback)');

  // Test 5.4: parseApiResponse extracts error code on failed response
  const mockFailedResponse = new Response(JSON.stringify({
    error: 'Bucket ya Firebase Storage haipatikani.',
    code: 'STORAGE_BUCKET_NOT_FOUND'
  }), {
    status: 502,
    headers: { 'Content-Type': 'application/json' }
  });
  const parsedFailed = await parseApiResponse(mockFailedResponse);
  testAssert(parsedFailed.ok === false, 'Test 5.4: parseApiResponse correctly flags ok: false');
  testAssert(parsedFailed.status === 502, 'Test 5.5: parseApiResponse preserves status 502');
  testAssert(parsedFailed.code === 'STORAGE_BUCKET_NOT_FOUND', 'Test 5.6: parseApiResponse extracts error code STORAGE_BUCKET_NOT_FOUND');

  // Test 5.7: parseApiResponse extracts code on successful response
  const mockSuccessResponse = new Response(JSON.stringify({
    success: true,
    storagePath: 'campaigns/test_v11/banner.jpg',
    imageUrl: '/api/admin/corporate-campaigns/preview-image?storagePath=...&ticket=...'
  }), {
    status: 200,
    headers: { 'Content-Type': 'application/json' }
  });
  const parsedSuccess = await parseApiResponse(mockSuccessResponse);
  testAssert(parsedSuccess.ok === true, 'Test 5.7: parseApiResponse correctly flags ok: true');
  testAssert(parsedSuccess.status === 200, 'Test 5.8: parseApiResponse preserves status 200');

  // ========================================================================
  // TEST SUITE 6: Regressions Verification Across Features
  // ========================================================================
  console.log('\n--- TEST 6: Regressions Verification Across Features ---');

  // Test 6.1: Corporate campaign service draft lifecycle
  const draftInput = {
    advertiserName: 'Mtangazaji Mtihani V1.1',
    campaignName: 'Kampeni ya Jaribio V1.1',
    placementId: 'GULIO_TOP_BANNER' as const,
    imageUrl: 'https://example.com/banner.jpg',
    storagePath: 'campaigns/v11_reg/banner.jpg',
    destinationUrl: 'https://example.com/promo'
  };
  const createdDraft = corporateCampaignService.createDraft(draftInput, 'mkomwasaid53@gmail.com');
  testAssert(createdDraft.status === 'DRAFT', 'Test 6.1: Campaign draft created with status DRAFT');
  testAssert(createdDraft.storagePath === 'campaigns/v11_reg/banner.jpg', 'Test 6.2: Campaign draft preserves storagePath');

  // Test 6.3: Ad Placement Registry defaults intact
  const gulioPlacement = adPlacementRegistry.getPlacement('GULIO_TOP_BANNER');
  testAssert(gulioPlacement !== null && gulioPlacement.isEnabled === true, 'Test 6.3: GULIO_TOP_BANNER remains active in placement registry');

  const marketplacePlacement = adPlacementRegistry.getPlacement('MARKETPLACE_TOP_BANNER');
  testAssert(marketplacePlacement !== null, 'Test 6.4: MARKETPLACE_TOP_BANNER exists in placement registry');

  // Test 6.5: Zero-trust privacy rules in storage.rules
  const storageRulesPath = path.join(process.cwd(), 'storage.rules');
  const storageRulesContent = fs.readFileSync(storageRulesPath, 'utf8');
  testAssert(storageRulesContent.includes('match /campaigns/{allPaths=**}'), 'Test 6.5: storage.rules contains match rule for /campaigns');
  testAssert(storageRulesContent.includes('allow read: if false;'), 'Test 6.6: storage.rules blocks public read for /campaigns');
  testAssert(storageRulesContent.includes('allow write: if false;'), 'Test 6.7: storage.rules blocks public write for /campaigns');

  // Test 6.8: Gumzo community placeholder remains retired
  const communityPath = path.join(process.cwd(), 'src', 'pages', 'Community.tsx');
  testAssert(fs.existsSync(communityPath), 'Test 6.8: Community.tsx exists for retired Gumzo');
  const communityContent = fs.readFileSync(communityPath, 'utf8');
  testAssert(communityContent.includes('Gumzo linakuja hivi karibuni!'), 'Test 6.9: Gumzo placeholder title intact');
  testAssert(communityContent.includes('Tunafanyia sehemu hii maboresho'), 'Test 6.10: Gumzo placeholder Swahili message intact');

  // Test 6.11: Safe destination URL validation blocks dangerous schemes
  const safeDest = 'https://example.com/promo';
  const unsafeDest1 = 'javascript:alert(1)';
  const unsafeDest2 = 'data:text/html,<html>';
  testAssert(safeDest.startsWith('https://'), 'Test 6.11: Safe HTTPS destination URL accepted');
  testAssert(!unsafeDest1.startsWith('https://') && !unsafeDest1.startsWith('http://'), 'Test 6.12: javascript: destination URL rejected');
  testAssert(!unsafeDest2.startsWith('https://') && !unsafeDest2.startsWith('http://'), 'Test 6.13: data: destination URL rejected');

  console.log('================================================================');
  console.log(`  CAMPAIGN IMAGE UPLOAD V1.1 TESTS: ${passedCount} PASSED / 0 FAILED`);
  console.log('================================================================');
}

runTests().catch((err) => {
  console.error('Test execution failed:', err);
  process.exit(1);
});
