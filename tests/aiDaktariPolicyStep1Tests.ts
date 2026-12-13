/**
 * UFUGAJI UPDATE V2.1 — AI–DAKTARI INTEGRATION POLICY
 * STEP 1 VERIFICATION SUITE: REMOVE AI REGISTRY RETRIEVAL
 *
 * Verifies all 11 mandatory Step 1 assertions:
 * 1.  AI doctor intent detection still works.
 * 2.  AI doctor handoff still detected with `/daktari` route.
 * 3.  AI retrieval NEVER calls `daktariRegistryBackendService.listPublicEligibleProfessionals()` (runtime spy + static source proof).
 * 4.  AI never returns registry professional names.
 * 5.  AI never returns phone numbers or WhatsApp numbers.
 * 6.  AI never produces `topRecommendation`, `totalMatched > 0`, or non-empty `results`, and `rankDaktariResults()` always returns `[]`.
 * 7.  AI context (`orchestrateAIContext`) contains zero individual professional profiles and enforces `DIRECTORY_HANDOFF_ONLY` directives.
 * 8.  Client-supplied `daktariProfiles` / `existingProfiles` never enter AI context or results.
 * 9.  Generic Daktari Mtaani Kwako guidance is present (both standard and emergency modes).
 * 10. Existing registry public directory service (`daktariRegistryBackendService.listPublicEligibleProfessionals()`) still works unchanged.
 * 11. Existing unrelated exports & compatibility contracts still work cleanly without referencing mock vet data.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

process.env.NODE_ENV = 'test';

import {
  detectDaktariSearchIntent,
  buildDaktariQuery,
  buildDaktariHandoff,
  buildDaktariDirectoryGuidanceSwahili,
  buildDaktariDirectoryHandoffForAI,
  getDaktariVerificationStatus,
  normalizeToDaktariContextProfile,
  getAuthoritativeDaktariProfilesSync,
  getAuthoritativeDaktariProfiles,
  rankDaktariResults,
  searchDaktariProfessionalsSync,
  searchDaktariProfessionals,
  getDaktariIntelligenceForAISync,
  getDaktariIntelligenceForAI
} from '../src/services/aiDaktariLoopService';

import {
  orchestrateAIContext,
  extractDaktariContext,
  getDaktariContextPlaceholder
} from '../src/services/aiContextOrchestrator';

import {
  createExplicitTestPersistenceAdapter,
  daktariRegistryBackendService
} from '../src/services/daktariRegistryBackendService';

const REFERENCE_TIME_ISO = '2026-06-01T10:00:00.000Z';
const FUTURE_VERIFICATION_EXPIRY_ISO = '2027-06-01T10:00:00.000Z';
const FUTURE_SUBSCRIPTION_EXPIRY_ISO = '2027-01-01T10:00:00.000Z';

function createTestPersistenceAdapter() {
  return createExplicitTestPersistenceAdapter();
}

async function seedEligibleProfessional(params: {
  fullName: string;
  phoneNumber: string;
  whatsappNumber: string;
  authorityRegistrationNumber: string;
  region?: string;
  withActiveSubscription?: boolean;
}) {
  const adminUid = 'admin_policy_step1';
  const createdRes = await daktariRegistryBackendService.createProfessional(adminUid, {
    fullName: params.fullName,
    professionalCategory: 'VETERINARIAN',
    region: params.region || 'Arusha',
    district: 'Arusha Mjini',
    wardOrArea: 'Kaloleni',
    phone: params.phoneNumber,
    whatsapp: params.whatsappNumber,
    bio: 'Mtaalamu wa afya ya mifugo.',
    emergencyAvailable: true,
    animalTypesServed: ["Ng'ombe", 'Kuku', 'Mbuzi'],
    specialization: ['Uchunguzi wa Afya', 'Chanjo', 'Dharura']
  });
  const professionalId = createdRes.record.professionalId;

  const evReg = await daktariRegistryBackendService.registerCredentialEvidence(
    adminUid,
    professionalId,
    {
      evidenceType: 'AUTHORITY_REGISTRATION_CERTIFICATE',
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: params.authorityRegistrationNumber,
      supportedVerificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
      documentReferenceCode: `REF/${params.authorityRegistrationNumber}`,
      issuingInstitutionOrOffice: 'Baraza la Veterinari Tanzania (VCT)',
      evidenceSummary: 'Cheti halisi kimehakikiwa na msimamizi.',
      internalAdminNotes: 'Imekaguliwa na msimamizi wa daftari.',
      reason: 'Kusajili ushahidi wa mamlaka kwa majaribio ya Step 1.',
      referenceTime: REFERENCE_TIME_ISO
    }
  );
  const evidenceId = evReg.evidenceEntry.evidenceId;

  await daktariRegistryBackendService.acceptCredentialEvidence(
    adminUid,
    professionalId,
    {
      evidenceId,
      reason: 'Ushahidi umekubaliwa baada ya ukaguzi.',
      referenceTime: REFERENCE_TIME_ISO
    }
  );

  await daktariRegistryBackendService.grantVerification(
    adminUid,
    professionalId,
    {
      verificationAuthority: 'STATUTORY_VETERINARY_COUNCIL',
      authorityRegistrationNumber: params.authorityRegistrationNumber,
      verificationExpiryDate: FUTURE_VERIFICATION_EXPIRY_ISO,
      reason: 'Uthibitisho umetolewa rasmi.',
      referenceTime: REFERENCE_TIME_ISO
    }
  );

  const activated = await daktariRegistryBackendService.updateRegistrationStatus(
    adminUid,
    professionalId,
    {
      action: 'ACTIVATE',
      reason: 'Usajili umeanzishwa.',
      referenceTime: REFERENCE_TIME_ISO
    }
  );

  let finalRecord = activated.record;
  if (params.withActiveSubscription !== false) {
    finalRecord = {
      ...finalRecord,
      platformSubscriptionStatus: 'ACTIVE',
      platformSubscriptionExpiresAt: FUTURE_SUBSCRIPTION_EXPIRY_ISO,
      platformSubscriptionExpiryTimeMs: Date.parse(FUTURE_SUBSCRIPTION_EXPIRY_ISO)
    };
    daktariRegistryBackendService.cacheRecordFromFirestore(finalRecord);
  }

  return { professionalId, record: finalRecord };
}

async function runStep1Tests() {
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
  console.log('  V2.1 AI–DAKTARI INTEGRATION POLICY — STEP 1 TEST SUITE');
  console.log('====================================================================\n');

  // 1. AI doctor intent detection still works
  await runTest('1. AI doctor intent detection still works across explicit, nearby, location, specialty, livestock, emergency, and non-doctor queries', () => {
    assert.equal(detectDaktariSearchIntent('Nahitaji daktari wa mifugo'), 'DAKTARI_SEARCH');
    assert.equal(detectDaktariSearchIntent('Nitafutie daktari wa karibu hapa nilipo'), 'DAKTARI_NEARBY');
    assert.equal(detectDaktariSearchIntent('Nahitaji daktari wa mifugo Arusha'), 'DAKTARI_BY_LOCATION');
    assert.equal(detectDaktariSearchIntent('Nahitaji daktari wa chanjo ya mifugo'), 'DAKTARI_BY_SPECIALTY');
    assert.equal(detectDaktariSearchIntent('Nahitaji daktari wa ngombe'), 'DAKTARI_BY_LIVESTOCK');
    assert.equal(detectDaktariSearchIntent('Nahitaji daktari aliyehakikiwa'), 'DAKTARI_VERIFIED_ONLY');
    assert.equal(detectDaktariSearchIntent('Ngombe wangu anakufa dharura nahitaji daktari'), 'DAKTARI_EMERGENCY');
    assert.equal(detectDaktariSearchIntent('Kuku wangu wanakufa ghafla mahututi'), 'DAKTARI_EMERGENCY');
    assert.equal(detectDaktariSearchIntent('Jinsi ya kulisha kuku wa mayai'), 'NO_DAKTARI_INTENT');

    // Mara region safety: "mara nyingi" should NOT falsely match Mara region
    const qNotMara = buildDaktariQuery('Nahitaji daktari kuku wanakohoa mara nyingi');
    assert.equal(qNotMara.region, undefined);

    // Explicit "mkoa wa Mara" DOES match Mara
    const qMara = buildDaktariQuery('Nahitaji daktari wa mifugo mkoa wa Mara');
    assert.equal(qMara.region, 'Mara');

    // Query never extracts specificDoctorName
    const qNamed = buildDaktariQuery('Nitafutie Dkt. Juma wa Arusha');
    assert.equal(qNamed.region, 'Arusha');
    assert.equal((qNamed as any).specificDoctorName, undefined);
  });

  // 2. AI doctor handoff still detected
  await runTest('2. AI doctor handoff is detected and directs user to `/daktari` without individual doctor details', () => {
    const emergencyHandoff = buildDaktariHandoff({
      source: 'AI_CONVERSATION',
      signalType: 'EMERGENCY_DETECTED',
      livestockType: "Ng'ombe",
      location: 'Arusha',
      urgency: 'EMERGENCY'
    });
    assert.equal(emergencyHandoff.urgency, 'EMERGENCY');
    assert.equal(emergencyHandoff.suggestedAction, 'EMERGENCY_CARE');
    assert.equal(emergencyHandoff.directoryRoute, '/daktari');
    assert.equal(emergencyHandoff.explanatoryNoteSwahili.includes('Daktari Mtaani Kwako'), true);

    const visualHandoff = buildDaktariDirectoryHandoffForAI({
      question: 'Nahitaji daktari wa kuku Arusha',
      farmerLocation: 'Arusha',
      hasMediaWithDistress: true
    });
    assert.equal(visualHandoff.detected, true);
    assert.equal(visualHandoff.status, 'DIRECTORY_HANDOFF_ONLY');
    assert.equal(visualHandoff.policyMode, 'DIRECTORY_HANDOFF_ONLY');
    assert.equal(visualHandoff.directoryRoute, '/daktari');
    assert.equal(visualHandoff.handoff?.signalType, 'INSUFFICIENT_VISUAL_EVIDENCE');
    assert.equal(visualHandoff.handoff?.directoryRoute, '/daktari');

    const nonDoctor = buildDaktariDirectoryHandoffForAI({
      question: 'Jinsi ya kutengeneza banda bora la kuku wa kienyeji'
    });
    assert.equal(nonDoctor.detected, false);
    assert.equal(nonDoctor.intent, 'NO_DAKTARI_INTENT');
    assert.equal(nonDoctor.status, 'NO_RESULT');
    assert.equal(nonDoctor.results.length, 0);
    assert.equal(nonDoctor.totalMatched, 0);
    assert.equal(nonDoctor.topRecommendation, undefined);
  });

  // 3. AI retrieval NEVER calls daktariRegistryBackendService.listPublicEligibleProfessionals()
  await runTest('3. AI retrieval NEVER calls `daktariRegistryBackendService.listPublicEligibleProfessionals()` (runtime spy + static source proof)', async () => {
    daktariRegistryBackendService.resetStoreForTesting();
    daktariRegistryBackendService.setPersistenceAdapter(createTestPersistenceAdapter());

    await seedEligibleProfessional({
      fullName: 'Dkt. Amina Halisi Arusha',
      phoneNumber: '+255712345678',
      whatsappNumber: '+255712345678',
      authorityRegistrationNumber: 'VCT-STEP1-SPY-01',
      region: 'Arusha',
      withActiveSubscription: true
    });

    const originalMethod = daktariRegistryBackendService.listPublicEligibleProfessionals.bind(
      daktariRegistryBackendService
    );
    let registryCallCount = 0;
    (daktariRegistryBackendService as any).listPublicEligibleProfessionals = (...args: any[]) => {
      registryCallCount += 1;
      return originalMethod(...args);
    };

    try {
      const q = buildDaktariQuery('Nahitaji daktari wa ngombe Arusha haraka', { farmerLocation: 'Arusha' });

      buildDaktariDirectoryHandoffForAI({
        question: 'Nahitaji daktari wa ngombe Arusha haraka',
        farmerLocation: 'Arusha',
        hasEmergency: true
      });
      getDaktariIntelligenceForAISync({
        question: 'Nahitaji daktari wa ngombe Arusha',
        farmerLocation: 'Arusha',
        referenceTime: new Date(REFERENCE_TIME_ISO)
      });
      await getDaktariIntelligenceForAI({
        question: 'Nipatie namba ya daktari Arusha',
        farmerLocation: 'Arusha',
        referenceTime: new Date(REFERENCE_TIME_ISO)
      });
      searchDaktariProfessionalsSync(q, undefined, new Date(REFERENCE_TIME_ISO));
      await searchDaktariProfessionals(q, undefined, new Date(REFERENCE_TIME_ISO));
      getAuthoritativeDaktariProfilesSync(new Date(REFERENCE_TIME_ISO));
      await getAuthoritativeDaktariProfiles(new Date(REFERENCE_TIME_ISO));
      orchestrateAIContext({
        userId: 'farmer_spy_01',
        question: 'Nahitaji daktari wa mifugo Arusha haraka',
        farmerLocation: 'Arusha'
      });

      assert.equal(registryCallCount, 0, `Expected 0 registry calls from AI, got ${registryCallCount}`);
    } finally {
      (daktariRegistryBackendService as any).listPublicEligibleProfessionals = originalMethod;
    }

    // Static source proof (stripping comments): neither AI service imports or calls
    // daktariRegistryBackendService, listPublicEligibleProfessionals, legacy mock veterinarians, or daktariProfiles
    const stripComments = (src: string) =>
      src.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
    const loopCode = stripComments(
      fs.readFileSync(path.resolve(process.cwd(), 'src/services/aiDaktariLoopService.ts'), 'utf8')
    );
    const orchestratorCode = stripComments(
      fs.readFileSync(path.resolve(process.cwd(), 'src/services/aiContextOrchestrator.ts'), 'utf8')
    );
    assert.equal(loopCode.includes('daktariRegistryBackendService'), false);
    assert.equal(loopCode.includes('listPublicEligibleProfessionals'), false);
    assert.equal(loopCode.includes('data/veterinarians'), false);
    assert.equal(orchestratorCode.includes('daktariRegistryBackendService'), false);
    assert.equal(orchestratorCode.includes('listPublicEligibleProfessionals'), false);
    assert.equal(orchestratorCode.includes('daktariProfiles'), false);
  });

  // 4. AI never returns registry professional names
  await runTest('4. AI never returns registry professional names even when a fully eligible professional exists in the registry', async () => {
    daktariRegistryBackendService.resetStoreForTesting();
    daktariRegistryBackendService.setPersistenceAdapter(createTestPersistenceAdapter());

    await seedEligibleProfessional({
      fullName: 'Dkt. Amina Halisi Arusha',
      phoneNumber: '+255712345678',
      whatsappNumber: '+255712987654',
      authorityRegistrationNumber: 'VCT-STEP1-NAME-01',
      region: 'Arusha',
      withActiveSubscription: true
    });

    const query = buildDaktariQuery('Nitafutie daktari wa ngombe Arusha', { farmerLocation: 'Arusha' });
    const outputs = [
      buildDaktariDirectoryHandoffForAI({ question: 'Nitafutie daktari wa ngombe Arusha', farmerLocation: 'Arusha' }),
      getDaktariIntelligenceForAISync({ question: 'Nitafutie daktari wa ngombe Arusha', farmerLocation: 'Arusha', referenceTime: new Date(REFERENCE_TIME_ISO) }),
      await getDaktariIntelligenceForAI({ question: 'Nitafutie daktari wa ngombe Arusha', farmerLocation: 'Arusha', referenceTime: new Date(REFERENCE_TIME_ISO) }),
      searchDaktariProfessionalsSync(query, undefined, new Date(REFERENCE_TIME_ISO)),
      await searchDaktariProfessionals(query, undefined, new Date(REFERENCE_TIME_ISO)),
      getAuthoritativeDaktariProfilesSync(new Date(REFERENCE_TIME_ISO)),
      await getAuthoritativeDaktariProfiles(new Date(REFERENCE_TIME_ISO)),
      orchestrateAIContext({
        userId: 'farmer_name_test',
        question: 'Nitafutie daktari wa ngombe Arusha',
        farmerLocation: 'Arusha'
      })
    ];

    for (const out of outputs) {
      const serialized = JSON.stringify(out);
      assert.equal(serialized.includes('Amina'), false);
      assert.equal(serialized.includes('Halisi'), false);
      assert.equal(serialized.includes('VCT-STEP1-NAME-01'), false);
    }
  });

  // 5. AI never returns phone numbers or WhatsApp numbers
  await runTest('5. AI never returns phone numbers or WhatsApp numbers from registry or injected inputs', async () => {
    daktariRegistryBackendService.resetStoreForTesting();
    daktariRegistryBackendService.setPersistenceAdapter(createTestPersistenceAdapter());

    await seedEligibleProfessional({
      fullName: 'Dkt. Baraka Simu Dodoma',
      phoneNumber: '+255744112233',
      whatsappNumber: '+255755443322',
      authorityRegistrationNumber: 'VCT-STEP1-PHONE-01',
      region: 'Dodoma',
      withActiveSubscription: true
    });

    const aiSync = getDaktariIntelligenceForAISync({
      question: 'Nipatie namba ya simu na WhatsApp ya daktari wa mifugo Dodoma',
      farmerLocation: 'Dodoma',
      referenceTime: new Date(REFERENCE_TIME_ISO)
    });
    const orchestrated = orchestrateAIContext({
      userId: 'farmer_phone_test',
      question: 'Nipatie namba ya simu na WhatsApp ya daktari wa mifugo Dodoma',
      farmerLocation: 'Dodoma'
    });

    const combined = JSON.stringify({ aiSync, orchestrated });
    assert.equal(combined.includes('+255744112233'), false);
    assert.equal(combined.includes('+255755443322'), false);
    assert.equal(combined.includes('744112233'), false);
    assert.equal(combined.includes('755443322'), false);
  });

  // 6. AI never produces topRecommendation, totalMatched > 0, or non-empty results
  await runTest('6. AI never produces topRecommendation, totalMatched > 0, or non-empty results, and rankDaktariResults always returns []', async () => {
    const query = buildDaktariQuery('Nahitaji daktari bora wa ngombe Arusha', { farmerLocation: 'Arusha' });

    const handoffRes = buildDaktariDirectoryHandoffForAI({
      question: 'Nahitaji daktari bora wa ngombe Arusha',
      farmerLocation: 'Arusha'
    });
    assert.equal(handoffRes.topRecommendation, undefined);
    assert.equal(handoffRes.totalMatched, 0);
    assert.deepEqual(handoffRes.results, []);

    const searchSync = searchDaktariProfessionalsSync(query);
    assert.equal(searchSync.status, 'DIRECTORY_HANDOFF_ONLY');
    assert.equal(searchSync.totalMatched, 0);
    assert.deepEqual(searchSync.results, []);

    const searchAsync = await searchDaktariProfessionals(query);
    assert.equal(searchAsync.status, 'DIRECTORY_HANDOFF_ONLY');
    assert.equal(searchAsync.totalMatched, 0);
    assert.deepEqual(searchAsync.results, []);

    const fakeCandidate: any = {
      profileId: 'vet_123',
      fullName: 'Dkt. Fake Ranked',
      verificationStatus: 'VERIFIED',
      availability: 'available'
    };
    const ranked = rankDaktariResults([fakeCandidate], query);
    assert.deepEqual(ranked, []);
  });

  // 7. AI context contains zero individual professional profiles
  await runTest('7. AI context (`orchestrateAIContext` & `extractDaktariContext`) contains zero individual professional profiles and enforces DIRECTORY_HANDOFF_ONLY directives', () => {
    const orchestrated = orchestrateAIContext({
      userId: 'farmer_ctx_test',
      question: 'Nahitaji daktari wa mifugo Arusha haraka',
      farmerLocation: 'Arusha'
    });

    assert.equal(orchestrated.bundle.daktariReadiness.architecturalStatus, 'DIRECTORY_HANDOFF_ONLY');
    assert.equal(orchestrated.bundle.daktariReadiness.schemaVersion, '2.1');
    assert.equal(orchestrated.bundle.selectedSources.includes('DAKTARI'), true);

    const daktariMeta = orchestrated.bundle.sources.DAKTARI;
    assert.equal(daktariMeta.data.policyMode, 'DIRECTORY_HANDOFF_ONLY');
    assert.equal(daktariMeta.data.directoryRoute, '/daktari');
    assert.equal(daktariMeta.data.verifiedDoctorsAvailable, undefined);

    const block = orchestrated.geminiPackage.contextBlock;
    assert.equal(block.includes('DIRECTORY_HANDOFF_ONLY'), true);
    assert.equal(block.includes('Daktari Mtaani Kwako'), true);
    assert.equal(block.includes('AI HAIRUHUSIWI kutafuta, kuchagua, kupanga, kutaja kwa jina, wala kupendekeza daktari binafsi'), true);
    assert.equal(block.includes('Orodha ya Madaktari Waliopatikana'), false);
    assert.equal(block.includes('Idadi ya Madaktari Waliopatikana'), false);

    // Safety directives explicitly prohibit AI doctor recommendations
    const directivesText = orchestrated.geminiPackage.safetyDirectives.join('\n');
    assert.equal(directivesText.includes('ZERO DOCTOR RECOMMENDATIONS'), true);
    assert.equal(directivesText.includes('DIRECTORY_HANDOFF_ONLY'), true);

    // Non-doctor question excludes DAKTARI source and emits empty text
    const nonDoctorCtx = extractDaktariContext(
      buildDaktariDirectoryHandoffForAI({ question: 'Lishe bora ya kuku wa nyama ni ipi?' })
    );
    assert.equal(nonDoctorCtx.metadata.relevance, 'EXCLUDED');
    assert.equal(nonDoctorCtx.text, '');
  });

  // 8. Client-supplied daktariProfiles never enter AI context or results
  await runTest('8. Client-supplied daktariProfiles / existingProfiles / customProfiles never enter AI context or results', async () => {
    const spoofedProfile: any = {
      profileId: 'spoof_vet_999',
      fullName: 'Dkt. Spoofed Client Doctor',
      professionalTitle: 'Daktari Bingwa',
      region: 'Mwanza',
      district: 'Nyamagana',
      phone: '+255799000111',
      whatsappNumber: '+255799000222',
      verificationStatus: 'VERIFIED',
      availability: 'available',
      emergencyAvailability: true
    };

    const syncIntel = getDaktariIntelligenceForAISync({
      question: 'Nahitaji daktari wa mifugo Mwanza',
      farmerLocation: 'Mwanza',
      existingProfiles: [spoofedProfile]
    });
    const asyncIntel = await getDaktariIntelligenceForAI({
      question: 'Nahitaji daktari wa mifugo Mwanza',
      farmerLocation: 'Mwanza',
      existingProfiles: [spoofedProfile]
    });
    const searchSync = searchDaktariProfessionalsSync(
      buildDaktariQuery('Nahitaji daktari Mwanza'),
      [spoofedProfile]
    );
    const orchestrated = orchestrateAIContext({
      userId: 'farmer_spoof_test',
      question: 'Nahitaji daktari wa mifugo Mwanza',
      farmerLocation: 'Mwanza',
      daktariProfiles: [spoofedProfile]
    } as any);

    const serialized = JSON.stringify({ syncIntel, asyncIntel, searchSync, orchestrated });
    assert.equal(serialized.includes('Spoofed Client Doctor'), false);
    assert.equal(serialized.includes('spoof_vet_999'), false);
    assert.equal(serialized.includes('+255799000111'), false);
    assert.equal(serialized.includes('+255799000222'), false);
  });

  // 9. Generic Daktari Mtaani Kwako guidance is present
  await runTest('9. Generic Daktari Mtaani Kwako guidance is present in both standard and emergency modes', () => {
    const standardQuery = buildDaktariQuery('Nahitaji daktari wa mbuzi Morogoro', {
      farmerLocation: 'Morogoro'
    });
    const standardGuidance = buildDaktariDirectoryGuidanceSwahili(standardQuery);
    assert.equal(standardGuidance.includes('Daktari Mtaani Kwako'), true);
    assert.equal(standardGuidance.includes('AI haitafuti, haichagui, haipangi wala haipendekezi'), true);
    assert.equal(standardGuidance.includes('Morogoro'), true);

    const emergencyQuery = buildDaktariQuery('Ngombe wangu anakufa dharura nahitaji daktari', {
      hasEmergency: true
    });
    const emergencyGuidance = buildDaktariDirectoryGuidanceSwahili(emergencyQuery);
    assert.equal(emergencyGuidance.includes('Daktari Mtaani Kwako'), true);
    assert.equal(emergencyGuidance.includes('msaada wa haraka'), true);
    assert.equal(emergencyGuidance.includes('AI haitafuti, haichagui wala haipendekezi'), true);
  });

  // 10. Existing registry public directory service still works unchanged
  await runTest('10. Existing registry public directory service (`daktariRegistryBackendService.listPublicEligibleProfessionals()`) still works unchanged', async () => {
    daktariRegistryBackendService.resetStoreForTesting();
    daktariRegistryBackendService.setPersistenceAdapter(createTestPersistenceAdapter());

    const eligible = await seedEligibleProfessional({
      fullName: 'Dkt. Neema Directory Eligible',
      phoneNumber: '+255713111222',
      whatsappNumber: '+255713111222',
      authorityRegistrationNumber: 'VCT-STEP1-DIR-01',
      region: 'Mbeya',
      withActiveSubscription: true
    });

    await seedEligibleProfessional({
      fullName: 'Dkt. Unpaid Excluded',
      phoneNumber: '+255713333444',
      whatsappNumber: '+255713333444',
      authorityRegistrationNumber: 'VCT-STEP1-DIR-02',
      region: 'Mbeya',
      withActiveSubscription: false
    });

    const publicResult = daktariRegistryBackendService.listPublicEligibleProfessionals({
      referenceTime: REFERENCE_TIME_ISO
    });
    assert.equal(publicResult.total, 1);
    assert.equal(publicResult.professionals.length, 1);
    assert.equal(publicResult.professionals[0].professionalId, eligible.professionalId);
    assert.equal(publicResult.professionals[0].fullName, 'Dkt. Neema Directory Eligible');
    assert.equal(publicResult.professionals[0].verificationStatus, 'verified');
    assert.equal(publicResult.professionals[0].registryVerificationStatus, 'VERIFIED');
    assert.equal(publicResult.professionals[0].registryRegistrationStatus, 'ACTIVE');
  });

  // 11. Existing unrelated exports & compatibility contracts still work cleanly
  await runTest('11. Existing compatibility exports work safely without trusting legacy booleans or echoing private doctor data', () => {
    assert.equal(
      getDaktariVerificationStatus({ isVerified: true, verified: true }),
      'REGISTERED'
    );
    assert.equal(getDaktariVerificationStatus(null), 'UNAVAILABLE');
    assert.equal(getDaktariVerificationStatus({ registrationStatus: 'SUSPENDED' }), 'SUSPENDED');

    const normalized = normalizeToDaktariContextProfile({
      fullName: 'Dkt. Private Should Not Echo',
      phone: '+255700111222'
    });
    assert.equal(normalized.profileId, 'directory-handoff-only');
    assert.equal(normalized.fullName.includes('Private Should Not Echo'), false);
    assert.equal(normalized.phone, undefined);
    assert.equal(normalized.whatsapp, undefined);

    const placeholder = getDaktariContextPlaceholder();
    assert.equal(placeholder.container.policyMode, 'DIRECTORY_HANDOFF_ONLY');
    assert.equal(placeholder.container.directoryRoute, '/daktari');
    assert.equal(placeholder.metadata.relevance, 'EXCLUDED');
  });

  console.log('\n====================================================================');
  console.log(`  SUMMARY: ${passedTests}/${totalTests} PASSED | ${failedTests} FAILED`);
  console.log('====================================================================\n');

  if (failedTests > 0) {
    process.exit(1);
  }
}

runStep1Tests().catch((err) => {
  console.error('Unhandled error in V2.1 AI–Daktari Policy Step 1 test suite:', err);
  process.exit(1);
});
