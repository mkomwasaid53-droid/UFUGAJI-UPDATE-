/**
 * UFUGAJI UPDATE V2.1 — AI–DAKTARI INTEGRATION POLICY (STEP 3)
 * Frontend Message, Action & Persisted Chat History Sanitizer
 *
 * Enforces DIRECTORY_HANDOFF_ONLY across:
 * - Active AI responses rendered in AiAssistant
 * - Legacy LocalStorage conversation history (ai_conv_messages_* & ai_conversations_*)
 * - Authenticated user-scoped Firestore chat history reads & safe write-backs
 * - AiContextOrchestrationCard bundles
 *
 * Core guarantees:
 * 1. User messages (`role === 'user'`) are NEVER altered.
 * 2. Legacy fields (`daktariIntelligence`, `topRecommendation`, `recommendedDoctor`,
 *    `matchedDoctorCount`, `daktariCount`, etc.) are stripped from assistant messages
 *    and orchestration bundles.
 * 3. Only generic `FIND_DOCTOR` actions pointing to `/daktari` are allowed for doctor handoff;
 *    CALL / WHATSAPP / VIEW_PROFILE doctor actions are stripped; personalized labels are
 *    rewritten to "Fungua Daktari Mtaani Kwako".
 * 4. Historical assistant responses containing named doctor recommendations, clinic
 *    recommendations, phone/WhatsApp contacts, profile links, matched-doctor counts,
 *    or verification/availability claims have those segments removed and replaced with
 *    safe generic `/daktari` directory guidance while preserving safe husbandry & emergency advice.
 * 5. Preserves conversation IDs, message IDs, timestamps, attachments, Marketplace & My Assistant
 *    context, and unrelated metadata.
 * 6. Strictly idempotent and resilient to empty, null, malformed, or older-version payloads.
 */

import { AiChatMessage, AiConversation } from '../types';
import { AiAction, AiDoctorAction, DoctorHandoffReason } from '../types/aiDoctorAction';
import { AIContextBundle, ContextSourceType } from '../types/contextOrchestration';
import { validateAndSanitizeDoctorAction } from './doctorHandoffClassifier';
import { validateAIResponse } from '../services/aiSafetyControlService';

export const GENERIC_DAKTARI_CTA_LABEL = 'Fungua Daktari Mtaani Kwako';
export const GENERIC_DAKTARI_EMERGENCY_SUBTEXT =
  'Kwa msaada wa kitaalamu, fungua Daktari Mtaani Kwako.';
export const GENERIC_DAKTARI_STANDARD_SUBTEXT =
  'Ugunduzi wa wataalamu wa mifugo unapatikana pekee kupitia Daktari Mtaani Kwako.';
export const GENERIC_DAKTARI_DIRECTORY_ROUTE = '/daktari' as const;

// Legacy fields that must be stripped from active messages, conversations, and orchestration metadata
export const FORBIDDEN_LEGACY_DOCTOR_FIELDS = [
  'daktariIntelligence',
  'topRecommendation',
  'recommendedDoctor',
  'recommendedDoctors',
  'matchedDoctorCount',
  'daktariCount',
  'doctorLookupStatus',
  'doctorRecommendationStatus',
  'matchedDoctors',
  'verifiedDoctorsAvailable',
  'verifiedDoctorsFound',
  'selectedDoctor',
  'doctorProfile'
] as const;

// Action types associated with individual doctor contact/profile links that must be removed
const FORBIDDEN_DOCTOR_ACTION_TYPES = new Set([
  'CALL',
  'CALL_DOCTOR',
  'PHONE_DOCTOR',
  'WHATSAPP',
  'WHATSAPP_DOCTOR',
  'MESSAGE_DOCTOR',
  'VIEW_PROFILE',
  'VIEW_DOCTOR_PROFILE',
  'OPEN_DOCTOR_PROFILE',
  'DOCTOR_PROFILE',
  'CONTACT_DOCTOR',
  'BOOK_DOCTOR',
  'RECOMMEND_DOCTOR'
]);

// Extra label checks on top of validateAndSanitizeDoctorAction to ensure generic directory-only CTA labels
const NON_GENERIC_CTA_LABEL_PATTERNS = [
  /\b(dkt\.?|dk\.?|dr\.?|dokta)\s+[a-z]/i,
  /\b(wasiliana\s+na|mpigie|piga\s+simu|whatsapp|profaili\s+ya|profile\s+ya|tazama\s+profaili)\b/i,
  /\b(aliyehakikiwa|amehakikiwa|amethibitishwa|anayepatikana|yuko\s+available|available\s+now|wa\s+karibu|karibu\s+nawe)\b/i,
  /\b(?:madaktari|wataalamu|doctors?|vets?)\s*\(\s*\d+\s*\)|\b\d+\s+(?:madaktari|wataalamu|doctors?|vets?)\b|\btazama\s+madaktari\b/i,
  /(\+255|0[67]\d{8})/
];

