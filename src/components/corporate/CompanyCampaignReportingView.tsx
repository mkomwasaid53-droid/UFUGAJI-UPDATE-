import React, { useState, useEffect, useCallback } from 'react';
import {
  BarChart3,
  RefreshCw,
  AlertCircle,
  Calendar,
  Layers,
  MousePointerClick,
  Eye,
  TrendingUp,
  ShieldAlert,
  ChevronLeft,
  ChevronRight,
  Building2,
  ExternalLink,
  CheckCircle2,
  Clock,
  Pause,
  XCircle,
  Archive,
  ChevronDown,
  ChevronUp
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { getSafeIdToken, createAdminMockJwt } from '../../utils/authUtils';
import { parseApiResponse } from '../../utils/apiClient';
import {
  CompanyCampaignReportResponse,
  CompanyCampaignReportItem,
  CorporateCampaignStatus
} from '../../types/corporateCampaign';
import { PlacementId } from '../../types/adPlacementTypes';

export const CompanyCampaignReportingView: React.FC = () => {
  const { user, loading: authLoading, isAdmin } = useAuth();

  const [report, setReport] = useState<CompanyCampaignReportResponse | null>(null);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Filters & Pagination
  const [startDate, setStartDate] = useState<string>('');
  const [endDate, setEndDate] = useState<string>('');
  const [placementFilter, setPlacementFilter] = useState<string>('ALL');
  const [statusFilter, setStatusFilter] = useState<string>('ALL');
  const [page, setPage] = useState<number>(1);
  const [pageSize] = useState<number>(10);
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

  const loadCompanyReport = useCallback(async () => {
    if (!user && !isAdmin) {
      setIsLoading(false);
      return;
    }
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const headers = await getAuthHeaders();
      const params = new URLSearchParams();
      params.set('page', String(page));
      params.set('pageSize', String(pageSize));
      if (startDate.trim()) params.set('startDate', startDate.trim());
      if (endDate.trim()) params.set('endDate', endDate.trim());
      if (placementFilter !== 'ALL') params.set('placementId', placementFilter);
      if (statusFilter !== 'ALL') params.set('status', statusFilter);

      const res = await fetch(`/api/corporate-campaigns/reporting/company?${params.toString()}`, {
        headers
      });
      const parsed = await parseApiResponse(res);
      if (!parsed.ok) {
        throw new Error(parsed.error || `Imeshindwa kupakia ripoti ya kampuni (HTTP ${res.status}).`);
      }
      setReport(parsed.data as CompanyCampaignReportResponse);
    } catch (err: any) {
      setErrorMsg(err.message || 'Hitilafu ya kupakia ripoti ya matangazo ya kampuni.');
    } finally {
      setIsLoading(false);
    }
  }, [user, isAdmin, page, pageSize, startDate, endDate, placementFilter, statusFilter, getAuthHeaders]);

  useEffect(() => {
    if (!authLoading) {
      loadCompanyReport();
    }
  }, [authLoading, loadCompanyReport]);

  const handleApplyDateFilter = (e: React.FormEvent) => {
    e.preventDefault();
    setPage(1);
    loadCompanyReport();
  };

  const handleResetFilters = () => {
    setStartDate('');
    setEndDate('');
    setPlacementFilter('ALL');
    setStatusFilter('ALL');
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

  if (!authLoading && !user && !isAdmin) {
    return (
      <div className="bg-white border border-stone-200 rounded-2xl p-8 text-center space-y-3">
        <AlertCircle className="w-8 h-8 text-amber-600 mx-auto" />
        <h3 className="text-sm font-bold text-stone-900">Ingia Kwenye Akaunti ya Kampuni</h3>
        <p className="text-xs text-stone-500 max-w-md mx-auto">
          Tafadhali ingia kwenye mfumo ili kuona ripoti za kampeni zinazomilikiwa na kampuni yako.
        </p>
      </div>
    );
  }

  return (
    <div className="space-y-5" data-testid="company-campaign-reporting-view">
      {/* Header & Mandatory Test/Sandbox Notice */}
      <div className="bg-white border border-stone-200/80 rounded-2xl p-5 shadow-xs space-y-4">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <span className="p-2 rounded-xl bg-amber-50 text-amber-800 border border-amber-200">
              <Building2 className="w-5 h-5" />
            </span>
            <div>
              <h2 className="text-base font-extrabold text-stone-900">
                Ripoti ya Kampeni za Kampuni Yangu (Advertiser Performance Report)
              </h2>
              <p className="text-xs text-stone-500">
                Ufuatiliaji wa mionekano (Impressions), mibofyo (Clicks), na CTR kwa kampeni za kampuni yako pekee.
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
              onClick={loadCompanyReport}
              disabled={isLoading}
              className="px-3 py-1.5 text-xs font-semibold text-stone-700 bg-stone-100 hover:bg-stone-200 rounded-xl transition-colors cursor-pointer flex items-center gap-1.5"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
              <span>Sasisha</span>
            </button>
          </div>
        </div>

        {/* Prominent Public Delivery Disabled / Sandbox Banner */}
        <div
          className="p-3.5 rounded-xl bg-amber-50 border border-amber-300/80 flex items-start gap-2.5 text-xs text-amber-950 leading-relaxed"
          role="status"
          aria-live="polite"
        >
          <ShieldAlert className="w-4 h-4 text-amber-700 shrink-0 mt-0.5" />
          <div className="space-y-0.5">
            <div className="font-extrabold">
              Hali ya Usambazaji: Public Delivery Disabled — Data za Majaribio (Test/Sandbox Data Only)
            </div>
            <div>
              {report?.deliveryMetadata?.bannerNoticeSwahili ||
                'Usambazaji wa matangazo hadharani umezimwa (Public delivery is globally disabled). Takwimu hizi ni za majaribio pekee na hazionyeshi utendaji halisi wa matangazo kwa umma.'}
            </div>
            <div className="text-[11px] text-amber-800 font-mono pt-0.5">
              Saa za Seva: {report?.deliveryMetadata?.timezoneConvention || 'UTC'} • Dirisha:{' '}
              {report?.deliveryMetadata?.dateWindow?.startDateKey || '—'} hadi{' '}
              {report?.deliveryMetadata?.dateWindow?.endDateKey || '—'} (Ukomo: Siku{' '}
              {report?.deliveryMetadata?.dateWindow?.maxAllowedWindowDays || 90})
            </div>
          </div>
        </div>

        {/* Filter Bar */}
        <form
          onSubmit={handleApplyDateFilter}
          className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-5 gap-3 pt-2 border-t border-stone-100"
        >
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
              <option value="GULIO_TOP_BANNER">Gulio Top Banner</option>
              <option value="MARKETPLACE_TOP_BANNER">Marketplace Top Banner</option>
            </select>
          </div>
          <div className="space-y-1">
            <label className="text-[11px] font-bold text-stone-600 block">
              Hadhi ya Kampeni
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
          <div className="flex items-end gap-2">
            <button
              type="submit"
              className="px-3.5 py-1.5 text-xs font-bold text-white bg-stone-900 hover:bg-stone-800 rounded-xl transition-colors cursor-pointer"
            >
              Chuja
            </button>
            <button
              type="button"
              onClick={handleResetFilters}
              className="px-3 py-1.5 text-xs font-semibold text-stone-600 bg-stone-100 hover:bg-stone-200 rounded-xl transition-colors cursor-pointer"
            >
              Futa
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

      {/* Summary Metrics Cards */}
      {report && (
        <>
          <div className="grid grid-cols-2 lg:grid-cols-4 gap-3">
            <div className="bg-white border border-stone-200/80 rounded-2xl p-4 shadow-xs">
              <div className="flex items-center justify-between text-xs text-stone-500 font-bold">
                <span>Kampeni za Kampuni</span>
                <Layers className="w-4 h-4 text-stone-400" />
              </div>
              <div className="text-xl font-extrabold text-stone-900 mt-1">
                {report.summary.totalCampaigns}
              </div>
              <div className="text-[11px] text-emerald-700 font-semibold mt-0.5">
                {report.summary.activeApprovedCampaigns} zimeidhinishwa (APPROVED)
              </div>
            </div>

            <div className="bg-white border border-stone-200/80 rounded-2xl p-4 shadow-xs">
              <div className="flex items-center justify-between text-xs text-stone-500 font-bold">
                <span>Mionekano (Test Impressions)</span>
                <Eye className="w-4 h-4 text-amber-600" />
              </div>
              <div className="text-xl font-extrabold text-stone-900 mt-1">
                {report.summary.totalImpressions.toLocaleString()}
              </div>
              <div className="text-[11px] text-stone-500 mt-0.5">
                Imethibitishwa bila marudio (Deduplicated)
              </div>
            </div>

            <div className="bg-white border border-stone-200/80 rounded-2xl p-4 shadow-xs">
              <div className="flex items-center justify-between text-xs text-stone-500 font-bold">
                <span>Mibofyo (Test Clicks)</span>
                <MousePointerClick className="w-4 h-4 text-blue-600" />
              </div>
              <div className="text-xl font-extrabold text-stone-900 mt-1">
                {report.summary.totalClicks.toLocaleString()}
              </div>
              <div className="text-[11px] text-stone-500 mt-0.5">
                Hakikisho za msimamizi zimeondolewa
              </div>
            </div>

            <div className="bg-white border border-stone-200/80 rounded-2xl p-4 shadow-xs">
              <div className="flex items-center justify-between text-xs text-stone-500 font-bold">
                <span>Wastani wa CTR (%)</span>
                <TrendingUp className="w-4 h-4 text-emerald-600" />
              </div>
              <div className="text-xl font-extrabold text-stone-900 mt-1">
                {report.summary.overallCtr.toFixed(2)}%
              </div>
              <div className="text-[11px] text-stone-500 mt-0.5">
                (Clicks ÷ Impressions) × 100
              </div>
            </div>
          </div>

          {/* Placement Performance Breakdown */}
          <div className="bg-white border border-stone-200/80 rounded-2xl p-5 shadow-xs space-y-3">
            <h3 className="text-sm font-extrabold text-stone-900 flex items-center gap-2">
              <Layers className="w-4 h-4 text-amber-700" />
              <span>Utendaji kwa Kila Nafasi ya Tangazo (Placement Performance)</span>
            </h3>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {report.placementBreakdown.map((pl) => (
                <div
                  key={pl.placementId}
                  className="p-3.5 rounded-xl bg-stone-50 border border-stone-200/80 flex items-center justify-between"
                >
                  <div>
                    <div className="text-xs font-extrabold text-stone-900">{pl.displayName}</div>
                    <div className="text-[11px] text-stone-500 font-mono">{pl.placementId}</div>
                    <div className="text-[11px] text-stone-600 mt-1">
                      Kampeni: <strong>{pl.campaignCount}</strong> ({pl.activeApprovedCampaignCount} Approved)
                    </div>
                  </div>
                  <div className="text-right space-y-0.5">
                    <div className="text-xs font-bold text-stone-800">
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

          {/* Campaign List Table */}
          <div className="bg-white border border-stone-200/80 rounded-2xl shadow-xs overflow-hidden">
            <div className="p-4 border-b border-stone-100 flex items-center justify-between">
              <h3 className="text-sm font-extrabold text-stone-900 flex items-center gap-2">
                <BarChart3 className="w-4 h-4 text-amber-700" />
                <span>Orodha ya Kampeni za Kampuni ({report.pagination.totalItems})</span>
              </h3>
              <span className="text-[11px] font-semibold text-stone-500">
                Ukurasa {report.pagination.page} kati ya {report.pagination.totalPages}
              </span>
            </div>

            {report.campaigns.length === 0 ? (
              <div className="p-10 text-center space-y-2">
                <BarChart3 className="w-7 h-7 text-stone-400 mx-auto" />
                <h4 className="text-sm font-bold text-stone-900">
                  Hakuna Kampeni za Kampuni Zilizopatikana
                </h4>
                <p className="text-xs text-stone-500 max-w-md mx-auto">
                  Akaunti yako haina kampeni zilizoambatanishwa kwenye kichujio hiki kwa sasa. Kumbuka usambazaji wa matangazo hadharani bado umezimwa (Test/Sandbox Mode).
                </p>
              </div>
            ) : (
              <div className="overflow-x-auto">
                <table className="w-full text-left border-collapse text-xs">
                  <thead>
                    <tr className="bg-stone-50 border-b border-stone-200 text-[11px] font-bold text-stone-600">
                      <th className="py-2.5 px-4">Kampeni</th>
                      <th className="py-2.5 px-3">Nafasi (Placement)</th>
                      <th className="py-2.5 px-3">Hadhi</th>
                      <th className="py-2.5 px-3">Ratiba (Active Window)</th>
                      <th className="py-2.5 px-3 text-right">Impressions (Test)</th>
                      <th className="py-2.5 px-3 text-right">Clicks (Test)</th>
                      <th className="py-2.5 px-3 text-right">CTR (%)</th>
                      <th className="py-2.5 px-3 text-right">Mwenendo</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-stone-100">
                    {report.campaigns.map((camp: CompanyCampaignReportItem) => {
                      const isExpanded = expandedCampaignId === camp.campaignId;
                      const activeDays = camp.dailyTrend.filter(
                        (d) => d.impressions > 0 || d.clicks > 0
                      );
                      return (
                        <React.Fragment key={camp.campaignId}>
                          <tr className="hover:bg-stone-50/70">
                            <td className="py-3 px-4">
                              <div className="font-bold text-stone-900">{camp.campaignName}</div>
                              <div className="text-[11px] text-stone-500 flex items-center gap-1.5">
                                <span>{camp.advertiserName}</span>
                                <span>•</span>
                                <span className="truncate max-w-[180px] font-mono text-[10px]">
                                  {camp.destinationUrl}
                                </span>
                              </div>
                            </td>
                            <td className="py-3 px-3 font-mono text-[11px] text-stone-700">
                              {camp.placementId}
                            </td>
                            <td className="py-3 px-3">{renderStatusBadge(camp.status)}</td>
                            <td className="py-3 px-3 text-[11px] text-stone-600">
                              {camp.startDate ? camp.startDate.slice(0, 10) : '—'} &rarr;{' '}
                              {camp.endDate ? camp.endDate.slice(0, 10) : '—'}
                            </td>
                            <td className="py-3 px-3 text-right font-mono font-bold text-stone-900">
                              {camp.impressions.toLocaleString()}
                            </td>
                            <td className="py-3 px-3 text-right font-mono font-bold text-stone-900">
                              {camp.clicks.toLocaleString()}
                            </td>
                            <td className="py-3 px-3 text-right font-mono font-extrabold text-emerald-700">
                              {camp.ctr.toFixed(2)}%
                            </td>
                            <td className="py-3 px-3 text-right">
                              <button
                                type="button"
                                onClick={() =>
                                  setExpandedCampaignId(isExpanded ? null : camp.campaignId)
                                }
                                className="px-2 py-1 rounded-lg bg-stone-100 hover:bg-stone-200 text-stone-700 font-semibold text-[11px] inline-flex items-center gap-1 cursor-pointer"
                              >
                                <span>Siku ({activeDays.length})</span>
                                {isExpanded ? (
                                  <ChevronUp className="w-3 h-3" />
                                ) : (
                                  <ChevronDown className="w-3 h-3" />
                                )}
                              </button>
                            </td>
                          </tr>
                          {isExpanded && (
                            <tr className="bg-stone-50/70">
                              <td colSpan={8} className="p-4">
                                <div className="text-[11px] font-bold text-stone-700 mb-2">
                                  Mwenendo wa Kila Siku (Daily Performance Trend — UTC) kwa{' '}
                                  <span className="text-stone-900">{camp.campaignName}</span>:
                                </div>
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

            {/* Pagination Controls */}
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
