/**
 * Ufugaji Update — Corporate Campaign Management
 * Phase 1 & Phase 2: Campaign Foundation, Governance, Approval & Immutable Audit Trail
 *
 * Rules:
 * 1. Only DRAFT campaigns can be edited; content is locked once submitted.
 * 2. Submission to PENDING_APPROVAL validates metadata, creative, target placement, and schedule.
 * 3. Review queue allows authorized reviewers to APPROVE or REJECT (with mandatory rejection reason).
 * 4. Approved campaigns can be PAUSED and RESUMED; ARCHIVED/COMPLETED campaigns cannot be resumed without explicit restoration.
 * 5. Every status transition records an append-only, server-authoritative audit record.
 * 6. Public campaign delivery remains globally disabled in Phase 2.
 */

import crypto from 'crypto';
import {
  CorporateCampaign,
  CorporateCampaignStatus,
  GovernanceAction,
  CorporateCampaignAuditRecord,
  CreateCampaignDraftInput,
  UpdateCampaignDraftInput,
  CampaignValidationResult
} from '../../types/corporateCampaign';
import { isValidPlacementId, VALID_PLACEMENT_IDS } from './adPlacementRegistry';
import { PlacementId } from '../../types/adPlacementTypes';

export const CORPORATE_CAMPAIGNS_STORAGE_FILE = 'data/corporate_campaigns.json';
export const CORPORATE_CAMPAIGN_AUDITS_STORAGE_FILE = 'data/corporate_campaign_audits.json';

// Valid governance status transition matrix (server-authoritative)
export const ALLOWED_GOVERNANCE_TRANSITIONS: Record<CorporateCampaignStatus, CorporateCampaignStatus[]> = {
  DRAFT: ['PENDING_APPROVAL', 'ARCHIVED'],
  PENDING_APPROVAL: ['APPROVED', 'REJECTED', 'DRAFT', 'ARCHIVED'],
  APPROVED: ['PAUSED', 'ARCHIVED', 'COMPLETED'],
  REJECTED: ['DRAFT', 'ARCHIVED'],
  PAUSED: ['APPROVED', 'ARCHIVED'],
  ARCHIVED: [], // Archived campaigns cannot be resumed without an explicit authorized restoration workflow
  COMPLETED: [] // Completed campaigns cannot be resumed unless a future explicit workflow supports it
};

// Node.js file system references for local durable storage
let fsModule: any = null;
let pathModule: any = null;

const isNodeEnv = typeof window === 'undefined';
if (isNodeEnv) {
  try {
    const nodeReq = (globalThis as any).require;
    if (typeof nodeReq === 'function') {
      fsModule = nodeReq('fs');
      pathModule = nodeReq('path');
    }
  } catch {}
}

export function initCorporateCampaignStorage(customFs?: any, customPath?: any): void {
  if (customFs && customPath) {
    fsModule = customFs;
    pathModule = customPath;
  }
  corporateCampaignService.loadFromDisk();
}

/**
 * Validates and sanitizes destination URLs for corporate ad banners.
 * Strictly prevents open-redirect vulnerabilities and hazardous schemes.
 */
export function validateSafeCampaignDestinationUrl(rawUrl: string): {
  isValid: boolean;
  sanitizedUrl?: string;
  error?: string;
} {
  if (!rawUrl || typeof rawUrl !== 'string') {
    return { isValid: false, error: 'URL ya kuelekeza inahitajika (Destination URL is required).' };
  }

  const trimmed = rawUrl.trim();

  // 1. Block dangerous pseudo-protocols
  const lower = trimmed.toLowerCase();
  if (
    lower.startsWith('javascript:') ||
    lower.startsWith('data:') ||
    lower.startsWith('vbscript:') ||
    lower.startsWith('file:') ||
    lower.startsWith('blob:')
  ) {
    return {
      isValid: false,
      error: 'Itifaki ya URL hii hairuhusiwi kwa sababu za kiusalama (Dangerous protocol blocked).'
    };
  }

  // 2. Protocol-relative URLs (//evil.com) are blocked
  if (trimmed.startsWith('//')) {
    return { isValid: false, error: 'URL zenye // bila itifaki haziruhusiwi.' };
  }

  // 3. Allow internal relative paths (/gulio, /marketplace, /daktari)
  if (trimmed.startsWith('/') && !trimmed.startsWith('//')) {
    if (/^\/[a-zA-Z0-9_\-\/\?=&%#]*$/.test(trimmed)) {
      return { isValid: true, sanitizedUrl: trimmed };
    }
    return { isValid: false, error: 'Muundo wa njia ya ndani una herufi zisizoruhusiwa.' };
  }

  // 4. Validate HTTPS/HTTP external URLs
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return { isValid: false, error: 'URL lazima iwe ya mfumo wa https:// au njia ya ndani ya app.' };
    }

    // Do not allow localhost or local IP addresses in external URLs unless in testing
    if (parsed.hostname.toLowerCase() === 'localhost' || parsed.hostname === '127.0.0.1') {
      if (process.env.NODE_ENV !== 'test' && process.env.NODE_ENV !== 'development') {
        return { isValid: false, error: 'Anwani ya localhost hairuhusiwi katika uzalishaji.' };
      }
    }

    return { isValid: true, sanitizedUrl: parsed.toString() };
  } catch {
    return { isValid: false, error: 'Muundo wa URL ya marudio si sahihi.' };
  }
}