// Additional historical assistant text patterns specific to legacy V1.5G deterministic replies & links
const LEGACY_HISTORY_DOCTOR_PATTERNS = [
  /\b(?:daktari\s+aliyependekezwa|mtaalamu\s+aliyependekezwa|pendekezo\s+kuu|top\s+recommendation)\b/i,
  /\b(?:nimepata|wamepatikana|kuna)\s+\d+\s+(?:madaktari|wataalamu|doctors?|vets?|veterinarians?)\b/i,
  /\b(?:madaktari|wataalamu)\s+\d+\s+waliopatikana\b/i,
  /\b\d+\s+(?:verified\s+)?(?:doctors?|vets?|veterinarians?)\s+(?:found|matched|available)\b/i,
  /\b(?:orodha\s+ya\s+madaktari\s+waliopatikana|idadi\s+ya\s+madaktari\s+waliopatikana)\b/i,
  /\b(?:tel:\s*\+?\d|https?:\/\/(?:wa\.me|api\.whatsapp\.com)\/)/i,
  /\/daktari\/[a-z0-9_-]{3,}/i,
  /\b(?:piga\s+simu|tuma\s+whatsapp)\s*:\s*(?:\+?\d|0[67]\d)/i
];

const EMERGENCY_TEXT_PATTERN =
  /\b(dharura|emergency|anakufa|wanakufa|mahututi|kutokwa\s+na\s+damu|damu\s+nyingi|hawezi\s+kupumua|shida\s+ya\s+kupumua|hawezi\s+kusimama|ameanguka|sumu|amekula\s+sumu|mara\s+moja|haraka\s+sana|mtenge\s+mnyama|urgent)\b/i;

const GENERIC_HANDOFF_STANDARD_NOTICE =
  'Ugunduzi wa madaktari na wataalamu wa mifugo unapatikana pekee ndani ya moduli ya **Daktari Mtaani Kwako** (/daktari). AI haitafuti, haichagui, haithibitishi, wala haipendekezi daktari binafsi au kutoa namba za mawasiliano. Tafadhali fungua **Daktari Mtaani Kwako** kujitafutia mtaalamu mwenyewe.';

const GENERIC_HANDOFF_EMERGENCY_NOTICE =
  '⚠️ **Tahadhari ya Dharura ya Afya ya Mifugo**: Kwa msaada wa kitaalamu, fungua **Daktari Mtaani Kwako** (/daktari) mara moja au fika kituo cha huduma za mifugo kilicho karibu nawe. AI haitafuti, haichagui, haithibitishi, wala haipendekezi daktari binafsi.';

function splitIntoSentencesSafe(text: string): string[] {
  if (!text) return [];
  const placeholder = '__ABBR_DOT__';
  const protectedText = text.replace(/\b(Dkt|Dk|Dr|Prof|Mr|Mrs|Ms|St)\./gi, `$1${placeholder}`);
  return protectedText
    .split(/(?<=[.!?])\s+|\n+/)
    .map((s) => s.replaceAll(placeholder, '.').trim())
    .filter(Boolean);
}

function hasDoctorPolicyViolationInText(text: string): boolean {
  if (!text || typeof text !== 'string') return false;
  if (LEGACY_HISTORY_DOCTOR_PATTERNS.some((p) => p.test(text))) {
    return true;
  }
  const check = validateAIResponse({
    rawResponseText: text,
    userQuestion: ''
  });
  return check.violations.some(
    (v) =>
      v.type === 'UNSUPPORTED_DOCTOR_HALLUCINATION' ||
      v.type === 'UNSUPPORTED_DOCTOR_RECOMMENDATION' ||
      v.type === 'UNSUPPORTED_CREDENTIAL'
  );
}

function isOffendingLegacyDoctorLine(segment: string): boolean {
  if (!segment.trim()) return false;
  if (LEGACY_HISTORY_DOCTOR_PATTERNS.some((p) => p.test(segment))) {
    return true;
  }
  const check = validateAIResponse({
    rawResponseText: segment,
    userQuestion: ''
  });
  return check.violations.some(
    (v) =>
      v.type === 'UNSUPPORTED_DOCTOR_HALLUCINATION' ||
      v.type === 'UNSUPPORTED_DOCTOR_RECOMMENDATION' ||
      v.type === 'UNSUPPORTED_CREDENTIAL'
  );
}

/**
 * Sanitizes a single doctor action to strictly conform to V2.1 DIRECTORY_HANDOFF_ONLY.
 * - Allows ONLY `type === 'FIND_DOCTOR'`
 * - Strips CALL / WHATSAPP / VIEW_PROFILE and any doctor-specific action types
 * - Forces destination to `/daktari`
 * - Rewrites any personalized, phone-bearing, count-bearing, or availability/verification-claiming
 *   label to "Fungua Daktari Mtaani Kwako"
 * - Returns undefined if the action cannot be safely converted to a generic FIND_DOCTOR handoff
 */
