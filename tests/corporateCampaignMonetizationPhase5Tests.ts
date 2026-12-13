/**
 * ============================================================================
 * UFUGAJI UPDATE — CORPORATE CAMPAIGN MANAGEMENT V1.0
 * PHASE 5: MONETIZATION, PRICING, INVOICING, PLUSPESA & GOVERNANCE TEST SUITE
 * ============================================================================
 */

import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import {
  corporateCampaignService,
  initCorporateCampaignStorage,
} from '../src/services/adPlacement/corporateCampaignService';
import {
  campaignRotationAndTrackingService,
  initCampaignTrackingStorage,
  GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED,
} from '../src/services/adPlacement/campaignRotationAndTrackingService';
import {
  campaignMonetizationService,
  initCampaignMonetizationStorage,
  CampaignMonetizationError,
  validateCampaignPricingConfig,
  isValidInvoiceStatusTransition,
  DEFAULT_CAMPAIGN_PRICING_CONFIG,
} from '../src/services/adPlacement/campaignMonetizationService';
import { PlusPesaPaymentProvider } from '../src/services/payment/plusPesaPaymentProvider';
import { MockPaymentProvider } from '../src/services/payment/mockPaymentProvider';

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

async function assertThrowsMonetizationError(
  fn: () => unknown | Promise<unknown>,
  expectedCode: string,
  expectedStatus: number,
  message: string
) {
  try {
    await fn();
    console.error(`  ❌ FAIL: ${message} (Expected ${expectedCode}, but succeeded)`);
    failed++;
  } catch (err: any) {
    if (
      err instanceof CampaignMonetizationError &&
      err.code === expectedCode &&
      err.statusCode === expectedStatus
    ) {
      console.log(`  ✅ PASS: ${message} (${err.code} / HTTP ${err.statusCode})`);
      passed++;
    } else {
      console.error(
        `  ❌ FAIL: ${message} (Got code=${err?.code}, status=${err?.statusCode}, msg=${err?.message})`
      );
      failed++;
    }
  }
}

function resetAllPhase5State() {
  initCorporateCampaignStorage(fs, path);
  corporateCampaignService.resetForTesting();
  initCampaignTrackingStorage(fs, path);
  campaignRotationAndTrackingService.resetForTesting();
  initCampaignMonetizationStorage(fs, path);
  campaignMonetizationService.resetForTesting();
}