/**
 * Validates campaign draft inputs according to Phase 1/Phase 2 rules.
 */
export function validateCampaignDraftInput(
  input: Partial<CreateCampaignDraftInput>
): CampaignValidationResult {
  const errors: Record<string, string> = {};

  if (!input || typeof input !== 'object') {
    return { isValid: false, errors: { payload: 'Payload ya kampeni si sahihi.' } };
  }

  // Advertiser Name
  if (!input.advertiserName || typeof input.advertiserName !== 'string' || input.advertiserName.trim().length < 2) {
    errors.advertiserName = 'Jina la kampuni au mtangazaji linahitajika (angalau herufi 2).';
  } else if (input.advertiserName.trim().length > 100) {
    errors.advertiserName = 'Jina la kampuni lisizidi herufi 100.';
  }

  // Internal Campaign Name
  if (!input.campaignName || typeof input.campaignName !== 'string' || input.campaignName.trim().length < 2) {
    errors.campaignName = 'Jina la ndani la kampeni linahitajika (angalau herufi 2).';
  } else if (input.campaignName.trim().length > 150) {
    errors.campaignName = 'Jina la kampeni lisizidi herufi 150.';
  }

  // Placement ID
  if (!input.placementId || !isValidPlacementId(input.placementId)) {
    errors.placementId = `Nafasi ya tangazo si sahihi. Lazima iwe miongoni mwa: ${VALID_PLACEMENT_IDS.join(', ')}`;
  }

  // Image URL / Storage Path
  if (!input.imageUrl || typeof input.imageUrl !== 'string' || input.imageUrl.trim().length === 0) {
    errors.imageUrl = 'Picha ya bango la tangazo inahitajika.';
  } else {
    const trimmedImg = input.imageUrl.trim();
    const isSafeImg =
      trimmedImg.startsWith('https://') ||
      trimmedImg.startsWith('http://') ||
      trimmedImg.startsWith('/uploads/') ||
      trimmedImg.startsWith('/api/admin/corporate-campaigns/preview-image') ||
      trimmedImg.startsWith('/api/corporate-campaigns/delivery/') ||
      trimmedImg.startsWith('gs://');
    if (!isSafeImg) {
      errors.imageUrl = 'Picha inapaswa kuanza na https:// au kupakiwa kupitia hifadhi rasmi ya seva.';
    }
  }

  // Destination URL
  if (!input.destinationUrl || typeof input.destinationUrl !== 'string') {
    errors.destinationUrl = 'URL ya kuelekeza inahitajika.';
  } else {
    const destValidation = validateSafeCampaignDestinationUrl(input.destinationUrl);
    if (!destValidation.isValid) {
      errors.destinationUrl = destValidation.error || 'URL ya kuelekeza si sahihi.';
    }
  }

  // Dates (optional in initial draft, mandatory for submission)
  if (input.startDate) {
    const startParsed = Date.parse(input.startDate);
    if (isNaN(startParsed)) {
      errors.startDate = 'Tarehe ya kuanza si sahihi.';
    }
  }

  if (input.endDate) {
    const endParsed = Date.parse(input.endDate);
    if (isNaN(endParsed)) {
      errors.endDate = 'Tarehe ya mwisho si sahihi.';
    }
  }

  if (input.startDate && input.endDate) {
    const startParsed = Date.parse(input.startDate);
    const endParsed = Date.parse(input.endDate);
    if (!isNaN(startParsed) && !isNaN(endParsed) && startParsed > endParsed) {
      errors.endDate = 'Tarehe ya mwisho haiwezi kuwa kabla ya tarehe ya kuanza.';
    }
  }

  // Optional per-campaign caps validation
  if (input.impressionCap !== undefined && input.impressionCap !== null) {
    if (
      typeof input.impressionCap !== 'number' ||
      !Number.isFinite(input.impressionCap) ||
      !Number.isInteger(input.impressionCap) ||
      input.impressionCap <= 0
    ) {
      errors.impressionCap = 'Ukomo wa kuonekana (impressionCap) lazima uwe namba kamili kubwa kuliko 0.';
    }
  }

  if (input.clickCap !== undefined && input.clickCap !== null) {
    if (
      typeof input.clickCap !== 'number' ||
      !Number.isFinite(input.clickCap) ||
      !Number.isInteger(input.clickCap) ||
      input.clickCap <= 0
    ) {
      errors.clickCap = 'Ukomo wa kubofya (clickCap) lazima uwe namba kamili kubwa kuliko 0.';
    }
  }

  const isValid = Object.keys(errors).length === 0;
  const normalizedAdvertiserId =
    input.advertiserId && typeof input.advertiserId === 'string' && input.advertiserId.trim().length > 0
      ? input.advertiserId.trim()
      : input.advertiserName
        ? `adv_${input.advertiserName.trim().toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_+|_+$/g, '')}`
        : undefined;

  return {
    isValid,
    errors,
    sanitized: isValid
      ? {
          advertiserName: input.advertiserName!.trim(),
          campaignName: input.campaignName!.trim(),
          placementId: input.placementId!,
          imageUrl: input.imageUrl!.trim(),
          storagePath: input.storagePath ? input.storagePath.trim() : undefined,
          destinationUrl: input.destinationUrl!.trim(),
          startDate: input.startDate ? new Date(input.startDate).toISOString() : null,
          endDate: input.endDate ? new Date(input.endDate).toISOString() : null,
          internalNotes: input.internalNotes ? input.internalNotes.trim() : null,
          impressionCap: input.impressionCap !== undefined ? input.impressionCap : null,
          clickCap: input.clickCap !== undefined ? input.clickCap : null,
          advertiserId: normalizedAdvertiserId,
          advertiserOwnerUid:
            input.advertiserOwnerUid && typeof input.advertiserOwnerUid === 'string' && input.advertiserOwnerUid.trim().length > 0
              ? input.advertiserOwnerUid.trim()
              : null,
          advertiserEmail:
            input.advertiserEmail && typeof input.advertiserEmail === 'string' && input.advertiserEmail.trim().length > 0
              ? input.advertiserEmail.trim().toLowerCase()
              : null,
          paymentRequired:
            typeof input.paymentRequired === 'boolean' ? input.paymentRequired : undefined
        }
      : undefined
  };
}