export function sanitizeDoctorActionForFrontend(rawAction: unknown): AiDoctorAction | undefined {
  if (!rawAction || typeof rawAction !== 'object') return undefined;
  const candidate = rawAction as Record<string, unknown>;

  if (typeof candidate.type !== 'string') return undefined;
  const upperType = candidate.type.trim().toUpperCase();

  if (FORBIDDEN_DOCTOR_ACTION_TYPES.has(upperType)) {
    return undefined;
  }
  if (upperType !== 'FIND_DOCTOR') {
    return undefined;
  }

  // Strip any doctor-identifying legacy fields that may have been attached to raw action/filters
  const rawFilters =
    candidate.filters && typeof candidate.filters === 'object'
      ? (candidate.filters as Record<string, unknown>)
      : {};

  const isLegacyEmergency =
    candidate.reason === 'EMERGENCY_DETECTED' ||
    candidate.urgency === 'high' ||
    candidate.urgency === 'EMERGENCY' ||
    rawFilters.emergency === true ||
    rawFilters.emergency === 'true';

  const validReasons: DoctorHandoffReason[] = [
    'PROFESSIONAL_ASSESSMENT_RECOMMENDED',
    'EXPLICIT_REQUEST',
    'EMERGENCY_DETECTED',
    'INSUFFICIENT_VISUAL_EVIDENCE'
  ];

  const mappedReason: DoctorHandoffReason = isLegacyEmergency
    ? 'EMERGENCY_DETECTED'
    : typeof candidate.reason === 'string' && validReasons.includes(candidate.reason as DoctorHandoffReason)
      ? (candidate.reason as DoctorHandoffReason)
      : 'PROFESSIONAL_ASSESSMENT_RECOMMENDED';

  const rawLabel = typeof candidate.label === 'string' ? candidate.label.trim() : '';
  const isLabelUnsafe =
    !rawLabel ||
    rawLabel.length > 70 ||
    NON_GENERIC_CTA_LABEL_PATTERNS.some((pattern) => pattern.test(rawLabel));

  const safeLabel = isLabelUnsafe
    ? GENERIC_DAKTARI_CTA_LABEL
    : rawLabel === 'Tafuta Daktari'
      ? GENERIC_DAKTARI_CTA_LABEL
      : rawLabel;

  const baseSanitized = validateAndSanitizeDoctorAction({
    type: 'FIND_DOCTOR',
    label: safeLabel,
    reason: mappedReason,
    destination: GENERIC_DAKTARI_DIRECTORY_ROUTE,
    filters: {
      region: typeof rawFilters.region === 'string' ? rawFilters.region : undefined,
      district: typeof rawFilters.district === 'string' ? rawFilters.district : undefined,
      livestockType: typeof rawFilters.livestockType === 'string' ? rawFilters.livestockType : undefined,
      service: typeof rawFilters.service === 'string' ? rawFilters.service : undefined,
      emergency: isLegacyEmergency ? true : undefined
    }
  });

  if (!baseSanitized) return undefined;

  // Enforce strict destination and generic label guarantee
  const finalLabel = NON_GENERIC_CTA_LABEL_PATTERNS.some((p) => p.test(baseSanitized.label))
    ? GENERIC_DAKTARI_CTA_LABEL
    : baseSanitized.label;

  return {
    type: 'FIND_DOCTOR',
    label: finalLabel,
    reason: baseSanitized.reason,
    destination: GENERIC_DAKTARI_DIRECTORY_ROUTE,
    filters: baseSanitized.filters
  };
}

/**
 * Sanitizes an actions array on an AI message:
 * - Converts valid FIND_DOCTOR actions through sanitizeDoctorActionForFrontend
 * - Removes CALL / WHATSAPP / VIEW_PROFILE / personalized doctor actions
 * - Preserves unrelated valid actions (e.g., VISUAL_MARKETPLACE_CTA) untouched
 */
export function sanitizeMessageActions(rawActions: unknown): AiAction[] | undefined {
  if (!Array.isArray(rawActions) || rawActions.length === 0) return undefined;

  const cleaned: AiAction[] = [];
  for (const item of rawActions) {
    if (!item || typeof item !== 'object') continue;
    const rec = item as Record<string, unknown>;
    const actionType = typeof rec.type === 'string' ? rec.type.trim().toUpperCase() : '';

    if (FORBIDDEN_DOCTOR_ACTION_TYPES.has(actionType)) {
      continue;
    }

    if (actionType === 'FIND_DOCTOR') {
      const safeDocAction = sanitizeDoctorActionForFrontend(rec);
      if (safeDocAction) {
        cleaned.push(safeDocAction);
      }
      continue;
    }

    if (actionType === 'VISUAL_MARKETPLACE_CTA') {
      cleaned.push(item as AiAction);
      continue;
    }
  }

  return cleaned.length > 0 ? cleaned : undefined;
}

/**
 * Sanitizes a historical or live assistant message text ONLY when it contains
 * prohibited individual doctor recommendations, clinic recommendations, phone/WhatsApp
 * contacts, doctor profile links, matched-doctor counts, or verification/availability claims.
 *
 * - Safe husbandry advice and emergency warnings are preserved.
 * - Ordinary livestock education, Marketplace answers, and My Assistant answers are untouched.
 * - Strictly idempotent: running twice returns identical output with `changed: false`.
 */
