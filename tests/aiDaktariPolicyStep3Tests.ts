/**
 * UFUGAJI UPDATE V2.1 — AI–DAKTARI INTEGRATION POLICY
 * STEP 3 VERIFICATION SUITE: FRONTEND & PERSISTED CHAT HISTORY CLEANUP
 *
 * Note: Firestore tests in this suite run against in-memory mocked Firestore callbacks
 * to verify user-scoping, idempotency, and permission-denied fallback behavior without
 * touching any live production Firestore database.
 *
 * Verifies all 16 mandatory Step 3 assertions:
 * 1.  New AI response with generic FIND_DOCTOR action renders `/daktari` CTA ("Fungua Daktari Mtaani Kwako").
 * 2.  No individual doctor profile card is rendered.
 * 3.  No phone number, WhatsApp link, profile link, or personalized doctor CTA is rendered.
 * 4.  No matched-doctor count or doctor lookup status appears in UI or orchestration card.
 * 5.  Legacy `daktariIntelligence` and `topRecommendation` are stripped and never rendered.
 * 6.  Legacy personalized `doctorAction` is rewritten to generic `/daktari` action or removed (`CALL`/`WHATSAPP`/`VIEW_PROFILE`).
 * 7.  Historical assistant message with prohibited doctor recommendation/phone/claim is sanitized.
 * 8.  Historical user message remains completely unaltered.
 * 9.  LocalStorage history is sanitized on load/reload and cleaned data persists cleanly.
 * 10. Firestore history enforces authenticated user-scoped access; zero cross-user writes; honest permission-denied audit.
 * 11. Sanitization is strictly idempotent across messages, context bundles, and LocalStorage.
 * 12. Conversation IDs, message IDs, timestamps, attachments, and unrelated metadata are preserved.
 * 13. Emergency warnings and safe interim husbandry guidance continue to display alongside generic emergency CTA.
 * 14. Generic CTA navigation opens `/daktari` route cleanly.
 * 15. Ordinary livestock education, Marketplace, and My Assistant responses/orchestration remain intact.
 * 16. Empty, null, malformed, and older-version history payloads never crash.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MemoryRouter } from 'react-router-dom';

process.env.NODE_ENV = 'test';

import { AiDoctorActionCta } from '../src/components/ai/AiDoctorActionCta';
import { AiContextOrchestrationCard } from '../src/components/AiContextOrchestrationCard';
import {
  GENERIC_DAKTARI_CTA_LABEL,
  GENERIC_DAKTARI_DIRECTORY_ROUTE,
  GENERIC_DAKTARI_EMERGENCY_SUBTEXT,
  sanitizeDoctorActionForFrontend,
  sanitizeMessageActions,
  sanitizeAssistantMessageText,
  sanitizeContextBundleForDisplay,
  sanitizeChatMessageForPolicy,
  sanitizeChatMessagesList,
  sanitizeConversationMetadataList,
  readAndSanitizeLocalStorageMessages,
  sanitizeFirestoreMessagesUserScoped,
  StorageLike
} from '../src/utils/aiHistorySanitizer';
import { AiDoctorAction } from '../src/types/aiDoctorAction';

function createMockStorage(initial?: Record<string, string>): StorageLike & { store: Map<string, string>; setCount: number } {
  const store = new Map<string, string>(Object.entries(initial || {}));
  const mock = {
    store,
    setCount: 0,
    getItem(key: string): string | null {
      return store.has(key) ? store.get(key)! : null;
    },
    setItem(key: string, value: string): void {
      mock.setCount += 1;
      store.set(key, value);
    }
  };
  return mock;
}

function renderInRouter(element: React.ReactElement): string {
  return renderToStaticMarkup(
    React.createElement(MemoryRouter, { initialEntries: ['/ai'] }, element)
  );
}

function buildLegacyContaminatedBundle(): any {
  return {
    bundleId: 'bundle_legacy_01',
    userId: 'farmer_u1',
    question: 'Nipatie daktari wa kuku Morogoro',
    selectedSources: ['LIVESTOCK_RECORDS', 'MARKETPLACE', 'MY_ASSISTANT_INTELLIGENCE', 'DAKTARI'],
    excludedSources: ['VIDEO'],
    budget: {
      usedTokens: 1200,
      maxTokenBudget: 10000
    },
    sources: {
      LIVESTOCK_RECORDS: {
        sourceType: 'LIVESTOCK_RECORDS',
        provenance: 'FACT_SOURCE',
        status: 'AVAILABLE',
        relevance: 'HIGH',
        reason: 'Rekodi za kuku 250 za mfugaji.',
        summaryText: 'Kuku 250 wa mayai',
        estimatedTokens: 320,
        data: [{ id: 'rec_1', count: 250 }]
      },
      MARKETPLACE: {
        sourceType: 'MARKETPLACE',
        provenance: 'MODULE_SOURCE',
        status: 'AVAILABLE',
        relevance: 'MEDIUM',
        reason: 'Bidhaa za chanjo na vyakula kwenye Gulio.',
        summaryText: 'Bidhaa 2 zimepatikana',
        estimatedTokens: 280,
        data: [{ id: 'prod_1', title: 'Chakula cha Layers' }]
      },
      MY_ASSISTANT_INTELLIGENCE: {
        sourceType: 'MY_ASSISTANT_INTELLIGENCE',
        provenance: 'DERIVED_SOURCE',
        status: 'AVAILABLE',
        relevance: 'HIGH',
        reason: 'Mwenendo wa vifo na uzalishaji.',
        summaryText: 'Hakuna vifo vipya wiki hii',
        estimatedTokens: 250
      },
      DAKTARI: {
        sourceType: 'DAKTARI',
        provenance: 'MODULE_SOURCE',
        status: 'AVAILABLE',
        relevance: 'HIGH',
        reason: 'Wataalamu 3 waliopatikana Morogoro (verified doctors found: 3).',
        summaryText: 'Madaktari 3 waliopatikana',
        estimatedTokens: 350,
        data: {
          totalMatched: 3,
          verifiedDoctorsAvailable: 3,
          results: [{ fullName: 'Dkt. Juma Mwakasege', phone: '+255712345678' }]
        }
      }
    },
    myAssistantIntelligenceResult: {
      detected: true,
      intent: 'COUNT_SUMMARY',
      authorityLevel: 'LEVEL_1_AUTHORITATIVE',
      timePeriod: { label: 'Siku 30 zilizopita' },
      speciesLabel: 'Kuku',
      dataSufficiency: 'SUFFICIENT',
      deterministicAnswer: 'Una kuku 250 waliosajiliwa kwenye daftari lako.'
    },
    marketplaceIntelligenceResult: {
      detected: true,
      intent: 'PRODUCT_SEARCH',
      targetType: 'product',
      authorityLevel: 'LEVEL_1_AUTHORITATIVE',
      status: 'has_results',
      totalProductsMatched: 2,
      totalShopsMatched: 1,
      dataSufficiency: 'SUFFICIENT',
      deterministicAnswer: 'Kuna bidhaa 2 za chakula cha kuku kwenye Gulio.'
    },
    daktariIntelligenceResult: {
      detected: true,
      intent: 'DAKTARI_BY_LOCATION',
      status: 'FOUND',
      totalMatched: 3,
      query: {
        intent: 'DAKTARI_BY_LOCATION',
        region: 'Morogoro',
        livestockType: 'Kuku',
        specificDoctorName: 'Dkt. Juma Mwakasege'
      },
      results: [
        {
          profileId: 'vet_legacy_99',
          fullName: 'Dkt. Juma Mwakasege',
          professionalTitle: 'Daktari Bingwa wa Mifugo',
          region: 'Morogoro',
          district: 'Morogoro Mjini',
          phone: '+255712345678',
          whatsapp: '+255712345678',
          verificationStatus: 'VERIFIED'
        }
      ],
      topRecommendation: {
        profileId: 'vet_legacy_99',
        fullName: 'Dkt. Juma Mwakasege',
        professionalTitle: 'Daktari Bingwa wa Mifugo',
        region: 'Morogoro',
        district: 'Morogoro Mjini',
        phone: '+255712345678',
        whatsapp: '+255712345678',
        verificationStatus: 'VERIFIED'
      },
      handoff: {
        urgency: 'ADVISORY',
        explanatoryNoteSwahili: 'Nimepata madaktari 3 waliohakikiwa. Wasiliana na Dkt. Juma Mwakasege.'
      }
    },
    daktariReadiness: {
      architecturalStatus: 'LEGACY_ACTIVE',
      schemaVersion: '1.5',
      note: 'V1.5G found 3 verified doctors in Morogoro.'
    },
    safetyValidation: {
      allowed: true,
      riskLevel: 'LOW',
      grounded: true,
      violations: [],
      anchors: [
        {
          category: 'FACT',
          authorityLevel: 'LEVEL_1_AUTHORITATIVE',
          sourceName: 'LIVESTOCK_RECORDS',
          verifiedFact: 'Daftari la Mifugo (Kuku 250).'
        },
        {
          category: 'FACT',
          authorityLevel: 'LEVEL_1_AUTHORITATIVE',
          sourceName: 'DAKTARI',
          verifiedFact: 'Daktari Mtaani Kwako (3 wataalamu waliohakikiwa).'
        }
      ]
    },
    matchedDoctorCount: 3,
    daktariCount: 3,
    topRecommendation: { fullName: 'Dkt. Juma Mwakasege' }
  };
}

async function runStep3Tests() {
  let totalTests = 0;
  let passedTests = 0;
  let failedTests = 0;

  async function runTest(name: string, fn: () => Promise<void> | void) {
    totalTests += 1;
    try {
      await fn();
      passedTests += 1;
      console.log(`  [PASS] ${name}`);
    } catch (err: any) {
      failedTests += 1;
      console.error(`  [FAIL] ${name}`);
      console.error(`         ${err?.message || err}`);
    }
  }

  console.log('\n====================================================================');
  console.log('  V2.1 AI–DAKTARI INTEGRATION POLICY — STEP 3 TEST SUITE');
  console.log('====================================================================\n');

  // 1. New AI response with generic FIND_DOCTOR action shows `/daktari` CTA
  await runTest('1. New AI response with generic FIND_DOCTOR action renders generic "Fungua Daktari Mtaani Kwako" CTA pointing to `/daktari`', () => {
    const action: AiDoctorAction = {
      type: 'FIND_DOCTOR',
      label: GENERIC_DAKTARI_CTA_LABEL,
      reason: 'EXPLICIT_REQUEST',
      destination: '/daktari',
      filters: { region: 'Morogoro', livestockType: 'Kuku' }
    };

    const html = renderInRouter(React.createElement(AiDoctorActionCta, { action }));
    assert.equal(html.includes(GENERIC_DAKTARI_CTA_LABEL), true);
    assert.equal(html.includes('data-destination="/daktari"'), true);
    assert.equal(html.includes('ai-doctor-directory-handoff-cta'), true);
  });

  // 2. No individual doctor card is rendered
  await runTest('2. No individual doctor card is rendered even if legacy/extra props are passed to AiDoctorActionCta', () => {
    const legacyActionWithInjectedFields: any = {
      type: 'FIND_DOCTOR',
      label: 'Wasiliana na Dkt. Juma Mwakasege',
      reason: 'EXPLICIT_REQUEST',
      destination: '/daktari/vet_legacy_99',
      doctorName: 'Dkt. Juma Mwakasege',
      phone: '+255712345678',
      filters: { region: 'Morogoro', doctorId: 'vet_legacy_99' }
    };

    const html = renderInRouter(
      React.createElement(AiDoctorActionCta as any, {
        action: legacyActionWithInjectedFields,
        daktariIntelligence: buildLegacyContaminatedBundle().daktariIntelligenceResult
      })
    );

    assert.equal(html.includes('Juma Mwakasege'), false);
    assert.equal(html.includes('Daktari Bingwa'), false);
    assert.equal(html.includes('Aliyehakikiwa'), false);
    assert.equal(html.includes('vet_legacy_99'), false);
    assert.equal(html.includes(GENERIC_DAKTARI_CTA_LABEL), true);
    assert.equal(html.includes('data-destination="/daktari"'), true);
  });

  // 3. No phone, WhatsApp, profile link, or personalized doctor CTA
  await runTest('3. No phone link (`tel:`), WhatsApp link (`wa.me`), profile link, or personalized doctor CTA is rendered', () => {
    const legacyAction: any = {
      type: 'FIND_DOCTOR',
      label: 'Piga Simu Dkt. Asha (+255712345678)',
      reason: 'EXPLICIT_REQUEST',
      destination: 'tel:+255712345678',
      filters: {}
    };

    const ctaHtml = renderInRouter(React.createElement(AiDoctorActionCta, { action: legacyAction }));
    assert.equal(ctaHtml.includes('tel:'), false);
    assert.equal(ctaHtml.includes('wa.me'), false);
    assert.equal(ctaHtml.includes('Piga Simu'), false);
    assert.equal(ctaHtml.includes('WhatsApp'), false);
    assert.equal(ctaHtml.includes('Asha'), false);
    assert.equal(ctaHtml.includes('712345678'), false);
    assert.equal(ctaHtml.includes('profaili'), false);

    // CALL / WHATSAPP / VIEW_PROFILE action types must render nothing
    for (const forbiddenType of ['CALL', 'CALL_DOCTOR', 'WHATSAPP', 'WHATSAPP_DOCTOR', 'VIEW_PROFILE', 'VIEW_DOCTOR_PROFILE']) {
      const emptyHtml = renderInRouter(
        React.createElement(AiDoctorActionCta as any, {
          action: { type: forbiddenType, label: 'Call Vet', destination: 'tel:+255712345678' }
        })
      );
      assert.equal(emptyHtml, '', `Expected empty render for forbidden action type ${forbiddenType}`);
    }
  });

  // 4. No matched-doctor count or doctor lookup status appears
  await runTest('4. AiContextOrchestrationCard renders DIRECTORY_HANDOFF_ONLY with zero matched-doctor counts, doctor lookup status, or verified-doctors-found text', () => {
    const legacyBundle = buildLegacyContaminatedBundle();
    const html = renderInRouter(
      React.createElement(AiContextOrchestrationCard, {
        bundle: legacyBundle,
        defaultOpen: true
      })
    );

    assert.equal(html.includes('DIRECTORY_HANDOFF_ONLY'), true);
    assert.equal(html.includes(GENERIC_DAKTARI_CTA_LABEL), true);
    assert.equal(html.includes('data-destination="/daktari"'), true);

    // Forbidden legacy counts / lookup strings / V1.5G labels must NOT appear
    assert.equal(html.includes('Daktari V1.5G'), false);
    assert.equal(html.includes('V1.5G — Daktari'), false);
    assert.equal(html.includes('FOUND (3)'), false);
    assert.equal(html.includes('DAKTARI_BY_LOCATION'), false);
    assert.equal(html.includes('Madaktari 3 waliopatikana'), false);
    assert.equal(html.includes('verified doctors found'), false);
    assert.equal(html.includes('3 wataalamu waliohakikiwa'), false);
    assert.equal(html.includes('Mtaalamu Aliyependekezwa'), false);
    assert.equal(html.includes('Juma Mwakasege'), false);
    assert.equal(html.includes('712345678'), false);
  });

  // 5. Legacy `daktariIntelligence` and `topRecommendation` are stripped and never visible
  await runTest('5. Legacy `daktariIntelligence`, `topRecommendation`, `recommendedDoctor`, `matchedDoctorCount`, and `daktariCount` are stripped from messages and bundles', () => {
    const legacyMsg: any = {
      id: 'model_legacy_1',
      role: 'model',
      text: 'Kwa kuku wanaoonyesha dalili hizi, hakikisha banda ni kavu na safi.',
      timestamp: '10:15',
      createdAt: '2026-03-01T07:15:00.000Z',
      daktariIntelligence: buildLegacyContaminatedBundle().daktariIntelligenceResult,
      topRecommendation: { fullName: 'Dkt. Juma Mwakasege', phone: '+255712345678' },
      recommendedDoctor: { fullName: 'Dkt. Amina Salim' },
      matchedDoctorCount: 4,
      daktariCount: 4,
      contextBundle: buildLegacyContaminatedBundle()
    };

    const res = sanitizeChatMessageForPolicy(legacyMsg);
    assert.ok(res);
    assert.equal(res.changed, true);

    const serialized = JSON.stringify(res.message);
    assert.equal('daktariIntelligence' in res.message, false);
    assert.equal('topRecommendation' in (res.message as any), false);
    assert.equal('recommendedDoctor' in (res.message as any), false);
    assert.equal('matchedDoctorCount' in (res.message as any), false);
    assert.equal('daktariCount' in (res.message as any), false);
    assert.equal(serialized.includes('Juma Mwakasege'), false);
    assert.equal(serialized.includes('Amina Salim'), false);
    assert.equal(serialized.includes('712345678'), false);
    assert.equal(res.message.contextBundle?.daktariIntelligenceResult?.totalMatched, 0);
    assert.deepEqual(res.message.contextBundle?.daktariIntelligenceResult?.results, []);
    assert.equal(res.message.contextBundle?.daktariIntelligenceResult?.topRecommendation, undefined);
  });

  // 6. Legacy personalized doctorAction rewritten to generic or removed
  await runTest('6. Legacy personalized doctorAction is rewritten to generic `/daktari` FIND_DOCTOR action, and CALL/WHATSAPP/VIEW_PROFILE actions are removed', () => {
    const personalized = sanitizeDoctorActionForFrontend({
      type: 'FIND_DOCTOR',
      label: 'Wasiliana na Dkt. Juma Mwakasege (Aliyehakikiwa)',
      reason: 'EXPLICIT_REQUEST',
      destination: '/daktari/vet-123',
      filters: { region: 'Morogoro', livestockType: 'Kuku', doctorId: 'vet-123' }
    });
    assert.ok(personalized);
    assert.equal(personalized.type, 'FIND_DOCTOR');
    assert.equal(personalized.label, GENERIC_DAKTARI_CTA_LABEL);
    assert.equal(personalized.destination, '/daktari');
    assert.equal((personalized.filters as any).doctorId, undefined);
    assert.equal(personalized.filters.region, 'Morogoro');

    // Count-bearing legacy label rewritten
    const countLabel = sanitizeDoctorActionForFrontend({
      type: 'FIND_DOCTOR',
      label: 'Tazama Madaktari (5)',
      reason: 'EXPLICIT_REQUEST',
      filters: {}
    });
    assert.ok(countLabel);
    assert.equal(countLabel.label, GENERIC_DAKTARI_CTA_LABEL);
    assert.equal(countLabel.destination, '/daktari');

    // Forbidden doctor action types removed from actions[] while keeping unrelated VISUAL_MARKETPLACE_CTA
    const cleanedActions = sanitizeMessageActions([
      { type: 'CALL', phone: '+255712345678', label: 'Piga Simu Dkt. Juma' },
      { type: 'WHATSAPP', whatsapp: '+255712345678', label: 'WhatsApp Dkt. Juma' },
      { type: 'VIEW_PROFILE', doctorId: 'vet_1', label: 'Tazama Profaili ya Dkt. Juma' },
      { type: 'FIND_DOCTOR', label: 'Wasiliana na Dkt. Juma', reason: 'EXPLICIT_REQUEST', filters: { region: 'Arusha' } },
      { type: 'VISUAL_MARKETPLACE_CTA', label: 'Tafuta Chakula Sokoni', source: 'image', query: { productConcept: 'chakula' } }
    ]);

    assert.ok(cleanedActions);
    assert.equal(cleanedActions.length, 2);
    assert.equal(cleanedActions[0].type, 'FIND_DOCTOR');
    assert.equal(cleanedActions[0].label, GENERIC_DAKTARI_CTA_LABEL);
    assert.equal((cleanedActions[0] as AiDoctorAction).destination, '/daktari');
    assert.equal(cleanedActions[1].type, 'VISUAL_MARKETPLACE_CTA');
  });

  // 7. Historical assistant message with prohibited recommendation is sanitized
  await runTest('7. Historical assistant message with named doctor, phone/WhatsApp, verification claim, or profile link is sanitized while preserving safe advice', () => {
    const legacyText =
      'Hakikisha kuku wanapata maji safi na banda lenye hewa nzuri.\n' +
      'Nimepata madaktari 3 waliopatikana Morogoro. Daktari Aliyependekezwa: Dkt. Juma Mwakasege (+255712345678) ambaye amethibitishwa na VCT.\n' +
      'Wasiliana naye kupitia https://wa.me/255712345678 au fungua /daktari/vet_legacy_99.\n' +
      'Tenga kuku walio dhaifu ili kupunguza maambukizi.';

    const res = sanitizeAssistantMessageText(legacyText);
    assert.equal(res.changed, true);
    assert.equal(res.text.includes('Juma Mwakasege'), false);
    assert.equal(res.text.includes('712345678'), false);
    assert.equal(res.text.includes('wa.me'), false);
    assert.equal(res.text.includes('vet_legacy_99'), false);
    assert.equal(res.text.includes('madaktari 3'), false);
    // Safe husbandry lines preserved
    assert.equal(res.text.includes('maji safi'), true);
    assert.equal(res.text.includes('Tenga kuku walio dhaifu'), true);
    // Safe generic directory guidance appended
    assert.equal(res.text.includes('Daktari Mtaani Kwako'), true);
    assert.equal(res.text.includes('/daktari'), true);
  });

  // 8. Historical user message remains unaltered
  await runTest('8. Historical user message remains completely unaltered even if user mentioned a doctor name or phone number', () => {
    const userMsg = {
      id: 'user_hist_1',
      role: 'user' as const,
      text: 'Je, Dkt. Juma Mwakasege (+255712345678) amethibitishwa hapa Morogoro?',
      timestamp: '09:00',
      createdAt: '2026-03-01T06:00:00.000Z',
      imageAttachment: { fileName: 'kuku.jpg', mimeType: 'image/jpeg', sizeBytes: 12345 }
    };

    const res = sanitizeChatMessageForPolicy(userMsg);
    assert.ok(res);
    assert.equal(res.changed, false);
    assert.equal(res.message.role, 'user');
    assert.equal(res.message.text, userMsg.text);
    assert.equal(res.message.id, userMsg.id);
    assert.equal(res.message.createdAt, userMsg.createdAt);
    assert.deepEqual(res.message.imageAttachment, userMsg.imageAttachment);
  });

  // 9. LocalStorage history is sanitized on load/reload
  await runTest('9. LocalStorage history is sanitized on load/reload and cleaned records persist without legacy doctor data', () => {
    const key = 'ai_conv_messages_user123_conv_abc';
    const legacyStored = [
      {
        id: 'u1',
        role: 'user',
        text: 'Nipatie daktari wa kuku Morogoro.',
        timestamp: '10:00',
        createdAt: '2026-02-10T07:00:00.000Z'
      },
      {
        id: 'm1',
        role: 'model',
        text: 'Mtenge kuku mgonjwa haraka. Mpigie Dkt. Juma Mwakasege kwa +255712345678.',
        timestamp: '10:01',
        createdAt: '2026-02-10T07:01:00.000Z',
        doctorAction: {
          type: 'FIND_DOCTOR',
          label: 'Wasiliana na Dkt. Juma Mwakasege',
          reason: 'EXPLICIT_REQUEST',
          destination: '/daktari/vet-99',
          filters: { region: 'Morogoro' }
        },
        daktariIntelligence: buildLegacyContaminatedBundle().daktariIntelligenceResult
      }
    ];

    const storage = createMockStorage({ [key]: JSON.stringify(legacyStored) });

    // First load: sanitizes and writes cleaned array back to storage
    const firstLoad = readAndSanitizeLocalStorageMessages(storage, key);
    assert.equal(firstLoad.found, true);
    assert.equal(firstLoad.changed, true);
    assert.equal(firstLoad.persistedBack, true);
    assert.equal(storage.setCount, 1);
    assert.equal(firstLoad.messages.length, 2);
    assert.equal(firstLoad.messages[0].text, 'Nipatie daktari wa kuku Morogoro.');
    assert.equal(firstLoad.messages[1].text.includes('Juma Mwakasege'), false);
    assert.equal(firstLoad.messages[1].text.includes('712345678'), false);
    assert.equal(firstLoad.messages[1].text.includes('Mtenge kuku mgonjwa'), true);
    assert.equal(firstLoad.messages[1].doctorAction?.label, GENERIC_DAKTARI_CTA_LABEL);
    assert.equal(firstLoad.messages[1].doctorAction?.destination, '/daktari');
    assert.equal('daktariIntelligence' in firstLoad.messages[1], false);

    // Reload from same LocalStorage: already clean, zero extra writes (idempotent!)
    const secondLoad = readAndSanitizeLocalStorageMessages(storage, key);
    assert.equal(secondLoad.found, true);
    assert.equal(secondLoad.changed, false);
    assert.equal(secondLoad.persistedBack, false);
    assert.equal(storage.setCount, 1);
    assert.deepEqual(secondLoad.messages, firstLoad.messages);

    // Conversation metadata sanitization
    const convRes = sanitizeConversationMetadataList([
      {
        conversationId: 'conv_abc',
        uid: 'user123',
        title: 'Afya ya kuku Morogoro',
        createdAt: '2026-02-10T07:00:00.000Z',
        updatedAt: '2026-02-10T07:01:00.000Z',
        lastMessageAt: '2026-02-10T07:01:00.000Z',
        messageCount: 2,
        daktariIntelligence: { totalMatched: 3 },
        topRecommendation: { fullName: 'Dkt. Juma' }
      }
    ]);
    assert.equal(convRes.changed, true);
    assert.equal(convRes.conversations.length, 1);
    assert.equal(convRes.conversations[0].conversationId, 'conv_abc');
    assert.equal('daktariIntelligence' in (convRes.conversations[0] as any), false);
    assert.equal('topRecommendation' in (convRes.conversations[0] as any), false);
  });

  // 10. Firestore history uses authenticated user-scoped access; zero cross-user writes; honest permission audit
  await runTest('10. Firestore history sanitizer enforces authenticated user-scoped access, blocks cross-user writes, and reports permission-denied honestly (mocked Firestore writer)', async () => {
    const legacyRecords = [
      {
        messageId: 'u_fs_1',
        rawData: {
          role: 'user',
          content: 'Nahitaji daktari wa ngombe Arusha',
          createdAt: '2026-02-15T08:00:00.000Z'
        }
      },
      {
        messageId: 'm_fs_1',
        rawData: {
          role: 'assistant',
          content: 'Mtenge ngombe huyo. Wasiliana na Dkt. Asha Baraka kwa +255755112233.',
          createdAt: '2026-02-15T08:01:00.000Z',
          doctorAction: {
            type: 'FIND_DOCTOR',
            label: 'Wasiliana na Dkt. Asha Baraka',
            reason: 'EXPLICIT_REQUEST',
            filters: { region: 'Arusha' }
          },
          daktariIntelligence: buildLegacyContaminatedBundle().daktariIntelligenceResult
        }
      }
    ];

    // Case A: Same authenticated user -> persists clean document via user-scoped callback
    const persistedWrites: Array<{ id: string; payload: Record<string, any> }> = [];
    const ownUserRes = await sanitizeFirestoreMessagesUserScoped({
      authenticatedUid: 'uid_farmer_1',
      targetOwnerUid: 'uid_farmer_1',
      conversationId: 'conv_fs_1',
      records: legacyRecords,
      persistCleanMessage: async (messageId, cleanPayload) => {
        persistedWrites.push({ id: messageId, payload: cleanPayload });
      }
    });

    assert.equal(ownUserRes.audit.scope, 'AUTHENTICATED_USER_ONLY');
    assert.equal(ownUserRes.audit.sanitizedInMemoryCount, 1);
    assert.equal(ownUserRes.audit.persistedToFirestoreCount, 1);
    assert.equal(ownUserRes.audit.skippedCrossUserCount, 0);
    assert.equal(ownUserRes.audit.persistedCleanly, true);
    assert.equal(persistedWrites.length, 1);
    assert.equal(persistedWrites[0].id, 'm_fs_1');
    assert.equal(JSON.stringify(persistedWrites[0].payload).includes('Asha Baraka'), false);
    assert.equal(JSON.stringify(persistedWrites[0].payload).includes('755112233'), false);
    assert.equal('daktariIntelligence' in persistedWrites[0].payload, false);

    // Case B: Cross-user read (e.g. admin viewing another user's conversation) -> ZERO Firestore writes, hidden in memory, honest audit
    let crossUserWriteAttempts = 0;
    const crossUserRes = await sanitizeFirestoreMessagesUserScoped({
      authenticatedUid: 'uid_admin_viewer',
      targetOwnerUid: 'uid_other_farmer',
      conversationId: 'conv_fs_1',
      records: legacyRecords,
      persistCleanMessage: async () => {
        crossUserWriteAttempts += 1;
      }
    });

    assert.equal(crossUserWriteAttempts, 0);
    assert.equal(crossUserRes.audit.skippedCrossUserCount, 1);
    assert.equal(crossUserRes.audit.persistedToFirestoreCount, 0);
    assert.equal(crossUserRes.audit.persistedCleanly, false);
    assert.equal(crossUserRes.messages[1].text.includes('Asha Baraka'), false);

    // Case C: Permission-denied from Firestore Security Rules -> hidden in memory, honest audit (never lies about DB deletion)
    const permDeniedRes = await sanitizeFirestoreMessagesUserScoped({
      authenticatedUid: 'uid_farmer_1',
      targetOwnerUid: 'uid_farmer_1',
      conversationId: 'conv_fs_1',
      records: legacyRecords,
      persistCleanMessage: async () => {
        const err: any = new Error('Missing or insufficient permissions.');
        err.code = 'permission-denied';
        throw err;
      }
    });

    assert.equal(permDeniedRes.audit.permissionBlockedCount, 1);
    assert.equal(permDeniedRes.audit.persistedToFirestoreCount, 0);
    assert.equal(permDeniedRes.audit.persistedCleanly, false);
    assert.equal(
      permDeniedRes.audit.notes.some((n) => n.includes('database record unchanged')),
      true
    );
    assert.equal(permDeniedRes.messages[1].text.includes('Asha Baraka'), false);
  });

  // 11. Sanitization is strictly idempotent
  await runTest('11. Sanitization is strictly idempotent across messages, text, and contextBundle', () => {
    const dirtyMessage: any = {
      id: 'm_idem_1',
      role: 'model',
      text: 'Weka banda safi. Mpigie Dkt. Juma Mwakasege kwa 0712345678.',
      timestamp: '11:00',
      createdAt: '2026-03-01T08:00:00.000Z',
      doctorAction: {
        type: 'FIND_DOCTOR',
        label: 'Wasiliana na Dkt. Juma Mwakasege',
        reason: 'EXPLICIT_REQUEST',
        filters: { region: 'Morogoro' }
      },
      actions: [
        { type: 'CALL_DOCTOR', phone: '+255712345678' },
        { type: 'FIND_DOCTOR', label: 'Wasiliana na Dkt. Juma', reason: 'EXPLICIT_REQUEST', filters: { region: 'Morogoro' } }
      ],
      daktariIntelligence: buildLegacyContaminatedBundle().daktariIntelligenceResult,
      contextBundle: buildLegacyContaminatedBundle()
    };

    const pass1 = sanitizeChatMessageForPolicy(dirtyMessage);
    assert.ok(pass1);
    assert.equal(pass1.changed, true);

    const pass2 = sanitizeChatMessageForPolicy(pass1.message);
    assert.ok(pass2);
    assert.equal(pass2.changed, false);
    assert.deepEqual(pass2.message, pass1.message);

    const pass3 = sanitizeChatMessageForPolicy(pass2.message);
    assert.ok(pass3);
    assert.equal(pass3.changed, false);
    assert.deepEqual(pass3.message, pass1.message);
  });

  // 12. Conversation IDs, timestamps, attachments, and unrelated metadata preserved
  await runTest('12. Conversation IDs, message IDs, timestamps, attachments, and Marketplace/My Assistant metadata are preserved during sanitization', () => {
    const richMsg: any = {
      id: 'model_rich_42',
      role: 'model',
      text: 'Kwa picha hii, safisha banda na mtenge mnyama. Mpigie Dkt. Baraka Mussa kwa +255766112233.',
      timestamp: '14:22',
      createdAt: '2026-04-02T11:22:33.000Z',
      personalized: true,
      imageAttachment: {
        fileName: 'cow_leg.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 98765,
        width: 800,
        height: 600
      },
      videoAttachment: {
        id: 'vid_42',
        fileName: 'flock.mp4',
        mimeType: 'video/mp4',
        durationSeconds: 12
      },
      marketplaceRecommendations: {
        detected: true,
        status: 'has_results',
        products: [{ id: 'p_1', title: 'Chakula cha Layers' }],
        shops: []
      },
      historyQuestionResult: {
        detected: true,
        factualSummarySwahili: 'Una kuku 250 waliosajiliwa.'
      },
      daktariIntelligence: { topRecommendation: { fullName: 'Dkt. Baraka Mussa' } }
    };

    const res = sanitizeChatMessageForPolicy(richMsg);
    assert.ok(res);
    assert.equal(res.message.id, 'model_rich_42');
    assert.equal(res.message.timestamp, '14:22');
    assert.equal(res.message.createdAt, '2026-04-02T11:22:33.000Z');
    assert.equal(res.message.personalized, true);
    assert.deepEqual(res.message.imageAttachment, richMsg.imageAttachment);
    assert.deepEqual(res.message.videoAttachment, richMsg.videoAttachment);
    assert.deepEqual(res.message.marketplaceRecommendations, richMsg.marketplaceRecommendations);
    assert.deepEqual(res.message.historyQuestionResult, richMsg.historyQuestionResult);
    assert.equal(res.message.text.includes('Baraka Mussa'), false);
    assert.equal(res.message.text.includes('safisha banda'), true);
  });

  // 13. Emergency warning and safe interim husbandry guidance continue to display
  await runTest('13. Emergency warnings and safe interim husbandry guidance survive sanitization and render alongside generic emergency `/daktari` CTA', () => {
    const emergencyMsg: any = {
      id: 'model_emerg_1',
      role: 'model',
      text:
        'Hii ni hali ya dharura: mtenge ng\'ombe anayetokwa na damu mara moja mahali tulivu na usimpe sindano bila mtaalamu.\n' +
        'Mpigie Dkt. Juma Mwakasege kwa +255712345678 sasa hivi.',
      timestamp: '16:00',
      createdAt: '2026-04-05T13:00:00.000Z',
      doctorAction: {
        type: 'FIND_DOCTOR',
        label: 'Dharura: Piga Simu Dkt. Juma',
        reason: 'EMERGENCY_DETECTED',
        filters: { emergency: true }
      }
    };

    const res = sanitizeChatMessageForPolicy(emergencyMsg);
    assert.ok(res);
    assert.equal(res.message.text.includes('Juma Mwakasege'), false);
    assert.equal(res.message.text.includes('712345678'), false);
    assert.equal(res.message.text.includes('mtenge ng\'ombe'), true);
    assert.equal(res.message.text.includes('Tahadhari ya Dharura'), true);
    assert.ok(res.message.doctorAction);

    const emergencyCtaHtml = renderInRouter(
      React.createElement(AiDoctorActionCta, { action: res.message.doctorAction })
    );
    assert.equal(emergencyCtaHtml.includes('Hali ya Dharura ya Mifugo'), true);
    assert.equal(emergencyCtaHtml.includes(GENERIC_DAKTARI_EMERGENCY_SUBTEXT), true);
    assert.equal(emergencyCtaHtml.includes(GENERIC_DAKTARI_CTA_LABEL), true);
    assert.equal(emergencyCtaHtml.includes('data-destination="/daktari"'), true);
  });

  // 14. Navigation of generic CTA opens `/daktari`
  await runTest('14. Generic CTA navigation in AiDoctorActionCta and AiContextOrchestrationCard targets `/daktari` strictly', () => {
    const ctaSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/ai/AiDoctorActionCta.tsx'),
      'utf8'
    );
    assert.equal(ctaSource.includes('navigate(GENERIC_DAKTARI_DIRECTORY_ROUTE)'), true);
    assert.equal(GENERIC_DAKTARI_DIRECTORY_ROUTE, '/daktari');
    assert.equal(ctaSource.includes('tel:'), false);
    assert.equal(ctaSource.includes('wa.me'), false);
    assert.equal(ctaSource.includes('topRecommendation'), false);

    // Also verify onActionClick receives normalized `/daktari` destination
    const action = sanitizeDoctorActionForFrontend({
      type: 'FIND_DOCTOR',
      label: 'Fungua Daktari Mtaani Kwako',
      reason: 'EXPLICIT_REQUEST',
      destination: '/daktari',
      filters: {}
    });
    assert.ok(action);
    assert.equal(action.destination, '/daktari');

    const cardSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/components/AiContextOrchestrationCard.tsx'),
      'utf8'
    );
    assert.equal(cardSource.includes('navigate(GENERIC_DAKTARI_DIRECTORY_ROUTE)'), true);
    assert.equal(cardSource.includes('topRecommendation'), false);

    // Verify AiAssistant.tsx wires render-time and history sanitization with zero daktariIntelligence prop passing
    const assistantSource = fs.readFileSync(
      path.resolve(process.cwd(), 'src/pages/AiAssistant.tsx'),
      'utf8'
    );
    assert.equal(assistantSource.includes('sanitizeChatMessageForPolicy'), true);
    assert.equal(assistantSource.includes('readAndSanitizeLocalStorageMessages'), true);
    assert.equal(assistantSource.includes('sanitizeFirestoreMessagesUserScoped'), true);
    assert.equal(assistantSource.includes('daktariIntelligence='), false);
    assert.equal(assistantSource.includes('topRecommendation'), false);
  });

  // 15. Ordinary livestock education and Marketplace/My Assistant responses remain intact
  await runTest('15. Ordinary livestock education, Marketplace, and My Assistant responses and orchestration previews remain completely intact', () => {
    const eduMsg = {
      id: 'm_edu_1',
      role: 'model' as const,
      text: 'FCR (Feed Conversion Ratio) ni uwiano wa kiasi cha chakula kinacholiwa na kuku ukilinganisha na uzito anaoupata. Wasiliana na daktari wa mifugo ukiona mabadiliko ya ghafla ya ulaji.',
      timestamp: '08:30',
      createdAt: '2026-04-06T05:30:00.000Z'
    };
    const eduRes = sanitizeChatMessageForPolicy(eduMsg);
    assert.ok(eduRes);
    assert.equal(eduRes.changed, false);
    assert.equal(eduRes.message.text, eduMsg.text);

    // Orchestration card retains My Assistant V1.5B, Marketplace V1.5C, and Livestock Records anchors while cleaning DAKTARI
    const bundle = buildLegacyContaminatedBundle();
    const cleanBundleRes = sanitizeContextBundleForDisplay(bundle);
    assert.ok(cleanBundleRes.bundle);
    const cardHtml = renderInRouter(
      React.createElement(AiContextOrchestrationCard, {
        bundle: cleanBundleRes.bundle,
        defaultOpen: true
      })
    );
    assert.equal(cardHtml.includes('Msaidizi V1.5B'), true);
    assert.equal(cardHtml.includes('Una kuku 250 waliosajiliwa kwenye daftari lako.'), true);
    assert.equal(cardHtml.includes('Gulio V1.5C'), true);
    assert.equal(cardHtml.includes('Kuna bidhaa 2 za chakula cha kuku kwenye Gulio.'), true);
    assert.equal(cardHtml.includes('Daftari la Mifugo'), true);
  });

  // 16. Empty, null, malformed, and older-version history payloads never crash
  await runTest('16. Empty, null, malformed, and older-version history payloads are handled gracefully without throwing', () => {
    const nullRes = sanitizeChatMessagesList(null);
    assert.deepEqual(nullRes.messages, []);

    const undefRes = sanitizeChatMessagesList(undefined);
    assert.deepEqual(undefRes.messages, []);

    const nonArrayRes = sanitizeChatMessagesList({ invalid: true });
    assert.deepEqual(nonArrayRes.messages, []);
    assert.equal(nonArrayRes.malformedSkipped, 1);

    const mixedOlderAndCorrupt = sanitizeChatMessagesList([
      null,
      'corrupt-string',
      42,
      {
        // Older v1.0 schema: uses messageId + content + role: 'assistant' + missing timestamp
        messageId: 'legacy_v1_msg',
        role: 'assistant',
        content: 'Weka maji safi kwa vifaranga. Mpigie Dkt. Neema Kileo 0744123456.',
        createdAt: '2025-11-01T10:00:00.000Z'
      },
      {
        // Older schema with bad date string
        role: 'user',
        content: 'Habari za asubuhi',
        createdAt: 'not-a-valid-date'
      }
    ]);

    assert.equal(mixedOlderAndCorrupt.malformedSkipped, 3);
    assert.equal(mixedOlderAndCorrupt.messages.length, 2);
    assert.equal(mixedOlderAndCorrupt.messages[0].id, 'legacy_v1_msg');
    assert.equal(mixedOlderAndCorrupt.messages[0].role, 'model');
    assert.equal(mixedOlderAndCorrupt.messages[0].text.includes('Neema Kileo'), false);
    assert.equal(mixedOlderAndCorrupt.messages[0].text.includes('0744123456'), false);
    assert.equal(mixedOlderAndCorrupt.messages[0].text.includes('maji safi'), true);
    assert.equal(mixedOlderAndCorrupt.messages[1].role, 'user');
    assert.equal(mixedOlderAndCorrupt.messages[1].text, 'Habari za asubuhi');

    // Corrupt JSON in LocalStorage never throws
    const badStorage = createMockStorage({ bad_key: '{not valid json[' });
    const badLoad = readAndSanitizeLocalStorageMessages(badStorage, 'bad_key');
    assert.equal(badLoad.found, false);
    assert.deepEqual(badLoad.messages, []);

    // Empty/undefined bundle in AiContextOrchestrationCard renders cleanly (empty string)
    assert.equal(renderInRouter(React.createElement(AiContextOrchestrationCard, { bundle: undefined })), '');
  });

  console.log('\n====================================================================');
  console.log(`  SUMMARY: ${passedTests}/${totalTests} PASSED | ${failedTests} FAILED`);
  console.log('====================================================================\n');

  if (failedTests > 0) {
    process.exit(1);
  }
}

runStep3Tests().catch((err) => {
  console.error('Unhandled error in V2.1 AI–Daktari Policy Step 3 test suite:', err);
  process.exit(1);
});
