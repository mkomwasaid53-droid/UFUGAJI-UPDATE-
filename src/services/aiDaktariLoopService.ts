/**
 * UFUGAJI UPDATE V2.1 — AI–DAKTARI INTEGRATION POLICY (STEP 1: DIRECTORY_HANDOFF_ONLY)
 *
 * Implements generic veterinary intent detection and directory handoff guidance.
 *
 * CORE POLICY RULES:
 * 1. AI Assistant MUST NOT search for, select, rank, name, or recommend individual veterinary professionals.
 * 2. AI NEVER queries `daktariRegistryBackendService.listPublicEligibleProfessionals()` or any legacy/mock vet list.
 * 3. Daktari Mtaani Kwako (`/daktari`) is the sole source of professional discovery.
 * 4. AI provides appropriate general livestock guidance, explains when professional assistance may be needed,
 *    and directs the user to open Daktari Mtaani Kwako to browse professionals independently.
 * 5. Zero Automatic Contact & Consultation Privacy: AI never calls/messages professionals or shares user data.
 * 6. Signal ≠ Diagnosis: Observations/mortality in My Assistant are signals, not disease diagnoses.
 */

import {
  DaktariSearchIntent,
  AuthoritativeDoctorVerificationStatus,
  DaktariQuery,
  DaktariContextProfile,
  DaktariHandoff,
  DaktariAIIntelligenceResult,
  DaktariSearchResult
} from '../types/aiDaktariLoop';
import { TANZANIA_REGIONS } from '../data/daktariData';

// Known livestock keywords mapped to normalized groups
const LIVESTOCK_KEYWORDS: Record<string, string> = {
  kuku: 'Kuku na Ndege',
  poultry: 'Kuku na Ndege',
  broiler: 'Kuku na Ndege',
  layers: 'Kuku na Ndege',
  kienyeji: 'Kuku na Ndege',
  ndege: 'Kuku na Ndege',
  bata: 'Kuku na Ndege',
  kanga: 'Kuku na Ndege',
  "ng'ombe": "Ng'ombe",
  ngombe: "Ng'ombe",
  cattle: "Ng'ombe",
  cow: "Ng'ombe",
  dume: "Ng'ombe",
  ndama: "Ng'ombe",
  maziwa: "Ng'ombe wa Maziwa",
  mbuzi: 'Mbuzi',
  goat: 'Mbuzi',
  kondoo: 'Mbuzi na Kondoo',
  sheep: 'Mbuzi na Kondoo',
  nguruwe: 'Nguruwe',
  pig: 'Nguruwe',
  pigs: 'Nguruwe',
  sungura: 'Sungura',
  rabbit: 'Sungura',
  samaki: 'Samaki',
  fish: 'Samaki',
  nyuki: 'Nyuki',
  bee: 'Nyuki'
};

const EMERGENCY_PATTERNS = [
  /\b(dharura|emergency|anakufa|wanakufa|mahututi|kifo|kufariki|kutokwa\s+na\s+damu)\b/i,
  /\b(amevimba\s+tumbo\s+ghafla|hawezi\s+kupumua|kukosa\s+hewa|hawezi\s+kuzaa|dystocia)\b/i,
  /\b(amevunjika|sumu|amelishwa\s+sumu|amekula\s+sumu|kichaa\s+cha\s+mbwa|rabies)\b/i,
  /\b(anahangaika\s+sana|anaugua\s+sana|hali\s+mbaya|critical\s+condition)\b/i
];

const EXPLICIT_DOCTOR_PATTERNS = [
  /\b(daktari|dakatri|vet|veterinarian|bwana\s+mifugo|afisa\s+mifugo|tabibu|daktari\s+wa\s+mifugo)\b/i,
  /\b(hospitali\s+ya\s+mifugo|kliniki\s+ya\s+mifugo|huduma\s+za\s+mifugo)\b/i,
  /\b(nitafutie\s+daktari|nahitaji\s+daktari|wapi\s+napata\s+daktari|daktari\s+mtaani)\b/i
];