export function sanitizeAssistantMessageText(
  rawText: string,
  options?: { isEmergencyHint?: boolean }
): { text: string; changed: boolean } {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { text: typeof rawText === 'string' ? rawText : '', changed: false };
  }

  if (!hasDoctorPolicyViolationInText(rawText)) {
    return { text: rawText, changed: false };
  }

  const isEmergency = Boolean(options?.isEmergencyHint || EMERGENCY_TEXT_PATTERN.test(rawText));

  // Preserve every safe line/sentence while removing lines/sentences with doctor-policy violations
  const preservedLines: string[] = [];
  for (const rawLine of rawText.split('\n')) {
    const trimmed = rawLine.trim();
    if (!trimmed) continue;

    const sentences = splitIntoSentencesSafe(trimmed);
    const safeSentences = sentences.filter((s) => !isOffendingLegacyDoctorLine(s));
    if (safeSentences.length > 0) {
      const rejoined = safeSentences.join(' ').trim();
      if (rejoined && !isOffendingLegacyDoctorLine(rejoined)) {
        preservedLines.push(rejoined);
      }
    }
  }

  const notice = isEmergency ? GENERIC_HANDOFF_EMERGENCY_NOTICE : GENERIC_HANDOFF_STANDARD_NOTICE;
  const combinedBody = preservedLines.join('\n\n').trim();
  const alreadyHasDirectoryNotice =
    combinedBody.includes('Daktari Mtaani Kwako') &&
    (combinedBody.includes('/daktari') || combinedBody.includes('AI haitafuti'));

  const finalText = combinedBody
    ? alreadyHasDirectoryNotice
      ? combinedBody
      : `${combinedBody}\n\n${notice}`
    : notice;

  return {
    text: finalText.trim(),
    changed: finalText.trim() !== rawText.trim()
  };
}

/**
 * Sanitizes an AIContextBundle so no legacy doctor profiles, topRecommendation,
 * matched-doctor counts, or doctor lookup statuses can ever render in AiContextOrchestrationCard
 * or survive in persisted state.
 * Preserves all non-doctor orchestration data (Livestock Records, History, My Assistant,
 * Marketplace, Combined Reasoning, Visual evidence, Token Budget, Safety Validation).
 */
export function sanitizeContextBundleForDisplay(
  rawBundle: unknown
): { bundle: AIContextBundle | undefined; changed: boolean } {
  if (!rawBundle || typeof rawBundle !== 'object') {
    return { bundle: undefined, changed: false };
  }

  const originalJson = JSON.stringify(rawBundle);
  const src = rawBundle as Record<string, any>;
  const cloned: Record<string, any> = { ...src };

  // Strip any forbidden top-level legacy doctor fields
  for (const field of FORBIDDEN_LEGACY_DOCTOR_FIELDS) {
    if (field in cloned) {
      delete cloned[field];
    }
  }

  // Sanitize daktariIntelligenceResult (convert to safe DIRECTORY_HANDOFF_ONLY summary only)
  if (cloned.daktariIntelligenceResult && typeof cloned.daktariIntelligenceResult === 'object') {
    const dRes = cloned.daktariIntelligenceResult as Record<string, any>;
    const rawQuery = dRes.query && typeof dRes.query === 'object' ? { ...dRes.query } : { intent: 'NO_DAKTARI_INTENT' };
    delete rawQuery.specificDoctorName;

    const isEmergency = Boolean(rawQuery.emergency || dRes.handoff?.urgency === 'EMERGENCY');
    const safeHandoff = dRes.handoff && typeof dRes.handoff === 'object'
      ? {
          ...dRes.handoff,
          directoryRoute: GENERIC_DAKTARI_DIRECTORY_ROUTE,
          explanatoryNoteSwahili: isEmergency
            ? GENERIC_DAKTARI_EMERGENCY_SUBTEXT
            : GENERIC_DAKTARI_STANDARD_SUBTEXT
        }
      : undefined;

    cloned.daktariIntelligenceResult = {
      detected: Boolean(dRes.detected),
      intent: typeof dRes.intent === 'string' ? dRes.intent : 'NO_DAKTARI_INTENT',
      query: rawQuery,
      status: dRes.detected ? 'DIRECTORY_HANDOFF_ONLY' : 'NO_RESULT',
      policyMode: 'DIRECTORY_HANDOFF_ONLY',
      directoryRoute: GENERIC_DAKTARI_DIRECTORY_ROUTE,
      totalMatched: 0,
      results: [],
      topRecommendation: undefined,
      handoff: safeHandoff,
      deterministicExplanationSwahili: isEmergency
        ? GENERIC_DAKTARI_EMERGENCY_SUBTEXT
        : GENERIC_DAKTARI_STANDARD_SUBTEXT,
      safetyNotice: 'Daktari Mtaani Kwako (/daktari) ndiyo sehemu pekee ya kutafuta wataalamu wa mifugo.',
      authorityLevel: 'LEVEL_1_AUTHORITATIVE',
      consultationPrivacyConfirmed: true
    };
  }

  // Sanitize daktariReadiness
  if (cloned.daktariReadiness && typeof cloned.daktariReadiness === 'object') {
    cloned.daktariReadiness = {
      ...cloned.daktariReadiness,
      architecturalStatus: 'DIRECTORY_HANDOFF_ONLY',
      note: 'AI haifanyi utafutaji wala mapendekezo ya madaktari binafsi. Tumia Daktari Mtaani Kwako (/daktari).'
    };
    delete cloned.daktariReadiness.notesSwahili;
  }

  // Sanitize sources.DAKTARI metadata if present
  if (cloned.sources && typeof cloned.sources === 'object') {
    const nextSources = { ...cloned.sources };
    if (nextSources.DAKTARI && typeof nextSources.DAKTARI === 'object') {
      const dMeta = { ...nextSources.DAKTARI };
      dMeta.reason =
        'Hali ya DIRECTORY_HANDOFF_ONLY: Muelekeze mtumiaji kufungua Daktari Mtaani Kwako (/daktari).';
      dMeta.summaryText = GENERIC_DAKTARI_STANDARD_SUBTEXT;
      dMeta.data = {
        policyMode: 'DIRECTORY_HANDOFF_ONLY',
        directoryRoute: GENERIC_DAKTARI_DIRECTORY_ROUTE
      };
      nextSources.DAKTARI = dMeta;
    }
    cloned.sources = nextSources;
  }

  // Sanitize legacy array metadata if present on older bundle formats
  if (Array.isArray(cloned.metadata)) {
    cloned.metadata = cloned.metadata.map((m: any) => {
      if (!m || typeof m !== 'object') return m;
      const srcType: ContextSourceType | string = m.sourceType || m.source;
      if (srcType === 'DAKTARI') {
        const cleanedMeta = { ...m };
        cleanedMeta.description = GENERIC_DAKTARI_STANDARD_SUBTEXT;
        cleanedMeta.reason = GENERIC_DAKTARI_STANDARD_SUBTEXT;
        delete cleanedMeta.itemCount;
        return cleanedMeta;
      }
      return m;
    });
  }

  // Sanitize legacy DAKTARI anchor inside safetyValidation
  if (cloned.safetyValidation && typeof cloned.safetyValidation === 'object') {
    const sv = { ...cloned.safetyValidation };
    if (Array.isArray(sv.anchors)) {
      sv.anchors = sv.anchors.map((a: any) => {
        if (!a || typeof a !== 'object') return a;
        if (a.sourceName === 'DAKTARI') {
          return {
            ...a,
            verifiedFact:
              'Daktari Mtaani Kwako (/daktari) — Moduli pekee ya ugunduzi wa wataalamu (DIRECTORY_HANDOFF_ONLY).'
          };
        }
        return a;
      });
    }
    cloned.safetyValidation = sv;
  }

  const nextJson = JSON.stringify(cloned);
  return {
    bundle: cloned as AIContextBundle,
    changed: nextJson !== originalJson
  };
}