async function runPhase5MonetizationTests() {
  console.log('========================================================================');
  console.log('CORPORATE CAMPAIGN MANAGEMENT — PHASE 5: MONETIZATION & GOVERNANCE TESTS');
  console.log('========================================================================\n');

  resetAllPhase5State();

  const nowMs = Date.now();
  const yesterdayIso = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
  const nextMonthIso = new Date(nowMs + 30 * 24 * 60 * 60 * 1000).toISOString();

  const adminActor = {
    uid: 'admin-finance-1',
    email: 'admin@ufugaji.co.tz',
    isAdmin: true,
  };

  const companyAActor = {
    uid: 'company-a-owner-uid',
    email: 'finance@companya.co.tz',
    isAdmin: false,
  };

  const companyBActor = {
    uid: 'company-b-owner-uid',
    email: 'billing@companyb.co.tz',
    isAdmin: false,
  };

  try {
    // =========================================================================
    // 1. PRICING CALCULATION, VERSION SNAPSHOTS & INVALID CONFIG VALIDATION
    // =========================================================================
    console.log('--- 1. Pricing Calculation, Version Snapshots & Config Validation ---');

    const initialPricing = campaignMonetizationService.getPricingConfig();
    assert(
      initialPricing.pricingVersion === 1 &&
        initialPricing.versionTag === 'PV-1' &&
        initialPricing.currency === 'TZS' &&
        initialPricing.unitRepresentation === 'INTEGER_TZS',
      '1.1 Default pricing config is PV-1 with currency TZS and INTEGER_TZS representation'
    );

    const fixedSnap = campaignMonetizationService.calculatePriceSnapshot({
      placementId: 'GULIO_TOP_BANNER',
      pricingModel: 'FIXED_PACKAGE',
      packageId: 'PKG_GULIO_7D',
    });
    assert(
      fixedSnap.totalAmountTzs === 50000 &&
        fixedSnap.currency === 'TZS' &&
        fixedSnap.isSandboxOnlyPricing === false &&
        fixedSnap.pricingVersion === 1,
      '1.2 FIXED_PACKAGE snapshot accurately computes 50,000 TZS for PKG_GULIO_7D'
    );

    const cpmSnap = campaignMonetizationService.calculatePriceSnapshot({
      placementId: 'GULIO_TOP_BANNER',
      pricingModel: 'CPM',
      targetImpressions: 10000,
    });
    assert(
      cpmSnap.totalAmountTzs === 50000 &&
        cpmSnap.isSandboxOnlyPricing === true &&
        cpmSnap.publicDeliveryEnabledAtCapture === false,
      '1.3 CPM snapshot computes 10,000 impressions * 5,000/1k = 50,000 TZS and marks isSandboxOnlyPricing=true while public delivery is disabled'
    );

    const cpcSnap = campaignMonetizationService.calculatePriceSnapshot({
      placementId: 'MARKETPLACE_TOP_BANNER',
      pricingModel: 'CPC',
      targetClicks: 100,
    });
    assert(
      cpcSnap.totalAmountTzs === 20000 && cpcSnap.isSandboxOnlyPricing === true,
      '1.4 CPC snapshot computes 100 clicks * 200 TZS = 20,000 TZS and marks isSandboxOnlyPricing=true'
    );

    // Invalid pricing config checks
    const fractionalConfigCheck = validateCampaignPricingConfig({
      ...DEFAULT_CAMPAIGN_PRICING_CONFIG,
      cpmRateTzsPerThousand: {
        GULIO_TOP_BANNER: 5000.5, // fractional TZS not allowed
        MARKETPLACE_TOP_BANNER: 4000,
      },
    });
    assert(
      fractionalConfigCheck.isValid === false,
      '1.5 Fractional TZS amounts in pricing config are rejected'
    );

    const wrongCurrencyCheck = validateCampaignPricingConfig({
      ...DEFAULT_CAMPAIGN_PRICING_CONFIG,
      currency: 'USD' as any,
    });
    assert(
      wrongCurrencyCheck.isValid === false,
      '1.6 Non-TZS currency in pricing config is rejected'
    );

    // Non-admin cannot update pricing
    await assertThrowsMonetizationError(
      () =>
        campaignMonetizationService.updatePricingConfig(companyAActor, {
          cpmRateTzsPerThousand: { GULIO_TOP_BANNER: 6000, MARKETPLACE_TOP_BANNER: 4500 },
        }),
      'ADMIN_REQUIRED',
      403,
      '1.7 Non-admin user is blocked from updating pricing config with 403 ADMIN_REQUIRED'
    );

    // Create a campaign & invoice under PV-1 BEFORE admin updates pricing to PV-2
    const campA1 = corporateCampaignService.createDraft(
      {
        campaignName: 'Company A Seed Campaign',
        advertiserName: 'Company A Seeds Ltd',
        advertiserId: 'adv-company-a',
        advertiserOwnerUid: companyAActor.uid,
        advertiserEmail: companyAActor.email,
        placementId: 'GULIO_TOP_BANNER',
        imageUrl: 'https://ufugaji.co.tz/banners/a1.png',
        storagePath: 'campaigns/a1/banner.png',
        destinationUrl: 'https://companya.co.tz/seeds',
        startDate: yesterdayIso,
        endDate: nextMonthIso,
      },
      adminActor.uid
    );

    const { invoice: invPv1 } = campaignMonetizationService.createCampaignInvoice({
      actor: companyAActor,
      campaignId: campA1.campaignId,
      pricingModel: 'CPM',
      targetImpressions: 10000,
      idempotencyKey: 'idemp_pv1_a1',
    });

    // Admin updates pricing to PV-2
    const updatedPricingPv2 = campaignMonetizationService.updatePricingConfig(adminActor, {
      cpmRateTzsPerThousand: {
        GULIO_TOP_BANNER: 8000,
        MARKETPLACE_TOP_BANNER: 6000,
      },
      changeReason: 'Marekebisho ya viwango vya CPM Q2',
    });

    assert(
      updatedPricingPv2.pricingVersion === 2 && updatedPricingPv2.versionTag === 'PV-2',
      '1.8 Admin pricing update increments pricingVersion to 2 (PV-2)'
    );

    const reloadedInvPv1 = campaignMonetizationService.getInvoiceByIdForActor(
      companyAActor,
      invPv1.invoiceId
    );
    assert(
      reloadedInvPv1.priceSnapshot.pricingVersion === 1 &&
        reloadedInvPv1.priceSnapshot.versionTag === 'PV-1' &&
        reloadedInvPv1.amountTzs === 50000,
      '1.9 Existing invoice preserves its immutable PV-1 price snapshot (50,000 TZS) after pricing config updates to PV-2'
    );

    // =========================================================================
    // 2. INVOICE LIFECYCLE, IDEMPOTENCY & INVALID STATE TRANSITIONS
    // =========================================================================
    console.log('\n--- 2. Invoice Lifecycle, Idempotency & State Machine ---');

    // Idempotent duplicate invoice creation
    const { invoice: invPv1Dup, isIdempotentDuplicate } =
      campaignMonetizationService.createCampaignInvoice({
        actor: companyAActor,
        campaignId: campA1.campaignId,
        pricingModel: 'CPM',
        targetImpressions: 10000,
        idempotencyKey: 'idemp_pv1_a1',
      });
    assert(
      isIdempotentDuplicate === true && invPv1Dup.invoiceId === invPv1.invoiceId,
      '2.1 Repeating createCampaignInvoice with same idempotencyKey returns existing invoice without duplicating'
    );

    assert(
      isValidInvoiceStatusTransition('DRAFT', 'PENDING_PAYMENT') === true &&
        isValidInvoiceStatusTransition('PENDING_PAYMENT', 'PAID') === true &&
        isValidInvoiceStatusTransition('PAID', 'REFUNDED') === true &&
        isValidInvoiceStatusTransition('PAID', 'DRAFT') === false &&
        isValidInvoiceStatusTransition('CANCELLED', 'PAID') === false &&
        isValidInvoiceStatusTransition('REFUNDED', 'PAID') === false &&
        isValidInvoiceStatusTransition('DRAFT', 'REFUNDED') === false,
      '2.2 Invoice state transition matrix strictly allows valid transitions and forbids illegal transitions'
    );

    // Cannot refund a DRAFT invoice
    await assertThrowsMonetizationError(
      () =>
        campaignMonetizationService.refundInvoice({
          actor: adminActor,
          invoiceId: invPv1.invoiceId,
          reason: 'Invalid refund on draft',
        }),
      'INVALID_INVOICE_TRANSITION',
      400,
      '2.3 Attempting to refund a DRAFT invoice is rejected with 400 INVALID_INVOICE_TRANSITION'
    );

    // Cancel the sandbox CPM invoice so we can test CANCELLED terminal state
    const cancelledInv = campaignMonetizationService.cancelInvoice({
      actor: companyAActor,
      invoiceId: invPv1.invoiceId,
      reason: 'Kubadilisha kwenda FIXED_PACKAGE',
    });
    assert(
      cancelledInv.status === 'CANCELLED',
      '2.4 Unpaid DRAFT invoice can be cancelled cleanly'
    );

    await assertThrowsMonetizationError(
      () =>
        campaignMonetizationService.initiateInvoicePayment({
          actor: companyAActor,
          invoiceId: invPv1.invoiceId,
          customerPhone: '0754123456',
          sandboxTestMode: true,
        }),
      'INVALID_INVOICE_TRANSITION',
      400,
      '2.5 Attempting to initiate payment on a CANCELLED invoice is rejected with 400 INVALID_INVOICE_TRANSITION'
    );

    // =========================================================================
    // 3. SANDBOX CPM/CPC PROTECTION (CANNOT GENERATE REAL CHARGES)
    // =========================================================================
    console.log('\n--- 3. Sandbox CPM/CPC Protection While Public Delivery is Disabled ---');

    const { invoice: cpmInvoiceForLiveTest } =
      campaignMonetizationService.createCampaignInvoice({
        actor: companyAActor,
        campaignId: campA1.campaignId,
        pricingModel: 'CPM',
        targetImpressions: 20000,
        idempotencyKey: 'idemp_cpm_live_block',
      });

    await assertThrowsMonetizationError(
      () =>
        campaignMonetizationService.initiateInvoicePayment({
          actor: companyAActor,
          invoiceId: cpmInvoiceForLiveTest.invoiceId,
          customerPhone: '0754123456',
          providerName: 'PLUSPESA',
          sandboxTestMode: false,
        }),
      'SANDBOX_PRICING_MODEL_CHARGE_BLOCKED',
      400,
      '3.1 Initiating a real/live PlusPesa charge for a CPM invoice while public delivery is disabled is blocked with SANDBOX_PRICING_MODEL_CHARGE_BLOCKED'
    );

    await assertThrowsMonetizationError(
      () =>
        campaignMonetizationService.createCampaignInvoice({
          actor: companyAActor,
          campaignId: campA1.campaignId,
          pricingModel: 'CPC',
          targetClicks: 100,
          rawClientBody: { billFromSandboxEvents: true },
        }),
      'SANDBOX_PRICING_MODEL_CHARGE_BLOCKED',
      400,
      '3.2 Attempting to generate real charges from sandbox tracking events (billFromSandboxEvents=true) is blocked'
    );

    // Cancel that CPM test invoice
    campaignMonetizationService.cancelInvoice({
      actor: companyAActor,
      invoiceId: cpmInvoiceForLiveTest.invoiceId,
      reason: 'Done testing CPM block',
    });

    // =========================================================================
    // 4. CLIENT SPOOFING REJECTION & COMPANY ISOLATION (ANTI-IDOR)
    // =========================================================================
    console.log('\n--- 4. Client Spoofing Rejection & Company Isolation (Anti-IDOR) ---');

    await assertThrowsMonetizationError(
      () =>
        campaignMonetizationService.createCampaignInvoice({
          actor: companyAActor,
          campaignId: campA1.campaignId,
          pricingModel: 'FIXED_PACKAGE',
          packageId: 'PKG_GULIO_7D',
          rawClientBody: { status: 'PAID' },
        }),
      'CLIENT_SPOOFING_REJECTED',
      400,
      '4.1 Client attempting to set status="PAID" is rejected with 400 CLIENT_SPOOFING_REJECTED'
    );

    await assertThrowsMonetizationError(
      () =>
        campaignMonetizationService.createCampaignInvoice({
          actor: companyAActor,
          campaignId: campA1.campaignId,
          pricingModel: 'FIXED_PACKAGE',
          packageId: 'PKG_GULIO_7D',
          rawClientBody: { amountTzs: 100 },
        }),
      'CLIENT_SPOOFING_REJECTED',
      400,
      '4.2 Client attempting to override amountTzs=100 is rejected with 400 CLIENT_SPOOFING_REJECTED'
    );

    await assertThrowsMonetizationError(
      () =>
        campaignMonetizationService.createCampaignInvoice({
          actor: companyAActor,
          campaignId: campA1.campaignId,
          pricingModel: 'FIXED_PACKAGE',
          packageId: 'PKG_GULIO_7D',
          rawClientBody: { providerReference: 'FAKE_PLUSPESA_REF_999' },
        }),
      'CLIENT_SPOOFING_REJECTED',
      400,
      '4.3 Client attempting to inject providerReference is rejected with 400 CLIENT_SPOOFING_REJECTED'
    );

    await assertThrowsMonetizationError(
      () =>
        campaignMonetizationService.createCampaignInvoice({
          actor: companyAActor,
          campaignId: campA1.campaignId,
          pricingModel: 'FIXED_PACKAGE',
          packageId: 'PKG_GULIO_7D',
          rawClientBody: { currency: 'USD' },
        }),
      'CURRENCY_MISMATCH',
      400,
      '4.4 Client attempting to pass currency="USD" is rejected with 400 CURRENCY_MISMATCH'
    );

    // Company B creates its own campaign
    const campB1 = corporateCampaignService.createDraft(
      {
        campaignName: 'Company B Tractor Promo',
        advertiserName: 'Company B Tractors Ltd',
        advertiserId: 'adv-company-b',
        advertiserOwnerUid: companyBActor.uid,
        advertiserEmail: companyBActor.email,
        placementId: 'GULIO_TOP_BANNER',
        imageUrl: 'https://ufugaji.co.tz/banners/b1.png',
        storagePath: 'campaigns/b1/banner.png',
        destinationUrl: 'https://companyb.co.tz/tractors',
        startDate: yesterdayIso,
        endDate: nextMonthIso,
      },
      adminActor.uid
    );

    const { invoice: invB1 } = campaignMonetizationService.createCampaignInvoice({
      actor: companyBActor,
      campaignId: campB1.campaignId,
      pricingModel: 'FIXED_PACKAGE',
      packageId: 'PKG_GULIO_30D',
      idempotencyKey: 'idemp_b1_fixed',
    });

    // Company A tries to view, pay, or create an invoice for Company B's campaign
    await assertThrowsMonetizationError(
      () =>
        campaignMonetizationService.createCampaignInvoice({
          actor: companyAActor,
          campaignId: campB1.campaignId,
          pricingModel: 'FIXED_PACKAGE',
          packageId: 'PKG_GULIO_7D',
        }),
      'COMPANY_OWNERSHIP_DENIED',
      403,
      '4.5 Company A attempting to create an invoice for Company B campaign is blocked with 403 COMPANY_OWNERSHIP_DENIED'
    );

    await assertThrowsMonetizationError(
      () => campaignMonetizationService.getInvoiceByIdForActor(companyAActor, invB1.invoiceId),
      'COMPANY_OWNERSHIP_DENIED',
      403,
      '4.6 Company A attempting to read Company B invoice is blocked with 403 COMPANY_OWNERSHIP_DENIED'
    );

    await assertThrowsMonetizationError(
      () =>
        campaignMonetizationService.initiateInvoicePayment({
          actor: companyAActor,
          invoiceId: invB1.invoiceId,
          customerPhone: '0754123456',
          sandboxTestMode: true,
        }),
      'COMPANY_OWNERSHIP_DENIED',
      403,
      '4.7 Company A attempting to pay Company B invoice is blocked with 403 COMPANY_OWNERSHIP_DENIED'
    );

    const overviewA = campaignMonetizationService.getCompanyBillingOverview({
      actor: companyAActor,
    });
    assert(
      overviewA.invoices.every((i) => i.campaignId === campA1.campaignId),
      '4.8 Company A billing overview returns ONLY Company A invoices and zero Company B invoices'
    );

    // =========================================================================
    // 5. PLUSPESA WEBHOOK SIGNATURE, RETRIES, DUPLICATE & OUT-OF-ORDER EVENTS
    // =========================================================================
    console.log(
      '\n--- 5. Webhook Signature Verification, Retries, Duplicate & Out-of-Order Callbacks ---'
    );

    const { invoice: invA1Fixed } = campaignMonetizationService.createCampaignInvoice({
      actor: companyAActor,
      campaignId: campA1.campaignId,
      pricingModel: 'FIXED_PACKAGE',
      packageId: 'PKG_GULIO_7D',
      idempotencyKey: 'idemp_a1_fixed_7d',
    });

    // Initiate payment using MOCK_PROVIDER
    const payInit1 = await campaignMonetizationService.initiateInvoicePayment({
      actor: companyAActor,
      invoiceId: invA1Fixed.invoiceId,
      customerPhone: '0754123456',
      providerName: 'MOCK_PROVIDER',
      sandboxTestMode: true,
    });

    assert(
      payInit1.invoice.status === 'PENDING_PAYMENT' && payInit1.invoice.paidAt === null,
      '5.1 Payment initiation places invoice in PENDING_PAYMENT and never immediately marks PAID'
    );

    const mockProvider = campaignMonetizationService.getProvider(
      'MOCK_PROVIDER'
    ) as MockPaymentProvider;

    // 5.2 Invalid webhook signature is rejected
    mockProvider.setVerificationFailure(true);
    const badSigResult = await campaignMonetizationService.processPaymentWebhook({
      providerName: 'MOCK_PROVIDER',
      payload: {
        external_id: payInit1.invoice.externalId,
        reference: payInit1.invoice.providerReference,
        status: 'SUCCESS',
        amount: 50000,
        currency: 'TZS',
      },
    });
    mockProvider.setVerificationFailure(false);

    assert(
      badSigResult.success === false &&
        badSigResult.errorCode === 'SIGNATURE_VERIFICATION_FAILED',
      '5.2 Webhook with invalid signature is rejected with SIGNATURE_VERIFICATION_FAILED'
    );

    // Also verify real HMAC-SHA256 signature rejection on PlusPesaPaymentProvider
    const testPlusPesa = new PlusPesaPaymentProvider({
      publicKey: 'pk_test_111',
      secretKey: 'sk_test_222',
      callbackSecret: 'whsec_test_corporate_secret_999',
      baseUrl: 'https://app.pluspesa.com/api/v1',
      environment: 'sandbox',
    });
    const rawWebhookJson = JSON.stringify({
      uuid: 'pp-uuid-corp-50000',
      reference: 'PP_REF_CORP_50000',
      external_id: payInit1.invoice.externalId,
      status: 'SUCCESS',
      amount: 50000,
      currency: 'TZS',
      provider: 'Mpesa',
    });
    const forgedHmac = crypto
      .createHmac('sha256', 'wrong_secret_key')
      .update(rawWebhookJson)
      .digest('hex');
    const plusPesaForgedVerify = await testPlusPesa.verifyPaymentCallback(
      JSON.parse(rawWebhookJson),
      { 'x-pluspesa-signature': forgedHmac },
      rawWebhookJson
    );
    assert(
      plusPesaForgedVerify.isValid === false &&
        plusPesaForgedVerify.providerStatus === 'SIGNATURE_MISMATCH',
      '5.3 PlusPesa HMAC-SHA256 verification rejects forged x-pluspesa-signature'
    );

    const validHmac = crypto
      .createHmac('sha256', 'whsec_test_corporate_secret_999')
      .update(rawWebhookJson)
      .digest('hex');
    const plusPesaValidVerify = await testPlusPesa.verifyPaymentCallback(
      JSON.parse(rawWebhookJson),
      { 'x-pluspesa-signature': validHmac },
      rawWebhookJson
    );
    assert(
      plusPesaValidVerify.isValid === true && plusPesaValidVerify.normalizedStatus === 'SUCCESS',
      '5.4 PlusPesa HMAC-SHA256 verification accepts authentic x-pluspesa-signature'
    );

    // 5.5 Simulate initial FAILED payment callback -> then retry -> then SUCCESS
    mockProvider.setTransactionStatus(payInit1.invoice.providerReference!, 'FAILED');
    const failedWhResult = await campaignMonetizationService.processPaymentWebhook({
      providerName: 'MOCK_PROVIDER',
      payload: {
        external_id: payInit1.invoice.externalId,
        reference: payInit1.invoice.providerReference,
        status: 'FAILED',
        amount: 50000,
        currency: 'TZS',
      },
    });
    assert(
      failedWhResult.success === true && failedWhResult.invoice?.status === 'FAILED',
      '5.5 Failed payment callback transitions invoice to FAILED'
    );

    // Retry payment initiation on FAILED invoice
    const retryInit = await campaignMonetizationService.initiateInvoicePayment({
      actor: companyAActor,
      invoiceId: invA1Fixed.invoiceId,
      customerPhone: '0754123456',
      providerName: 'MOCK_PROVIDER',
      sandboxTestMode: true,
    });
    assert(
      retryInit.invoice.status === 'PENDING_PAYMENT',
      '5.6 Retrying payment on a FAILED invoice transitions it back to PENDING_PAYMENT'
    );

    // Amount mismatch callback is rejected
    mockProvider.setTransactionStatus(retryInit.invoice.providerReference!, 'SUCCESS');
    const wrongAmountWh = await campaignMonetizationService.processPaymentWebhook({
      providerName: 'MOCK_PROVIDER',
      payload: {
        external_id: retryInit.invoice.externalId,
        reference: retryInit.invoice.providerReference,
        status: 'SUCCESS',
        amount: 1000, // Spoofed smaller amount (expected 50,000)
        currency: 'TZS',
      },
    });
    assert(
      wrongAmountWh.success === false && wrongAmountWh.errorCode === 'AMOUNT_MISMATCH',
      '5.7 Webhook with mismatched amount (1,000 vs 50,000 TZS) is rejected with AMOUNT_MISMATCH'
    );

    // Valid SUCCESS callback (with provider status cross-verified as SUCCESS)
    const successWh = await campaignMonetizationService.processPaymentWebhook({
      providerName: 'MOCK_PROVIDER',
      payload: {
        external_id: retryInit.invoice.externalId,
        reference: retryInit.invoice.providerReference,
        status: 'SUCCESS',
        amount: 50000,
        currency: 'TZS',
      },
    });
    assert(
      successWh.success === true &&
        successWh.isDuplicate === false &&
        successWh.invoice?.status === 'PAID' &&
        typeof successWh.invoice?.receiptNumber === 'string' &&
        successWh.invoice?.verifiedBySource === 'WEBHOOK_MOCK_PROVIDER',
      '5.8 Verified SUCCESS callback transitions invoice to PAID and issues receipt number'
    );

    // Duplicate callback protection
    const ledgerCountAfterFirstPaid = campaignMonetizationService.getAdminMonetizationOverview({
      actor: adminActor,
    }).settlementLedger.length;

    const dupWh = await campaignMonetizationService.processPaymentWebhook({
      providerName: 'MOCK_PROVIDER',
      payload: {
        external_id: retryInit.invoice.externalId,
        reference: retryInit.invoice.providerReference,
        status: 'SUCCESS',
        amount: 50000,
        currency: 'TZS',
      },
    });
    const ledgerCountAfterDup = campaignMonetizationService.getAdminMonetizationOverview({
      actor: adminActor,
    }).settlementLedger.length;

    assert(
      dupWh.success === true &&
        dupWh.isDuplicate === true &&
        ledgerCountAfterDup === ledgerCountAfterFirstPaid,
      '5.9 Duplicate SUCCESS webhook is idempotent (isDuplicate=true) and creates zero duplicate ledger entries'
    );

    // Out-of-order late FAILED callback after invoice is already PAID
    const outOfOrderWh = await campaignMonetizationService.processPaymentWebhook({
      providerName: 'MOCK_PROVIDER',
      payload: {
        external_id: retryInit.invoice.externalId,
        reference: retryInit.invoice.providerReference,
        status: 'FAILED',
        amount: 50000,
        currency: 'TZS',
      },
    });
    assert(
      outOfOrderWh.success === true &&
        outOfOrderWh.isOutOfOrderIgnored === true &&
        outOfOrderWh.invoice?.status === 'PAID',
      '5.10 Out-of-order late FAILED callback is safely ignored and never downgrades a PAID invoice'
    );

    // =========================================================================
    // 6. APPROVAL & PAYMENT COORDINATION (INDEPENDENCE + DELIVERY GATE)
    // =========================================================================
    console.log('\n--- 6. Approval & Payment Coordination + Global Public Delivery Gate ---');

    // 6.1 Paid campaign (campA1) is still in DRAFT because payment does NOT auto-approve!
    const campA1AfterPay = corporateCampaignService.getCampaignById(campA1.campaignId)!;
    assert(
      campA1AfterPay.status === 'DRAFT',
      '6.1 Paying an invoice NEVER automatically approves the campaign (campA1 remains DRAFT)'
    );

    const evalPaidButUnapproved = campaignRotationAndTrackingService.evaluateCampaignEligibility(
      campA1AfterPay,
      'GULIO_TOP_BANNER'
    );
    assert(
      evalPaidButUnapproved.isEligible === false &&
        evalPaidButUnapproved.reasonCode === 'STATUS_NOT_APPROVED',
      '6.2 Paid but unapproved campaign is ineligible for delivery (STATUS_NOT_APPROVED)'
    );

    // 6.3 Approve Company B's campaign (campB1), which has an UNPAID invoice (invB1 in DRAFT)
    corporateCampaignService.submitForApproval(
      campB1.campaignId,
      adminActor.uid,
      adminActor.email,
      'Submit B1'
    );
    const { campaign: approvedCampB1 } = corporateCampaignService.approveCampaign(
      campB1.campaignId,
      adminActor.uid,
      adminActor.email,
      'Approve B1'
    );

    const invB1AfterApprove = campaignMonetizationService.getInvoiceByIdForActor(
      companyBActor,
      invB1.invoiceId
    );
    assert(
      approvedCampB1.status === 'APPROVED' && invB1AfterApprove.status === 'DRAFT',
      '6.3 Approving a campaign NEVER automatically marks its invoice as PAID (invB1 remains DRAFT)'
    );

    const evalApprovedButUnpaid = campaignRotationAndTrackingService.evaluateCampaignEligibility(
      approvedCampB1,
      'GULIO_TOP_BANNER'
    );
    assert(
      evalApprovedButUnpaid.isEligible === false &&
        evalApprovedButUnpaid.reasonCode === 'PAYMENT_REQUIRED_NOT_PAID',
      '6.4 Approved campaign with unpaid invoice is blocked from delivery with PAYMENT_REQUIRED_NOT_PAID'
    );

    // 6.5 Now submit and approve campA1 (which already has a verified PAID invoice!)
    corporateCampaignService.submitForApproval(
      campA1.campaignId,
      adminActor.uid,
      adminActor.email,
      'Submit A1'
    );
    const { campaign: approvedAndPaidCampA1 } = corporateCampaignService.approveCampaign(
      campA1.campaignId,
      adminActor.uid,
      adminActor.email,
      'Approve A1'
    );

    const evalApprovedAndPaid = campaignRotationAndTrackingService.evaluateCampaignEligibility(
      approvedAndPaidCampA1,
      'GULIO_TOP_BANNER'
    );
    assert(
      evalApprovedAndPaid.isEligible === true && evalApprovedAndPaid.reasonCode === 'ELIGIBLE',
      '6.5 Campaign that is BOTH Approved AND Paid satisfies all eligibility checks in test resolver (ELIGIBLE)'
    );

    // 6.6 Global public delivery kill switch remains strictly enforced even for Approved + Paid campaign
    const publicResolveAttempt = campaignRotationAndTrackingService.resolveCampaignForPlacement({
      placementId: 'GULIO_TOP_BANNER',
      isolatedTestMode: false,
      rawSessionId: 'public_visitor_session_1',
    });
    assert(
      GLOBAL_PUBLIC_CAMPAIGN_DELIVERY_ENABLED === false &&
        publicResolveAttempt.hasCampaign === false &&
        publicResolveAttempt.reasonCode === 'PUBLIC_DELIVERY_DISABLED',
      '6.6 Public delivery remains globally disabled (PUBLIC_DELIVERY_DISABLED) even when a campaign is both PAID and APPROVED'
    );

    // =========================================================================
    // 7. IMMUTABLE SETTLEMENT LEDGER, REFUNDS & PAYOUT BLOCK
    // =========================================================================
    console.log('\n--- 7. Immutable Settlement Ledger, Refunds & Payout Policy ---');

    await assertThrowsMonetizationError(
      () => campaignMonetizationService.initiateAdvertiserPayout(),
      'PAYOUT_NOT_SUPPORTED_IN_COMMERCIAL_MODEL',
      400,
      '7.1 Initiating an automated advertiser payout is blocked (PAYOUT_NOT_SUPPORTED_IN_COMMERCIAL_MODEL)'
    );

    const govAuditsBeforeRefund = corporateCampaignService.getAuditHistory(
      campA1.campaignId
    ).length;

    const refundedInv = campaignMonetizationService.refundInvoice({
      actor: adminActor,
      invoiceId: invA1Fixed.invoiceId,
      reason: 'Jaribio la kurejesha malipo kwa idhini ya msimamizi',
    });

    const govAuditsAfterRefund = corporateCampaignService.getAuditHistory(
      campA1.campaignId
    ).length;

    assert(
      refundedInv.status === 'REFUNDED' && govAuditsBeforeRefund === govAuditsAfterRefund,
      '7.2 Admin refund transitions invoice to REFUNDED and keeps campaign governance audit log completely separate'
    );

    const adminOverview = campaignMonetizationService.getAdminMonetizationOverview({
      actor: adminActor,
    });
    const refundLedgerEntry = adminOverview.settlementLedger.find(
      (e) => e.invoiceId === invA1Fixed.invoiceId && e.entryType === 'REFUND_RECORDED'
    );

    assert(
      refundLedgerEntry !== undefined &&
        refundLedgerEntry.amountOwedToAdvertiserTzs === 50000 &&
        refundLedgerEntry.realPayoutExecuted === false &&
        refundLedgerEntry.settlementStatus === 'REFUND_OWED_MANUAL_SETTLEMENT_PENDING' &&
        Object.isFrozen(refundLedgerEntry),
      '7.3 Refund creates an immutable (Object.freeze) REFUND_RECORDED ledger entry with realPayoutExecuted=false'
    );

    // After refund, campaign A1 no longer has an active PAID invoice, so it becomes ineligible for delivery again!
    const evalAfterRefund = campaignRotationAndTrackingService.evaluateCampaignEligibility(
      corporateCampaignService.getCampaignById(campA1.campaignId)!,
      'GULIO_TOP_BANNER'
    );
    assert(
      evalAfterRefund.isEligible === false &&
        evalAfterRefund.reasonCode === 'PAYMENT_REQUIRED_NOT_PAID',
      '7.4 Refunding a campaign invoice immediately revokes payment eligibility (PAYMENT_REQUIRED_NOT_PAID)'
    );
  } finally {
    resetAllPhase5State();
  }

  console.log('\n========================================================================');
  console.log(`PHASE 5 MONETIZATION TEST SUMMARY: ${passed} PASSED, ${failed} FAILED`);
  console.log('========================================================================');

  if (failed > 0) {
    process.exit(1);
  }
}

runPhase5MonetizationTests().catch((err) => {
  console.error('Unhandled error in Phase 5 tests:', err);
  process.exit(1);
});