export type CapacityLimitsValidatorFn = (
  campaign: CorporateCampaign,
  stage: 'SUBMISSION' | 'APPROVAL'
) => { isValid: boolean; reasonCode: string; errorSwahili?: string };

export class CorporateCampaignService {
  private campaigns: Map<string, CorporateCampaign> = new Map();
  private audits: CorporateCampaignAuditRecord[] = [];
  private capacityValidator: CapacityLimitsValidatorFn | null = null;

  constructor() {
    this.loadFromDisk();
  }

  public registerCapacityLimitsValidator(validator: CapacityLimitsValidatorFn): void {
    this.capacityValidator = validator;
  }

  private generateCampaignId(): string {
    const rand = crypto.randomBytes(4).toString('hex');
    const timestamp = Date.now().toString(36);
    return `cmp_${timestamp}_${rand}`;
  }

  public isProductionRuntime(): boolean {
    return typeof process !== 'undefined' && process.env?.NODE_ENV === 'production';
  }

  public clearInMemoryStateForRestart(): void {
    this.campaigns.clear();
    this.audits = [];
  }

  public loadFromDisk(): boolean {
    if (!fsModule || !pathModule || this.isProductionRuntime()) return false;
    try {
      // 1. Load Campaigns
      const fullPath = pathModule.resolve(process.cwd(), CORPORATE_CAMPAIGNS_STORAGE_FILE);
      if (fsModule.existsSync(fullPath)) {
        const raw = fsModule.readFileSync(fullPath, 'utf8');
        const data = JSON.parse(raw);
        if (Array.isArray(data)) {
          this.campaigns.clear();
          data.forEach((c: CorporateCampaign) => {
            if (c && c.campaignId) {
              this.campaigns.set(c.campaignId, { ...c });
            }
          });
        }
      }

      // 2. Load Audits
      const auditsPath = pathModule.resolve(process.cwd(), CORPORATE_CAMPAIGN_AUDITS_STORAGE_FILE);
      if (fsModule.existsSync(auditsPath)) {
        const rawAudits = fsModule.readFileSync(auditsPath, 'utf8');
        const auditData = JSON.parse(rawAudits);
        if (Array.isArray(auditData)) {
          this.audits = auditData;
        }
      }
      return true;
    } catch (err) {
      console.warn('[CorporateCampaignService] Notice loading data from disk:', err);
    }
    return false;
  }