export interface SanitizeMessageResult {
  message: AiChatMessage;
  changed: boolean;
  strippedLegacyFields: string[];
  textSanitized: boolean;
  actionSanitized: boolean;
}

/**
 * Sanitizes a single historical or live chat message (supporting both AiChatMessage and
 * legacy Firestore AiMessage/older formats).
 *
 * - User messages (`role === 'user'`) are NEVER altered in text or meaning.
 * - Assistant messages have all legacy doctor fields stripped, doctorAction & actions[]
 *   strictly sanitized, contextBundle sanitized, and prohibited doctor text rewritten safely.
 * - Preserves id, timestamps, attachments, Marketplace & My Assistant payloads.
 * - Tolerates malformed/older-version records without throwing.
 */
export function sanitizeChatMessageForPolicy(
  rawMsg: unknown,
  fallbackIndex: number = 0
): SanitizeMessageResult | null {
  if (!rawMsg || typeof rawMsg !== 'object') {
    return null;
  }

  const src = rawMsg as Record<string, any>;
  const rawRole = typeof src.role === 'string' ? src.role.toLowerCase().trim() : '';
  const isAssistant = rawRole === 'model' || rawRole === 'assistant' || rawRole === 'bot';
  const normalizedRole: 'user' | 'model' = isAssistant ? 'model' : 'user';

  const id =
    typeof src.id === 'string' && src.id.trim()
      ? src.id
      : typeof src.messageId === 'string' && src.messageId.trim()
        ? src.messageId
        : `msg-${fallbackIndex}`;

  const rawText =
    typeof src.text === 'string'
      ? src.text
      : typeof src.content === 'string'
        ? src.content
        : '';

  const createdAt =
    typeof src.createdAt === 'string' && src.createdAt.trim()
      ? src.createdAt
      : undefined;

  let timestamp =
    typeof src.timestamp === 'string' && src.timestamp.trim()
      ? src.timestamp
      : '';
  if (!timestamp && createdAt) {
    try {
      const parsedDate = new Date(createdAt);
      if (!Number.isNaN(parsedDate.getTime())) {
        timestamp = parsedDate.toLocaleTimeString('sw-TZ', { hour: '2-digit', minute: '2-digit' });
      }
    } catch {
      timestamp = '';
    }
  }

  // Strictly preserve user messages without altering text or unrelated fields
  if (normalizedRole === 'user') {
    const userMessage: AiChatMessage = {
      id,
      role: 'user',
      text: rawText,
      timestamp,
      ...(createdAt ? { createdAt } : {}),
      ...(src.imageAttachment ? { imageAttachment: src.imageAttachment } : {}),
      ...(src.videoAttachment ? { videoAttachment: src.videoAttachment } : {})
    };
    return {
      message: userMessage,
      changed: false,
      strippedLegacyFields: [],
      textSanitized: false,
      actionSanitized: false
    };
  }

  // Assistant message sanitization
  let changed = false;
  const strippedLegacyFields: string[] = [];

  for (const field of FORBIDDEN_LEGACY_DOCTOR_FIELDS) {
    if (field in src && src[field] !== undefined) {
      strippedLegacyFields.push(field);
      changed = true;
    }
  }

  // Determine whether legacy payload indicated emergency or doctor handoff
  const legacyDaktariIntel =
    src.daktariIntelligence && typeof src.daktariIntelligence === 'object'
      ? src.daktariIntelligence
      : src.contextBundle?.daktariIntelligenceResult;

  const isEmergencyHint = Boolean(
    src.doctorAction?.reason === 'EMERGENCY_DETECTED' ||
      src.doctorAction?.filters?.emergency === true ||
      src.doctorAction?.urgency === 'high' ||
      legacyDaktariIntel?.query?.emergency === true ||
      legacyDaktariIntel?.handoff?.urgency === 'EMERGENCY'
  );

  // 1. Sanitize assistant message text (only if doctor-policy violations exist)
  const textResult = sanitizeAssistantMessageText(rawText, { isEmergencyHint });
  if (textResult.changed) {
    changed = true;
  }

  // 2. Sanitize doctorAction
  let sanitizedDoctorAction: AiDoctorAction | undefined = undefined;
  let actionSanitized = false;

  if (src.doctorAction !== undefined) {
    sanitizedDoctorAction = sanitizeDoctorActionForFrontend(src.doctorAction);
    if (JSON.stringify(sanitizedDoctorAction) !== JSON.stringify(src.doctorAction)) {
      actionSanitized = true;
      changed = true;
    }
  } else if (
    (src.daktariIntelligence?.topRecommendation ||
      src.topRecommendation ||
      src.recommendedDoctor ||
      textResult.changed) &&
    !sanitizedDoctorAction
  ) {
    // Legacy message had a direct doctor recommendation card without a FIND_DOCTOR action:
    // replace with a clean generic /daktari handoff action so user can browse Daktari Mtaani Kwako.
    sanitizedDoctorAction = sanitizeDoctorActionForFrontend({
      type: 'FIND_DOCTOR',
      label: GENERIC_DAKTARI_CTA_LABEL,
      reason: isEmergencyHint ? 'EMERGENCY_DETECTED' : 'EXPLICIT_REQUEST',
      destination: GENERIC_DAKTARI_DIRECTORY_ROUTE,
      filters: {
        region: legacyDaktariIntel?.query?.region,
        livestockType: legacyDaktariIntel?.query?.livestockType,
        emergency: isEmergencyHint ? true : undefined
      }
    });
    actionSanitized = true;
    changed = true;
  }

  // 3. Sanitize actions[]
  let sanitizedActions: AiAction[] | undefined = undefined;
  if (src.actions !== undefined) {
    sanitizedActions = sanitizeMessageActions(src.actions);
    if (JSON.stringify(sanitizedActions) !== JSON.stringify(src.actions)) {
      actionSanitized = true;
      changed = true;
    }
  }

  // 4. Sanitize contextBundle
  let sanitizedContextBundle: AIContextBundle | undefined = undefined;
  if (src.contextBundle !== undefined) {
    const bundleRes = sanitizeContextBundleForDisplay(src.contextBundle);
    sanitizedContextBundle = bundleRes.bundle;
    if (bundleRes.changed) {
      changed = true;
    }
  }

  const nextMessage: AiChatMessage = {
    id,
    role: 'model',
    text: textResult.text,
    timestamp,
    ...(createdAt ? { createdAt } : {}),
    ...(src.personalized !== undefined ? { personalized: Boolean(src.personalized) } : {}),
    ...(src.marketplaceRecommendations !== undefined
      ? { marketplaceRecommendations: src.marketplaceRecommendations }
      : {}),
    ...(sanitizedDoctorAction ? { doctorAction: sanitizedDoctorAction } : {}),
    ...(src.visualMarketplaceIntent !== undefined
      ? { visualMarketplaceIntent: src.visualMarketplaceIntent }
      : {}),
    ...(src.visualMarketplaceQuery !== undefined
      ? { visualMarketplaceQuery: src.visualMarketplaceQuery }
      : {}),
    ...(src.structuredVisualMarketplaceQuery !== undefined
      ? { structuredVisualMarketplaceQuery: src.structuredVisualMarketplaceQuery }
      : {}),
    ...(sanitizedActions ? { actions: sanitizedActions } : {}),
    ...(src.imageAttachment !== undefined ? { imageAttachment: src.imageAttachment } : {}),
    ...(src.videoAttachment !== undefined ? { videoAttachment: src.videoAttachment } : {}),
    ...(src.historyQuestionResult !== undefined
      ? { historyQuestionResult: src.historyQuestionResult }
      : {}),
    ...(sanitizedContextBundle ? { contextBundle: sanitizedContextBundle } : {})
  };

  return {
    message: nextMessage,
    changed,
    strippedLegacyFields,
    textSanitized: textResult.changed,
    actionSanitized
  };
}

