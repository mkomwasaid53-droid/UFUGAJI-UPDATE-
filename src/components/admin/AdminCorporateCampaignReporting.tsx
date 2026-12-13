import React, { useState, useEffect, useCallback } from 'react';
import {
  BarChart3,
  RefreshCw,
  AlertCircle,
  Layers,
  MousePointerClick,
  Eye,
  TrendingUp,
  ShieldAlert,
  ChevronLeft,
  ChevronRight,
  Building2,
  CheckCircle2,
  Clock,
  Pause,
  XCircle,
  Archive,
  History,
  ChevronDown,
  ChevronUp,
  Search
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { getSafeIdToken, createAdminMockJwt } from '../../utils/authUtils';
import { parseApiResponse } from '../../utils/apiClient';
import {
  AdminCampaignReportResponse,
  AdminCampaignReportItem,
  CorporateCampaignStatus,
  ReportingEnvironmentMode
} from '../../types/corporateCampaign';

interface AdminCorporateCampaignReportingProps {
  onOpenGovernanceAudit?: (campaignId: string, campaignName: string, advertiserName: string) => void;
}

export const AdminCorporateCampaignReporting: React.FC<AdminCorporateCampaignReportingProps> = ({
  onOpenGovernanceAudit
}) => {
  const { user, loading: authLoading, isAdmin } = useAuth();

  const [report, setReport] = useState<AdminCampaignReportResponse | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Admin Filters
  const [campaignIdFilter, setCampaignIdFilter] = useState<string>('');
  const [advertiserFilter, setAdvertiserFilter] = useState<string>('');
  const [placementFilter, setPlacementFilter] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [environmentMode, setEnvironmentMode] = useState<ReportingEnvironmentMode>('TEST_SANDBOX');
  const [startDate, setStartDate] = useState<string>('');
  const [endDate, setEndDate] = useState<string>('');
  const [page, setPage] = useState<number>(1);
  const [pageSize] = useState<number>(15);
  const [expandedCampaignId, setExpandedCampaignId] = useState<string | null>(null);

  const getAuthHeaders = useCallback(async (): Promise<Record<string, string>> => {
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
  }, [user, isAdmin]);

  const loadAdminReport = useCallback(async () => {
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const headers = await getAuthHeaders();
      const params = new URLSearchParams();
      params.set('page', String(page));
      params.set('pageSize', String(pageSize));
      params.set('environmentMode', environmentMode);
      if (campaignIdFilter.trim()) params.set('campaignId', campaignIdFilter.trim());
      if (advertiserFilter.trim()) params.set('advertiser', advertiserFilter.trim());
      if (placementFilter !== 'ALL') params.set('placementId', placementFilter);
      if (statusFilter !== 'ALL') params.set('status', statusFilter);
      if (startDate.trim()) params.set('startDate', startDate.trim());
      if (endDate.trim()) params.set('endDate', endDate.trim());

      const res = await fetch(`/api/admin/corporate-campaigns-reporting?${params.toString()}`, {
        headers
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.ok) {
        throw new Error(parsed.error || `Seva imeshindwa kupakia ripoti ya utawala (HTTP ${res.status}).`);
      }
      setReport(parsed.data as AdminCampaignReportResponse);
    } catch (err: any) {
      setErrorMsg(err.message || 'Hitilafu ya kupakia ripoti kuu ya kampeni.');
    } finally {
      setIsLoading(false);
    }
  }, [
    page,
    pageSize,
    environmentMode,
    campaignIdFilter,
    advertiserFilter,
    placementFilter,
    statusFilter,
    startDate,
    endDate,
    getAuthHeaders
  ]);

  useEffect(() => {
    if (!authLoading) {
      loadAdminReport();
    }
  }, [authLoading, loadAdminReport]);

  const handleApplyFilters = (e: React.FormEvent) => {
    e.preventDefault();
    setPage(1);
    loadAdminReport();
  };

  const handleResetFilters = () => {
    setCampaignIdFilter('');
    setAdvertiserFilter('');
    setPlacementFilter('ALL');
    setStatusFilter('ALL');
    setEnvironmentMode('TEST_SANDBOX');
    setStartDate('');
    setEndDate('');
    setPage(1);
  };

  const renderStatusBadge = (status: CorporateCampaignStatus) => {
    switch (status) {
      case 'APPROVED':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-100 text-emerald-800 border border-emerald-300">
            <CheckCircle2 className="w-2.5 h-2.5" />
            <span>APPROVED</span>
          </span>
        );
      case 'PENDING_APPROVAL':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-blue-100 text-blue-800 border border-blue-300">
            <Clock className="w-2.5 h-2.5" />
            <span>PENDING_APPROVAL</span>
          </span>
        );
      case 'PAUSED':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-orange-100 text-orange-800 border border-orange-300">
            <Pause className="w-2.5 h-2.5" />
            <span>PAUSED</span>
          </span>
        );
      case 'REJECTED':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-100 text-rose-800 border border-rose-300">
            <XCircle className="w-2.5 h-2.5" />
            <span>REJECTED</span>
          </span>
        );
      case 'ARCHIVED':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-stone-200 text-stone-700 border border-stone-300">
            <Archive className="w-2.5 h-2.5" />
            <span>ARCHIVED</span>
          </span>
        );
      default:
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 rounded-full text-[10px] font-bold bg-amber-100 text-amber-800 border border-amber-300">
            <Clock className="w-2.5 h-2.5" />
            <span>{status}</span>
          </span>
        );
    }
  };

  return (
    <div className="space-y-5" data-testid="admin-campaign-reporting-view">
      {/* Header & Mandatory Test/Sandbox Notice */}
      <div className="bg-white border border-stone-200/80 rounded-2xl p-5 shadow-xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="p-2 rounded-xl bg-stone-900 text-amber-400">
              <BarChart3 className="w-5 h-5" />
            </span>
            <div>
              <h3 className="text-sm font-extrabold text-stone-900">
                Ripoti Kuu ya Utendaji wa Kampeni za Mashirika (Admin Global Reporting — Awamu ya 4)
              </h3>
              <p className="text-xs text-stone-500">
                Uchambuzi wa kampeni zote, ulinganisho wa placements, na mwenendo wa kila siku (UTC).
              </p>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <span className="px-2.5 py-1 rounded-full text-[11px] font-extrabold bg-amber-100 text-amber-900 border border-amber-300">
              {report?.deliveryMetadata?.dataClassificationLabel === 'PUBLIC_PRODUCTION_DATA'
                ? 'PUBLIC PRODUCTION DATA'
                : 'TEST / SANDBOX DATA ONLY'}
            </span>
            <button
              type="button"
              onClick={loadAdminReport}
              disabled={isLoading}
              className="px-3 py-1.5 text-xs font-semibold text-stone-700 bg-stone-100 hover:bg-stone-200 rounded-xl transition-colors cursor-pointer flex items-center gap-1.5"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
              <span>Pakia Upya</span>
            </button>
          </div>
        </div>

        {/* Public Delivery Disabled / Sandbox Banner */}
        <div
          className="p-3.5 rounded-xl bg-amber-50 border border-amber-300/80 flex items-start gap-2.5 text-xs text-amber-950 leading-relaxed"
          role="status"
          aria-live="polite"
        >
          <ShieldAlert className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
          <div className="space-y-0.5">
            <div className="font-extrabold">
              Public Delivery Disabled — Takwimu za Majaribio Pekee (Test/Sandbox Data Only)
            </div>
            <div>
              {report?.deliveryMetadata?.bannerNoticeSwahili ||
                'Usambazaji wa matangazo hadharani umezimwa (Public delivery is globally disabled). Takwimu za TEST_SANDBOX na PRODUCTION_PUBLIC hazichanganywi kamwe.'}
            </div>
            <div className="text-[11px] text-amber-800 font-mono pt-0.5">
              Mazingira: {environmentMode} • Saa: {report?.deliveryMetadata?.timezoneConvention || 'UTC'} • Dirisha:{' '}
              {report?.deliveryMetadata?.dateWindow?.startDateKey || '—'} &rarr;{' '}
              {report?.deliveryMetadata?.dateWindow?.endDateKey || '—'} (Max Siku{' '}
              {report?.deliveryMetadata?.dateWindow?.maxAllowedWindowDays || 90})
            </div>
          </div>
        </div>

        {/* Multi-Dimensional Filter Form */}
        <form
          onSubmit={handleApplyFilters}
          className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3 pt-2 border-t border-stone-100"
        >
          <div className="space-y-1">
            <label className="text-[11px] font-bold text-stone-600 block">
              Tafuta Kampuni / Mtangazaji
            </label>
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-stone-400 absolute left-2.5 top-2" />
              <input
                type="text"
                value={advertiserFilter}
                onChange={(e) => setAdvertiserFilter(e.target.value)}
                placeholder="k.m. Silverlands, Tanfeeds..."
                className="w-full text-xs pl-8 pr-3 py-1.5 rounded-xl border border-stone-300 bg-white"
              />
            </div>
          </div>

          <div className="space-y-1">
            <label className="text-[11px] font-bold text-stone-600 block">
              Kitambulisho cha Kampeni (Campaign ID)
            </label>
            <input
              type="text"
              value={campaignIdFilter}
              onChange={(e) => setCampaignIdFilter(e.target.value)}
              placeholder="k.m. cmp_..."
              className="w-full text-xs px-3 py-1.5 rounded-xl border border-stone-300 bg-white font-mono"
            />
          </div>

          <div className="space-y-1">
            <label className="text-[11px] font-bold text-stone-600 block">
              Nafasi ya Tangazo (Placement)
            </label>
            <select
              value={placementFilter}
              onChange={(e) => {
                setPlacementFilter(e.target.value);
                setPage(1);
              }}
              className="w-full text-xs px-3 py-1.5 rounded-xl border border-stone-300 bg-white"
            >
              <option value="ALL">Nafasi Zote</option>
              <option value="GULIO_TOP_BANNER">GULIO_TOP_BANNER</option>
              <option value="MARKETPLACE_TOP_BANNER">MARKETPLACE_TOP_BANNER</option>
            </select>
          </div>

          <div className="space-y-1">
            <label className="text-[11px] font-bold text-stone-600 block">
              Hadhi ya Kampeni (Status)
            </label>
            <select
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value);
                setPage(1);
              }}
              className="w-full text-xs px-3 py-1.5 rounded-xl border border-stone-300 bg-white"
            >
              <option value="ALL">Hadhi Zote</option>
              <option value="APPROVED">APPROVED</option>
              <option value="PENDING_APPROVAL">PENDING_APPROVAL</option>
              <option value="DRAFT">DRAFT</option>
              <option value="PAUSED">PAUSED</option>
              <option value="REJECTED">REJECTED</option>
              <option value="ARCHIVED">ARCHIVED</option>
            </select>
          </div>

          <div className="space-y-1">
            <label className="text-[11px] font-bold text-stone-600 block">
              Tarehe ya Kuanza (UTC)
            </label>
            <input
              type="date"
              value={startDate}
              onChange={(e) => setStartDate(e.target.value)}
              className="w-full text-xs px-3 py-1.5 rounded-xl border border-stone-300 bg-white"
            />
          </div>

          <div className="space-y-1">
            <label className="text-[11px] font-bold text-stone-600 block">
              Tarehe ya Mwisho (UTC)
            </label>
            <input
              type="date"
              value={endDate}
              onChange={(e) => setEndDate(e.target.value)}
              className="w-full text-xs px-3 py-1.5 rounded-xl border border-stone-300 bg-white"
            />
          </div>

          <div className="space-y-1">
            <label className="text-[11px] font-bold text-stone-600 block">
              Chanzo cha Matukio (Environment Mode)
            </label>
            <select
              value={environmentMode}
              onChange={(e) => {
                setEnvironmentMode(e.target.value as ReportingEnvironmentMode);
                setPage(1);
              }}
              className="w-full text-xs px-3 py-1.5 rounded-xl border border-stone-300 bg-white"
            >
              <option value="TEST_SANDBOX">TEST_SANDBOX (Data za Majaribio Pekee)</option>
              <option value="PRODUCTION_PUBLIC">PRODUCTION_PUBLIC (Umma Pekee)</option>
            </select>
          </div>

          <div className="flex items-end gap-2">
            <button
              type="submit"
              className="px-4 py-1.5 text-xs font-bold text-white bg-stone-900 hover:bg-stone-800 rounded-xl transition-colors cursor-pointer"
            >
              Chuja Ripoti
            </button>
            <button
              type="button"
              onClick={handleResetFilters}
              className="px-3 py-1.5 text-xs font-semibold text-stone-600 bg-stone-100 hover:bg-stone-200 rounded-xl transition-colors cursor-pointer"
            >
              Weka Upya
            </button>
          </div>
        </form>

        {errorMsg && (
          <div className="p-3 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 font-medium flex items-center gap-2">
            <AlertCircle className="w-4 h-4 text-rose-600 shrink-0" />
            <span>{errorMsg}</span>
          </div>
        )}
      </div>

      {/* Aggregate Summary Cards */}
      {report && (
        <>
          <div className="grid grid-cols-2 sm:grid-cols-3 lg:grid-cols-5 gap-3">
            <div className="bg-white border border-stone-200/80 rounded-2xl p-4 shadow-xs">
              <div className="text-[11px] font-bold text-stone-500">Kampeni Zinazolingana</div>
              <div className="text-xl font-extrabold text-stone-900 mt-1">
                {report.summary.totalCampaignsMatching}
              </div>
              <div className="text-[10px] text-emerald-700 font-semibold mt-0.5">
                {report.summary.activeApprovedCampaigns} APPROVED
              </div>
            </div>

            <div className="bg-white border border-stone-200/80 rounded-2xl p-4 shadow-xs">
              <div className="text-[11px] font-bold text-stone-500">Idadi ya Makampuni</div>
              <div className="text-xl font-extrabold text-stone-900 mt-1">
                {report.summary.distinctAdvertisersCount}
              </div>
              <div className="text-[10px] text-stone-500 mt-0.5">Distinct Advertisers</div>
            </div>

            <div className="bg-white border border-stone-200/80 rounded-2xl p-4 shadow-xs">
              <div className="text-[11px] font-bold text-stone-500">Jumla ya Impressions</div>
              <div className="text-xl font-extrabold text-stone-900 mt-1">
                {report.summary.totalImpressions.toLocaleString()}
              </div>
              <div className="text-[10px] text-stone-500 mt-0.5">{environmentMode}</div>
            </div>

            <div className="bg-white border border-stone-200/80 rounded-2xl p-4 shadow-xs">
              <div className="text-[11px] font-bold text-stone-500">Jumla ya Clicks</div>
              <div className="text-xl font-extrabold text-stone-900 mt-1">
                {report.summary.totalClicks.toLocaleString()}
              </div>
              <div className="text-[10px] text-stone-500 mt-0.5">{environmentMode}</div>
            </div>

            <div className="bg-white border border-stone-200/80 rounded-2xl p-4 shadow-xs">
              <div className="text-[11px] font-bold text-stone-500">Wastani wa CTR (%)</div>
              <div className="text-xl font-extrabold text-emerald-700 mt-1">
                {report.summary.overallCtr.toFixed(2)}%
              </div>
              <div className="text-[10px] text-stone-500 mt-0.5">(Clicks ÷ Impressions) × 100</div>
            </div>
          </div>

          {/* Placement Comparisons */}
          <div className="bg-white border border-stone-200/80 rounded-2xl p-5 shadow-xs space-y-3">
            <h4 className="text-xs font-extrabold text-stone-800 uppercase tracking-wider flex items-center gap-2">
              <Layers className="w-4 h-4 text-amber-700" />
              <span>Ulinganisho wa Nafasi za Matangazo (Placement Comparisons)</span>
            </h4>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {report.placementComparisons.map((pl) => (
                <div
                  key={pl.placementId}
                  className="p-3.5 rounded-xl bg-stone-50 border border-stone-200 flex items-center justify-between"
                >
                  <div>
                    <div className="text-xs font-extrabold text-stone-900">{pl.displayName}</div>
                    <div className="text-[11px] text-stone-500 font-mono">{pl.placementId}</div>
                    <div className="text-[11px] text-stone-600 mt-1">
                      Kampeni: <strong>{pl.campaignCount}</strong> ({pl.activeApprovedCampaignCount} Approved)
                    </div>
                  </div>
                  <div className="text-right space-y-0.5">
                    <div className="text-xs font-bold text-stone-900">
                      {pl.impressions.toLocaleString()} Impr • {pl.clicks.toLocaleString()} Clicks
                    </div>
                    <div className="text-xs font-extrabold text-emerald-700">
                      CTR: {pl.ctr.toFixed(2)}%
                    </div>
                  </div>
                </div>
              ))}
            </div>
          </div>

          {/* Per-Campaign Admin Reporting Table */}
          <div className="bg-white border border-stone-200/80 rounded-2xl shadow-xs overflow-hidden">
            <div className="p-4 border-b border-stone-100 flex items-center justify-between">
              <h4 className="text-sm font-extrabold text-stone-900 flex items-center gap-2">
                <Building2 className="w-4 h-4 text-amber-700" />
                <span>Ripoti ya Kila Kampeni ({report.pagination.totalItems})</span>
              </h4>
              <span className="text-[11px] text-stone-500 font-semibold">
                Ukurasa {report.pagination.page} / {report.pagination.totalPages}
              </span>
            </div>

            {report.campaigns.length === 0 ? (
              <div className="p-10 text-center space-y-2">
                <BarChart3 className="w-7 h-7 text-stone-400 mx-auto" />
                <div className="text-sm font-bold text-stone-900">
                  Hakuna Kampeni Zinazolingana na Vichujio
                </div>
                <p className="text-xs text-stone-500 max-w-md mx-auto">
                  Badilisha vichujio vya kampuni, nafasi, hadhi, au dirisha la tarehe ili kuona takwimu za majaribio.
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-stone-50 border-b border-stone-200 text-[11px] font-bold text-stone-600">
                      <th className="py-2.5 px-4">Kampeni & Mtangazaji (Admin Details)</th>
                      <th className="py-2.5 px-3">Nafasi</th>
                      <th className="py-2.5 px-3">Hadhi</th>
                      <th className="py-2.5 px-3">Ratiba (UTC)</th>
                      <th className="py-2.5 px-3 text-right">Impressions / Cap</th>
                      <th className="py-2.5 px-3 text-right">Clicks / Cap</th>
                      <th className="py-2.5 px-3 text-right">CTR (%)</th>
                      <th className="py-2.5 px-3 text-right">Vitendo</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100">
                    {report.campaigns.map((item: AdminCampaignReportItem) => {
                      const isExpanded = expandedCampaignId === item.campaignId;
                      const activeDays = item.dailyTrend.filter(
                        (d) => d.impressions > 0 || d.clicks > 0
                      );
                      return (
                        <React.Fragment key={item.campaignId}>
                          <tr className="hover:bg-stone-50/70">
                            <td className="py-3 px-4">
                              <div className="font-bold text-stone-900">{item.campaignName}</div>
                              <div className="text-[11px] text-stone-600 font-medium">
                                {item.advertiserName}{' '}
                                <span className="font-mono text-[10px] text-stone-400">
                                  ({item.campaignId})
                                </span>
                              </div>
                              {(item.advertiserEmail || item.advertiserOwnerUid) && (
                                <div className="text-[10px] text-amber-800 font-mono mt-0.5">
                                  Owner: {item.advertiserEmail || item.advertiserOwnerUid}
                                </div>
                              )}
                            </td>
                            <td className="py-3 px-3 font-mono text-[11px] text-stone-700">
                              {item.placementId}
                            </td>
                            <td className="py-3 px-3">{renderStatusBadge(item.status)}</td>
                            <td className="py-3 px-3 text-[11px] text-stone-600">
                              {item.startDate ? item.startDate.slice(0, 10) : '—'} &rarr;{' '}
                              {item.endDate ? item.endDate.slice(0, 10) : '—'}
                            </td>
                            <td className="py-3 px-3 text-right font-mono font-bold text-stone-900">
                              {item.impressions.toLocaleString()} /{' '}
                              {item.impressionCap.toLocaleString()}
                            </td>
                            <td className="py-3 px-3 text-right font-mono font-bold text-stone-900">
                              {item.clicks.toLocaleString()} / {item.clickCap.toLocaleString()}
                            </td>
                            <td className="py-3 px-3 text-right font-mono font-extrabold text-emerald-700">
                              {item.ctr.toFixed(2)}%
                            </td>
                            <td className="py-3 px-3 text-right">
                              <div className="inline-flex items-center gap-1.5">
                                <button
                                  type="button"
                                  onClick={() =>
                                    setExpandedCampaignId(isExpanded ? null : item.campaignId)
                                  }
                                  className="px-2 py-1 rounded-lg bg-stone-100 hover:bg-stone-200 text-stone-700 font-semibold text-[11px] inline-flex items-center gap-1 cursor-pointer"
                                >
                                  <span>Mwenendo ({activeDays.length})</span>
                                  {isExpanded ? (
                                    <ChevronUp className="w-3 h-3" />
                                  ) : (
                                    <ChevronDown className="w-3 h-3" />
                                  )}
                                </button>
                                {onOpenGovernanceAudit && (
                                  <button
                                    type="button"
                                    onClick={() =>
                                      onOpenGovernanceAudit(
                                        item.campaignId,
                                        item.campaignName,
                                        item.advertiserName
                                      )
                                    }
                                    className="px-2 py-1 rounded-lg bg-stone-100 hover:bg-stone-200 text-stone-600 hover:text-stone-900 font-semibold text-[11px] inline-flex items-center gap-1 cursor-pointer"
                                    title="Fungua Historia ya Ukaguzi (Read-Only Governance Audit)"
                                  >
                                    <History className="w-3 h-3" />
                                    <span>Ukaguzi</span>
                                  </button>
                                )}
                              </div>
                            </td>
                          </tr>
                          {isExpanded && (
                            <tr className="bg-stone-50/70">
                              <td colSpan={8} className="p-4 space-y-2">
                                <div className="flex flex-wrap items-center justify-between gap-2 text-[11px] text-stone-600">
                                  <div>
                                    <strong>Mwenendo wa Kila Siku (UTC):</strong> {item.campaignName}
                                  </div>
                                  <div>
                                    Imeundwa na: <strong>{item.createdBy}</strong> • Iliidhinishwa na:{' '}
                                    <strong>{item.reviewedBy || '—'}</strong>
                                  </div>
                                </div>
                                {item.internalNotes && (
                                  <div className="text-[11px] bg-white p-2 rounded-lg border border-stone-200 text-stone-700">
                                    <strong>Maelezo ya Ndani (Admin Only):</strong> {item.internalNotes}
                                  </div>
                                )}
                                {activeDays.length === 0 ? (
                                  <div className="text-xs text-stone-500 italic">
                                    Hakuna matukio ya mionekano au mibofyo katika dirisha hili la tarehe.
                                  </div>
                                ) : (
                                  <div className="grid grid-cols-2 sm:grid-cols-4 md:grid-cols-6 gap-2">
                                    {activeDays.map((pt) => (
                                      <div
                                        key={pt.dateKey}
                                        className="p-2 rounded-lg bg-white border border-stone-200 text-[11px]"
                                      >
                                        <div className="font-mono font-bold text-stone-800">
                                          {pt.dateKey}
                                        </div>
                                        <div className="text-stone-600">
                                          Impr: <strong>{pt.impressions}</strong> • Clicks:{' '}
                                          <strong>{pt.clicks}</strong>
                                        </div>
                                        <div className="text-emerald-700 font-bold">
                                          CTR: {pt.ctr.toFixed(2)}%
                                        </div>
                                      </div>
                                    ))}
                                  </div>
                                )}
                              </td>
                            </tr>
                          )}
                        </React.Fragment>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            )}

            {/* Pagination */}
            {report.pagination.totalPages > 1 && (
              <div className="p-3 border-t border-stone-100 flex items-center justify-between text-xs">
                <button
                  type="button"
                  disabled={!report.pagination.hasPreviousPage}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="px-3 py-1.5 rounded-lg border border-stone-200 bg-white hover:bg-stone-50 disabled:opacity-40 cursor-pointer flex items-center gap-1"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                  <span>Ukurasa uliopita</span>
                </button>
                <span className="text-stone-600 font-medium">
                  Ukurasa {report.pagination.page} / {report.pagination.totalPages}
                </span>
                <button
                  type="button"
                  disabled={!report.pagination.hasNextPage}
                  onClick={() => setPage((p) => p + 1)}
                  className="px-3 py-1.5 rounded-lg border border-stone-200 bg-white hover:bg-stone-50 disabled:opacity-40 cursor-pointer flex items-center gap-1"
                >
                  <span>Ukurasa unaofuata</span>
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            )}
          </div>
        </>
      )}
    </div>
  );
};
