import React, { useState, useEffect } from 'react';
import {
  Megaphone,
  Plus,
  RefreshCw,
  AlertCircle,
  CheckCircle2,
  Calendar,
  Layers,
  ExternalLink,
  Edit2,
  Archive,
  Image as ImageIcon,
  Upload,
  Info,
  Clock,
  ShieldCheck,
  ChevronRight,
  ArrowLeft,
  X,
  Eye,
  CheckCircle,
  XCircle,
  Pause,
  Play,
  RotateCcw,
  History,
  Lock,
  Filter,
  Send,
  UserCheck
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { getSafeIdToken, createAdminMockJwt } from '../../utils/authUtils';
import { parseApiResponse } from '../../utils/apiClient';
import {
  CorporateCampaign,
  CorporateCampaignStatus,
  CorporateCampaignAuditRecord,
  CreateCampaignDraftInput,
  UpdateCampaignDraftInput,
  CampaignLimitsConfig,
  AdminCampaignTrackingSummaryItem
} from '../../types/corporateCampaign';
import { PlacementId } from '../../types/adPlacementTypes';
import { VALID_PLACEMENT_IDS, INITIAL_AD_PLACEMENTS } from '../../services/adPlacement/adPlacementRegistry';
import { validateSafeCampaignDestinationUrl } from '../../services/adPlacement/corporateCampaignService';
import { AdminCorporateCampaignReporting } from './AdminCorporateCampaignReporting';
import { CompanyCampaignReportingView } from '../corporate/CompanyCampaignReportingView';
import { AdminCorporateCampaignBilling } from './AdminCorporateCampaignBilling';
import { CompanyCampaignBillingView } from '../corporate/CompanyCampaignBillingView';

export const AdminCorporateCampaignManagement: React.FC = () => {
  const { user, loading: authLoading, isAdmin } = useAuth();

  const [campaigns, setCampaigns] = useState<CorporateCampaign[]>([]);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [actionSuccessMsg, setActionSuccessMsg] = useState<string | null>(null);

  // Phase 4 & 5: Top-level section switcher (Governance, Admin/Company Reporting, Admin/Company Billing)
  const [activeViewTab, setActiveViewTab] = useState<
    'GOVERNANCE' | 'ADMIN_REPORTING' | 'COMPANY_REPORTING' | 'ADMIN_BILLING' | 'COMPANY_BILLING'
  >('GOVERNANCE');

  // Phase 3: Limits & Tracking Summary State
  const [trackingSummary, setTrackingSummary] = useState<{
    publicDeliveryEnabled: boolean;
    limitsConfig: CampaignLimitsConfig;
    placementUsage: Record<PlacementId, { activeApprovedCount: number; maxAllowed: number }>;
    campaigns: AdminCampaignTrackingSummaryItem[];
  } | null>(null);
  const [showTrackingPanel, setShowTrackingPanel] = useState<boolean>(true);

  // Filter Tabs
  const [selectedFilter, setSelectedFilter] = useState<string>('ALL');

  // Form / Modal State
  const [isFormOpen, setIsFormOpen] = useState<boolean>(false);
  const [editingCampaign, setEditingCampaign] = useState<CorporateCampaign | null>(null);
  const [isSubmitting, setIsSubmitting] = useState<boolean>(false);
  const [isUploadingImage, setIsUploadingImage] = useState<boolean>(false);

  // Form Fields
  const [advertiserName, setAdvertiserName] = useState<string>('');
  const [advertiserEmail, setAdvertiserEmail] = useState<string>('');
  const [advertiserOwnerUid, setAdvertiserOwnerUid] = useState<string>('');
  const [campaignName, setCampaignName] = useState<string>('');
  const [placementId, setPlacementId] = useState<PlacementId>('GULIO_TOP_BANNER');
  const [imageUrl, setImageUrl] = useState<string>('');
  const [storagePath, setStoragePath] = useState<string>('');
  const [destinationUrl, setDestinationUrl] = useState<string>('');
  const [startDate, setStartDate] = useState<string>('');
  const [endDate, setEndDate] = useState<string>('');
  const [internalNotes, setInternalNotes] = useState<string>('');
  const [formErrors, setFormErrors] = useState<Record<string, string>>({});
  const [authenticatedBlobUrl, setAuthenticatedBlobUrl] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<{ code?: string; message: string } | null>(null);
  const [isRefreshingTicket, setIsRefreshingTicket] = useState<boolean>(false);

  // Governance Rejection Modal
  const [rejectingCampaign, setRejectingCampaign] = useState<CorporateCampaign | null>(null);
  const [rejectionReason, setRejectionReason] = useState<string>('');
  const [rejectError, setRejectError] = useState<string | null>(null);
  const [isProcessingGovernance, setIsProcessingGovernance] = useState<boolean>(false);

  // Governance Action Modal (for Submit, Pause, Return to Draft)
  const [actionModal, setActionModal] = useState<{
    action: 'SUBMIT' | 'PAUSE' | 'RETURN_TO_DRAFT';
    campaign: CorporateCampaign;
    title: string;
    description: string;
    reasonLabel?: string;
    reasonPlaceholder?: string;
    confirmButtonText: string;
  } | null>(null);
  const [actionModalReason, setActionModalReason] = useState<string>('');
  const [actionModalError, setActionModalError] = useState<string | null>(null);

  // Audit History Modal
  const [auditCampaign, setAuditCampaign] = useState<CorporateCampaign | null>(null);
  const [auditList, setAuditList] = useState<CorporateCampaignAuditRecord[]>([]);
  const [isLoadingAudits, setIsLoadingAudits] = useState<boolean>(false);

  const getAuthHeaders = async (): Promise<Record<string, string>> => {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json'
    };
    let token = await getSafeIdToken(user).catch(() => '');
    if (!token && user && typeof (user as any).getIdToken === 'function') {
      token = await (user as any).getIdToken().catch(() => '');
    }
    if (!token && isAdmin) {
      token = createAdminMockJwt('mkomwasaid53@gmail.com', user?.uid || 'admin_mkomwasaid53');
    }
    if (token) {
      headers['Authorization'] = `Bearer ${token}`;
    }
    return headers;
  };

  const loadCampaigns = async () => {
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const headers = await getAuthHeaders();
      const [res, summaryRes] = await Promise.all([
        fetch('/api/admin/corporate-campaigns', { headers }),
        fetch('/api/admin/corporate-campaigns-tracking/summary', { headers }).catch(() => null)
      ]);
      const parsed = await parseApiResponse(res);
      if (!parsed.ok) {
        throw new Error(parsed.error || `Seva imeshindwa kupakia kampeni (HTTP ${res.status}).`);
      }
      const data = parsed.data;
      if (data && data.success && Array.isArray(data.campaigns)) {
        setCampaigns(data.campaigns);
      }

      if (summaryRes) {
        const summaryParsed = await parseApiResponse(summaryRes);
        if (summaryParsed.ok && summaryParsed.data?.summary) {
          setTrackingSummary(summaryParsed.data.summary);
        }
      }
    } catch (err: any) {
      console.error('[AdminCorporateCampaign] Hitilafu ya kupakia:', err);
      setErrorMsg(err.message || 'Hitilafu ya kupakia kampeni kutoka kwenye seva.');
    } finally {
      setIsLoading(false);
    }
  };

  useEffect(() => {
    if (!authLoading) {
      loadCampaigns();
    }
  }, [authLoading, user]);

  const refreshPreviewTicket = async (targetStoragePath: string): Promise<string | null> => {
    if (!targetStoragePath) return null;
    setIsRefreshingTicket(true);
    try {
      const headers = await getAuthHeaders();
      const res = await fetch('/api/admin/corporate-campaigns/preview-ticket', {
        method: 'POST',
        headers,
        body: JSON.stringify({ storagePath: targetStoragePath })
      });
      const parsed = await parseApiResponse(res);
      if (parsed.ok && parsed.data?.previewUrl) {
        setImageUrl(parsed.data.previewUrl);
        setPreviewError(null);
        return parsed.data.previewUrl;
      }
    } catch (err) {
      console.warn('[AdminCorporateCampaign] Notice refreshing preview ticket:', err);
    } finally {
      setIsRefreshingTicket(false);
    }
    return null;
  };

  const openCreateModal = () => {
    setEditingCampaign(null);
    setAdvertiserName('');
    setAdvertiserEmail('');
    setAdvertiserOwnerUid('');
    setCampaignName('');
    setPlacementId('GULIO_TOP_BANNER');
    setImageUrl('');
    setStoragePath('');
    setDestinationUrl('');
    setStartDate('');
    setEndDate('');
    setInternalNotes('');
    setFormErrors({});
    setAuthenticatedBlobUrl(null);
    setPreviewError(null);
    setIsFormOpen(true);
  };

  const openEditModal = (camp: CorporateCampaign) => {
    if (camp.status !== 'DRAFT') {
      alert(`Maudhui ya kampeni hayawezi kubadilishwa yakiwa katika hali ya "${camp.status}". Irudishe kwenye DRAFT kwanza kupitia kitufe cha "Rudisha kwenye Rasimu".`);
      return;
    }

    setEditingCampaign(camp);
    setAdvertiserName(camp.advertiserName);
    setAdvertiserEmail(camp.advertiserEmail || '');
    setAdvertiserOwnerUid(camp.advertiserOwnerUid || '');
    setCampaignName(camp.campaignName);
    setPlacementId(camp.placementId);
    setImageUrl(camp.imageUrl);
    setStoragePath(camp.storagePath || '');
    setDestinationUrl(camp.destinationUrl);
    setStartDate(camp.startDate ? camp.startDate.split('T')[0] : '');
    setEndDate(camp.endDate ? camp.endDate.split('T')[0] : '');
    setInternalNotes(camp.internalNotes || '');
    setFormErrors({});
    setAuthenticatedBlobUrl(null);
    setPreviewError(null);
    setIsFormOpen(true);

    if (camp.storagePath) {
      refreshPreviewTicket(camp.storagePath);
    }
  };

  const closeFormModal = () => {
    setIsFormOpen(false);
    setEditingCampaign(null);
    setFormErrors({});
    setAuthenticatedBlobUrl(null);
    setPreviewError(null);
  };

  const handleImageFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;

    if (file.size > 5 * 1024 * 1024) {
      setFormErrors((prev) => ({
        ...prev,
        imageUrl: 'Ukubwa wa picha haupaswi kuzidi 5MB.'
      }));
      return;
    }

    const validMimes = ['image/jpeg', 'image/png', 'image/webp'];
    if (!validMimes.includes(file.type)) {
      setFormErrors((prev) => ({
        ...prev,
        imageUrl: 'Aina ya picha hairuhusiwi. Tumia faili la JPG, PNG, au WebP.'
      }));
      return;
    }

    setIsUploadingImage(true);
    try {
      const formData = new FormData();
      formData.append('image', file);
      if (editingCampaign && editingCampaign.campaignId) {
        formData.append('campaignId', editingCampaign.campaignId);
      }

      const authHeaders = await getAuthHeaders();
      const uploadHeaders: Record<string, string> = {};
      if (authHeaders['Authorization']) {
        uploadHeaders['Authorization'] = authHeaders['Authorization'];
      }

      const res = await fetch('/api/admin/corporate-campaigns/upload-image', {
        method: 'POST',
        headers: uploadHeaders,
        body: formData
      });

      const parsed = await parseApiResponse(res);
      if (!parsed.ok) {
        let msg = parsed.error || 'Upakiaji wa picha umeshindwa.';
        if (parsed.code === 'STORAGE_BUCKET_NOT_FOUND') {
          msg = 'Bucket ya Firebase Storage haipatikani kwenye Google Cloud (STORAGE_BUCKET_NOT_FOUND). Tafadhali wezesha huduma ya Storage kwenye Firebase Console.';
        } else if (parsed.code === 'STORAGE_NOT_CONFIGURED') {
          msg = 'Hifadhi ya Firebase Storage haijasanidiwa kwenye mfumo (STORAGE_NOT_CONFIGURED).';
        }
        throw new Error(msg);
      }

      const data = parsed.data;
      if (data && data.imageUrl) {
        setImageUrl(data.imageUrl);
        setStoragePath(data.storagePath || '');
        setAuthenticatedBlobUrl(null);
        setPreviewError(null);
        setFormErrors((prev) => {
          const updated = { ...prev };
          delete updated.imageUrl;
          return updated;
        });
      }
    } catch (uploadErr: any) {
      setPreviewError({
        code: 'UPLOAD_FAILED',
        message: uploadErr.message || 'Hitilafu ya kupakia faili la picha.'
      });
      setFormErrors((prev) => ({
        ...prev,
        imageUrl: uploadErr.message || 'Hitilafu ya kupakia faili la picha.'
      }));
    } finally {
      setIsUploadingImage(false);
    }
  };

  const validateForm = (): boolean => {
    const errors: Record<string, string> = {};

    if (!advertiserName.trim() || advertiserName.trim().length < 2) {
      errors.advertiserName = 'Jina la kampuni/mtangazaji linahitajika (angalau herufi 2).';
    }

    if (!campaignName.trim() || campaignName.trim().length < 2) {
      errors.campaignName = 'Jina la kampeni linahitajika (angalau herufi 2).';
    }

    if (!imageUrl.trim()) {
      errors.imageUrl = 'Picha ya bango la tangazo inahitajika.';
    }

    if (!destinationUrl.trim()) {
      errors.destinationUrl = 'URL ya kuelekeza inahitajika.';
    } else {
      const destCheck = validateSafeCampaignDestinationUrl(destinationUrl);
      if (!destCheck.isValid) {
        errors.destinationUrl = destCheck.error || 'URL ya marudio si salama.';
      }
    }

    if (startDate && endDate) {
      const s = new Date(startDate).getTime();
      const e = new Date(endDate).getTime();
      if (s > e) {
        errors.endDate = 'Tarehe ya mwisho haiwezi kuwa kabla ya tarehe ya kuanza.';
      }
    }

    setFormErrors(errors);
    return Object.keys(errors).length === 0;
  };

  const handleSaveDraft = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!validateForm()) return;

    setIsSubmitting(true);
    setActionSuccessMsg(null);
    try {
      const headers = await getAuthHeaders();

      const payload: CreateCampaignDraftInput = {
        advertiserName: advertiserName.trim(),
        advertiserEmail: advertiserEmail.trim() || null,
        advertiserOwnerUid: advertiserOwnerUid.trim() || null,
        campaignName: campaignName.trim(),
        placementId,
        imageUrl: imageUrl.trim(),
        storagePath: storagePath.trim() || undefined,
        destinationUrl: destinationUrl.trim(),
        startDate: startDate ? new Date(startDate).toISOString() : null,
        endDate: endDate ? new Date(endDate).toISOString() : null,
        internalNotes: internalNotes.trim() || null
      };

      let res: Response;
      if (editingCampaign) {
        res = await fetch(`/api/admin/corporate-campaigns/${encodeURIComponent(editingCampaign.campaignId)}`, {
          method: 'PATCH',
          headers,
          body: JSON.stringify(payload)
        });
      } else {
        res = await fetch('/api/admin/corporate-campaigns', {
          method: 'POST',
          headers,
          body: JSON.stringify(payload)
        });
      }

      const parsed = await parseApiResponse(res);
      if (!parsed.ok) {
        throw new Error(parsed.error || `Seva imeshindwa kuhifadhi (HTTP ${res.status}).`);
      }

      const resData = parsed.data;
      const savedCampaign: CorporateCampaign = resData.campaign;

      if (editingCampaign) {
        setCampaigns((prev) =>
          prev.map((c) => (c.campaignId === savedCampaign.campaignId ? savedCampaign : c))
        );
        setActionSuccessMsg(`Rasimu ya kampeni "${savedCampaign.campaignName}" imesasishwa kikamilifu.`);
      } else {
        setCampaigns((prev) => [savedCampaign, ...prev]);
        setActionSuccessMsg(`Rasimu mpya ya kampeni "${savedCampaign.campaignName}" imeundwa kikamilifu.`);
      }

      closeFormModal();
    } catch (err: any) {
      setFormErrors((prev) => ({
        ...prev,
        submit: err.message || 'Hitilafu ya kuhifadhi rasimu kwenye seva.'
      }));
    } finally {
      setIsSubmitting(false);
    }
  };

  // ============================================================================
  // PHASE 2 GOVERNANCE WORKFLOW HANDLERS
  // ============================================================================

  const handleOpenSubmitModal = (camp: CorporateCampaign) => {
    if (!camp.startDate || !camp.endDate) {
      alert('Ili kuwasilisha kampeni kwa ajili ya idhini, lazima upange tarehe za kuanza na kumaliza. Bofya "Hariri Rasimu" kuweka tarehe.');
      return;
    }
    setActionModal({
      action: 'SUBMIT',
      campaign: camp,
      title: 'Wasilisha Kampeni kwa Idhini',
      description: `Je, una uhakika unataka kuwasilisha kampeni "${camp.campaignName}"? Baada ya kuwasilisha, maudhui ya kampeni yatafungwa (locked) na hayatahaririwa hadi yakaguliwe.`,
      reasonLabel: 'Maelezo ya Ziada kwa Mkaguzi (Hiari)',
      reasonPlaceholder: 'k.m. Mabango yameshasahihishwa na kampuni ya pembejeo...',
      confirmButtonText: 'Wasilisha kwa Mkaguzi'
    });
    setActionModalReason('');
    setActionModalError(null);
  };

  const handleApprove = async (camp: CorporateCampaign) => {
    if (!window.confirm(`Je, unathibitisha kuidhinisha kampeni ya tangazo "${camp.campaignName}" ya ${camp.advertiserName}?`)) {
      return;
    }
    setIsProcessingGovernance(true);
    setActionSuccessMsg(null);
    try {
      const headers = await getAuthHeaders();
      const res = await fetch(`/api/admin/corporate-campaigns/${encodeURIComponent(camp.campaignId)}/approve`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ notes: 'Imeidhinishwa na msimamizi.' })
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.ok) {
        throw new Error(parsed.error || 'Hitilafu ya kuidhinisha kampeni.');
      }
      const updated = parsed.data?.campaign;
      if (updated) {
        setCampaigns((prev) => prev.map((c) => (c.campaignId === camp.campaignId ? updated : c)));
        setActionSuccessMsg(`Kampeni "${camp.campaignName}" imeidhinishwa kikamilifu (APPROVED). Kumbuka usambazaji hadharani umezimwa katika awamu hii.`);
      }
    } catch (err: any) {
      alert(err.message || 'Hitilafu ya kuidhinisha kampeni.');
    } finally {
      setIsProcessingGovernance(false);
    }
  };

  const handleOpenRejectModal = (camp: CorporateCampaign) => {
    setRejectingCampaign(camp);
    setRejectionReason('');
    setRejectError(null);
  };

  const handleConfirmReject = async () => {
    if (!rejectingCampaign) return;
    if (!rejectionReason.trim() || rejectionReason.trim().length < 5) {
      setRejectError('Sababu ya kukataa kampeni inahitajika (angalau herufi 5).');
      return;
    }
    setIsProcessingGovernance(true);
    setRejectError(null);
    try {
      const headers = await getAuthHeaders();
      const res = await fetch(`/api/admin/corporate-campaigns/${encodeURIComponent(rejectingCampaign.campaignId)}/reject`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ rejectionReason: rejectionReason.trim() })
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.ok) {
        throw new Error(parsed.error || 'Hitilafu ya kukataa kampeni.');
      }
      const updated = parsed.data?.campaign;
      if (updated) {
        setCampaigns((prev) => prev.map((c) => (c.campaignId === rejectingCampaign.campaignId ? updated : c)));
        setActionSuccessMsg(`Kampeni "${rejectingCampaign.campaignName}" imekataliwa (REJECTED). Sababu imerekodiwa.`);
      }
      setRejectingCampaign(null);
    } catch (err: any) {
      setRejectError(err.message || 'Hitilafu wakati wa kukataa kampeni.');
    } finally {
      setIsProcessingGovernance(false);
    }
  };

  const handleOpenPauseModal = (camp: CorporateCampaign) => {
    setActionModal({
      action: 'PAUSE',
      campaign: camp,
      title: 'Sitisha Kampeni (Pause Campaign)',
      description: `Kusitisha kampeni "${camp.campaignName}" kutaifanya kuwa katika hali ya PAUSED.`,
      reasonLabel: 'Sababu ya Kusitisha (Hiari)',
      reasonPlaceholder: 'k.m. Bidhaa za mtangazaji zimeisha stoo kwa muda...',
      confirmButtonText: 'Sitisha Kampeni'
    });
    setActionModalReason('');
    setActionModalError(null);
  };

  const handleOpenReturnToDraftModal = (camp: CorporateCampaign) => {
    setActionModal({
      action: 'RETURN_TO_DRAFT',
      campaign: camp,
      title: 'Rudisha Kampeni kwenye Rasimu (Return to Draft)',
      description: `Kurudisha kampeni "${camp.campaignName}" kwenye DRAFT kutafungua maudhui yake ili yaweze kuhaririwa na kuboreshwa upya kabla ya kuwasilishwa tena.`,
      reasonLabel: 'Sababu / Maelekezo kwa Mtayarishaji (Hiari)',
      reasonPlaceholder: 'k.m. Rekebisha picha ya bango iwe na ukubwa unaofaa...',
      confirmButtonText: 'Rudisha kwenye DRAFT'
    });
    setActionModalReason('');
    setActionModalError(null);
  };

  const handleConfirmActionModal = async () => {
    if (!actionModal) return;
    setIsProcessingGovernance(true);
    setActionModalError(null);
    try {
      const headers = await getAuthHeaders();
      let endpoint = '';
      let body: any = {};

      if (actionModal.action === 'SUBMIT') {
        endpoint = `/api/admin/corporate-campaigns/${encodeURIComponent(actionModal.campaign.campaignId)}/submit`;
        body = { notes: actionModalReason.trim() || undefined };
      } else if (actionModal.action === 'PAUSE') {
        endpoint = `/api/admin/corporate-campaigns/${encodeURIComponent(actionModal.campaign.campaignId)}/pause`;
        body = { reason: actionModalReason.trim() || undefined };
      } else if (actionModal.action === 'RETURN_TO_DRAFT') {
        endpoint = `/api/admin/corporate-campaigns/${encodeURIComponent(actionModal.campaign.campaignId)}/return-to-draft`;
        body = { reason: actionModalReason.trim() || undefined };
      }

      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify(body)
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.ok) {
        throw new Error(parsed.error || 'Hitilafu ya mchakato wa utawala.');
      }
      const updated = parsed.data?.campaign;
      if (updated) {
        setCampaigns((prev) => prev.map((c) => (c.campaignId === actionModal.campaign.campaignId ? updated : c)));
        if (actionModal.action === 'SUBMIT') {
          setActionSuccessMsg(`Kampeni "${actionModal.campaign.campaignName}" imewasilishwa kwa idhini (PENDING_APPROVAL).`);
        } else if (actionModal.action === 'PAUSE') {
          setActionSuccessMsg(`Kampeni "${actionModal.campaign.campaignName}" imesitishwa (PAUSED).`);
        } else {
          setActionSuccessMsg(`Kampeni "${actionModal.campaign.campaignName}" imerudishwa kwenye hali ya Rasimu (DRAFT) na sasa inaweza kuhaririwa.`);
        }
      }
      setActionModal(null);
    } catch (err: any) {
      setActionModalError(err.message || 'Hitilafu wakati wa kutekeleza operesheni.');
    } finally {
      setIsProcessingGovernance(false);
    }
  };

  const handleResume = async (camp: CorporateCampaign) => {
    if (!window.confirm(`Je, unataka kurejesha kampeni "${camp.campaignName}" katika hali ya kuidhinishwa (APPROVED)?`)) {
      return;
    }
    setIsProcessingGovernance(true);
    setActionSuccessMsg(null);
    try {
      const headers = await getAuthHeaders();
      const res = await fetch(`/api/admin/corporate-campaigns/${encodeURIComponent(camp.campaignId)}/resume`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ reason: 'Imerejeshwa na msimamizi.' })
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.ok) {
        throw new Error(parsed.error || 'Hitilafu ya kurejesha kampeni.');
      }
      const updated = parsed.data?.campaign;
      if (updated) {
        setCampaigns((prev) => prev.map((c) => (c.campaignId === camp.campaignId ? updated : c)));
        setActionSuccessMsg(`Kampeni "${camp.campaignName}" imerejeshwa katika hali ya kuidhinishwa (APPROVED).`);
      }
    } catch (err: any) {
      alert(err.message || 'Hitilafu wakati wa kurejesha kampeni.');
    } finally {
      setIsProcessingGovernance(false);
    }
  };

  const handleArchive = async (campaign: CorporateCampaign) => {
    if (!window.confirm(`Una uhakika unataka kuhifadhi kumbukumbu (Archive) kwa kampeni "${campaign.campaignName}"?`)) {
      return;
    }

    try {
      const headers = await getAuthHeaders();
      const res = await fetch(`/api/admin/corporate-campaigns/${encodeURIComponent(campaign.campaignId)}/archive`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ reason: 'Imehifadhiwa na msimamizi.' })
      });

      const parsed = await parseApiResponse(res);
      if (!parsed.ok) {
        throw new Error(parsed.error || 'Hitilafu ya kuhifadhi kumbukumbu.');
      }

      const data = parsed.data;
      if (data && data.campaign) {
        setCampaigns((prev) =>
          prev.map((c) => (c.campaignId === campaign.campaignId ? data.campaign : c))
        );
        setActionSuccessMsg(`Kampeni "${campaign.campaignName}" imehifadhiwa kwenye kumbukumbu (Archived).`);
      }
    } catch (err: any) {
      alert(err.message || 'Hitilafu wakati wa kuhifadhi kumbukumbu.');
    }
  };

  const handleOpenAuditHistory = async (camp: CorporateCampaign) => {
    setAuditCampaign(camp);
    setAuditList([]);
    setIsLoadingAudits(true);
    try {
      const headers = await getAuthHeaders();
      const res = await fetch(`/api/admin/corporate-campaigns/${encodeURIComponent(camp.campaignId)}/audit`, { headers });
      const parsed = await parseApiResponse(res);
      if (parsed.ok && parsed.data?.audits) {
        setAuditList(parsed.data.audits);
      }
    } catch (err) {
      console.warn('[AdminCorporateCampaign] Notice loading audit logs:', err);
    } finally {
      setIsLoadingAudits(false);
    }
  };

  const destinationStatus = validateSafeCampaignDestinationUrl(destinationUrl);

  // Filtered campaigns
  const filteredCampaigns = campaigns.filter((c) => {
    if (selectedFilter === 'ALL') return true;
    return c.status === selectedFilter;
  });

  const pendingCount = campaigns.filter((c) => c.status === 'PENDING_APPROVAL').length;
  const draftCount = campaigns.filter((c) => c.status === 'DRAFT').length;
  const approvedCount = campaigns.filter((c) => c.status === 'APPROVED').length;
  const pausedCount = campaigns.filter((c) => c.status === 'PAUSED').length;
  const rejectedCount = campaigns.filter((c) => c.status === 'REJECTED').length;
  const archivedCount = campaigns.filter((c) => c.status === 'ARCHIVED').length;

  return (
    <div className="space-y-6">
      {/* Header & Governance Banner */}
      <div className="bg-white border border-stone-200/80 rounded-2xl p-5 shadow-xs">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="p-2 rounded-xl bg-amber-50 text-amber-700 border border-amber-200/70">
                <Megaphone className="w-5 h-5" />
              </span>
              <div>
                <h2 className="text-base font-extrabold text-stone-900 tracking-tight">
                  Usimamizi wa Kampeni za Mashirika (Corporate Campaigns V1.0)
                </h2>
                <p className="text-xs text-stone-500 font-medium">
                  Awamu ya 4: Utawala, Mzunguko, Ufuatiliaji & Ripoti (Governance, Rotation, Tracking & Reporting).
                </p>
              </div>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <button
              onClick={() => setShowTrackingPanel((prev) => !prev)}
              className="px-3 py-2 text-xs font-semibold text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-200 rounded-xl transition-colors cursor-pointer flex items-center gap-1.5"
              title="Onyesha/Ficha Mipaka na Ufuatiliaji"
            >
              <ShieldCheck className="w-3.5 h-3.5" />
              <span>{showTrackingPanel ? 'Ficha Mipaka & Ufuatiliaji' : 'Mipaka & Ufuatiliaji'}</span>
            </button>
            <button
              onClick={loadCampaigns}
              disabled={isLoading}
              className="px-3 py-2 text-xs font-semibold text-stone-600 bg-stone-100 hover:bg-stone-200 rounded-xl transition-colors cursor-pointer flex items-center gap-1.5"
              title="Pakia Upya"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
              <span>Pakia Upya</span>
            </button>
            <button
              onClick={openCreateModal}
              className="px-4 py-2 text-xs font-bold text-white bg-amber-700 hover:bg-amber-800 rounded-xl transition-colors cursor-pointer shadow-xs flex items-center gap-1.5"
            >
              <Plus className="w-4 h-4" />
              <span>Tengeneza Rasimu Mpya</span>
            </button>
          </div>
        </div>

        {/* Phase 4 Section Navigation Tabs */}
        <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-stone-100 pt-3">
          <button
            type="button"
            onClick={() => setActiveViewTab('GOVERNANCE')}
            className={`px-3.5 py-2 rounded-xl text-xs font-extrabold transition-colors cursor-pointer flex items-center gap-1.5 ${
              activeViewTab === 'GOVERNANCE'
                ? 'bg-stone-900 text-white'
                : 'bg-stone-100 text-stone-700 hover:bg-stone-200'
            }`}
          >
            <Megaphone className="w-3.5 h-3.5" />
            <span>1. Usimamizi & Utawala (Governance & Rotation)</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveViewTab('ADMIN_REPORTING')}
            className={`px-3.5 py-2 rounded-xl text-xs font-extrabold transition-colors cursor-pointer flex items-center gap-1.5 ${
              activeViewTab === 'ADMIN_REPORTING'
                ? 'bg-amber-700 text-white'
                : 'bg-stone-100 text-stone-700 hover:bg-stone-200'
            }`}
          >
            <Layers className="w-3.5 h-3.5" />
            <span>2. Ripoti Kuu ya Admin (Admin Global Reporting)</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveViewTab('COMPANY_REPORTING')}
            className={`px-3.5 py-2 rounded-xl text-xs font-extrabold transition-colors cursor-pointer flex items-center gap-1.5 ${
              activeViewTab === 'COMPANY_REPORTING'
                ? 'bg-emerald-700 text-white'
                : 'bg-stone-100 text-stone-700 hover:bg-stone-200'
            }`}
          >
            <UserCheck className="w-3.5 h-3.5" />
            <span>3. Ripoti ya Kampuni (Company Report)</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveViewTab('ADMIN_BILLING')}
            className={`px-3.5 py-2 rounded-xl text-xs font-extrabold transition-colors cursor-pointer flex items-center gap-1.5 ${
              activeViewTab === 'ADMIN_BILLING'
                ? 'bg-stone-900 text-amber-300'
                : 'bg-stone-100 text-stone-700 hover:bg-stone-200'
            }`}
          >
            <ShieldCheck className="w-3.5 h-3.5" />
            <span>4. Malipo &amp; Bei — Admin (Monetization &amp; Ledger)</span>
          </button>

          <button
            type="button"
            onClick={() => setActiveViewTab('COMPANY_BILLING')}
            className={`px-3.5 py-2 rounded-xl text-xs font-extrabold transition-colors cursor-pointer flex items-center gap-1.5 ${
              activeViewTab === 'COMPANY_BILLING'
                ? 'bg-emerald-800 text-white'
                : 'bg-stone-100 text-stone-700 hover:bg-stone-200'
            }`}
          >
            <CheckCircle className="w-3.5 h-3.5" />
            <span>5. Ankara za Kampuni (Company Billing &amp; Receipts)</span>
          </button>
        </div>

        {/* Phase 2, 3, 4 & 5 Delivery Boundary & Safety Notice */}
        <div className="mt-4 p-3.5 rounded-xl bg-amber-50/70 border border-amber-200/60 flex items-start gap-2.5 text-xs text-amber-900 leading-relaxed">
          <Info className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
          <div>
            <span className="font-bold">Notisi ya Usalama na Usambazaji (Awamu ya 5): </span>
            Usambazaji wa matangazo hadharani kwa watumiaji wa kawaida <strong>umezimwa kikamilifu (Public delivery remains globally disabled: {trackingSummary ? (trackingSummary.publicDeliveryEnabled ? 'ENABLED' : 'DISABLED') : 'DISABLED'})</strong>.
            Takwimu za ripoti na CPM/CPC ziko kwenye mazingira ya majaribio pekee (Test/Sandbox Only), malipo ya ankara na uamuzi wa uidhinishaji wa kampeni (Governance Approval) yanadhibitiwa kwa uhuru bila kuchanganywa, na kumbukumbu za ukaguzi zimetengwa kikamilifu.
          </div>
        </div>

        {/* Success Alert */}
        {actionSuccessMsg && (
          <div className="mt-3 p-3 rounded-xl bg-emerald-50 border border-emerald-200 text-xs text-emerald-800 font-medium flex items-center justify-between">
            <div className="flex items-center gap-2">
              <CheckCircle2 className="w-4 h-4 text-emerald-600 shrink-0" />
              <span>{actionSuccessMsg}</span>
            </div>
            <button
              onClick={() => setActionSuccessMsg(null)}
              className="text-emerald-700 hover:text-emerald-900 cursor-pointer"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>
        )}

        {/* Error Alert */}
        {errorMsg && (
          <div className="mt-3 p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 font-medium flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}
      </div>

      {/* Phase 4 & 5 Tab Content: Reporting and Billing */}
      {activeViewTab === 'ADMIN_REPORTING' && (
        <AdminCorporateCampaignReporting
          onOpenGovernanceAudit={(cId, cName, advName) => {
            const found = campaigns.find((c) => c.campaignId === cId);
            if (found) {
              handleOpenAuditHistory(found);
            } else {
              handleOpenAuditHistory({
                campaignId: cId,
                campaignName: cName,
                advertiserName: advName
              } as CorporateCampaign);
            }
          }}
        />
      )}

      {activeViewTab === 'COMPANY_REPORTING' && <CompanyCampaignReportingView />}

      {activeViewTab === 'ADMIN_BILLING' && <AdminCorporateCampaignBilling />}

      {activeViewTab === 'COMPANY_BILLING' && <CompanyCampaignBillingView />}

      {/* Phase 3: Campaign Limits & Tracking Summary View */}
      {showTrackingPanel && trackingSummary && (
        <div className="bg-white border border-stone-200/80 rounded-2xl p-5 shadow-xs space-y-4">
          <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2 border-b border-stone-100 pb-3">
            <div>
              <h3 className="text-sm font-extrabold text-stone-900 flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-emerald-700" />
                <span>Muhtasari wa Mipaka ya Kampeni, Ustahiki na Ufuatiliaji (Campaign Limits & Tracking Summary)</span>
              </h3>
              <p className="text-[11px] text-stone-500">
                 Takwimu za majaribio, mipaka iliyosanidiwa kwenye seva, na hali ya ustahiki wa mzunguko (Eligibility Status & Reason).
              </p>
            </div>
            <span className={`px-2.5 py-1 rounded-full text-[11px] font-extrabold border shrink-0 ${
              trackingSummary.publicDeliveryEnabled
                ? 'bg-emerald-50 text-emerald-800 border-emerald-300'
                : 'bg-stone-100 text-stone-800 border-stone-300'
            }`}>
              Public Delivery: {trackingSummary.publicDeliveryEnabled ? 'ENABLED' : 'DISABLED (Salama)'}
            </span>
          </div>

          {/* Configured Limits Grid */}
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3 text-xs">
            <div className="p-3 rounded-xl bg-stone-50 border border-stone-200/80">
              <div className="text-[10px] font-bold text-stone-500 uppercase">Kampeni / Mtangazaji</div>
              <div className="text-sm font-extrabold text-stone-900 mt-0.5">
                Max {trackingSummary.limitsConfig.maxActiveCampaignsPerAdvertiser}
              </div>
              <div className="text-[10px] text-stone-500">Zilizoidhinishwa kwa wakati mmoja</div>
            </div>
            <div className="p-3 rounded-xl bg-stone-50 border border-stone-200/80">
              <div className="text-[10px] font-bold text-stone-500 uppercase">Kampeni / Placement</div>
              <div className="text-sm font-extrabold text-stone-900 mt-0.5">
                Max {trackingSummary.limitsConfig.maxCampaignsPerPlacement}
              </div>
              <div className="text-[10px] text-stone-500">
                Gulio: {trackingSummary.placementUsage.GULIO_TOP_BANNER?.activeApprovedCount ?? 0}/{trackingSummary.limitsConfig.maxCampaignsPerPlacement} • Soko: {trackingSummary.placementUsage.MARKETPLACE_TOP_BANNER?.activeApprovedCount ?? 0}/{trackingSummary.limitsConfig.maxCampaignsPerPlacement}
              </div>
            </div>
            <div className="p-3 rounded-xl bg-stone-50 border border-stone-200/80">
              <div className="text-[10px] font-bold text-stone-500 uppercase">Ukomo wa Mionekano</div>
              <div className="text-sm font-extrabold text-stone-900 mt-0.5">
                {trackingSummary.limitsConfig.defaultImpressionCapPerCampaign.toLocaleString()}
              </div>
              <div className="text-[10px] text-stone-500">Default Impression Cap</div>
            </div>
            <div className="p-3 rounded-xl bg-stone-50 border border-stone-200/80">
              <div className="text-[10px] font-bold text-stone-500 uppercase">Ukomo wa Mibofyo</div>
              <div className="text-sm font-extrabold text-stone-900 mt-0.5">
                {trackingSummary.limitsConfig.defaultClickCapPerCampaign.toLocaleString()}
              </div>
              <div className="text-[10px] text-stone-500">Default Click Cap</div>
            </div>
            <div className="p-3 rounded-xl bg-stone-50 border border-stone-200/80">
              <div className="text-[10px] font-bold text-stone-500 uppercase">Mionekano / Kipindi</div>
              <div className="text-sm font-extrabold text-stone-900 mt-0.5">
                Max {trackingSummary.limitsConfig.maxImpressionsPerSessionPerCampaign}
              </div>
              <div className="text-[10px] text-stone-500">Session Frequency Cap</div>
            </div>
          </div>

          {/* Per-Campaign Eligibility & Test Tracking Table */}
          {trackingSummary.campaigns.length > 0 && (
            <div className="overflow-x-auto border border-stone-200 rounded-xl">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="bg-stone-50 border-b border-stone-200 text-[11px] font-bold text-stone-600">
                    <th className="py-2.5 px-3">Kampeni & Mtangazaji</th>
                    <th className="py-2.5 px-3">Nafasi (Placement)</th>
                    <th className="py-2.5 px-3">Hadhi</th>
                    <th className="py-2.5 px-3">Ustahiki wa Mzunguko (Eligibility & Sababu)</th>
                    <th className="py-2.5 px-3 text-right">Mionekano (Test)</th>
                    <th className="py-2.5 px-3 text-right">Mibofyo (Test)</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {trackingSummary.campaigns.map((item) => (
                    <tr key={item.campaignId} className="hover:bg-stone-50/70">
                      <td className="py-2.5 px-3">
                        <div className="font-bold text-stone-900">{item.campaignName}</div>
                        <div className="text-[11px] text-stone-500">{item.advertiserName}</div>
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-stone-600">
                        {item.placementId}
                      </td>
                      <td className="py-2.5 px-3">
                        <span className="text-[10px] font-bold px-2 py-0.5 rounded bg-stone-100 text-stone-800 border border-stone-200">
                          {item.status}
                        </span>
                      </td>
                      <td className="py-2.5 px-3">
                        <div className="flex items-center gap-1.5">
                          <span className={`text-[10px] font-bold px-2 py-0.5 rounded-full ${
                            item.isEligibleInTestResolver
                              ? 'bg-emerald-100 text-emerald-800 border border-emerald-300'
                              : 'bg-stone-100 text-stone-600 border border-stone-200'
                          }`}>
                            {item.isEligibleInTestResolver ? 'ELIGIBLE' : item.eligibilityReasonCode}
                          </span>
                        </div>
                        <div className="text-[11px] text-stone-500 mt-0.5">{item.eligibilityReasonSwahili}</div>
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-bold text-stone-800">
                        {item.impressions.toLocaleString()} / {item.impressionCap.toLocaleString()}
                      </td>
                      <td className="py-2.5 px-3 text-right font-mono font-bold text-stone-800">
                        {item.clicks.toLocaleString()} / {item.clickCap.toLocaleString()}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Filter Tabs */}
      <div className="flex items-center gap-1.5 overflow-x-auto pb-1 text-xs">
        <button
          onClick={() => setSelectedFilter('ALL')}
          className={`px-3 py-1.5 rounded-xl font-bold transition-colors cursor-pointer shrink-0 flex items-center gap-1.5 ${
            selectedFilter === 'ALL'
              ? 'bg-stone-900 text-white'
              : 'bg-white text-stone-600 hover:bg-stone-100 border border-stone-200'
          }`}
        >
          <span>Zote</span>
          <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-stone-700 text-stone-200">
            {campaigns.length}
          </span>
        </button>

        <button
          onClick={() => setSelectedFilter('PENDING_APPROVAL')}
          className={`px-3 py-1.5 rounded-xl font-bold transition-colors cursor-pointer shrink-0 flex items-center gap-1.5 ${
            selectedFilter === 'PENDING_APPROVAL'
              ? 'bg-blue-700 text-white'
              : 'bg-white text-blue-700 hover:bg-blue-50 border border-blue-200'
          }`}
        >
          <Clock className="w-3 h-3" />
          <span>Inasubiri Idhini (Review Queue)</span>
          {pendingCount > 0 && (
            <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-blue-100 text-blue-800 font-extrabold animate-pulse">
              {pendingCount}
            </span>
          )}
        </button>

        <button
          onClick={() => setSelectedFilter('DRAFT')}
          className={`px-3 py-1.5 rounded-xl font-bold transition-colors cursor-pointer shrink-0 flex items-center gap-1.5 ${
            selectedFilter === 'DRAFT'
              ? 'bg-amber-700 text-white'
              : 'bg-white text-stone-600 hover:bg-stone-100 border border-stone-200'
          }`}
        >
          <span>Rasimu</span>
          <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-stone-200 text-stone-700">
            {draftCount}
          </span>
        </button>

        <button
          onClick={() => setSelectedFilter('APPROVED')}
          className={`px-3 py-1.5 rounded-xl font-bold transition-colors cursor-pointer shrink-0 flex items-center gap-1.5 ${
            selectedFilter === 'APPROVED'
              ? 'bg-emerald-700 text-white'
              : 'bg-white text-stone-600 hover:bg-stone-100 border border-stone-200'
          }`}
        >
          <span>Zilizoidhinishwa</span>
          <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-stone-200 text-stone-700">
            {approvedCount}
          </span>
        </button>

        <button
          onClick={() => setSelectedFilter('PAUSED')}
          className={`px-3 py-1.5 rounded-xl font-bold transition-colors cursor-pointer shrink-0 flex items-center gap-1.5 ${
            selectedFilter === 'PAUSED'
              ? 'bg-orange-700 text-white'
              : 'bg-white text-stone-600 hover:bg-stone-100 border border-stone-200'
          }`}
        >
          <span>Zilizositishwa</span>
          <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-stone-200 text-stone-700">
            {pausedCount}
          </span>
        </button>

        <button
          onClick={() => setSelectedFilter('REJECTED')}
          className={`px-3 py-1.5 rounded-xl font-bold transition-colors cursor-pointer shrink-0 flex items-center gap-1.5 ${
            selectedFilter === 'REJECTED'
              ? 'bg-rose-700 text-white'
              : 'bg-white text-stone-600 hover:bg-stone-100 border border-stone-200'
          }`}
        >
          <span>Zilizokataliwa</span>
          <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-stone-200 text-stone-700">
            {rejectedCount}
          </span>
        </button>

        <button
          onClick={() => setSelectedFilter('ARCHIVED')}
          className={`px-3 py-1.5 rounded-xl font-bold transition-colors cursor-pointer shrink-0 flex items-center gap-1.5 ${
            selectedFilter === 'ARCHIVED'
              ? 'bg-stone-600 text-white'
              : 'bg-white text-stone-600 hover:bg-stone-100 border border-stone-200'
          }`}
        >
          <span>Kumbukumbu</span>
          <span className="px-1.5 py-0.2 rounded-full text-[10px] bg-stone-200 text-stone-700">
            {archivedCount}
          </span>
        </button>
      </div>

      {/* Campaign List */}
      <div className="bg-white border border-stone-200/80 rounded-2xl shadow-xs overflow-hidden">
        <div className="p-4 border-b border-stone-100 flex items-center justify-between">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-bold text-stone-900">
              {selectedFilter === 'ALL' && 'Orodha Kamili ya Kampeni'}
              {selectedFilter === 'PENDING_APPROVAL' && 'Foleni ya Ukaguzi wa Kampeni (Review Queue)'}
              {selectedFilter === 'DRAFT' && 'Rasimu Zinazoandaliwa (Drafts)'}
              {selectedFilter === 'APPROVED' && 'Kampeni Zilizoidhinishwa (Approved)'}
              {selectedFilter === 'PAUSED' && 'Kampeni Zilizositishwa (Paused)'}
              {selectedFilter === 'REJECTED' && 'Kampeni Zilizokataliwa (Rejected)'}
              {selectedFilter === 'ARCHIVED' && 'Kumbukumbu za Kampeni (Archived)'}
            </h3>
            <span className="text-[11px] font-bold px-2 py-0.5 rounded-full bg-stone-100 text-stone-700">
              {filteredCampaigns.length}
            </span>
          </div>
        </div>

        {isLoading ? (
          <div className="p-12 text-center text-stone-500 space-y-2">
            <RefreshCw className="w-6 h-6 animate-spin mx-auto text-amber-700" />
            <p className="text-xs">Inapakia kampeni kutoka kwenye seva...</p>
          </div>
        ) : filteredCampaigns.length === 0 ? (
          <div className="p-12 text-center space-y-3">
            <div className="w-12 h-12 rounded-2xl bg-stone-100 text-stone-400 flex items-center justify-center mx-auto">
              <Megaphone className="w-6 h-6" />
            </div>
            <h4 className="text-sm font-bold text-stone-900">Hakuna Kampeni Zilizopatikana</h4>
            <p className="text-xs text-stone-500 max-w-sm mx-auto leading-relaxed">
              Hakuna kampeni katika kundi hili kwa sasa. Unaweza kubadili kichujio au kuunda rasimu mpya.
            </p>
            {selectedFilter === 'DRAFT' || selectedFilter === 'ALL' ? (
              <button
                onClick={openCreateModal}
                className="mt-2 px-4 py-2 text-xs font-bold text-white bg-amber-700 hover:bg-amber-800 rounded-xl transition-colors cursor-pointer shadow-xs inline-flex items-center gap-1.5"
              >
                <Plus className="w-4 h-4" />
                <span>Tengeneza Rasimu ya Kwanza</span>
              </button>
            ) : null}
          </div>
        ) : (
          <div className="divide-y divide-stone-100">
            {filteredCampaigns.map((camp) => (
              <div
                key={camp.campaignId}
                className="p-4 sm:p-5 hover:bg-stone-50/70 transition-colors flex flex-col gap-3"
              >
                <div className="flex flex-col sm:flex-row sm:items-start justify-between gap-4">
                  <div className="flex items-start gap-3.5">
                    {/* Thumbnail / Image Preview */}
                    <div className="w-20 h-14 rounded-lg bg-stone-100 border border-stone-200 overflow-hidden shrink-0 flex items-center justify-center">
                      {camp.imageUrl ? (
                        <img
                          src={camp.imageUrl}
                          alt={`Bango la ${camp.campaignName}`}
                          className="w-full h-full object-cover"
                          onError={(e) => {
                            (e.target as HTMLElement).style.display = 'none';
                          }}
                        />
                      ) : (
                        <ImageIcon className="w-5 h-5 text-stone-400" />
                      )}
                    </div>

                    <div className="space-y-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <h4 className="text-sm font-bold text-stone-900">
                          {camp.campaignName}
                        </h4>

                        {/* Status Badges */}
                        {camp.status === 'DRAFT' && (
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-amber-100 text-amber-800 border border-amber-300 flex items-center gap-1">
                            <Clock className="w-2.5 h-2.5" />
                            <span>Rasimu (DRAFT)</span>
                          </span>
                        )}
                        {camp.status === 'PENDING_APPROVAL' && (
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-blue-100 text-blue-800 border border-blue-300 flex items-center gap-1">
                            <Clock className="w-2.5 h-2.5" />
                            <span>Inasubiri Idhini (PENDING_APPROVAL)</span>
                          </span>
                        )}
                        {camp.status === 'APPROVED' && (
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-emerald-100 text-emerald-800 border border-emerald-300 flex items-center gap-1">
                            <CheckCircle2 className="w-2.5 h-2.5" />
                            <span>Imeidhinishwa (APPROVED)</span>
                          </span>
                        )}
                        {camp.status === 'REJECTED' && (
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-rose-100 text-rose-800 border border-rose-300 flex items-center gap-1">
                            <XCircle className="w-2.5 h-2.5" />
                            <span>Imekataliwa (REJECTED)</span>
                          </span>
                        )}
                        {camp.status === 'PAUSED' && (
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-orange-100 text-orange-800 border border-orange-300 flex items-center gap-1">
                            <Pause className="w-2.5 h-2.5" />
                            <span>Imesitishwa (PAUSED)</span>
                          </span>
                        )}
                        {camp.status === 'ARCHIVED' && (
                          <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-stone-200 text-stone-700 border border-stone-300 flex items-center gap-1">
                            <Archive className="w-2.5 h-2.5" />
                            <span>Imehifadhiwa (ARCHIVED)</span>
                          </span>
                        )}

                        {/* Content Locked Badge */}
                        {camp.status !== 'DRAFT' && camp.status !== 'ARCHIVED' && (
                          <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-stone-100 text-stone-500 border border-stone-200 flex items-center gap-0.5">
                            <Lock className="w-2.5 h-2.5" />
                            <span>Maudhui Yamefungwa</span>
                          </span>
                        )}

                        {/* Placement Badge */}
                        <span className="text-[10px] font-semibold px-2 py-0.5 rounded-md bg-stone-100 text-stone-600 flex items-center gap-1">
                          <Layers className="w-2.5 h-2.5 text-stone-500" />
                          {camp.placementId === 'GULIO_TOP_BANNER' ? 'Gulio Top Banner' : 'Marketplace Top Banner'}
                        </span>
                      </div>

                      <p className="text-xs text-stone-600 font-medium">
                        Mtangazaji: <span className="font-bold text-stone-800">{camp.advertiserName}</span>
                      </p>

                      <div className="flex flex-wrap items-center gap-3 text-[11px] text-stone-500 pt-0.5">
                        <span className="flex items-center gap-1">
                          <ExternalLink className="w-3 h-3 text-stone-400" />
                          <span className="truncate max-w-[200px]" title={camp.destinationUrl}>
                            {camp.destinationUrl}
                          </span>
                        </span>
                        <span>•</span>
                        <span className="flex items-center gap-1">
                          <Calendar className="w-3 h-3 text-stone-400" />
                          <span>
                            {camp.startDate ? new Date(camp.startDate).toLocaleDateString('sw-TZ') : 'Bila tarehe'} -{' '}
                            {camp.endDate ? new Date(camp.endDate).toLocaleDateString('sw-TZ') : 'Bila tarehe'}
                          </span>
                        </span>
                        <span>•</span>
                        <span>Ilisasishwa: {new Date(camp.updatedAt).toLocaleDateString('sw-TZ')}</span>
                      </div>
                    </div>
                  </div>

                  {/* Top-Right Shortcut: Audit History */}
                  <button
                    onClick={() => handleOpenAuditHistory(camp)}
                    className="self-start px-2.5 py-1 text-[11px] font-bold text-stone-600 hover:text-stone-900 bg-stone-100 hover:bg-stone-200 rounded-lg transition-colors cursor-pointer flex items-center gap-1"
                    title="Tazama historia kamili ya ukaguzi"
                  >
                    <History className="w-3.5 h-3.5 text-stone-500" />
                    <span>Historia ya Ukaguzi</span>
                  </button>
                </div>

                {/* Rejection / Pause Notices */}
                {camp.status === 'REJECTED' && camp.rejectionReason && (
                  <div className="p-2.5 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-900 flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 text-rose-600 shrink-0 mt-0.5" />
                    <div>
                      <span className="font-bold">Sababu ya Kukataliwa: </span>
                      <span>{camp.rejectionReason}</span>
                    </div>
                  </div>
                )}

                {camp.status === 'PAUSED' && camp.pauseReason && (
                  <div className="p-2.5 rounded-xl bg-orange-50 border border-orange-200 text-xs text-orange-900 flex items-start gap-2">
                    <Pause className="w-4 h-4 text-orange-600 shrink-0 mt-0.5" />
                    <div>
                      <span className="font-bold">Sababu ya Kusitishwa: </span>
                      <span>{camp.pauseReason}</span>
                    </div>
                  </div>
                )}

                {/* Governance Action Row */}
                <div className="flex flex-wrap items-center justify-between gap-2 pt-2 border-t border-stone-100">
                  <div className="flex flex-wrap items-center gap-2">
                    {/* DRAFT ACTIONS */}
                    {camp.status === 'DRAFT' && (
                      <>
                        <button
                          onClick={() => handleOpenSubmitModal(camp)}
                          className="px-3 py-1.5 text-xs font-bold text-white bg-blue-700 hover:bg-blue-800 rounded-lg transition-colors cursor-pointer flex items-center gap-1.5 shadow-xs"
                        >
                          <Send className="w-3.5 h-3.5" />
                          <span>Wasilisha kwa Idhini</span>
                        </button>

                        <button
                          onClick={() => openEditModal(camp)}
                          className="px-3 py-1.5 text-xs font-semibold text-stone-700 hover:text-stone-900 bg-stone-100 hover:bg-stone-200 rounded-lg transition-colors cursor-pointer flex items-center gap-1.5"
                        >
                          <Edit2 className="w-3.5 h-3.5" />
                          <span>Hariri Rasimu</span>
                        </button>
                      </>
                    )}

                    {/* PENDING_APPROVAL ACTIONS */}
                    {camp.status === 'PENDING_APPROVAL' && (
                      <>
                        <button
                          onClick={() => handleApprove(camp)}
                          disabled={isProcessingGovernance}
                          className="px-3 py-1.5 text-xs font-bold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg transition-colors cursor-pointer flex items-center gap-1.5 shadow-xs disabled:opacity-50"
                        >
                          <CheckCircle className="w-3.5 h-3.5" />
                          <span>Idhinisha (Approve)</span>
                        </button>

                        <button
                          onClick={() => handleOpenRejectModal(camp)}
                          disabled={isProcessingGovernance}
                          className="px-3 py-1.5 text-xs font-bold text-white bg-rose-700 hover:bg-rose-800 rounded-lg transition-colors cursor-pointer flex items-center gap-1.5 shadow-xs disabled:opacity-50"
                        >
                          <XCircle className="w-3.5 h-3.5" />
                          <span>Kataa (Reject)</span>
                        </button>

                        <button
                          onClick={() => handleOpenReturnToDraftModal(camp)}
                          disabled={isProcessingGovernance}
                          className="px-2.5 py-1.5 text-xs font-semibold text-stone-700 hover:text-stone-900 bg-stone-100 hover:bg-stone-200 rounded-lg transition-colors cursor-pointer flex items-center gap-1"
                        >
                          <RotateCcw className="w-3.5 h-3.5 text-stone-500" />
                          <span>Rudisha kwenye Rasimu</span>
                        </button>
                      </>
                    )}

                    {/* APPROVED ACTIONS */}
                    {camp.status === 'APPROVED' && (
                      <button
                        onClick={() => handleOpenPauseModal(camp)}
                        disabled={isProcessingGovernance}
                        className="px-3 py-1.5 text-xs font-bold text-orange-800 bg-orange-100 hover:bg-orange-200 border border-orange-300 rounded-lg transition-colors cursor-pointer flex items-center gap-1.5"
                      >
                        <Pause className="w-3.5 h-3.5" />
                        <span>Sitisha (Pause)</span>
                      </button>
                    )}

                    {/* PAUSED ACTIONS */}
                    {camp.status === 'PAUSED' && (
                      <button
                        onClick={() => handleResume(camp)}
                        disabled={isProcessingGovernance}
                        className="px-3 py-1.5 text-xs font-bold text-white bg-emerald-700 hover:bg-emerald-800 rounded-lg transition-colors cursor-pointer flex items-center gap-1.5 shadow-xs"
                      >
                        <Play className="w-3.5 h-3.5" />
                        <span>Rejesha (Resume)</span>
                      </button>
                    )}

                    {/* REJECTED ACTIONS */}
                    {camp.status === 'REJECTED' && (
                      <button
                        onClick={() => handleOpenReturnToDraftModal(camp)}
                        disabled={isProcessingGovernance}
                        className="px-3 py-1.5 text-xs font-bold text-amber-800 bg-amber-100 hover:bg-amber-200 border border-amber-300 rounded-lg transition-colors cursor-pointer flex items-center gap-1.5"
                      >
                        <RotateCcw className="w-3.5 h-3.5" />
                        <span>Rudisha kwenye DRAFT ili Kurekebisha</span>
                      </button>
                    )}
                  </div>

                  {/* Right side: Archive */}
                  {camp.status !== 'ARCHIVED' && (
                    <button
                      onClick={() => handleArchive(camp)}
                      className="px-2.5 py-1.5 text-xs font-medium text-stone-500 hover:text-stone-700 hover:bg-stone-100 rounded-lg transition-colors cursor-pointer flex items-center gap-1"
                      title="Hifadhi kwenye kumbukumbu (Archive)"
                    >
                      <Archive className="w-3.5 h-3.5" />
                      <span>Hifadhi</span>
                    </button>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>

      {/* ==================================================================== */}
      {/* 1. Create / Edit Draft Modal                                         */}
      {/* ==================================================================== */}
      {isFormOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-stone-900/60 backdrop-blur-xs overflow-y-auto">
          <div className="bg-white border border-stone-200 rounded-2xl w-full max-w-2xl shadow-2xl overflow-hidden my-8">
            <div className="p-5 border-b border-stone-100 flex items-center justify-between bg-stone-50/50">
              <div className="flex items-center gap-2">
                <span className="p-1.5 rounded-lg bg-amber-100 text-amber-800">
                  <Megaphone className="w-4 h-4" />
                </span>
                <h3 className="text-sm font-extrabold text-stone-900">
                  {editingCampaign ? 'Hariri Rasimu ya Kampeni' : 'Tengeneza Rasimu Mpya ya Kampeni'}
                </h3>
              </div>
              <button
                onClick={closeFormModal}
                className="text-stone-400 hover:text-stone-600 p-1 rounded-lg cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <form onSubmit={handleSaveDraft} className="p-5 space-y-4">
              {formErrors.submit && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 font-medium flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
                  <span>{formErrors.submit}</span>
                </div>
              )}

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {/* Advertiser Name */}
                <div className="space-y-1">
                  <label className="text-xs font-bold text-stone-700">
                    Jina la Kampuni / Mtangazaji <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="text"
                    value={advertiserName}
                    onChange={(e) => setAdvertiserName(e.target.value)}
                    placeholder="k.m. Silverlands Tanzania, Kibo Feeds"
                    className="w-full text-xs px-3 py-2 rounded-xl border border-stone-300 focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-600"
                  />
                  {formErrors.advertiserName && (
                    <p className="text-[11px] text-rose-600 font-medium">{formErrors.advertiserName}</p>
                  )}
                </div>

                {/* Campaign Internal Name */}
                <div className="space-y-1">
                  <label className="text-xs font-bold text-stone-700">
                    Jina la Ndani la Kampeni <span className="text-rose-500">*</span>
                  </label>
                  <input
                    type="text"
                    value={campaignName}
                    onChange={(e) => setCampaignName(e.target.value)}
                    placeholder="k.m. Kampeni ya Chakula cha Vifaranga Q1"
                    className="w-full text-xs px-3 py-2 rounded-xl border border-stone-300 focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-600"
                  />
                  {formErrors.campaignName && (
                    <p className="text-[11px] text-rose-600 font-medium">{formErrors.campaignName}</p>
                  )}
                </div>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                {/* Advertiser Email (for Company Reporting Ownership) */}
                <div className="space-y-1">
                  <label className="text-xs font-bold text-stone-700">
                    Barua Pepe ya Kampuni (Kwa Ripoti ya Kampuni - Hiari)
                  </label>
                  <input
                    type="email"
                    value={advertiserEmail}
                    onChange={(e) => setAdvertiserEmail(e.target.value)}
                    placeholder="k.m. ads@kampuni.co.tz"
                    className="w-full text-xs px-3 py-2 rounded-xl border border-stone-300 focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-600"
                  />
                </div>

                {/* Advertiser Owner UID (for Company Reporting Ownership) */}
                <div className="space-y-1">
                  <label className="text-xs font-bold text-stone-700">
                    UID ya Akaunti ya Kampuni (Hiari)
                  </label>
                  <input
                    type="text"
                    value={advertiserOwnerUid}
                    onChange={(e) => setAdvertiserOwnerUid(e.target.value)}
                    placeholder="Firebase Auth UID ya mtangazaji"
                    className="w-full text-xs px-3 py-2 rounded-xl border border-stone-300 focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-600 font-mono"
                  />
                </div>
              </div>

              {/* Placement Selection */}
              <div className="space-y-1">
                <label className="text-xs font-bold text-stone-700">
                  Nafasi ya Tangazo (Placement) <span className="text-rose-500">*</span>
                </label>
                <select
                  value={placementId}
                  onChange={(e) => setPlacementId(e.target.value as PlacementId)}
                  className="w-full text-xs px-3 py-2 rounded-xl border border-stone-300 focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-600 bg-white"
                >
                  <option value="GULIO_TOP_BANNER">Gulio Top Banner (Soko Kuu la Mifugo - 320x50 / 728x90)</option>
                  <option value="MARKETPLACE_TOP_BANNER">Marketplace Top Banner (Soko la Kidijitali - 320x50 / 728x90)</option>
                </select>
                <p className="text-[11px] text-stone-500">
                  Nafasi hizi zinaendana na viwango vya Ad Placement Foundation V1.0.
                </p>
              </div>

              {/* Banner Image Upload & Direct URL */}
              <div className="space-y-2 p-3.5 rounded-xl bg-stone-50 border border-stone-200">
                <label className="text-xs font-bold text-stone-800 flex items-center justify-between">
                  <span>Picha ya Bango la Tangazo (Banner Creative) <span className="text-rose-500">*</span></span>
                  <span className="text-[11px] font-normal text-stone-500">JPG, PNG, WebP (Max 5MB)</span>
                </label>

                <div className="flex flex-col sm:flex-row items-center gap-3">
                  <label className="w-full sm:w-auto px-3 py-2 text-xs font-semibold text-stone-700 bg-white border border-stone-300 hover:bg-stone-100 rounded-xl transition-colors cursor-pointer flex items-center justify-center gap-1.5 shrink-0">
                    <Upload className="w-3.5 h-3.5 text-amber-700" />
                    <span>{isUploadingImage ? 'Inapakia...' : 'Chagua Faili la Picha'}</span>
                    <input
                      type="file"
                      accept="image/jpeg,image/png,image/webp"
                      onChange={handleImageFileChange}
                      disabled={isUploadingImage}
                      className="hidden"
                    />
                  </label>

                  <div className="w-full">
                    <input
                      type="text"
                      value={imageUrl}
                      onChange={(e) => setImageUrl(e.target.value)}
                      placeholder="Au weka URL rasmi ya picha (https://...)"
                      className="w-full text-xs px-3 py-2 rounded-xl border border-stone-300 focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-600 bg-white"
                    />
                  </div>
                </div>

                {formErrors.imageUrl && (
                  <p className="text-[11px] text-rose-600 font-medium">{formErrors.imageUrl}</p>
                )}

                {/* Creative Preview */}
                {imageUrl && (
                  <div className="mt-2 space-y-2">
                    <div className="flex items-center justify-between">
                      <span className="text-[10px] font-bold text-stone-500 uppercase tracking-wider flex items-center gap-1">
                        <Eye className="w-3 h-3 text-stone-400" />
                        Hakikisho la Picha (Creative Preview)
                      </span>
                      {storagePath && (
                        <button
                          type="button"
                          onClick={() => refreshPreviewTicket(storagePath)}
                          disabled={isRefreshingTicket}
                          className="text-[10px] font-bold text-amber-700 hover:text-amber-800 flex items-center gap-1 hover:underline cursor-pointer disabled:opacity-50"
                        >
                          <RefreshCw className={`w-2.5 h-2.5 ${isRefreshingTicket ? 'animate-spin' : ''}`} />
                          <span>{isRefreshingTicket ? 'Inahuisha...' : 'Fanya Upya Tiketi'}</span>
                        </button>
                      )}
                    </div>

                    <div className="border border-stone-300 rounded-xl p-2 bg-white flex flex-col items-center justify-center min-h-24 max-h-48 overflow-hidden relative">
                      {previewError ? (
                        <div className="p-3 text-center space-y-1.5 w-full">
                          <div className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full bg-rose-50 border border-rose-200 text-rose-700 text-[10px] font-bold">
                            <AlertCircle className="w-3 h-3 text-rose-600 shrink-0" />
                            <span>{previewError.code || 'HITILAFU_YA_HAKIKISHO'}</span>
                          </div>
                          <p className="text-[11px] text-stone-600 font-medium">
                            {previewError.message}
                          </p>
                          {storagePath && (
                            <button
                              type="button"
                              onClick={() => refreshPreviewTicket(storagePath)}
                              className="mt-1 px-2.5 py-1 text-[11px] font-bold text-amber-800 bg-amber-50 hover:bg-amber-100 border border-amber-200 rounded-lg cursor-pointer transition-colors"
                            >
                              Fanya Upya Tiketi ya Hakikisho
                            </button>
                          )}
                        </div>
                      ) : (
                        <img
                          src={authenticatedBlobUrl || imageUrl}
                          alt="Hakikisho la bango la kampeni"
                          className="max-h-36 object-contain rounded-md"
                          onError={async () => {
                            if (imageUrl.includes('/api/admin/corporate-campaigns/preview-image')) {
                              try {
                                const headers = await getAuthHeaders();
                                const testRes = await fetch(imageUrl, { headers });
                                if (!testRes.ok) {
                                  const errJson = await testRes.json().catch(() => ({}));
                                  const code = errJson.code || `HTTP_${testRes.status}`;
                                  let message = errJson.error || 'Hitilafu ya kupakia picha.';
                                  if (code === 'PREVIEW_TICKET_EXPIRED') {
                                    message = 'Tiketi ya hakikisho imekwisha muda wake (PREVIEW_TICKET_EXPIRED). Bofya "Fanya Upya Tiketi" hapo juu.';
                                  } else if (code === 'INVALID_PREVIEW_TICKET') {
                                    message = 'Tiketi ya hakikisho la picha si sahihi au haiendani (INVALID_PREVIEW_TICKET).';
                                  } else if (code === 'ADMIN_REQUIRED') {
                                    message = 'Mamlaka ya msimamizi inahitajika kuona picha (ADMIN_REQUIRED).';
                                  } else if (code === 'STORAGE_BUCKET_NOT_FOUND') {
                                    message = 'Bucket ya Firebase Storage haipatikani kwenye Google Cloud (STORAGE_BUCKET_NOT_FOUND).';
                                  } else if (code === 'STORAGE_OBJECT_NOT_FOUND') {
                                    message = 'Faili halikupatikana kwenye Firebase Storage (STORAGE_OBJECT_NOT_FOUND).';
                                  }
                                  setPreviewError({ code, message });
                                } else {
                                  const blob = await testRes.blob();
                                  setAuthenticatedBlobUrl(URL.createObjectURL(blob));
                                  setPreviewError(null);
                                }
                              } catch (e: any) {
                                setPreviewError({
                                  code: 'NETWORK_ERROR',
                                  message: e.message || 'Hitilafu ya mtandao wakati wa kupakia hakikisho.'
                                });
                              }
                            } else {
                              setPreviewError({
                                code: 'LOAD_ERROR',
                                message: 'Picha hii ya bango haikuweza kupakuliwa. Tafadhali hakikisha URL ni sahihi au pakia upya.'
                              });
                            }
                          }}
                        />
                      )}
                    </div>
                    {storagePath && (
                      <p className="text-[10px] text-stone-500 font-mono flex items-center gap-1 pt-1">
                        <span className="font-semibold text-stone-700">Njia ya Storage:</span>
                        <span className="truncate max-w-full text-amber-900 bg-amber-50 px-1.5 py-0.5 rounded border border-amber-200">{storagePath}</span>
                      </p>
                    )}
                  </div>
                )}
              </div>

              {/* Destination URL */}
              <div className="space-y-1">
                <label className="text-xs font-bold text-stone-700 flex items-center justify-between">
                  <span>URL ya Kuelekeza Mtumiaji (Destination URL) <span className="text-rose-500">*</span></span>
                  {destinationUrl && (
                    <span className={`text-[10px] font-semibold flex items-center gap-1 ${
                      destinationStatus.isValid ? 'text-emerald-700' : 'text-rose-600'
                    }`}>
                      {destinationStatus.isValid ? (
                        <>
                          <ShieldCheck className="w-3 h-3" />
                          <span>URL Salama</span>
                        </>
                      ) : (
                        <>
                          <AlertCircle className="w-3 h-3" />
                          <span>URL Isiyo Salama</span>
                        </>
                      )}
                    </span>
                  )}
                </label>
                <input
                  type="text"
                  value={destinationUrl}
                  onChange={(e) => setDestinationUrl(e.target.value)}
                  placeholder="https://example.com/promo au /gulio"
                  className="w-full text-xs px-3 py-2 rounded-xl border border-stone-300 focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-600 font-mono text-[11px]"
                />
                <p className="text-[11px] text-stone-500">
                  Inaruhusu viunganishi vya <strong>https://</strong> au njia za ndani ya app (k.m. <strong>/gulio</strong>, <strong>/marketplace</strong>). Itifaki hatarishi zimezuiwa.
                </p>
                {formErrors.destinationUrl && (
                  <p className="text-[11px] text-rose-600 font-medium">{formErrors.destinationUrl}</p>
                )}
              </div>

              {/* Campaign Schedule Dates (Required for submission) */}
              <div className="p-3 rounded-xl bg-stone-50 border border-stone-200 space-y-2">
                <div className="flex items-center justify-between">
                  <span className="text-xs font-bold text-stone-800">
                    Ratiba ya Kampeni (Schedule Dates)
                  </span>
                  <span className="text-[10px] text-amber-800 font-semibold bg-amber-100 px-2 py-0.5 rounded">
                    Inahitajika kabla ya kuwasilisha kwa idhini
                  </span>
                </div>

                <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                  <div className="space-y-1">
                    <label className="text-xs font-bold text-stone-700">
                      Tarehe ya Kuanza
                    </label>
                    <input
                      type="date"
                      value={startDate}
                      onChange={(e) => setStartDate(e.target.value)}
                      className="w-full text-xs px-3 py-2 rounded-xl border border-stone-300 focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-600 bg-white"
                    />
                  </div>

                  <div className="space-y-1">
                    <label className="text-xs font-bold text-stone-700">
                      Tarehe ya Mwisho
                    </label>
                    <input
                      type="date"
                      value={endDate}
                      onChange={(e) => setEndDate(e.target.value)}
                      className="w-full text-xs px-3 py-2 rounded-xl border border-stone-300 focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-600 bg-white"
                    />
                    {formErrors.endDate && (
                      <p className="text-[11px] text-rose-600 font-medium">{formErrors.endDate}</p>
                    )}
                  </div>
                </div>
              </div>

              {/* Internal Notes */}
              <div className="space-y-1">
                <label className="text-xs font-bold text-stone-700">
                  Maelezo ya Ndani ya Wasimamizi (Internal Notes)
                </label>
                <textarea
                  rows={2}
                  value={internalNotes}
                  onChange={(e) => setInternalNotes(e.target.value)}
                  placeholder="Maelezo ya kumbukumbu ya msimamizi..."
                  className="w-full text-xs px-3 py-2 rounded-xl border border-stone-300 focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-600"
                />
              </div>

              {/* Action Buttons */}
              <div className="flex items-center justify-end gap-3 pt-4 border-t border-stone-100">
                <button
                  type="button"
                  onClick={closeFormModal}
                  disabled={isSubmitting}
                  className="px-4 py-2 text-xs font-semibold text-stone-600 hover:text-stone-800 bg-stone-100 hover:bg-stone-200 rounded-xl transition-colors cursor-pointer"
                >
                  Ghairi / Rudi
                </button>
                <button
                  type="submit"
                  disabled={isSubmitting || isUploadingImage}
                  className="px-5 py-2 text-xs font-bold text-white bg-amber-700 hover:bg-amber-800 rounded-xl transition-colors cursor-pointer shadow-xs flex items-center gap-1.5 disabled:opacity-50"
                >
                  {isSubmitting && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
                  <span>{editingCampaign ? 'Hifadhi Mabadiliko ya Rasimu' : 'Hifadhi Rasimu'}</span>
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* ==================================================================== */}
      {/* 2. Rejection Modal (Reason strictly mandatory)                       */}
      {/* ==================================================================== */}
      {rejectingCampaign && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-stone-900/60 backdrop-blur-xs">
          <div className="bg-white border border-stone-200 rounded-2xl w-full max-w-lg shadow-2xl overflow-hidden">
            <div className="p-4 border-b border-stone-100 flex items-center justify-between bg-rose-50/50">
              <div className="flex items-center gap-2">
                <span className="p-1.5 rounded-lg bg-rose-100 text-rose-800">
                  <XCircle className="w-4 h-4" />
                </span>
                <h3 className="text-sm font-extrabold text-stone-900">
                  Kataa Kampeni ya Tangazo (Reject Campaign)
                </h3>
              </div>
              <button
                onClick={() => setRejectingCampaign(null)}
                className="text-stone-400 hover:text-stone-600 p-1 rounded-lg cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              <p className="text-xs text-stone-600 leading-relaxed">
                Unakaribia kukataa kampeni <strong>"{rejectingCampaign.campaignName}"</strong> ya kampuni ya{' '}
                <strong>{rejectingCampaign.advertiserName}</strong>. Tafadhali andika sababu ya kukataa (angalau herufi 5). Sababu hii itarekodiwa kwenye kumbukumbu ya ukaguzi ya kudumu.
              </p>

              {rejectError && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 font-medium flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
                  <span>{rejectError}</span>
                </div>
              )}

              <div className="space-y-1">
                <label className="text-xs font-bold text-stone-800">
                  Sababu ya Kukataa (Rejection Reason) <span className="text-rose-500">*</span>
                </label>
                <textarea
                  rows={3}
                  value={rejectionReason}
                  onChange={(e) => setRejectionReason(e.target.value)}
                  placeholder="Eleza kwanini kampeni hii imekataliwa (k.m. Picha ina maandishi yasiyofaa, URL haifanyi kazi, au bidhaa haijathibitishwa)..."
                  className="w-full text-xs p-3 rounded-xl border border-stone-300 focus:outline-none focus:ring-2 focus:ring-rose-500/20 focus:border-rose-600"
                />
                <div className="flex justify-between items-center text-[10px] text-stone-500 pt-0.5">
                  <span>Angalau herufi 5 zinahitajika.</span>
                  <span>{rejectionReason.trim().length} herufi</span>
                </div>
              </div>

              <div className="flex items-center justify-end gap-3 pt-3 border-t border-stone-100">
                <button
                  type="button"
                  onClick={() => setRejectingCampaign(null)}
                  disabled={isProcessingGovernance}
                  className="px-4 py-2 text-xs font-semibold text-stone-600 hover:text-stone-800 bg-stone-100 hover:bg-stone-200 rounded-xl transition-colors cursor-pointer"
                >
                  Ghairi
                </button>
                <button
                  type="button"
                  onClick={handleConfirmReject}
                  disabled={isProcessingGovernance || rejectionReason.trim().length < 5}
                  className="px-5 py-2 text-xs font-bold text-white bg-rose-700 hover:bg-rose-800 rounded-xl transition-colors cursor-pointer shadow-xs flex items-center gap-1.5 disabled:opacity-50"
                >
                  {isProcessingGovernance && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
                  <span>Thibitisha Kukataa</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ==================================================================== */}
      {/* 3. Action / Prompt Modal (Submit, Pause, Return to Draft)            */}
      {/* ==================================================================== */}
      {actionModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-stone-900/60 backdrop-blur-xs">
          <div className="bg-white border border-stone-200 rounded-2xl w-full max-w-lg shadow-2xl overflow-hidden">
            <div className="p-4 border-b border-stone-100 flex items-center justify-between bg-stone-50/50">
              <div className="flex items-center gap-2">
                <span className="p-1.5 rounded-lg bg-stone-100 text-stone-800">
                  <Megaphone className="w-4 h-4" />
                </span>
                <h3 className="text-sm font-extrabold text-stone-900">
                  {actionModal.title}
                </h3>
              </div>
              <button
                onClick={() => setActionModal(null)}
                className="text-stone-400 hover:text-stone-600 p-1 rounded-lg cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-5 space-y-4">
              <p className="text-xs text-stone-600 leading-relaxed">
                {actionModal.description}
              </p>

              {actionModalError && (
                <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 font-medium flex items-center gap-2">
                  <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
                  <span>{actionModalError}</span>
                </div>
              )}

              {actionModal.reasonLabel && (
                <div className="space-y-1">
                  <label className="text-xs font-bold text-stone-800">
                    {actionModal.reasonLabel}
                  </label>
                  <textarea
                    rows={2}
                    value={actionModalReason}
                    onChange={(e) => setActionModalReason(e.target.value)}
                    placeholder={actionModal.reasonPlaceholder || 'Weka maelezo hapa...'}
                    className="w-full text-xs p-3 rounded-xl border border-stone-300 focus:outline-none focus:ring-2 focus:ring-amber-500/20 focus:border-amber-600"
                  />
                </div>
              )}

              <div className="flex items-center justify-end gap-3 pt-3 border-t border-stone-100">
                <button
                  type="button"
                  onClick={() => setActionModal(null)}
                  disabled={isProcessingGovernance}
                  className="px-4 py-2 text-xs font-semibold text-stone-600 hover:text-stone-800 bg-stone-100 hover:bg-stone-200 rounded-xl transition-colors cursor-pointer"
                >
                  Ghairi
                </button>
                <button
                  type="button"
                  onClick={handleConfirmActionModal}
                  disabled={isProcessingGovernance}
                  className="px-5 py-2 text-xs font-bold text-white bg-amber-700 hover:bg-amber-800 rounded-xl transition-colors cursor-pointer shadow-xs flex items-center gap-1.5 disabled:opacity-50"
                >
                  {isProcessingGovernance && <RefreshCw className="w-3.5 h-3.5 animate-spin" />}
                  <span>{actionModal.confirmButtonText}</span>
                </button>
              </div>
            </div>
          </div>
        </div>
      )}

      {/* ==================================================================== */}
      {/* 4. Audit History Modal (Immutable append-only log)                   */}
      {/* ==================================================================== */}
      {auditCampaign && (
        <div className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-stone-900/60 backdrop-blur-xs">
          <div className="bg-white border border-stone-200 rounded-2xl w-full max-w-2xl shadow-2xl overflow-hidden my-8 max-h-[85vh] flex flex-col">
            <div className="p-4 border-b border-stone-100 flex items-center justify-between bg-stone-50/50 shrink-0">
              <div className="flex items-center gap-2">
                <span className="p-1.5 rounded-lg bg-stone-200 text-stone-800">
                  <History className="w-4 h-4" />
                </span>
                <div>
                  <h3 className="text-sm font-extrabold text-stone-900">
                    Historia ya Ukaguzi ya Kudumu (Audit Trail)
                  </h3>
                  <p className="text-[11px] text-stone-500">
                    {auditCampaign.campaignName} ({auditCampaign.advertiserName})
                  </p>
                </div>
              </div>
              <button
                onClick={() => setAuditCampaign(null)}
                className="text-stone-400 hover:text-stone-600 p-1 rounded-lg cursor-pointer"
              >
                <X className="w-5 h-5" />
              </button>
            </div>

            <div className="p-5 overflow-y-auto space-y-4 flex-1">
              <div className="p-3 rounded-xl bg-stone-50 border border-stone-200 text-xs text-stone-600 leading-relaxed flex items-start gap-2">
                <ShieldCheck className="w-4 h-4 text-stone-700 shrink-0 mt-0.5" />
                <div>
                  Kumbukumbu hizi zimehifadhiwa kwa mfumo thabiti wa <strong>Append-Only</strong> kwenye seva na Firestore.
                  Hakuna mteja au mtumiaji anayeweza kurekebisha au kufuta matukio haya ya kihistoria.
                </div>
              </div>

              {isLoadingAudits ? (
                <div className="p-8 text-center text-stone-500 space-y-2">
                  <RefreshCw className="w-6 h-6 animate-spin mx-auto text-amber-700" />
                  <p className="text-xs">Inapakia matukio ya ukaguzi...</p>
                </div>
              ) : auditList.length === 0 ? (
                <div className="p-8 text-center text-stone-500 text-xs">
                  Bado hakuna matukio ya utawala yaliyorekodiwa kwa kampeni hii.
                </div>
              ) : (
                <div className="space-y-3">
                  {auditList.map((log) => (
                    <div
                      key={log.auditId}
                      className="p-3.5 rounded-xl border border-stone-200 bg-white hover:bg-stone-50/70 transition-colors space-y-1.5"
                    >
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          {/* Action Badge */}
                          {log.action === 'SUBMIT_FOR_APPROVAL' && (
                            <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-blue-100 text-blue-800">
                              Imewasilishwa kwa Idhini
                            </span>
                          )}
                          {log.action === 'APPROVE' && (
                            <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-emerald-100 text-emerald-800">
                              Imeidhinishwa
                            </span>
                          )}
                          {log.action === 'REJECT' && (
                            <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-rose-100 text-rose-800">
                              Imekataliwa
                            </span>
                          )}
                          {log.action === 'RETURN_TO_DRAFT' && (
                            <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-amber-100 text-amber-800">
                              Imerudishwa Rasimu
                            </span>
                          )}
                          {log.action === 'PAUSE' && (
                            <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-orange-100 text-orange-800">
                              Imesitishwa
                            </span>
                          )}
                          {log.action === 'RESUME' && (
                            <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-emerald-100 text-emerald-800">
                              Imerejeshwa
                            </span>
                          )}
                          {log.action === 'ARCHIVE' && (
                            <span className="text-[10px] font-bold px-2 py-0.5 rounded-md bg-stone-200 text-stone-700">
                              Imehifadhiwa
                            </span>
                          )}

                          <span className="text-[11px] text-stone-500">
                            {log.previousStatus} &rarr; <strong>{log.newStatus}</strong>
                          </span>
                        </div>

                        <span className="text-[10px] text-stone-400 font-mono">
                          {new Date(log.timestamp).toLocaleString('sw-TZ')}
                        </span>
                      </div>

                      <div className="text-xs text-stone-600 flex items-center gap-1.5 pt-0.5">
                        <UserCheck className="w-3.5 h-3.5 text-stone-400" />
                        <span>Mhusika: <strong className="text-stone-800">{log.actorEmail || log.actorUid}</strong></span>
                      </div>

                      {log.reason && (
                        <div className="text-xs bg-stone-50 p-2 rounded-lg text-stone-700 border border-stone-100 mt-1">
                          <span className="font-semibold text-stone-800">Sababu / Maelezo: </span>
                          <span>{log.reason}</span>
                        </div>
                      )}
                    </div>
                  ))}
                </div>
              )}
            </div>

            <div className="p-3 border-t border-stone-100 flex justify-end bg-stone-50/50 shrink-0">
              <button
                onClick={() => setAuditCampaign(null)}
                className="px-4 py-2 text-xs font-semibold text-stone-700 bg-white border border-stone-200 hover:bg-stone-100 rounded-xl cursor-pointer"
              >
                Funga
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