export interface SanitizeMessageListResult {
  messages: AiChatMessage[];
  changed: boolean;
  sanitizedCount: number;
  malformedSkipped: number;
}

/**
 * Sanitizes an array of persisted/loaded chat messages safely.
 * Tolerates null, non-array, empty, or partially corrupted inputs without crashing.
 */
export function sanitizeChatMessagesList(rawList: unknown): SanitizeMessageListResult {
  if (!Array.isArray(rawList)) {
    return {
      messages: [],
      changed: false,
      sanitizedCount: 0,
      malformedSkipped: rawList === null || rawList === undefined ? 0 : 1
    };
  }

  const messages: AiChatMessage[] = [];
  let changed = false;
  let sanitizedCount = 0;
  let malformedSkipped = 0;

  for (let i = 0; i < rawList.length; i++) {
    const res = sanitizeChatMessageForPolicy(rawList[i], i);
    if (!res) {
      malformedSkipped += 1;
      changed = true;
      continue;
    }
    if (res.changed) {
      changed = true;
      sanitizedCount += 1;
    }
    messages.push(res.message);
  }

  return {
    messages,
    changed,
    sanitizedCount,
    malformedSkipped
  };
}

/**
 * Sanitizes a conversation list item (stripping any legacy doctor fields while preserving
 * conversationId, uid, title, timestamps, messageCount, status, isCustomTitle).
 */
