/**
 * UFUGAJI UPDATE V2.1 — AI–DAKTARI INTEGRATION POLICY TYPES
 *
 * CORE POLICY (V2.1 — DIRECTORY_HANDOFF_ONLY):
 * - AI Assistant MUST NOT search for, select, rank, name, or recommend individual veterinary professionals.
 * - AI provides general livestock guidance, explains when professional help may be needed,
 *   and directs the user to the Daktari Mtaani Kwako module (/daktari).
 * - Daktari Mtaani Kwako is the sole source of professional discovery.
 * - Consultation/private medical interaction data MUST NOT flow into AI context.
 */

export type DaktariAIPolicyMode = 'DIRECTORY_HANDOFF_ONLY';

export type DaktariSearchIntent =
  | 'DAKTARI_SEARCH'
  | 'DAKTARI_NEARBY'
  | 'DAKTARI_BY_LIVESTOCK'
  | 'DAKTARI_BY_SPECIALTY'
  | 'DAKTARI_BY_SERVICE'
  | 'DAKTARI_EMERGENCY'
  | 'DAKTARI_BY_LOCATION'
  | 'DAKTARI_VERIFIED_ONLY'
  | 'DAKTARI_PROFILE'
  | 'NO_DAKTARI_INTENT'
  | 'AMBIGUOUS_DAKTARI_REQUEST';

/**
 * STRICT RULE: Registration ≠ Verification
 * @deprecated Retained for backward compatibility only; AI must not inspect or claim individual verification status.
 */
export type AuthoritativeDoctorVerificationStatus =
  | 'REGISTERED'
  | 'PENDING_VERIFICATION'
  | 'VERIFIED'
  | 'REJECTED'
  | 'SUSPENDED'
  | 'UNAVAILABLE';

/**
 * Structured Daktari Intent & Handoff Context (non-identifying metadata only).
 * Used exclusively for intent detection and generic Daktari Mtaani Kwako handoff guidance.
 */
export interface DaktariQuery {
  intent: DaktariSearchIntent;
  livestockType?: string;
  specialty?: string;
  service?: string;
  region?: string;
  district?: string;
  area?: string;
  nearby?: boolean;
  emergency?: boolean;
  verificationPreference?: boolean;
  availabilityPreference?: string;
  /** @deprecated V2.1 AI–Daktari Policy: AI must never search or resolve specific named doctors. */
  specificDoctorName?: string;
}

/**
 * @deprecated V2.1 AI–Daktari Policy: Individual professional profile data MUST NOT be returned to or used by AI.
 * Retained temporarily for type compatibility with legacy modules until later cleanup steps.
 */
export interface DaktariContextProfile {
  profileId: string;
  fullName: string;
  professionalTitle: string;
  professionalType: string;
  specialty?: string;
  livestockTypes: string[];
  services: string[];
  region: string;
  district: string;
  area?: string;
  phone?: string;
  whatsapp?: string;
  verificationStatus: AuthoritativeDoctorVerificationStatus;
  availability: string;
  emergencyAvailability: boolean;
  profileCompleteness: number; // 0 - 100%
  bio?: string;
  isStaleAvailability?: boolean;
}

/**
 * Daktari Handoff Model (DIRECTORY_HANDOFF_ONLY)
 * Used when AI detects a signal recommending professional veterinary care.
 * SIGNAL ≠ DIAGNOSIS
 */
export interface DaktariHandoff {
  reason: string;
  source: 'AI_CONVERSATION' | 'MY_ASSISTANT' | 'VISUAL_MEDIA' | 'LIVESTOCK_HISTORY';
  signalType:
    | 'MORTALITY_PATTERN'
    | 'TREATMENT_ACTIVITY'
    | 'VACCINATION_ACTIVITY'
    | 'IMPORTANT_OBSERVATION'
    | 'DATA_GAP'
    | 'LIVESTOCK_HEALTH_RELATED_HISTORY'
    | 'EXPLICIT_REQUEST'
    | 'EMERGENCY_DETECTED'
    | 'INSUFFICIENT_VISUAL_EVIDENCE';
  livestockType?: string;
  location?: string;
  urgency: 'ROUTINE' | 'ADVISORY' | 'URGENT' | 'EMERGENCY';
  suggestedAction: 'PROFESSIONAL_ASSESSMENT' | 'CONSULTATION_SEARCH' | 'EMERGENCY_CARE';
  explanatoryNoteSwahili: string;
  directoryRoute?: '/daktari';
}

/**
 * Daktari AI Directory Handoff Result (V2.1 DIRECTORY_HANDOFF_ONLY).
 *
 * Policy guarantees:
 * - `results` is ALWAYS empty (`[]`) — AI never returns individual professionals.
 * - `topRecommendation` is ALWAYS `undefined` — AI never selects or recommends a professional.
 * - `totalMatched` is ALWAYS `0` — AI never queries or counts registry records.
 */
export interface DaktariAIIntelligenceResult {
  detected: boolean;
  intent: DaktariSearchIntent;
  query: DaktariQuery;
  status: 'DIRECTORY_HANDOFF_ONLY' | 'NO_RESULT' | 'RETRIEVAL_ERROR' | 'FOUND';
  policyMode?: DaktariAIPolicyMode;
  directoryRoute?: '/daktari';
  /** @deprecated V2.1 AI–Daktari Policy: Always 0. AI never queries or counts registry professionals. */
  totalMatched: 0;
  /** @deprecated V2.1 AI–Daktari Policy: Always empty []. AI never returns individual professional profiles. */
  results: DaktariContextProfile[];
  /** @deprecated V2.1 AI–Daktari Policy: Always undefined. AI never recommends an individual professional. */
  topRecommendation?: DaktariContextProfile;
  handoff?: DaktariHandoff;
  deterministicExplanationSwahili: string;
  safetyNotice: string;
  authorityLevel: 'LEVEL_1_AUTHORITATIVE';
  // Consultation privacy guarantee
  consultationPrivacyConfirmed: true;
}

/**
 * @deprecated V2.1 AI–Daktari Policy: AI no longer searches the professional registry.
 * Always returns `results: []` and `totalMatched: 0`.
 */
export interface DaktariSearchResult {
  status: 'DIRECTORY_HANDOFF_ONLY' | 'NO_RESULT' | 'RETRIEVAL_ERROR' | 'FOUND';
  /** @deprecated Always empty [] under V2.1 AI–Daktari Policy. */
  results: DaktariContextProfile[];
  /** @deprecated Always 0 under V2.1 AI–Daktari Policy. */
  totalMatched: 0;
  query: DaktariQuery;
}