  public saveToDisk(): boolean {
    if (!fsModule || !pathModule || this.isProductionRuntime()) return false;
    try {
      // 1. Save Campaigns
      const fullPath = pathModule.resolve(process.cwd(), CORPORATE_CAMPAIGNS_STORAGE_FILE);
      const dir = pathModule.dirname(fullPath);
      if (!fsModule.existsSync(dir)) {
        fsModule.mkdirSync(dir, { recursive: true });
      }
      const data = Array.from(this.campaigns.values());
      fsModule.writeFileSync(fullPath, JSON.stringify(data, null, 2), 'utf8');

      // 2. Save Audits
      const auditsPath = pathModule.resolve(process.cwd(), CORPORATE_CAMPAIGN_AUDITS_STORAGE_FILE);
      fsModule.writeFileSync(auditsPath, JSON.stringify(this.audits, null, 2), 'utf8');
      return true;
    } catch (err) {
      console.error('[CorporateCampaignService] Error writing data to disk:', err);
      throw err;
    }
  }

  /**
   * Appends an immutable audit record to the server-authoritative log.
   */
  private appendAuditRecord(params: {
    campaignId: string;
    action: GovernanceAction;
    previousStatus: CorporateCampaignStatus;
    newStatus: CorporateCampaignStatus;
    actorUid: string;
    actorEmail?: string;
    reason?: string | null;
    metadata?: Record<string, any>;
  }): CorporateCampaignAuditRecord {
    const auditRecord: CorporateCampaignAuditRecord = {
      auditId: `audit_${Date.now()}_${crypto.randomBytes(4).toString('hex')}`,
      campaignId: params.campaignId,
      action: params.action,
      previousStatus: params.previousStatus,
      newStatus: params.newStatus,
      actorUid: params.actorUid,
      actorEmail: params.actorEmail,
      reason: params.reason ? params.reason.trim() : null,
      timestamp: new Date().toISOString(),
      metadata: params.metadata
    };

    // Prepend (newest first)
    this.audits.unshift(auditRecord);
    return auditRecord;
  }