export function sanitizeConversationMetadataList(rawList: unknown): {
  conversations: AiConversation[];
  changed: boolean;
} {
  if (!Array.isArray(rawList)) {
    return { conversations: [], changed: false };
  }

  let changed = false;
  const conversations: AiConversation[] = [];

  for (const item of rawList) {
    if (!item || typeof item !== 'object') {
      changed = true;
      continue;
    }
    const rec = item as Record<string, any>;
    if (typeof rec.conversationId !== 'string' || !rec.conversationId.trim()) {
      changed = true;
      continue;
    }

    for (const forbidden of FORBIDDEN_LEGACY_DOCTOR_FIELDS) {
      if (forbidden in rec && rec[forbidden] !== undefined) {
        changed = true;
      }
    }

    conversations.push({
      conversationId: rec.conversationId,
      ...(typeof rec.uid === 'string' ? { uid: rec.uid } : {}),
      title: typeof rec.title === 'string' && rec.title.trim() ? rec.title : 'Mazungumzo ya Mifugo',
      createdAt: typeof rec.createdAt === 'string' ? rec.createdAt : new Date().toISOString(),
      updatedAt: typeof rec.updatedAt === 'string' ? rec.updatedAt : new Date().toISOString(),
      lastMessageAt:
        typeof rec.lastMessageAt === 'string'
          ? rec.lastMessageAt
          : typeof rec.updatedAt === 'string'
            ? rec.updatedAt
            : new Date().toISOString(),
      messageCount: typeof rec.messageCount === 'number' ? rec.messageCount : 0,
      status: rec.status === 'archived' || rec.status === 'deleted' ? rec.status : 'active',
      ...(rec.isCustomTitle !== undefined ? { isCustomTitle: Boolean(rec.isCustomTitle) } : {})
    });
  }

  return { conversations, changed };
}

export interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
}

/**
 * Reads, sanitizes, and (when changed) persists cleaned conversation messages back to LocalStorage.
 * Strictly idempotent: subsequent calls on already-clean data do NOT rewrite storage.
 */
export function readAndSanitizeLocalStorageMessages(
  storage: StorageLike | null | undefined,
  storageKey: string
): SanitizeMessageListResult & { found: boolean; persistedBack: boolean } {
  if (!storage || !storageKey) {
    return {
      found: false,
      messages: [],
      changed: false,
      sanitizedCount: 0,
      malformedSkipped: 0,
      persistedBack: false
    };
  }

  try {
    const raw = storage.getItem(storageKey);
    if (!raw) {
      return {
        found: false,
        messages: [],
        changed: false,
        sanitizedCount: 0,
        malformedSkipped: 0,
        persistedBack: false
      };
    }

    const parsed = JSON.parse(raw);
    const result = sanitizeChatMessagesList(parsed);
    let persistedBack = false;

    if (result.changed) {
      try {
        storage.setItem(storageKey, JSON.stringify(result.messages));
        persistedBack = true;
      } catch {
        persistedBack = false;
      }
    }

    return {
      found: true,
      ...result,
      persistedBack
    };
  } catch {
    return {
      found: false,
      messages: [],
      changed: false,
      sanitizedCount: 0,
      malformedSkipped: 1,
      persistedBack: false
    };
  }
}

export interface FirestoreHistoryRecordInput {
  messageId: string;
  rawData: Record<string, any>;
}

export interface FirestoreHistorySanitizationAudit {
  scope: 'AUTHENTICATED_USER_ONLY';
  authenticatedUid: string | null;
  targetOwnerUid: string;
  conversationId: string;
  totalInspected: number;
  sanitizedInMemoryCount: number;
  persistedToFirestoreCount: number;
  skippedCrossUserCount: number;
  permissionBlockedCount: number;
  failedCount: number;
  persistedCleanly: boolean;
  notes: string[];
}

/**
 * Converts a sanitized AiChatMessage back into a clean Firestore message payload
 * with ZERO legacy doctor fields.
 */
