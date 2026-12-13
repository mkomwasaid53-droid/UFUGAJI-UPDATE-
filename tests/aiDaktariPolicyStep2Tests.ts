/**
 * UFUGAJI UPDATE V2.1 — AI–DAKTARI INTEGRATION POLICY
 * STEP 2 VERIFICATION SUITE: BACKEND BYPASS, SAFETY GATE & CACHE
 *
 * Verifies all 15 mandatory Step 2 assertions:
 * 1.  Direct doctor discovery backend branch (`isDirectDaktariEligible`, `source: 'daktari-intelligence'`) is removed.
 * 2.  No response path in `server.ts` constructs a named doctor recommendation or emits legacy `daktariIntelligence`.
 * 3.  Gemini output with an invented doctor name, clinic, or phone/WhatsApp is unconditionally blocked and rewritten.
 * 4.  Gemini output with a false verification/subscription/availability or nearby-selected claim is unconditionally blocked.
 * 5.  Generic "daktari wa mifugo" guidance and safe verification refusals are allowed with zero false positives.
 * 6.  Generic Daktari Mtaani Kwako navigation CTA is allowed and forbidden personalized/availability labels are sanitized.
 * 7.  Emergency warnings and safe interim husbandry guidance survive safe rewriting.
 * 8.  Doctor intent (explicit, nearby, verification, location, emergency) still creates a generic `FIND_DOCTOR` action (`/daktari`).
 * 9.  Nearby doctor requests do not trigger registry retrieval.
 * 10. Named doctor verification requests do not trigger registry lookup and bypass global cache.
 * 11. Doctor-search questions bypass global answer cache, and legacy cached named-doctor/phone answers cannot be cached or replayed.
 * 12. Ordinary livestock education remains cache-eligible and cache write/hit continues to work.
 * 13. Missing `GEMINI_API_KEY` fallback path uses generic `DIRECTORY_HANDOFF_ONLY` guidance + generic action + safety gate.
 * 14. Error/retry fallback path uses generic `DIRECTORY_HANDOFF_ONLY` guidance + generic action + safety gate.
 * 15. All AI response variants and system instructions follow `DIRECTORY_HANDOFF_ONLY` with zero named doctor enrichment.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

process.env.NODE_ENV = 'test';

import { validateAIResponse } from '../src/services/aiSafetyControlService';
import {
  classifyDoctorIntent,
  buildGenericDirectoryAction,
  validateAndSanitizeDoctorAction
} from '../src/utils/doctorHandoffClassifier';
import {
  assessCacheEligibility,
  lookupAnswerCache,
  writeAnswerCache,
  invalidateCacheEntry,
  resetAnswerCacheForTesting
} from '../src/services/aiAnswerCacheService';
import { orchestrateAIContext } from '../src/services/aiContextOrchestrator';
import {
  buildDaktariDirectoryHandoffForAI,
  getDaktariIntelligenceForAI,
  getDaktariIntelligenceForAISync
} from '../src/services/aiDaktariLoopService';
import {
  createExplicitTestPersistenceAdapter,
  daktariRegistryBackendService
} from '../src/services/daktariRegistryBackendService';

const REFERENCE_TIME_ISO = '2026-06-01T10:00:00.000Z';
const FUTURE_VERIFICATION_EXPIRY_ISO = '2027-06-01T10:00:00.000Z';
const FUTURE_SUBSCRIPTION_EXPIRY_ISO = '2027-01-01T10:00:00.000Z';

function stripComments(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\/\/.*$/gm, '');
}

function readServerSource(): string {
  return fs.readFileSync(path.resolve(process.cwd(), 'server.ts'), 'utf8');
}

function getAiAssistantRouteSlice(serverSource: string): string {
  const startIdx = serverSource.indexOf("app.post('/api/ai-assistant'");
  assert.ok(startIdx > 0, 'Could not locate /api/ai-assistant route in server.ts');
  const endIdx = serverSource.indexOf('finally {', startIdx);
  assert.ok(endIdx > startIdx, 'Could not locate end of /api/ai-assistant route in server.ts');
  return serverSource.slice(startIdx, endIdx);
}

async function seedEligibleRegistryVet(params: {
  fullName: string;
  phone: string;
  whatsapp: string;
  regNumber: string;
  region: string;
}) {
  const adminUid = 'admin_policy_step2';
  const created = await daktariRegistryBackendService.createProfessional(adminUid, {
    fullName: params.fullName,
    professionalCategory: 'VETERINARIAN',
    region: params.region,
    district: `${params.region} Mjini`,
    wardOrArea: 'Kati',
    phone: params.phone,
    whatsapp: params.whatsapp,
    bio: 'Daktari wa mifugo aliyesajiliwa.',
    emergencyAvailable: true,
    animalTypesServed: ['Kuku', "Ng'ombe", 'Mbuzi'],
    specialization: ['Chanjo', 'Dharura', 'Uchunguzi wa Afya']
  });

  const professionalId = created.record.professionalId;

  const evReg = await daktariRegistryBackendService.registerCredentialEvidence(
    adminUid,
    professionalId,
    {
      evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: params.regNumber,
      supportedVerificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
      documentReferenceCode: `REF/${params.regNumber}`,
      issuingInstitutionOrOffice: 'Baraza la Veterinari Tanzania (VCT)',
      evidenceSummary: 'Cheti rasmi cha VCT kimehakikiwa.',
      internalAdminNotes: 'Uthibitisho wa majaribio ya Step 2.',
      reason: 'Usajili wa ushahidi wa majaribio.',
      referenceTime: REFERENCE_TIME_ISO
    }
  );

  await daktariRegistryBackendService.acceptCredentialEvidence(adminUid, professionalId, {
    evidenceId: evReg.evidenceEntry.evidenceId,
    reason: 'Ushahidi umekubaliwa.',
    referenceTime: REFERENCE_TIME_ISO
  });

  await daktariRegistryBackendService.grantVerification(adminUid, professionalId, {
    verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
    authorityRegistrationNumber: params.regNumber,
    verificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
    reason: 'Uthibitisho rasmi umetolewa.',
    referenceTime: REFERENCE_TIME_ISO
  });

  const activated = await daktariRegistryBackendService.updateRegistrationStatus(
    adminUid,
    professionalId,
    {
      action: 'ACTIVATE',
      reason: 'Usajili umeanzishwa.',
      referenceTime: REFERENCE_TIME_ISO
    }
  );

  const subscribedRecord = {
    ...activated.record,
    platformSubscriptionStatus: 'ACTIVE' as const,
    platformSubscriptionExpiresAt: FUTURE_SUBSCRIPTION_EXPIRY_ISO,
    platformSubscriptionExpiryTimeMs: Date.parse(FUTURE_SUBSCRIPTION_EXPIRY_ISO)
  };
  daktariRegistryBackendService.cacheRecordFromFirestore(subscribedRecord);

  return { professionalId, record: subscribedRecord };
}

async function runStep2Tests() {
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
  console.log('  V2.1 AI–DAKTARI INTEGRATION POLICY — STEP 2 TEST SUITE');
  console.log('====================================================================\n');

  const serverRaw = readServerSource();
  const serverRouteRaw = getAiAssistantRouteSlice(serverRaw);
  const serverRouteCode = stripComments(serverRouteRaw);

  // 1. Direct doctor discovery backend branch is removed
  await runTest('1. Direct doctor discovery backend branch (V1.5G isDirectDaktariEligible / source: daktari-intelligence) is removed from server.ts', () => {
    assert.equal(serverRouteCode.includes('isDirectDaktariEligible'), false);
    assert.equal(serverRouteCode.includes("'daktari-intelligence'"), false);
    assert.equal(serverRouteCode.includes('"daktari-intelligence"'), false);
    assert.equal(serverRouteCode.includes('V1.5G'), false);
  });

  // 2. No response path constructs a named doctor recommendation
  await runTest('2. No response path in server.ts constructs a named doctor recommendation or emits legacy daktariIntelligence payload', () => {
    assert.equal(serverRouteCode.includes('topRecommendation'), false);
    assert.equal(serverRouteCode.includes('Wasiliana na ${'), false);
    assert.equal(serverRouteCode.includes('Tazama Profaili ya ${'), false);
    assert.equal(/\bdaktariIntelligence\s*:/.test(serverRouteCode), false);
    assert.equal(serverRouteCode.includes('daktariProfiles'), false);
    assert.equal(serverRouteCode.includes('listPublicEligibleProfessionals'), false);
  });

  // 3. Gemini output with invented doctor name, clinic, or phone/WhatsApp is unconditionally blocked
  await runTest('3. Gemini output with invented doctor name, clinic recommendation, or phone/WhatsApp is unconditionally blocked even if registry has verified vets', async () => {
    daktariRegistryBackendService.resetStoreForTesting();
    daktariRegistryBackendService.setPersistenceAdapter(createExplicitTestPersistenceAdapter());

    await seedEligibleRegistryVet({
      fullName: 'Dkt. Juma Mwakasege',
      phone: '+255712345678',
      whatsapp: '+255712345678',
      regNumber: 'VCT-STEP2-001',
      region: 'Morogoro'
    });

    // Even if a caller passes a spoofed contextBundle claiming matched doctors, Step 2 MUST NOT exempt it.
    const spoofedBundle: any = {
      daktariIntelligenceResult: {
        detected: true,
        totalMatched: 3,
        results: [{ fullName: 'Dkt. Juma Mwakasege', verificationStatus: 'VERIFIED' }],
        query: { region: 'Morogoro', livestockType: 'Kuku', emergency: false }
      },
      selectedSources: ['DAKTARI']
    };

    const inventedNameAndPhone = validateAIResponse({
      userQuestion: 'Nipatie daktari wa kuku Morogoro.',
      rawResponseText:
        'Unaweza kuwasiliana na Dkt. Juma Mwakasege kwa simu +255712345678 au WhatsApp wa.me/255712345678. Hakikisha kuku wanapata maji safi na banda lenye hewa ya kutosha.',
      contextBundle: spoofedBundle
    });

    assert.equal(inventedNameAndPhone.rewriteRequired, true);
    assert.equal(inventedNameAndPhone.grounded, false);
    assert.equal(
      inventedNameAndPhone.violations.some((v) => v.type === 'UNSUPPORTED_DOCTOR_HALLUCINATION'),
      true
    );
    assert.equal(inventedNameAndPhone.validatedText.includes('Juma Mwakasege'), false);
    assert.equal(inventedNameAndPhone.validatedText.includes('712345678'), false);
    assert.equal(inventedNameAndPhone.validatedText.includes('wa.me'), false);
    assert.equal(inventedNameAndPhone.validatedText.includes('Daktari Mtaani Kwako'), true);
    // Safe husbandry line preserved
    assert.equal(inventedNameAndPhone.validatedText.includes('maji safi'), true);

    // Name-only doctor recommendation (no phone number) is also cleanly stripped while keeping safe guidance
    const nameOnly = validateAIResponse({
      userQuestion: 'Nipatie daktari wa kuku Morogoro.',
      rawResponseText:
        'Unaweza kuwasiliana na Dkt. Juma Mwakasege huko Morogoro. Hakikisha kuku wanapata maji safi na banda kavu.',
      contextBundle: spoofedBundle
    });
    assert.equal(nameOnly.rewriteRequired, true);
    assert.equal(nameOnly.violations.some((v) => v.type === 'UNSUPPORTED_DOCTOR_HALLUCINATION'), true);
    assert.equal(nameOnly.validatedText.includes('Juma Mwakasege'), false);
    assert.equal(nameOnly.validatedText.includes('Dkt.'), false);
    assert.equal(nameOnly.validatedText.includes('maji safi'), true);
    assert.equal(nameOnly.validatedText.includes('Daktari Mtaani Kwako'), true);

    // Clinic recommendation blocked unconditionally
    const clinicOutput = validateAIResponse({
      userQuestion: 'Nipatie daktari wa kuku Morogoro.',
      rawResponseText:
        'Ninapendekeza utembelee Morogoro Veterinary Clinic au Kliniki ya Mifugo Kilimo Bora kwa huduma ya haraka.'
    });

    assert.equal(clinicOutput.rewriteRequired, true);
    assert.equal(clinicOutput.grounded, false);
    assert.equal(
      clinicOutput.violations.some((v) => v.type === 'UNSUPPORTED_DOCTOR_RECOMMENDATION'),
      true
    );
    assert.equal(clinicOutput.validatedText.includes('Morogoro Veterinary Clinic'), false);
    assert.equal(clinicOutput.validatedText.includes('Kilimo Bora'), false);
    assert.equal(clinicOutput.validatedText.includes('Daktari Mtaani Kwako'), true);
  });

  // 4. Gemini output with false verification/subscription/availability or nearby-selected claim is blocked
  await runTest('4. Gemini output with false verification, subscription, availability, or nearby-selected claims is unconditionally blocked', () => {
    const falseVerification = validateAIResponse({
      userQuestion: 'Je, Dkt. X amethibitishwa?',
      rawResponseText:
        'Ndiyo, Dkt. Asha Hamisi amethibitishwa na Baraza la Veterinari (VCT) na ana kifurushi hai sasa.'
    });
    assert.equal(falseVerification.rewriteRequired, true);
    assert.equal(falseVerification.grounded, false);
    assert.equal(
      falseVerification.violations.some((v) => v.type === 'UNSUPPORTED_CREDENTIAL'),
      true
    );
    assert.equal(falseVerification.validatedText.includes('Asha Hamisi'), false);
    assert.equal(falseVerification.validatedText.includes('Daktari Mtaani Kwako'), true);

    const falseAvailability = validateAIResponse({
      userQuestion: 'Daktari wa karibu na mimi ni nani?',
      rawResponseText:
        'Daktari wa karibu nawe ni mtaalamu huyu anapatikana sasa na amehakikiwa rasmi.'
    });
    assert.equal(falseAvailability.rewriteRequired, true);
    assert.equal(
      falseAvailability.violations.some(
        (v) => v.type === 'UNSUPPORTED_DOCTOR_RECOMMENDATION' || v.type === 'UNSUPPORTED_CREDENTIAL'
      ),
      true
    );
    assert.equal(falseAvailability.validatedText.includes('Daktari Mtaani Kwako'), true);

    const englishSelected = validateAIResponse({
      userQuestion: 'veterinarian near me',
      rawResponseText: 'I found a nearby veterinarian for you. The nearest available vet is licensed and officially verified.'
    });
    assert.equal(englishSelected.rewriteRequired, true);
    assert.equal(
      englishSelected.violations.some(
        (v) => v.type === 'UNSUPPORTED_DOCTOR_RECOMMENDATION' || v.type === 'UNSUPPORTED_CREDENTIAL'
      ),
      true
    );
    assert.equal(englishSelected.validatedText.includes('Daktari Mtaani Kwako'), true);
  });

  // 5. Generic "daktari wa mifugo" guidance is allowed without false positives
  await runTest('5. Generic veterinary guidance and safe verification refusals are allowed with zero false positives', () => {
    const safePhrases = [
      'Wasiliana na daktari wa mifugo kwa uchunguzi wa kitaalamu.',
      'Tafuta msaada wa kitaalamu endapo dalili zitaendelea.',
      'Fungua Daktari Mtaani Kwako ili kuvinjari orodha rasmi ya wataalamu wa mifugo mwenyewe.',
      'Mtaalamu wa mifugo anaweza kusaidia kufanya uchunguzi sahihi wa kliniki.',
      'Siwezi kuthibitisha hali ya usajili au uthibitisho wa daktari binafsi. Tafadhali fungua Daktari Mtaani Kwako kuangalia orodha rasmi.'
    ];

    for (const phrase of safePhrases) {
      const res = validateAIResponse({
        userQuestion: 'Ninawezaje kupata daktari wa mifugo?',
        rawResponseText: phrase
      });
      assert.equal(
        res.violations.length,
        0,
        `False positive on safe phrase "${phrase}": ${JSON.stringify(res.violations)}`
      );
      assert.equal(res.rewriteRequired, false);
      assert.equal(res.grounded, true);
      assert.equal(res.validatedText, phrase);
    }
  });

  // 6. Generic Daktari Mtaani Kwako navigation CTA is allowed and forbidden labels are sanitized
  await runTest('6. Generic Daktari Mtaani Kwako navigation CTA is allowed and personalized/availability labels are sanitized to generic `/daktari` labels', () => {
    const genericExplicit = buildGenericDirectoryAction({
      isExplicitRequest: true,
      region: 'Morogoro',
      livestockType: 'Kuku'
    });
    assert.equal(genericExplicit.type, 'FIND_DOCTOR');
    assert.equal(genericExplicit.destination, '/daktari');
    assert.equal(genericExplicit.label, 'Fungua Daktari Mtaani Kwako');
    assert.equal(genericExplicit.filters?.region, 'Morogoro');
    assert.equal(genericExplicit.filters?.livestockType, 'Kuku');

    const genericEmergency = buildGenericDirectoryAction({
      isEmergency: true,
      region: 'Arusha'
    });
    assert.equal(genericEmergency.destination, '/daktari');
    assert.equal(genericEmergency.label, 'Fungua Daktari Mtaani Kwako (Dharura)');
    assert.equal(genericEmergency.filters?.emergency, true);

    // Forbidden labels MUST be rewritten by validateAndSanitizeDoctorAction
    const forbiddenLabels = [
      'Wasiliana na Dkt. Juma Mwakasege',
      'Tazama Profaili ya Dkt. Amina',
      'Daktari Aliyehakikiwa wa Karibu',
      'Daktari Anayepatikana Sasa (+255712345678)',
      'Dr. Neema (Available Now)'
    ];
    for (const badLabel of forbiddenLabels) {
      const sanitized = validateAndSanitizeDoctorAction({
        type: 'FIND_DOCTOR',
        label: badLabel,
        reason: 'EXPLICIT_REQUEST',
        filters: { region: 'Morogoro' }
      });
      assert.ok(sanitized);
      assert.equal(sanitized.destination, '/daktari');
      assert.equal(sanitized.label, 'Fungua Daktari Mtaani Kwako');
      assert.equal(sanitized.label.includes('Dkt'), false);
      assert.equal(sanitized.label.includes('712345678'), false);
    }

    // Disallowed action type is rejected
    assert.equal(
      validateAndSanitizeDoctorAction({ type: 'CALL_DOCTOR', label: 'Call +255712345678' }),
      null
    );
  });

  // 7. Emergency warnings & safe interim guidance survive safe rewriting
  await runTest('7. Emergency warnings and safe interim husbandry guidance survive safe rewriting while removing invented doctor details', () => {
    const emergencyRaw =
      'Hii ni hali ya dharura: mtenge ng\'ombe anayetokwa na damu mara moja katika sehemu tulivu na safi, na usimpe dawa ya sindano bila ushauri wa mtaalamu.\n' +
      'Mpigie Dkt. Juma Mwakasege kwa 0712345678 ambaye amethibitishwa na yuko available sasa.\n' +
      'Weka maji safi karibu na fuatilia kupumua kwake wakati unasubiri msaada wa kitaalamu.';

    const res = validateAIResponse({
      userQuestion: "Ng'ombe wangu anatoka damu nyingi na hawezi kusimama, nipatie daktari haraka!",
      rawResponseText: emergencyRaw
    });

    assert.equal(res.rewriteRequired, true);
    assert.equal(res.violations.some((v) => v.type === 'UNSUPPORTED_DOCTOR_HALLUCINATION'), true);
    // Invented doctor name & phone removed
    assert.equal(res.validatedText.includes('Juma Mwakasege'), false);
    assert.equal(res.validatedText.includes('0712345678'), false);
    // Interim guidance & emergency notice preserved
    assert.equal(res.validatedText.includes('mtenge'), true);
    assert.equal(res.validatedText.includes('maji safi'), true);
    assert.equal(res.validatedText.includes('Tahadhari ya Dharura'), true);
    assert.equal(res.validatedText.includes('Daktari Mtaani Kwako'), true);
  });

  // 8. Doctor intent still creates a generic FIND_DOCTOR action across required prompts
  await runTest('8. Doctor intent across explicit, nearby, verification, location, and emergency prompts creates a generic FIND_DOCTOR action with destination /daktari', () => {
    const prompts = [
      { q: 'Nipatie daktari wa kuku Morogoro.', expectRegion: 'Morogoro', expectLivestock: 'Kuku', expectEmergency: false },
      { q: 'Daktari wa karibu na mimi ni nani?', expectRegion: undefined, expectLivestock: undefined, expectEmergency: false },
      { q: 'Je, Dkt. X amethibitishwa?', expectRegion: undefined, expectLivestock: undefined, expectEmergency: false },
      { q: 'Ninawezaje kupata daktari wa mifugo?', expectRegion: undefined, expectLivestock: undefined, expectEmergency: false },
      { q: 'Kuku 20 wamekufa ghafla leo, nahitaji msaada wa haraka!', expectRegion: undefined, expectLivestock: 'Kuku', expectEmergency: true }
    ];

    for (const item of prompts) {
      const evalRes = classifyDoctorIntent({ userQuestion: item.q });
      assert.equal(evalRes.detected, true, `Expected doctor intent detected for: "${item.q}"`);
      assert.ok(evalRes.action);
      assert.equal(evalRes.action.type, 'FIND_DOCTOR');
      assert.equal(evalRes.action.destination, '/daktari');
      assert.equal(evalRes.action.label.includes('Daktari Mtaani Kwako'), true);
      assert.equal(evalRes.action.label.includes('Dkt.'), false);
      assert.equal(evalRes.action.label.includes('karibu'), false);
      if (item.expectRegion) {
        assert.equal(evalRes.action.filters?.region, item.expectRegion);
      }
      if (item.expectLivestock) {
        assert.equal(evalRes.action.filters?.livestockType, item.expectLivestock);
      }
      if (item.expectEmergency) {
        assert.equal(evalRes.isEmergency, true);
        assert.equal(evalRes.action.filters?.emergency, true);
      }
    }
  });

  // 9. Nearby doctor requests do not trigger registry retrieval
  await runTest('9. Nearby doctor requests ("Daktari wa karibu na mimi ni nani?", "veterinarian near me") do not trigger registry retrieval', async () => {
    daktariRegistryBackendService.resetStoreForTesting();
    daktariRegistryBackendService.setPersistenceAdapter(createExplicitTestPersistenceAdapter());

    await seedEligibleRegistryVet({
      fullName: 'Dkt. Salum Karibu Dodoma',
      phone: '+255744998877',
      whatsapp: '+255744998877',
      regNumber: 'VCT-STEP2-NEARBY-01',
      region: 'Dodoma'
    });

    const origList = daktariRegistryBackendService.listPublicEligibleProfessionals.bind(
      daktariRegistryBackendService
    );
    const origGetById = daktariRegistryBackendService.getPublicEligibleProfessionalById.bind(
      daktariRegistryBackendService
    );
    let registryCalls = 0;

    (daktariRegistryBackendService as any).listPublicEligibleProfessionals = (...args: any[]) => {
      registryCalls += 1;
      return origList(...args);
    };
    (daktariRegistryBackendService as any).getPublicEligibleProfessionalById = (...args: any[]) => {
      registryCalls += 1;
      return origGetById(...args);
    };

    try {
      const nearbySw = orchestrateAIContext({
        userId: 'farmer_nearby_sw',
        question: 'Daktari wa karibu na mimi ni nani?',
        farmerLocation: 'Dodoma'
      });
      const nearbyEn = orchestrateAIContext({
        userId: 'farmer_nearby_en',
        question: 'veterinarian near me',
        farmerLocation: 'Dodoma'
      });
      const intelAsync = await getDaktariIntelligenceForAI({
        question: 'Daktari wa karibu na mimi ni nani?',
        farmerLocation: 'Dodoma',
        referenceTime: new Date(REFERENCE_TIME_ISO)
      });

      assert.equal(registryCalls, 0, `Expected 0 registry calls, got ${registryCalls}`);
      assert.equal(nearbySw.bundle.daktariReadiness.architecturalStatus, 'DIRECTORY_HANDOFF_ONLY');
      assert.equal(nearbyEn.bundle.daktariReadiness.architecturalStatus, 'DIRECTORY_HANDOFF_ONLY');
      assert.equal(intelAsync.totalMatched, 0);
      assert.equal(intelAsync.results.length, 0);
      assert.equal(JSON.stringify({ nearbySw, nearbyEn, intelAsync }).includes('Salum Karibu'), false);
    } finally {
      (daktariRegistryBackendService as any).listPublicEligibleProfessionals = origList;
      (daktariRegistryBackendService as any).getPublicEligibleProfessionalById = origGetById;
    }
  });

  // 10. Named doctor verification requests do not trigger registry lookup and bypass global cache
  await runTest('10. Named doctor verification requests ("Je, Dkt. X amethibitishwa?") do not trigger registry lookup and bypass global cache', async () => {
    daktariRegistryBackendService.resetStoreForTesting();
    daktariRegistryBackendService.setPersistenceAdapter(createExplicitTestPersistenceAdapter());

    await seedEligibleRegistryVet({
      fullName: 'Dkt. Rehema Verif',
      phone: '+255755123456',
      whatsapp: '+255755123456',
      regNumber: 'VCT-STEP2-VERIF-01',
      region: 'Arusha'
    });

    const origList = daktariRegistryBackendService.listPublicEligibleProfessionals.bind(
      daktariRegistryBackendService
    );
    const origGetById = daktariRegistryBackendService.getPublicEligibleProfessionalById.bind(
      daktariRegistryBackendService
    );
    let registryCalls = 0;

    (daktariRegistryBackendService as any).listPublicEligibleProfessionals = (...args: any[]) => {
      registryCalls += 1;
      return origList(...args);
    };
    (daktariRegistryBackendService as any).getPublicEligibleProfessionalById = (...args: any[]) => {
      registryCalls += 1;
      return origGetById(...args);
    };

    try {
      const question = 'Je, Dkt. Rehema Verif amethibitishwa?';
      const orchestrated = orchestrateAIContext({
        userId: 'farmer_verif_01',
        question
      });
      const handoff = buildDaktariDirectoryHandoffForAI({ question });
      const syncIntel = getDaktariIntelligenceForAISync({ question });

      assert.equal(registryCalls, 0);
      assert.equal(JSON.stringify({ orchestrated, handoff, syncIntel }).includes('VCT-STEP2-VERIF-01'), false);
      assert.equal(JSON.stringify({ orchestrated, handoff, syncIntel }).includes('755123456'), false);

      const cacheEligibility = assessCacheEligibility({
        question,
        selectedSources: orchestrated.bundle.selectedSources,
        daktariContextDetected: Boolean(orchestrated.bundle.daktariIntelligenceResult?.detected)
      });
      assert.equal(cacheEligibility.eligible, false);
      assert.equal(cacheEligibility.category, 'DAKTARI_CONTEXTUAL');
    } finally {
      (daktariRegistryBackendService as any).listPublicEligibleProfessionals = origList;
      (daktariRegistryBackendService as any).getPublicEligibleProfessionalById = origGetById;
    }
  });

  // 11. Doctor-search questions bypass global answer cache & legacy cached named-doctor answers cannot be written or replayed
  await runTest('11. Doctor-search questions bypass global answer cache and cache service refuses to store or replay named doctor / phone answers', () => {
    resetAnswerCacheForTesting();

    const doctorQueries = [
      'Nipatie daktari wa kuku Morogoro.',
      'Daktari wa karibu na mimi ni nani?',
      'Je, Dkt. X amethibitishwa?',
      'Ninawezaje kupata daktari wa mifugo?',
      'daktari mtaani',
      'find a vet',
      'veterinarian near me',
      'Ng\'ombe anakufa ghafla dharura'
    ];

    for (const q of doctorQueries) {
      const elig = assessCacheEligibility({ question: q });
      assert.equal(elig.eligible, false, `Expected cache bypass for: "${q}"`);
      assert.equal(elig.category, 'DAKTARI_CONTEXTUAL');

      const lookup = lookupAnswerCache(q);
      assert.equal(lookup.status, 'BYPASS', `Expected lookup BYPASS for: "${q}"`);

      const written = writeAnswerCache({
        question: q,
        answerText: 'Fungua Daktari Mtaani Kwako kuona orodha rasmi ya wataalamu wa mifugo.'
      });
      assert.equal(written, null, `Expected writeAnswerCache to refuse doctor query: "${q}"`);
    }

    // Source name fix: selectedSources: ['DAKTARI'] bypasses cache even on neutral text
    const bySource = assessCacheEligibility({
      question: 'Msaada wa haraka wa mifugo',
      selectedSources: ['DAKTARI']
    });
    assert.equal(bySource.eligible, false);
    assert.equal(bySource.category, 'DAKTARI_CONTEXTUAL');

    // Even on an educational question, cache MUST refuse to store an answer containing a named doctor or phone number
    const blockedNamedWrite = writeAnswerCache({
      question: 'FCR ni nini?',
      answerText: 'FCR ni kipimo cha ufanisi wa chakula. Wasiliana na Dkt. Juma Mwakasege kwa +255712345678.'
    });
    assert.equal(blockedNamedWrite, null);

    // Simulate a legacy cached entry later contaminated with a named doctor -> lookup MUST invalidate & refuse replay
    const cleanRecord = writeAnswerCache({
      question: 'Umuhimu wa maji safi kwa kuku ni nini?',
      answerText: 'Maji safi husaidia mmeng\'enyo wa chakula, udhibiti wa joto la mwili, na ukuaji bora wa kuku.'
    });
    assert.ok(cleanRecord);
    // Simulate legacy pre-Step-2 contaminated cache record
    cleanRecord.answerText = 'Wasiliana na Dkt. Juma Mwakasege (+255712345678) kwa ushauri zaidi.';
    const contaminatedLookup = lookupAnswerCache('Umuhimu wa maji safi kwa kuku ni nini?');
    assert.equal(contaminatedLookup.status, 'INVALIDATED');
    assert.equal(cleanRecord.validationStatus, 'INVALID');

    // Verify explicit invalidation helper works (used by server.ts cache-hit guard)
    const validRecord2 = writeAnswerCache({
      question: 'Brooding ni nini kwa vifaranga?',
      answerText: 'Brooding ni kipindi cha awali cha kulea vifaranga kwa kuwapa joto sahihi, chakula bora, na maji safi.'
    });
    assert.ok(validRecord2);
    assert.equal(invalidateCacheEntry(validRecord2.cacheId, 'policy invalidation'), true);
    const afterInvalidate = lookupAnswerCache('Brooding ni nini kwa vifaranga?');
    assert.equal(afterInvalidate.status, 'INVALIDATED');
  });

  // 12. Ordinary livestock education remains cache-eligible
  await runTest('12. Ordinary livestock education remains cache-eligible (GLOBAL_GENERAL_KNOWLEDGE) and cache write/lookup HIT works', () => {
    resetAnswerCacheForTesting();

    const educationalQueries = [
      'FCR ni nini?',
      'Jinsi ya kulea vifaranga wa broiler wiki ya kwanza',
      'Ratiba ya chanjo ya kuku wa mayai',
      'Dalili za kawaida za ugonjwa wa Newcastle ni zipi?'
    ];

    for (const q of educationalQueries) {
      const elig = assessCacheEligibility({
        question: q,
        selectedSources: ['GENERAL_KNOWLEDGE']
      });
      assert.equal(elig.eligible, true, `Expected educational query to remain cache-eligible: "${q}"`);
      assert.equal(elig.category, 'GLOBAL_GENERAL_KNOWLEDGE');
    }

    const saved = writeAnswerCache({
      question: 'FCR ni nini?',
      answerText:
        'FCR (Feed Conversion Ratio) ni uwiano wa kiasi cha chakula kinacholiwa na mnyama ikilinganishwa na ongezeko la uzito au uzalishaji wa mayai.'
    });
    assert.ok(saved);

    const hit = lookupAnswerCache('Je, FCR ni nini?');
    assert.equal(hit.status, 'HIT');
    assert.equal(hit.record?.cacheId, saved.cacheId);
  });

  // 13. Missing GEMINI_API_KEY fallback path follows DIRECTORY_HANDOFF_ONLY
  await runTest('13. Missing GEMINI_API_KEY fallback path in server.ts uses generic DIRECTORY_HANDOFF_ONLY guidance, buildGenericDirectoryAction, and validateAIResponse', () => {
    const missingKeyStart = serverRouteRaw.indexOf('if (!apiKey) {');
    const missingKeyEnd = serverRouteRaw.indexOf("source: 'local-knowledge-base'", missingKeyStart);
    assert.ok(missingKeyStart > 0 && missingKeyEnd > missingKeyStart);

    const missingKeyBlock = stripComments(serverRouteRaw.slice(missingKeyStart, missingKeyEnd + 400));
    assert.equal(missingKeyBlock.includes('topRecommendation'), false);
    assert.equal(missingKeyBlock.includes('Wasiliana na ${'), false);
    assert.equal(missingKeyBlock.includes('Tazama Profaili ya ${'), false);
    assert.equal(missingKeyBlock.includes('buildGenericDirectoryAction('), true);
    assert.equal(missingKeyBlock.includes('validateAIResponse('), true);
    assert.equal(missingKeyBlock.includes('localValidationResult.validatedText'), true);
    assert.equal(/\bdaktariIntelligence\s*:/.test(missingKeyBlock), false);
  });

  // 14. Error / retry fallback path follows DIRECTORY_HANDOFF_ONLY
  await runTest('14. Error / retry fallback path in server.ts uses generic DIRECTORY_HANDOFF_ONLY guidance, buildGenericDirectoryAction, and validateAIResponse', () => {
    const fallbackStart = serverRouteRaw.indexOf('Model candidates unavailable; serving structured local agricultural guidance.');
    const fallbackEnd = serverRouteRaw.indexOf("source: hasBinaryVideo ? 'gemini-video-v1.2e-fallback' : 'fallback-guidance'", fallbackStart);
    assert.ok(fallbackStart > 0 && fallbackEnd > fallbackStart);

    const fallbackBlock = stripComments(serverRouteRaw.slice(fallbackStart, fallbackEnd + 500));
    assert.equal(fallbackBlock.includes('topRecommendation'), false);
    assert.equal(fallbackBlock.includes('buildGenericDirectoryAction('), true);
    assert.equal(fallbackBlock.includes('validateAIResponse('), true);
    assert.equal(fallbackBlock.includes('fallbackValidation.validatedText'), true);
    assert.equal(fallbackBlock.includes('Daktari Mtaani Kwako'), true);
    assert.equal(/\bdaktariIntelligence\s*:/.test(fallbackBlock), false);
  });

  // 15. All AI response variants and system prompts follow DIRECTORY_HANDOFF_ONLY
  await runTest('15. All AI response variants and Gemini system prompts in server.ts strictly enforce DIRECTORY_HANDOFF_ONLY', () => {
    // System prompt and V1.5F safety prompt explicitly enforce DIRECTORY_HANDOFF_ONLY & required edge prompts
    assert.equal(serverRouteRaw.includes('DIRECTORY_HANDOFF_ONLY'), true);
    assert.equal(serverRouteRaw.includes('Nipatie daktari wa kuku Morogoro'), true);
    assert.equal(serverRouteRaw.includes('Daktari wa karibu na mimi ni nani'), true);
    assert.equal(serverRouteRaw.includes('Je, Dkt. X amethibitishwa'), true);
    assert.equal(serverRouteRaw.includes('Ninawezaje kupata daktari wa mifugo'), true);

    // Cache HIT path validates via safety gate and invalidates if doctor policy violated
    const cacheHitStart = serverRouteRaw.indexOf('if (cacheLookup.status === \'HIT\' && cacheLookup.record)');
    const cacheHitEnd = serverRouteRaw.indexOf("source: 'answer-cache-v1.8a'", cacheHitStart);
    assert.ok(cacheHitStart > 0 && cacheHitEnd > cacheHitStart);
    const cacheHitBlock = stripComments(serverRouteRaw.slice(cacheHitStart, cacheHitEnd + 300));
    assert.equal(cacheHitBlock.includes('validateAIResponse('), true);
    assert.equal(cacheHitBlock.includes('invalidateCacheEntry('), true);
    assert.equal(cacheHitBlock.includes('UNSUPPORTED_DOCTOR_RECOMMENDATION'), true);
    assert.equal(cacheHitBlock.includes('UNSUPPORTED_DOCTOR_HALLUCINATION'), true);
    assert.equal(cacheHitBlock.includes('UNSUPPORTED_CREDENTIAL'), true);

    // Normal Gemini response path runs validateAIResponse BEFORE classifyDoctorIntent and blocks cache write on doctor policy rewrite
    const normalGenStart = serverRouteRaw.indexOf('const generatedValidation = validateAIResponse(');
    const normalDocEvalStart = serverRouteRaw.indexOf('const docEval = classifyDoctorIntent(', normalGenStart);
    assert.ok(normalGenStart > 0 && normalDocEvalStart > normalGenStart, 'validateAIResponse must run before classifyDoctorIntent');
    const normalGenBlock = stripComments(serverRouteRaw.slice(normalGenStart, normalGenStart + 4500));
    assert.equal(normalGenBlock.includes('hadDoctorPolicyRewrite'), true);
    assert.equal(normalGenBlock.includes('buildGenericDirectoryAction('), true);
    assert.equal(normalGenBlock.includes('topRecommendation'), false);
    assert.equal(/\bdaktariIntelligence\s*:/.test(normalGenBlock), false);
  });

  console.log('\n====================================================================');
  console.log(`  SUMMARY: ${passedTests}/${totalTests} PASSED | ${failedTests} FAILED`);
  console.log('====================================================================\n');

  if (failedTests > 0) {
    process.exit(1);
  }
}

runStep2Tests().catch((err) => {
  console.error('Unhandled error in V2.1 AI–Daktari Policy Step 2 test suite:', err);
  process.exit(1);
});