  public getAllCampaigns(): CorporateCampaign[] {
    return Array.from(this.campaigns.values()).sort(
      (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime()
    );
  }

  public getCampaignById(campaignId: string): CorporateCampaign | null {
    const found = this.campaigns.get(campaignId);
    return found ? { ...found } : null;
  }

  public cacheCampaign(campaign: CorporateCampaign): void {
    if (campaign && campaign.campaignId) {
      this.campaigns.set(campaign.campaignId, { ...campaign });
    }
  }

  public cacheAuditRecord(audit: CorporateCampaignAuditRecord): void {
    if (audit && audit.auditId && !this.audits.some((a) => a.auditId === audit.auditId)) {
      this.audits.unshift(audit);
    }
  }

  public getAuditHistory(campaignId?: string): CorporateCampaignAuditRecord[] {
    if (campaignId) {
      return this.audits.filter((a) => a.campaignId === campaignId);
    }
    return [...this.audits];
  }

  public getPendingReviewQueue(): CorporateCampaign[] {
    return Array.from(this.campaigns.values())
      .filter((c) => c.status === 'PENDING_APPROVAL')
      .sort((a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime());
  }

  /**
   * Creates a new campaign draft.
   */
  public createDraft(input: CreateCampaignDraftInput, actor: string, actorEmail?: string): CorporateCampaign {
    const validation = validateCampaignDraftInput(input);
    if (!validation.isValid || !validation.sanitized) {
      const firstError = Object.values(validation.errors)[0] || 'Taarifa za kampeni si sahihi.';
      throw new Error(firstError);
    }

    const campaignId = this.generateCampaignId();
    const now = new Date().toISOString();

    const campaign: CorporateCampaign = {
      campaignId,
      advertiserName: validation.sanitized.advertiserName!,
      campaignName: validation.sanitized.campaignName!,
      placementId: validation.sanitized.placementId!,
      imageUrl: validation.sanitized.imageUrl!,
      storagePath: validation.sanitized.storagePath,
      destinationUrl: validation.sanitized.destinationUrl!,
      status: 'DRAFT', // Strictly DRAFT initially
      startDate: validation.sanitized.startDate || null,
      endDate: validation.sanitized.endDate || null,
      internalNotes: validation.sanitized.internalNotes || null,
      impressionCap: validation.sanitized.impressionCap ?? null,
      clickCap: validation.sanitized.clickCap ?? null,
      advertiserId: validation.sanitized.advertiserId,
      advertiserOwnerUid: validation.sanitized.advertiserOwnerUid ?? null,
      advertiserEmail: validation.sanitized.advertiserEmail ?? null,
      paymentRequired: validation.sanitized.paymentRequired,
      version: 'V1.0',
      createdBy: actor,
      updatedBy: actor,
      createdAt: now,
      updatedAt: now
    };

    this.campaigns.set(campaignId, campaign);
    if (isNodeEnv || (fsModule && pathModule)) {
      this.saveToDisk();
    }
    return { ...campaign };
  }

  /**
   * Sets or updates the commercial paymentRequired flag on a campaign without mutating
   * governance approval status or governance audit trail.
   */
  public setCampaignPaymentRequired(campaignId: string, paymentRequired: boolean): CorporateCampaign | null {
    const existing = this.campaigns.get(campaignId);
    if (!existing) return null;
    existing.paymentRequired = Boolean(paymentRequired);
    if (isNodeEnv || (fsModule && pathModule)) {
      this.saveToDisk();
    }
    return { ...existing };
  }

  /**
   * Updates an existing campaign draft.
   * STRICT CONTENT LOCKING: Content editing is strictly rejected if status is not DRAFT!
   */
  public updateDraft(
    campaignId: string,
    updates: UpdateCampaignDraftInput,
    actor: string
  ): CorporateCampaign {
    const existing = this.campaigns.get(campaignId);
    if (!existing) {
      throw new Error(`Kampeni "${campaignId}" haijapatikana.`);
    }

    // Phase 2 Content Locking: Only DRAFT campaigns can be edited
    if (existing.status !== 'DRAFT') {
      throw new Error(
        `Maudhui ya kampeni hayawezi kubadilishwa yakiwa katika hali ya "${existing.status}". Irudishe kwenye DRAFT kwanza kupitia utaratibu maalum.`
      );
    }

    // Direct status transitions via content editing are strictly rejected
    if (updates.status && updates.status !== 'DRAFT' && updates.status !== 'ARCHIVED') {
      throw new Error(
        'Hali ya kampeni haiwezi kubadilishwa moja kwa moja kupitia kuhariri rasimu. Tumia sehemu ya utawala (governance workflows).'
      );
    }

    const mergedInput: Partial<CreateCampaignDraftInput> = {
      advertiserName: updates.advertiserName !== undefined ? updates.advertiserName : existing.advertiserName,
      campaignName: updates.campaignName !== undefined ? updates.campaignName : existing.campaignName,
      placementId: updates.placementId !== undefined ? updates.placementId : existing.placementId,
      imageUrl: updates.imageUrl !== undefined ? updates.imageUrl : existing.imageUrl,
      storagePath: updates.storagePath !== undefined ? updates.storagePath : existing.storagePath,
      destinationUrl: updates.destinationUrl !== undefined ? updates.destinationUrl : existing.destinationUrl,
      startDate: updates.startDate !== undefined ? updates.startDate : existing.startDate,
      endDate: updates.endDate !== undefined ? updates.endDate : existing.endDate,
      internalNotes: updates.internalNotes !== undefined ? updates.internalNotes : existing.internalNotes,
      impressionCap: updates.impressionCap !== undefined ? updates.impressionCap : existing.impressionCap,
      clickCap: updates.clickCap !== undefined ? updates.clickCap : existing.clickCap,
      advertiserId: updates.advertiserId !== undefined ? updates.advertiserId : existing.advertiserId,
      advertiserOwnerUid:
        updates.advertiserOwnerUid !== undefined ? updates.advertiserOwnerUid : existing.advertiserOwnerUid,
      advertiserEmail:
        updates.advertiserEmail !== undefined ? updates.advertiserEmail : existing.advertiserEmail,
      paymentRequired:
        updates.paymentRequired !== undefined ? updates.paymentRequired : existing.paymentRequired
    };

    const validation = validateCampaignDraftInput(mergedInput);
    if (!validation.isValid || !validation.sanitized) {
      const firstError = Object.values(validation.errors)[0] || 'Taarifa za marekebisho si sahihi.';
      throw new Error(firstError);
    }

    const now = new Date().toISOString();
    const updated: CorporateCampaign = {
      ...existing,
      ...validation.sanitized,
      status: (updates.status as CorporateCampaignStatus) || existing.status,
      updatedBy: actor,
      updatedAt: now
    };

    this.campaigns.set(campaignId, updated);
    if (isNodeEnv || (fsModule && pathModule)) {
      this.saveToDisk();
    }
    return { ...updated };
  }

  /**
   * Validates all required metadata before submitting a campaign for approval.
   */
  public validateForSubmission(campaign: CorporateCampaign): { isValid: boolean; error?: string } {
    if (!campaign.advertiserName || campaign.advertiserName.trim().length < 2) {
      return { isValid: false, error: 'Jina la kampuni au mtangazaji linahitajika kabla ya kuwasilisha.' };
    }
    if (!campaign.campaignName || campaign.campaignName.trim().length < 2) {
      return { isValid: false, error: 'Jina la ndani la kampeni linahitajika kabla ya kuwasilisha.' };
    }
    if (!campaign.placementId || !isValidPlacementId(campaign.placementId)) {
      return { isValid: false, error: 'Nafasi ya tangazo (placementId) si sahihi.' };
    }
    if (!campaign.imageUrl || campaign.imageUrl.trim().length === 0) {
      return { isValid: false, error: 'Picha ya bango la tangazo inahitajika kabla ya kuwasilisha.' };
    }
    if (!campaign.destinationUrl || campaign.destinationUrl.trim().length === 0) {
      return { isValid: false, error: 'URL ya kuelekeza inahitajika kabla ya kuwasilisha.' };
    }
    if (!campaign.startDate) {
      return { isValid: false, error: 'Tarehe ya kuanza kampeni inahitajika kabla ya kuwasilisha.' };
    }
    if (!campaign.endDate) {
      return { isValid: false, error: 'Tarehe ya kumaliza kampeni inahitajika kabla ya kuwasilisha.' };
    }
    const s = Date.parse(campaign.startDate);
    const e = Date.parse(campaign.endDate);
    if (isNaN(s) || isNaN(e) || s > e) {
      return { isValid: false, error: 'Tarehe ya mwisho haiwezi kuwa kabla ya tarehe ya kuanza.' };
    }
    return { isValid: true };
  }

  // ========================================================================
  // PHASE 2 GOVERNANCE WORKFLOW METHODS
  // ========================================================================

  /**
   * 1. Submit a campaign draft for review (DRAFT -> PENDING_APPROVAL)
   */
  public submitForApproval(
    campaignId: string,
    actor: string,
    actorEmail?: string,
    notes?: string
  ): { campaign: CorporateCampaign; audit: CorporateCampaignAuditRecord } {
    const existing = this.campaigns.get(campaignId);
    if (!existing) {
      throw new Error(`Kampeni "${campaignId}" haijapatikana.`);
    }

    if (existing.status !== 'DRAFT') {
      throw new Error(`Kampeni inaweza kuwasilishwa kutoka hali ya DRAFT pekee. Hali ya sasa ni ${existing.status}.`);
    }

    const submissionCheck = this.validateForSubmission(existing);
    if (!submissionCheck.isValid) {
      throw new Error(submissionCheck.error || 'Taarifa za kampeni hazijakamilika kwa ajili ya kuwasilishwa.');
    }

    // Phase 3: Server-side capacity limits check during submission (Fail-Closed)
    if (this.capacityValidator) {
      const capCheck = this.capacityValidator(existing, 'SUBMISSION');
      if (!capCheck.isValid) {
        throw new Error(capCheck.errorSwahili || `Mpaka wa kampeni umezidi (${capCheck.reasonCode}).`);
      }
    }

    const previousStatus = existing.status;
    const now = new Date().toISOString();

    const updated: CorporateCampaign = {
      ...existing,
      status: 'PENDING_APPROVAL',
      submittedAt: now,
      submittedBy: actor,
      updatedBy: actor,
      updatedAt: now
    };

    this.campaigns.set(campaignId, updated);
    const audit = this.appendAuditRecord({
      campaignId,
      action: 'SUBMIT_FOR_APPROVAL',
      previousStatus,
      newStatus: 'PENDING_APPROVAL',
      actorUid: actor,
      actorEmail,
      reason: notes || null
    });

    if (isNodeEnv || (fsModule && pathModule)) {
      this.saveToDisk();
    }
    return { campaign: { ...updated }, audit };
  }

  /**
   * 2. Approve a submitted campaign (PENDING_APPROVAL -> APPROVED)
   */
  public approveCampaign(
    campaignId: string,
    reviewerActor: string,
    reviewerEmail?: string,
    notes?: string
  ): { campaign: CorporateCampaign; audit: CorporateCampaignAuditRecord } {
    const existing = this.campaigns.get(campaignId);
    if (!existing) {
      throw new Error(`Kampeni "${campaignId}" haijapatikana.`);
    }

    if (existing.status !== 'PENDING_APPROVAL') {
      throw new Error(`Kampeni inaweza kuidhinishwa ikiwa katika hali ya PENDING_APPROVAL pekee. Hali ya sasa ni ${existing.status}.`);
    }

    // Phase 3: Server-side capacity limits check during approval (Fail-Closed)
    if (this.capacityValidator) {
      const capCheck = this.capacityValidator(existing, 'APPROVAL');
      if (!capCheck.isValid) {
        throw new Error(capCheck.errorSwahili || `Mpaka wa kampeni umezidi (${capCheck.reasonCode}).`);
      }
    }

    const previousStatus = existing.status;
    const now = new Date().toISOString();

    const updated: CorporateCampaign = {
      ...existing,
      status: 'APPROVED',
      reviewedAt: now,
      reviewedBy: reviewerActor,
      rejectionReason: null, // Clear any previous rejection reason
      updatedBy: reviewerActor,
      updatedAt: now
    };

    this.campaigns.set(campaignId, updated);
    const audit = this.appendAuditRecord({
      campaignId,
      action: 'APPROVE',
      previousStatus,
      newStatus: 'APPROVED',
      actorUid: reviewerActor,
      actorEmail: reviewerEmail,
      reason: notes || null
    });

    if (isNodeEnv || (fsModule && pathModule)) {
      this.saveToDisk();
    }
    return { campaign: { ...updated }, audit };
  }

  /**
   * 3. Reject a submitted campaign (PENDING_APPROVAL -> REJECTED)
   * Rejection reason is strictly mandatory!
   */
  public rejectCampaign(
    campaignId: string,
    reviewerActor: string,
    rejectionReason: string,
    reviewerEmail?: string
  ): { campaign: CorporateCampaign; audit: CorporateCampaignAuditRecord } {
    const existing = this.campaigns.get(campaignId);
    if (!existing) {
      throw new Error(`Kampeni "${campaignId}" haijapatikana.`);
    }

    if (existing.status !== 'PENDING_APPROVAL') {
      throw new Error(`Kampeni inaweza kukataliwa ikiwa katika hali ya PENDING_APPROVAL pekee. Hali ya sasa ni ${existing.status}.`);
    }

    if (!rejectionReason || typeof rejectionReason !== 'string' || rejectionReason.trim().length < 5) {
      throw new Error('Sababu ya kukataa kampeni inahitajika (angalau herufi 5).');
    }

    const previousStatus = existing.status;
    const now = new Date().toISOString();

    const updated: CorporateCampaign = {
      ...existing,
      status: 'REJECTED',
      reviewedAt: now,
      reviewedBy: reviewerActor,
      rejectionReason: rejectionReason.trim(),
      updatedBy: reviewerActor,
      updatedAt: now
    };

    this.campaigns.set(campaignId, updated);
    const audit = this.appendAuditRecord({
      campaignId,
      action: 'REJECT',
      previousStatus,
      newStatus: 'REJECTED',
      actorUid: reviewerActor,
      actorEmail: reviewerEmail,
      reason: rejectionReason.trim()
    });

    if (isNodeEnv || (fsModule && pathModule)) {
      this.saveToDisk();
    }
    return { campaign: { ...updated }, audit };
  }

  /**
   * 4. Return campaign to draft (PENDING_APPROVAL or REJECTED -> DRAFT)
   * Unlocks content for editing by administrator.
   */
  public returnToDraft(
    campaignId: string,
    actor: string,
    reason?: string,
    actorEmail?: string
  ): { campaign: CorporateCampaign; audit: CorporateCampaignAuditRecord } {
    const existing = this.campaigns.get(campaignId);
    if (!existing) {
      throw new Error(`Kampeni "${campaignId}" haijapatikana.`);
    }

    if (existing.status !== 'PENDING_APPROVAL' && existing.status !== 'REJECTED') {
      throw new Error(`Kampeni inaweza kurudishwa DRAFT kutoka PENDING_APPROVAL au REJECTED pekee. Hali ya sasa ni ${existing.status}.`);
    }

    const previousStatus = existing.status;
    const now = new Date().toISOString();

    const updated: CorporateCampaign = {
      ...existing,
      status: 'DRAFT',
      updatedBy: actor,
      updatedAt: now
    };

    this.campaigns.set(campaignId, updated);
    const audit = this.appendAuditRecord({
      campaignId,
      action: 'RETURN_TO_DRAFT',
      previousStatus,
      newStatus: 'DRAFT',
      actorUid: actor,
      actorEmail,
      reason: reason ? reason.trim() : null
    });

    if (isNodeEnv || (fsModule && pathModule)) {
      this.saveToDisk();
    }
    return { campaign: { ...updated }, audit };
  }

  /**
   * 5. Pause an approved campaign (APPROVED -> PAUSED)
   */
  public pauseCampaign(
    campaignId: string,
    actor: string,
    reason?: string,
    actorEmail?: string
  ): { campaign: CorporateCampaign; audit: CorporateCampaignAuditRecord } {
    const existing = this.campaigns.get(campaignId);
    if (!existing) {
      throw new Error(`Kampeni "${campaignId}" haijapatikana.`);
    }

    if (existing.status !== 'APPROVED') {
      throw new Error(`Kampeni inaweza kusitishwa (PAUSED) ikiwa katika hali ya APPROVED pekee. Hali ya sasa ni ${existing.status}.`);
    }

    const previousStatus = existing.status;
    const now = new Date().toISOString();

    const updated: CorporateCampaign = {
      ...existing,
      status: 'PAUSED',
      pausedAt: now,
      pausedBy: actor,
      pauseReason: reason ? reason.trim() : null,
      updatedBy: actor,
      updatedAt: now
    };

    this.campaigns.set(campaignId, updated);
    const audit = this.appendAuditRecord({
      campaignId,
      action: 'PAUSE',
      previousStatus,
      newStatus: 'PAUSED',
      actorUid: actor,
      actorEmail,
      reason: reason ? reason.trim() : null
    });

    if (isNodeEnv || (fsModule && pathModule)) {
      this.saveToDisk();
    }
    return { campaign: { ...updated }, audit };
  }

  /**
   * 6. Resume a paused campaign (PAUSED -> APPROVED)
   */
  public resumeCampaign(
    campaignId: string,
    actor: string,
    reason?: string,
    actorEmail?: string
  ): { campaign: CorporateCampaign; audit: CorporateCampaignAuditRecord } {
    const existing = this.campaigns.get(campaignId);
    if (!existing) {
      throw new Error(`Kampeni "${campaignId}" haijapatikana.`);
    }

    if (existing.status !== 'PAUSED') {
      throw new Error(`Kampeni inaweza kurejeshwa (APPROVED) kutoka hali ya PAUSED pekee. Hali ya sasa ni ${existing.status}.`);
    }

    const previousStatus = existing.status;
    const now = new Date().toISOString();

    const updated: CorporateCampaign = {
      ...existing,
      status: 'APPROVED',
      resumedAt: now,
      resumedBy: actor,
      updatedBy: actor,
      updatedAt: now
    };

    this.campaigns.set(campaignId, updated);
    const audit = this.appendAuditRecord({
      campaignId,
      action: 'RESUME',
      previousStatus,
      newStatus: 'APPROVED',
      actorUid: actor,
      actorEmail,
      reason: reason ? reason.trim() : null
    });

    if (isNodeEnv || (fsModule && pathModule)) {
      this.saveToDisk();
    }
    return { campaign: { ...updated }, audit };
  }

  /**
   * 7. Archive a campaign (Soft Delete)
   * Allowed from any non-archived status.
   * Archived campaigns cannot be resumed without explicit authorized restoration workflow.
   */
  public archiveCampaign(
    campaignId: string,
    actor: string,
    reason?: string,
    actorEmail?: string
  ): CorporateCampaign {
    const existing = this.campaigns.get(campaignId);
    if (!existing) {
      throw new Error(`Kampeni "${campaignId}" haijapatikana.`);
    }

    if (existing.status === 'ARCHIVED') {
      return { ...existing };
    }

    const previousStatus = existing.status;
    const now = new Date().toISOString();
    const archived: CorporateCampaign = {
      ...existing,
      status: 'ARCHIVED',
      updatedBy: actor,
      updatedAt: now
    };

    this.campaigns.set(campaignId, archived);
    this.appendAuditRecord({
      campaignId,
      action: 'ARCHIVE',
      previousStatus,
      newStatus: 'ARCHIVED',
      actorUid: actor,
      actorEmail,
      reason: reason ? reason.trim() : null
    });

    if (isNodeEnv || (fsModule && pathModule)) {
      this.saveToDisk();
    }
    return { ...archived };
  }

  public resetForTesting(): void {
    this.campaigns.clear();
    this.audits = [];
    if (isNodeEnv || (fsModule && pathModule)) {
      try {
        const fullPath = pathModule.resolve(process.cwd(), CORPORATE_CAMPAIGNS_STORAGE_FILE);
        if (fsModule.existsSync(fullPath)) {
          fsModule.unlinkSync(fullPath);
        }
        const auditsPath = pathModule.resolve(process.cwd(), CORPORATE_CAMPAIGN_AUDITS_STORAGE_FILE);
        if (fsModule.existsSync(auditsPath)) {
          fsModule.unlinkSync(auditsPath);
        }
      } catch {}
    }
  }
}

export const corporateCampaignService = new CorporateCampaignService();