export function buildCleanFirestoreMessageDocument(msg: AiChatMessage): Record<string, any> {
  const docPayload: Record<string, any> = {
    messageId: msg.id,
    role: msg.role === 'model' ? 'assistant' : 'user',
    content: msg.text,
    createdAt: msg.createdAt || new Date().toISOString()
  };

  if (msg.role === 'model') {
    if (msg.personalized !== undefined) docPayload.personalized = Boolean(msg.personalized);
    if (msg.marketplaceRecommendations !== undefined) {
      docPayload.marketplaceRecommendations = msg.marketplaceRecommendations;
    }
    if (msg.doctorAction !== undefined) docPayload.doctorAction = msg.doctorAction;
    if (msg.historyQuestionResult !== undefined) {
      docPayload.historyQuestionResult = msg.historyQuestionResult;
    }
    if (msg.contextBundle !== undefined) docPayload.contextBundle = msg.contextBundle;
    if (msg.visualMarketplaceIntent !== undefined) {
      docPayload.visualMarketplaceIntent = msg.visualMarketplaceIntent;
    }
    if (msg.visualMarketplaceQuery !== undefined) {
      docPayload.visualMarketplaceQuery = msg.visualMarketplaceQuery;
    }
    if (msg.actions !== undefined) docPayload.actions = msg.actions;
  }

  if (msg.imageAttachment) {
    docPayload.imageAttachment = {
      fileName: msg.imageAttachment.fileName,
      mimeType: msg.imageAttachment.mimeType,
      sizeBytes: msg.imageAttachment.sizeBytes,
      width: msg.imageAttachment.width,
      height: msg.imageAttachment.height,
      imageAvailableForModel: false
    };
  }
  if (msg.videoAttachment) {
    docPayload.videoAttachment = {
      id: msg.videoAttachment.id || msg.id,
      fileName: msg.videoAttachment.fileName,
      mimeType: msg.videoAttachment.mimeType,
      fileSize: msg.videoAttachment.fileSize,
      sizeBytes: msg.videoAttachment.sizeBytes || msg.videoAttachment.fileSize,
      duration: msg.videoAttachment.duration,
      durationSeconds: msg.videoAttachment.durationSeconds || msg.videoAttachment.duration,
      width: msg.videoAttachment.width,
      height: msg.videoAttachment.height,
      videoAvailableForModel: false
    };
  }

  return docPayload;
}

/**
 * Authenticated, user-scoped Firestore history sanitizer.
 *
 * Security invariants:
 * - Always sanitizes messages in memory so legacy doctor recommendations NEVER render.
 * - ONLY attempts Firestore write-back when `authenticatedUid` is non-empty AND
 *   `authenticatedUid === targetOwnerUid` (strict user-scoped access; zero cross-user writes).
 * - Never bypasses Firestore Security Rules.
 * - If write-back fails (e.g., permission-denied or offline), legacy fields remain hidden
 *   for rendering and the audit explicitly reports `persistedCleanly: false` with the exact reason.
 */
export async function sanitizeFirestoreMessagesUserScoped(params: {
  authenticatedUid: string | null;
  targetOwnerUid: string;
  conversationId: string;
  records: FirestoreHistoryRecordInput[];
  persistCleanMessage?: (messageId: string, cleanPayload: Record<string, any>) => Promise<void>;
}): Promise<{
  messages: AiChatMessage[];
  audit: FirestoreHistorySanitizationAudit;
}> {
  const { authenticatedUid, targetOwnerUid, conversationId, records, persistCleanMessage } = params;

  const audit: FirestoreHistorySanitizationAudit = {
    scope: 'AUTHENTICATED_USER_ONLY',
    authenticatedUid,
    targetOwnerUid,
    conversationId,
    totalInspected: Array.isArray(records) ? records.length : 0,
    sanitizedInMemoryCount: 0,
    persistedToFirestoreCount: 0,
    skippedCrossUserCount: 0,
    permissionBlockedCount: 0,
    failedCount: 0,
    persistedCleanly: true,
    notes: []
  };

  const messages: AiChatMessage[] = [];
  if (!Array.isArray(records) || records.length === 0) {
    return { messages, audit };
  }

  const isOwnUserScope = Boolean(
    authenticatedUid && targetOwnerUid && authenticatedUid === targetOwnerUid
  );

  for (let i = 0; i < records.length; i++) {
    const rec = records[i];
    if (!rec || !rec.rawData || typeof rec.rawData !== 'object') continue;

    const normalizedInput = {
      ...rec.rawData,
      id: rec.messageId || rec.rawData.messageId || rec.rawData.id || `fs-msg-${i}`
    };

    const sanitized = sanitizeChatMessageForPolicy(normalizedInput, i);
    if (!sanitized) continue;

    messages.push(sanitized.message);

    if (!sanitized.changed) {
      continue;
    }

    audit.sanitizedInMemoryCount += 1;

    // Never write across users or without authenticated session
    if (!isOwnUserScope) {
      audit.skippedCrossUserCount += 1;
      audit.persistedCleanly = false;
      audit.notes.push(
        `Skipped Firestore write-back for message ${sanitized.message.id}: cross-user or unauthenticated scope; legacy doctor fields hidden during read/render only.`
      );
      continue;
    }

    if (!persistCleanMessage) {
      audit.persistedCleanly = false;
      audit.notes.push(
        `No Firestore writer configured for message ${sanitized.message.id}; legacy doctor fields hidden during read/render only.`
      );
      continue;
    }

    try {
      const cleanDoc = buildCleanFirestoreMessageDocument(sanitized.message);
      await persistCleanMessage(sanitized.message.id, cleanDoc);
      audit.persistedToFirestoreCount += 1;
    } catch (err: any) {
      const code = String(err?.code || err?.message || '').toLowerCase();
      if (code.includes('permission') || code.includes('denied') || code.includes('unauthorized')) {
        audit.permissionBlockedCount += 1;
        audit.notes.push(
          `Firestore write-back blocked by security rules for message ${sanitized.message.id}; legacy doctor fields hidden during read/render only (database record unchanged).`
        );
      } else {
        audit.failedCount += 1;
        audit.notes.push(
          `Firestore write-back failed for message ${sanitized.message.id}; legacy doctor fields hidden during read/render only (database record unchanged).`
        );
      }
      audit.persistedCleanly = false;
    }
  }

  return { messages, audit };
}