const SPECIALTY_KEYWORDS: Record<string, string> = {
  'uzazi': 'Uzazi & A.I.',
  'a.i.': 'Uzazi & A.I.',
  'artificial insemination': 'Uzazi & A.I.',
  'mimba': 'Uzazi & A.I.',
  'upasuaji': 'Upasuaji & Chanjo',
  'surgery': 'Upasuaji & Chanjo',
  'chanjo': 'Chanjo & Kinga',
  'vaccine': 'Chanjo & Kinga',
  'kinga': 'Chanjo & Kinga',
  'lishe': 'Lishe Bora ya Mifugo',
  'nutrition': 'Lishe Bora ya Mifugo',
  'chakula': 'Lishe Bora ya Mifugo',
  'magonjwa': 'Tiba ya Magonjwa',
  'mastitis': 'Tiba ya Magonjwa'
};

const DIRECTORY_HANDOFF_SAFETY_NOTICE =
  'AI haitafuti, haichagui, haipangi wala haipendekezi daktari binafsi. Fungua moduli ya Daktari Mtaani Kwako ili kujitafutia mtaalamu mwenyewe. AI si tabibu na haipigi simu au kutuma WhatsApp kiotomatiki.';

function matchRegionInText(text: string): string | undefined {
  if (!text) return undefined;
  const lower = text.toLowerCase();
  for (const reg of TANZANIA_REGIONS) {
    const regLower = reg.toLowerCase();
    if (regLower === 'mara') {
      if (/\bmkoa\s+wa\s+mara\b/i.test(lower) || /\bmara\s+region\b/i.test(lower)) {
        return reg;
      }
      continue;
    }
    const regex = new RegExp(`\\b${regLower.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    if (regex.test(lower)) {
      return reg;
    }
  }
  return undefined;
}

/**
 * 1. Detect Daktari Intent from natural language and context.
 * Used ONLY to detect when to offer general guidance and direct the user to Daktari Mtaani Kwako.
 */
export function detectDaktariSearchIntent(
  question: string,
  context?: { hasEmergency?: boolean; isExplicitDoctorSearch?: boolean }
): DaktariSearchIntent {
  const q = (question || '').toLowerCase();

  const isDoctorRelated =
    EXPLICIT_DOCTOR_PATTERNS.some((p) => p.test(q)) ||
    Boolean(context?.isExplicitDoctorSearch);

  const isEmergency =
    EMERGENCY_PATTERNS.some((p) => p.test(q)) || Boolean(context?.hasEmergency);

  if (isEmergency) {
    return 'DAKTARI_EMERGENCY';
  }

  if (!isDoctorRelated) {
    return 'NO_DAKTARI_INTENT';
  }

  if (/\b(aliyehakikiwa|verified|mwenye\s+cheti|walioidhinishwa|halali)\b/i.test(q)) {
    return 'DAKTARI_VERIFIED_ONLY';
  }

  if (/\b(karibu|eneo\s+langu|mtaani\s+kwangu|hapa\s+nilipo|jirani|wilaya\s+yangu)\b/i.test(q)) {
    return 'DAKTARI_NEARBY';
  }

  if (matchRegionInText(q)) {
    return 'DAKTARI_BY_LOCATION';
  }

  for (const specKey of Object.keys(SPECIALTY_KEYWORDS)) {
    if (q.includes(specKey)) {
      return 'DAKTARI_BY_SPECIALTY';
    }
  }

  for (const liveKey of Object.keys(LIVESTOCK_KEYWORDS)) {
    if (q.includes(liveKey)) {
      return 'DAKTARI_BY_LIVESTOCK';
    }
  }

  if (/\b(dkt\.|dokta|daktari)\s+(?!(wa|wetu|wangu|yoyote|mzuri|bora|mtaani|hapa|sasa)\b)[a-z]+/i.test(q)) {
    return 'DAKTARI_PROFILE';
  }

  if (isDoctorRelated) {
    return 'DAKTARI_SEARCH';
  }

  if (isEmergency) {
    return 'DAKTARI_EMERGENCY';
  }

  return 'AMBIGUOUS_DAKTARI_REQUEST';
}

/**
 * 2. Build Structured Daktari Handoff Metadata.
 * Strictly extracts only user-supplied or trusted context metadata for generic directory handoff.
 * Never resolves or queries individual doctors.
 */
export function buildDaktariQuery(
  question: string,
  context?: {
    farmerLocation?: string;
    farmerPrimaryLivestock?: string;
    hasEmergency?: boolean;
    forceVerifiedOnly?: boolean;
  }
): DaktariQuery {
  const q = (question || '').toLowerCase();
  const intent = detectDaktariSearchIntent(question, {
    hasEmergency: context?.hasEmergency
  });

  let livestockType: string | undefined;
  for (const [key, val] of Object.entries(LIVESTOCK_KEYWORDS)) {
    if (q.includes(key)) {
      livestockType = val;
      break;
    }
  }
  if (!livestockType && context?.farmerPrimaryLivestock) {
    const primary = context.farmerPrimaryLivestock.toLowerCase();
    for (const [key, val] of Object.entries(LIVESTOCK_KEYWORDS)) {
      if (primary.includes(key)) {
        livestockType = val;
        break;
      }
    }
  }

  let region = matchRegionInText(q);
  if (!region && context?.farmerLocation) {
    region = matchRegionInText(context.farmerLocation.trim());
  }

  let specialty: string | undefined;
  for (const [key, val] of Object.entries(SPECIALTY_KEYWORDS)) {
    if (q.includes(key)) {
      specialty = val;
      break;
    }
  }

  const isEmergency =
    intent === 'DAKTARI_EMERGENCY' ||
    EMERGENCY_PATTERNS.some((p) => p.test(q)) ||
    Boolean(context?.hasEmergency);

  const isNearby =
    intent === 'DAKTARI_NEARBY' ||
    /\b(karibu|eneo\s+langu|mtaani\s+kwangu|jirani)\b/i.test(q);

  const verificationPreference =
    intent === 'DAKTARI_VERIFIED_ONLY' ||
    Boolean(context?.forceVerifiedOnly) ||
    /\b(aliyehakikiwa|verified|halali)\b/i.test(q);

  return {
    intent,
    livestockType,
    specialty,
    region,
    nearby: isNearby,
    emergency: isEmergency,
    verificationPreference
  };
}

/**
 * 3. Build Generic Swahili Guidance Directing the User to Daktari Mtaani Kwako.
 * Never mentions individual doctor names, phone numbers, WhatsApp, addresses, or registry counts.
 */
export function buildDaktariDirectoryGuidanceSwahili(query: DaktariQuery): string {
  const contextParts: string[] = [];
  if (query.livestockType) {
    contextParts.push(`mifugo ya ${query.livestockType}`);
  }
  if (query.region) {
    contextParts.push(`eneo la ${query.region}`);
  }
  const contextSuffix = contextParts.length > 0 ? ` (${contextParts.join(', ')})` : '';

  if (query.emergency) {
    return (
      `Hali hii inaweza kuhitaji msaada wa haraka wa daktari wa mifugo${contextSuffix}. ` +
      `AI haitafuti, haichagui wala haipendekezi daktari binafsi. ` +
      `Tafadhali fungua moduli ya **Daktari Mtaani Kwako** ili kuvinjari na kuchagua mtaalamu wa mifugo mwenyewe, ` +
      `au wasiliana mara moja na kituo cha huduma za mifugo kilicho karibu nawe.`
    );
  }

  return (
    `Ugunduzi wa madaktari na wataalamu wa mifugo unapatikana pekee ndani ya moduli ya **Daktari Mtaani Kwako**${contextSuffix}. ` +
    `AI haitafuti, haichagui, haipangi wala haipendekezi mtaalamu binafsi au daktari wa karibu. ` +
    `Tafadhali fungua ukurasa wa **Daktari Mtaani Kwako** ili kuvinjari orodha rasmi ya wataalamu wanaostahili na kuwasiliana na utakayemchagua mwenyewe.`
  );
}

/**
 * 4. Build Daktari Handoff Model (DIRECTORY_HANDOFF_ONLY).
 * Explicitly guards:
 * OBSERVATION ≠ DIAGNOSIS
 * HISTORY ≠ DIAGNOSIS
 * MORTALITY ≠ DISEASE
 */
export function buildDaktariHandoff(params: {
  source: 'AI_CONVERSATION' | 'MY_ASSISTANT' | 'VISUAL_MEDIA' | 'LIVESTOCK_HISTORY';
  signalType: DaktariHandoff['signalType'];
  livestockType?: string;
  location?: string;
  urgency?: 'ROUTINE' | 'ADVISORY' | 'URGENT' | 'EMERGENCY';
}): DaktariHandoff {
  const urgency =
    params.urgency || (params.signalType === 'EMERGENCY_DETECTED' ? 'EMERGENCY' : 'ADVISORY');

  let suggestedAction: DaktariHandoff['suggestedAction'] = 'PROFESSIONAL_ASSESSMENT';
  if (urgency === 'EMERGENCY') {
    suggestedAction = 'EMERGENCY_CARE';
  } else if (params.signalType === 'EXPLICIT_REQUEST') {
    suggestedAction = 'CONSULTATION_SEARCH';
  }

  let note = '';
  switch (params.signalType) {
    case 'MORTALITY_PATTERN':
      note =
        'Kuna kumbukumbu za vifo kwenye historia ya mifugo yako. Historia hiyo pekee haiwezi kuthibitisha chanzo wala ugonjwa; fungua Daktari Mtaani Kwako ili kupata mtaalamu wa kufanya tathmini.';
      break;
    case 'TREATMENT_ACTIVITY':
      note =
        'Kuna kumbukumbu za matibabu yaliyofanyika awali. Fungua Daktari Mtaani Kwako ili kuwasiliana na mtaalamu atakayekusaidia kutathmini ufuatiliaji sahihi.';
      break;
    case 'VACCINATION_ACTIVITY':
      note =
        'Kuna taarifa za chanjo shambani. Fungua Daktari Mtaani Kwako ili kupata mtaalamu wa kukushauri ratiba sahihi ya kinga kulingana na msimu na eneo lako.';
      break;
    case 'EMERGENCY_DETECTED':
      note =
        'Mwenendo unaonyesha hali inayoweza kuwa ya dharura. Fungua Daktari Mtaani Kwako mara moja ili kujitafutia mtaalamu wa mifugo au fika kituo cha mifugo kilicho karibu.';
      break;
    case 'INSUFFICIENT_VISUAL_EVIDENCE':
      note =
        'Picha au video inaonyesha dalili za jumla zisizoweza kuthibitisha utambuzi wa ugonjwa. Fungua Daktari Mtaani Kwako ili kupata mtaalamu wa kufanya uchunguzi wa kimwili.';
      break;
    default:
      note =
        'Fungua moduli ya Daktari Mtaani Kwako ili kuvinjari na kuchagua mtaalamu wa mifugo mwenyewe kwa uamuzi salama wa kiafya.';
      break;
  }

  return {
    reason: 'Ushauri wa kitaalamu wa mifugo unasaidia uamuzi salama na sahihi.',
    source: params.source,
    signalType: params.signalType,
    livestockType: params.livestockType,
    location: params.location,
    urgency,
    suggestedAction,
    explanatoryNoteSwahili: note,
    directoryRoute: '/daktari'
  };
}

/**
 * 5. Build Generic Daktari Directory Handoff Result for AI Context Orchestrator.
 * Strictly decoupled from the professional registry:
 * - Never calls `daktariRegistryBackendService.listPublicEligibleProfessionals()`.
 * - Never returns individual professionals (`results: []`, `totalMatched: 0`, `topRecommendation: undefined`).
 */
export function buildDaktariDirectoryHandoffForAI(params: {
  question: string;
  farmerLocation?: string;
  farmerPrimaryLivestock?: string;
  hasEmergency?: boolean;
  hasMediaWithDistress?: boolean;
}): DaktariAIIntelligenceResult {
  const query = buildDaktariQuery(params.question, {
    farmerLocation: params.farmerLocation,
    farmerPrimaryLivestock: params.farmerPrimaryLivestock,
    hasEmergency: params.hasEmergency
  });

  const isDetected = query.intent !== 'NO_DAKTARI_INTENT';

  if (!isDetected) {
    return {
      detected: false,
      intent: 'NO_DAKTARI_INTENT',
      query,
      status: 'NO_RESULT',
      policyMode: 'DIRECTORY_HANDOFF_ONLY',
      directoryRoute: '/daktari',
      totalMatched: 0,
      results: [],
      topRecommendation: undefined,
      deterministicExplanationSwahili: '',
      safetyNotice: DIRECTORY_HANDOFF_SAFETY_NOTICE,
      authorityLevel: 'LEVEL_1_AUTHORITATIVE',
      consultationPrivacyConfirmed: true
    };
  }

  let handoff: DaktariHandoff;
  if (query.emergency) {
    handoff = buildDaktariHandoff({
      source: 'AI_CONVERSATION',
      signalType: 'EMERGENCY_DETECTED',
      livestockType: query.livestockType,
      location: query.region,
      urgency: 'EMERGENCY'
    });
  } else if (params.hasMediaWithDistress) {
    handoff = buildDaktariHandoff({
      source: 'VISUAL_MEDIA',
      signalType: 'INSUFFICIENT_VISUAL_EVIDENCE',
      livestockType: query.livestockType,
      location: query.region,
      urgency: 'ADVISORY'
    });
  } else {
    handoff = buildDaktariHandoff({
      source: 'AI_CONVERSATION',
      signalType: 'EXPLICIT_REQUEST',
      livestockType: query.livestockType,
      location: query.region,
      urgency: 'ROUTINE'
    });
  }

  return {
    detected: true,
    intent: query.intent,
    query,
    status: 'DIRECTORY_HANDOFF_ONLY',
    policyMode: 'DIRECTORY_HANDOFF_ONLY',
    directoryRoute: '/daktari',
    totalMatched: 0,
    results: [],
    topRecommendation: undefined,
    handoff,
    deterministicExplanationSwahili: buildDaktariDirectoryGuidanceSwahili(query),
    safetyNotice: DIRECTORY_HANDOFF_SAFETY_NOTICE,
    authorityLevel: 'LEVEL_1_AUTHORITATIVE',
    consultationPrivacyConfirmed: true
  };
}

// ============================================================================
// DEPRECATED BACKWARD-COMPATIBILITY EXPORTS (ZERO REGISTRY RETRIEVAL)
// Retained temporarily so legacy modules and unrelated test imports do not break.
// Every function below is strictly decoupled from the professional registry.
// ============================================================================

/**
 * @deprecated V2.1 AI–Daktari Policy: AI must not inspect or claim individual professional verification status.
 * Retained only for backward-compatible exports; never trusts legacy booleans.
 */
export function getDaktariVerificationStatus(profile: any): AuthoritativeDoctorVerificationStatus {
  if (!profile || typeof profile !== 'object') return 'UNAVAILABLE';

  const regStatus = String(profile.registrationStatus || profile.status || '').toUpperCase();
  if (regStatus === 'SUSPENDED') return 'SUSPENDED';
  if (regStatus === 'ARCHIVED') return 'UNAVAILABLE';

  const verStatus = String(profile.verificationStatus || '').toUpperCase();
  if (verStatus === 'REJECTED') return 'REJECTED';
  if (verStatus === 'SUSPENDED') return 'SUSPENDED';

  const canonicalVerStatus = String(
    profile.registryVerificationStatus || profile.verificationStatus || ''
  );
  const canonicalRegStatus = String(
    profile.registryRegistrationStatus || profile.registrationStatus || ''
  );

  if (
    canonicalVerStatus === 'VERIFIED' &&
    canonicalRegStatus === 'ACTIVE' &&
    profile.verificationEvidenceStatus === 'ACCEPTED' &&
    profile.platformSubscriptionStatus === 'ACTIVE' &&
    Boolean(profile.verificationAuthority) &&
    Boolean(profile.authorityRegistrationNumber) &&
    Boolean(profile.verifiedByAdminUid) &&
    profile.recordClassification === 'STANDARD_REGISTRY' &&
    profile.isRestricted !== true &&
    profile.isDemoRecord !== true
  ) {
    return 'VERIFIED';
  }

  if (
    verStatus === 'PENDING_REVIEW' ||
    verStatus === 'PENDING' ||
    verStatus === 'SUBMITTED' ||
    verStatus === 'IN_REVIEW'
  ) {
    return 'PENDING_VERIFICATION';
  }

  return 'REGISTERED';
}

/**
 * @deprecated V2.1 AI–Daktari Policy: AI must never ingest or normalize individual professional profiles.
 * Retained temporarily for export compatibility only.
 */
export function normalizeToDaktariContextProfile(_raw: unknown): DaktariContextProfile {
  return {
    profileId: 'directory-handoff-only',
    fullName: 'Daktari Mtaani Kwako',
    professionalTitle: 'Moduli ya Ugunduzi wa Wataalamu',
    professionalType: 'Directory',
    specialty: 'Afya ya Mifugo',
    livestockTypes: [],
    services: [],
    region: '',
    district: '',
    area: '',
    verificationStatus: 'UNAVAILABLE',
    availability: 'busy',
    emergencyAvailability: false,
    profileCompleteness: 0,
    isStaleAvailability: false
  };
}

/**
 * @deprecated V2.1 AI–Daktari Policy: AI no longer retrieves professionals from the registry.
 * Always returns an empty array `[]`.
 */
export function getAuthoritativeDaktariProfilesSync(_referenceTime?: Date): DaktariContextProfile[] {
  return [];
}

/**
 * @deprecated V2.1 AI–Daktari Policy: AI no longer retrieves professionals from the registry.
 * Always returns an empty array `[]`.
 */
export async function getAuthoritativeDaktariProfiles(_referenceTime?: Date): Promise<DaktariContextProfile[]> {
  return [];
}

/**
 * @deprecated V2.1 AI–Daktari Policy: AI no longer ranks individual veterinary professionals.
 * Always returns an empty array `[]`.
 */
export function rankDaktariResults(
  _results: DaktariContextProfile[],
  _query: DaktariQuery
): DaktariContextProfile[] {
  return [];
}

/**
 * @deprecated V2.1 AI–Daktari Policy: AI no longer searches the professional registry.
 * Always returns `{ status: 'DIRECTORY_HANDOFF_ONLY', results: [], totalMatched: 0, query }`.
 */
export function searchDaktariProfessionalsSync(
  query: DaktariQuery,
  _ignoredCustomProfiles?: any[],
  _referenceTime?: Date
): DaktariSearchResult {
  return {
    status: 'DIRECTORY_HANDOFF_ONLY',
    results: [],
    totalMatched: 0,
    query
  };
}

/**
 * @deprecated V2.1 AI–Daktari Policy: AI no longer searches the professional registry.
 * Always returns `{ status: 'DIRECTORY_HANDOFF_ONLY', results: [], totalMatched: 0, query }`.
 */
export async function searchDaktariProfessionals(
  query: DaktariQuery,
  _ignoredCustomProfiles?: any[],
  _referenceTime?: Date
): Promise<DaktariSearchResult> {
  return searchDaktariProfessionalsSync(query);
}

/**
 * @deprecated V2.1 AI–Daktari Policy: Replaced by `buildDaktariDirectoryHandoffForAI()`.
 * Ignores `existingProfiles` and never queries the professional registry.
 */
export function getDaktariIntelligenceForAISync(params: {
  question: string;
  farmerLocation?: string;
  farmerPrimaryLivestock?: string;
  hasEmergency?: boolean;
  hasMediaWithDistress?: boolean;
  /** @deprecated Ignored under V2.1 AI–Daktari Policy. */
  existingProfiles?: DaktariContextProfile[];
  referenceTime?: Date;
}): DaktariAIIntelligenceResult {
  return buildDaktariDirectoryHandoffForAI({
    question: params.question,
    farmerLocation: params.farmerLocation,
    farmerPrimaryLivestock: params.farmerPrimaryLivestock,
    hasEmergency: params.hasEmergency,
    hasMediaWithDistress: params.hasMediaWithDistress
  });
}

/**
 * @deprecated V2.1 AI–Daktari Policy: Replaced by `buildDaktariDirectoryHandoffForAI()`.
 * Ignores `existingProfiles` and never queries the professional registry.
 */
export async function getDaktariIntelligenceForAI(params: {
  question: string;
  farmerLocation?: string;
  farmerPrimaryLivestock?: string;
  hasEmergency?: boolean;
  hasMediaWithDistress?: boolean;
  /** @deprecated Ignored under V2.1 AI–Daktari Policy. */
  existingProfiles?: DaktariContextProfile[];
  referenceTime?: Date;
}): Promise<DaktariAIIntelligenceResult> {
  return buildDaktariDirectoryHandoffForAI({
    question: params.question,
    farmerLocation: params.farmerLocation,
    farmerPrimaryLivestock: params.farmerPrimaryLivestock,
    hasEmergency: params.hasEmergency,
    hasMediaWithDistress: params.hasMediaWithDistress
  });
}
