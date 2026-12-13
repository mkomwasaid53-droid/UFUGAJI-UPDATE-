import React, { useState, useEffect, useCallback } from 'react';
import {
  DollarSign,
  FileText,
  ShieldAlert,
  CheckCircle2,
  Clock,
  XCircle,
  RotateCcw,
  RefreshCw,
  BookOpen,
  History,
  Settings,
} from 'lucide-react';
import { auth } from '../../lib/firebase';
import { apiFetch } from '../../utils/apiClient';
import {
  CampaignPricingConfig,
  CorporateCampaignInvoice,
  CampaignSettlementLedgerEntry,
  CampaignFinancialAuditRecord,
  CampaignInvoiceStatus,
} from '../../types/corporateCampaign';

export const AdminCorporateCampaignBilling: React.FC = () => {
  const [data, setData] = useState<{
    pricingConfig: CampaignPricingConfig;
    pricingVersionHistory: CampaignPricingConfig[];
    providerStatus: any;
    summary: {
      totalInvoices: number;
      paidInvoicesCount: number;
      pendingPaymentCount: number;
      draftInvoicesCount: number;
      failedInvoicesCount: number;
      refundedInvoicesCount: number;
      totalGrossCollectedTzs: number;
      totalPlatformNetTzs: number;
      totalRefundsRecordedTzs: number;
      currency: 'TZS';
    };
    invoices: CorporateCampaignInvoice[];
    settlementLedger: CampaignSettlementLedgerEntry[];
    financialAudits: CampaignFinancialAuditRecord[];
  } | null>(null);

  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [statusMessage, setStatusMessage] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  // Admin Pricing Edit Form State
  const [gulioCpm, setGulioCpm] = useState<number>(5000);
  const [marketplaceCpm, setMarketplaceCpm] = useState<number>(4000);
  const [gulioCpc, setGulioCpc] = useState<number>(250);
  const [marketplaceCpc, setMarketplaceCpc] = useState<number>(200);
  const [enforcePaymentOnAll, setEnforcePaymentOnAll] = useState<boolean>(false);
  const [changeReason, setChangeReason] = useState<string>('');
  const [savingPricing, setSavingPricing] = useState<boolean>(false);

  // Refund Modal State
  const [refundTarget, setRefundTarget] = useState<CorporateCampaignInvoice | null>(null);
  const [refundReason, setRefundReason] = useState<string>('');
  const [processingRefund, setProcessingRefund] = useState<boolean>(false);

  const getAdminHeaders = useCallback(async (): Promise<Record<string, string>> => {
    const headers: Record<string, string> = {};
    if (auth.currentUser) {
      try {
        const token = await auth.currentUser.getIdToken();
        if (token) headers['Authorization'] = `Bearer ${token}`;
      } catch {
        // ignore
      }
    }
    return headers;
  }, []);

  const loadAdminData = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const headers = await getAdminHeaders();
      const res = await apiFetch<any>('/api/admin/corporate-campaigns-monetization', {
        method: 'GET',
        headers,
      });
      if (!res.ok || !res.data?.success) {
        throw new Error(res.error || 'Seva imeshindwa kupakia mfumo wa malipo wa msimamizi.');
      }
      setData(res.data);
      const cfg: CampaignPricingConfig = res.data.pricingConfig;
      if (cfg) {
        setGulioCpm(cfg.cpmRateTzsPerThousand.GULIO_TOP_BANNER);
        setMarketplaceCpm(cfg.cpmRateTzsPerThousand.MARKETPLACE_TOP_BANNER);
        setGulioCpc(cfg.cpcRateTzsPerClick.GULIO_TOP_BANNER);
        setMarketplaceCpc(cfg.cpcRateTzsPerClick.MARKETPLACE_TOP_BANNER);
        setEnforcePaymentOnAll(Boolean(cfg.enforcePaymentOnAllApprovedCampaigns));
      }
    } catch (err: any) {
      setError(err.message || 'Hitilafu wakati wa kupakia mfumo wa malipo wa msimamizi.');
    } finally {
      setLoading(false);
    }
  }, [getAdminHeaders]);

  useEffect(() => {
    loadAdminData();
  }, [loadAdminData]);

  const handleUpdatePricing = async (e: React.FormEvent) => {
    e.preventDefault();
    setSavingPricing(true);
    setStatusMessage(null);
    try {
      const headers = await getAdminHeaders();
      const res = await apiFetch<any>('/api/admin/corporate-campaigns-monetization/pricing', {
        method: 'PATCH',
        headers,
        body: JSON.stringify({
          cpmRateTzsPerThousand: {
            GULIO_TOP_BANNER: Number(gulioCpm),
            MARKETPLACE_TOP_BANNER: Number(marketplaceCpm),
          },
          cpcRateTzsPerClick: {
            GULIO_TOP_BANNER: Number(gulioCpc),
            MARKETPLACE_TOP_BANNER: Number(marketplaceCpc),
          },
          enforcePaymentOnAllApprovedCampaigns: enforcePaymentOnAll,
          changeReason: changeReason.trim() || 'Marekebisho ya bei za msimamizi',
        }),
      });
      if (!res.ok || !res.data?.success) {
        throw new Error(res.error || 'Imeshindwa kuhifadhi mabadiliko ya bei.');
      }
      setStatusMessage({
        type: 'success',
        text: `Usanidi wa bei umehifadhiwa kwenye toleo jipya (${res.data.pricingConfig.versionTag}).`,
      });
      setChangeReason('');
      await loadAdminData();
    } catch (err: any) {
      setStatusMessage({
        type: 'error',
        text: err.message || 'Hitilafu wakati wa kubadilisha bei.',
      });
    } finally {
      setSavingPricing(false);
    }
  };

  const handleRefundInvoice = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!refundTarget || !refundReason.trim()) return;
    setProcessingRefund(true);
    setStatusMessage(null);
    try {
      const headers = await getAdminHeaders();
      const res = await apiFetch<any>(
        `/api/admin/corporate-campaigns-monetization/invoices/${encodeURIComponent(refundTarget.invoiceId)}/refund`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ reason: refundReason.trim() }),
        }
      );
      if (!res.ok || !res.data?.success) {
        throw new Error(res.error || 'Imeshindwa kurejesha malipo ya ankara.');
      }
      setStatusMessage({
        type: 'success',
        text: `Ankara ${res.data.invoice.orderNumber} imewekwa REFUNDED na kuingizwa kwenye Settlement Ledger.`,
      });
      setRefundTarget(null);
      setRefundReason('');
      await loadAdminData();
    } catch (err: any) {
      setStatusMessage({
        type: 'error',
        text: err.message || 'Hitilafu wakati wa kurejesha malipo.',
      });
    } finally {
      setProcessingRefund(false);
    }
  };

  const renderStatusBadge = (status: CampaignInvoiceStatus) => {
    switch (status) {
      case 'PAID':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200 rounded">
            <CheckCircle2 className="w-3 h-3" /> PAID
          </span>
        );
      case 'PENDING_PAYMENT':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-bold bg-amber-50 text-amber-800 border border-amber-200 rounded">
            <Clock className="w-3 h-3" /> PENDING_PAYMENT
          </span>
        );
      case 'FAILED':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-bold bg-rose-50 text-rose-800 border border-rose-200 rounded">
            <XCircle className="w-3 h-3" /> FAILED
          </span>
        );
      case 'REFUNDED':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-bold bg-purple-50 text-purple-800 border border-purple-200 rounded">
            <RotateCcw className="w-3 h-3" /> REFUNDED
          </span>
        );
      default:
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-bold bg-stone-100 text-stone-700 border border-stone-200 rounded">
            {status}
          </span>
        );
    }
  };

  if (loading && !data) {
    return (
      <div className="p-6 bg-white border border-stone-200 rounded-2xl text-center text-xs text-stone-600">
        Inapakia mfumo mkuu wa malipo, bei na uhasibu wa kampeni...
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Commercial Governance & Sandbox Banner */}
      <div className="p-4 rounded-2xl bg-stone-900 text-stone-100 border border-stone-800 space-y-1.5">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className="flex items-center gap-2 text-xs font-bold text-amber-400">
            <ShieldAlert className="w-4 h-4 shrink-0" />
            <span>
              Utawala wa Fedha na Malipo ya Kampeni (Phase 5 Admin Monetization &amp; Ledger)
            </span>
          </div>
          <div className="flex items-center gap-2 text-[11px] font-mono">
            <span className="px-2 py-0.5 rounded bg-stone-800 border border-stone-700 text-amber-300">
              Public Delivery: DISABLED
            </span>
            <span className="px-2 py-0.5 rounded bg-stone-800 border border-stone-700 text-emerald-300">
              Toleo la Bei: {data?.pricingConfig.versionTag}
            </span>
          </div>
        </div>
        <p className="text-xs text-stone-300 leading-relaxed">
          {data?.providerStatus?.commercialSettlementPolicy?.policyStatementSwahili} Wakati
          usambazaji wa matangazo hadharani umezimwa, CPM na CPC zinabaki kwenye hali ya majaribio
          pekee (Sandbox-Only) na haziruhusiwi kutoza malipo halisi.
        </p>
      </div>

      {error && (
        <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 font-medium">
          {error}
        </div>
      )}

      {statusMessage && (
        <div
          className={`p-3.5 rounded-xl border text-xs font-medium flex items-center justify-between ${
            statusMessage.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : 'bg-rose-50 border-rose-200 text-rose-900'
          }`}
        >
          <span>{statusMessage.text}</span>
          <button
            onClick={() => setStatusMessage(null)}
            className="text-[11px] underline ml-4 shrink-0"
          >
            Funga
          </button>
        </div>
      )}

      {/* Admin Financial KPIs */}
      {data && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
          <div className="p-4 bg-white rounded-2xl border border-stone-200">
            <div className="text-[11px] font-semibold text-stone-500 uppercase">
              Mapato Ghafi Yaliyokusanywa (Gross)
            </div>
            <div className="mt-1 text-xl font-black text-emerald-700 font-mono">
              TZS {data.summary.totalGrossCollectedTzs.toLocaleString()}
            </div>
            <div className="mt-1 text-[11px] text-stone-500">
              Kutoka ankara {data.summary.paidInvoicesCount} zilizolipwa
            </div>
          </div>

          <div className="p-4 bg-white rounded-2xl border border-stone-200">
            <div className="text-[11px] font-semibold text-stone-500 uppercase">
              Mapato Halisi ya Jukwaa (Net Settled)
            </div>
            <div className="mt-1 text-xl font-black text-stone-900 font-mono">
              TZS {data.summary.totalPlatformNetTzs.toLocaleString()}
            </div>
            <div className="mt-1 text-[11px] text-stone-500">
              Baada ya makadirio ya ada za ukusanyaji na marejesho
            </div>
          </div>

          <div className="p-4 bg-white rounded-2xl border border-stone-200">
            <div className="text-[11px] font-semibold text-stone-500 uppercase">
              Ankara Zote za Mfumo
            </div>
            <div className="mt-1 text-xl font-black text-stone-900">
              {data.summary.totalInvoices}
            </div>
            <div className="mt-1 text-[11px] text-stone-500">
              {data.summary.pendingPaymentCount} Pending • {data.summary.draftInvoicesCount} Draft •{' '}
              {data.summary.failedInvoicesCount} Failed
            </div>
          </div>

          <div className="p-4 bg-white rounded-2xl border border-stone-200">
            <div className="text-[11px] font-semibold text-stone-500 uppercase">
              Marejesho Yaliyorekodiwa (Refunds)
            </div>
            <div className="mt-1 text-xl font-black text-purple-800 font-mono">
              TZS {data.summary.totalRefundsRecordedTzs.toLocaleString()}
            </div>
            <div className="mt-1 text-[11px] text-stone-500">
              {data.summary.refundedInvoicesCount} ankara zilizorejeshwa
            </div>
          </div>
        </div>
      )}

      {/* Admin Pricing Configuration Form */}
      {data && (
        <div className="bg-white rounded-2xl border border-stone-200 p-5 space-y-4">
          <div className="flex items-center justify-between border-b border-stone-100 pb-3">
            <div>
              <h3 className="text-sm font-bold text-stone-900 flex items-center gap-2">
                <Settings className="w-4 h-4 text-amber-700" />
                Usanidi wa Bei za Kampeni (Server-Authoritative Versioned Pricing)
              </h3>
              <p className="text-[11px] text-stone-500">
                Kila mabadiliko yanaunda toleo jipya la bei bila kubadilisha ankara zilizotangulia.
              </p>
            </div>
            <button
              onClick={loadAdminData}
              className="text-xs px-2.5 py-1.5 rounded-lg border border-stone-200 hover:bg-stone-50 flex items-center gap-1"
            >
              <RefreshCw className="w-3.5 h-3.5" /> Onyesha Upya
            </button>
          </div>

          <form onSubmit={handleUpdatePricing} className="space-y-4">
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
              <div className="space-y-1">
                <label className="text-xs font-bold text-stone-700">
                  Gulio CPM (TZS / 1,000 Imp)
                </label>
                <input
                  type="number"
                  min={100}
                  step={100}
                  value={gulioCpm}
                  onChange={(e) => setGulioCpm(Number(e.target.value))}
                  className="w-full text-xs px-3 py-2 rounded-xl border border-stone-300 font-mono"
                />
              </div>

              <div className="space-y-1">
                <label className="text-xs font-bold text-stone-700">
                  Marketplace CPM (TZS / 1,000 Imp)
                </label>
                <input
                  type="number"
                  min={100}
                  step={100}
                  value={marketplaceCpm}
                  onChange={(e) => setMarketplaceCpm(Number(e.target.value))}
                  className="w-full text-xs px-3 py-2 rounded-xl border border-stone-300 font-mono"
                />
              </div>

              <div className="space-y-1">
                <label className="text-xs font-bold text-stone-700">
                  Gulio CPC (TZS / Click)
                </label>
                <input
                  type="number"
                  min={10}
                  step={10}
                  value={gulioCpc}
                  onChange={(e) => setGulioCpc(Number(e.target.value))}
                  className="w-full text-xs px-3 py-2 rounded-xl border border-stone-300 font-mono"
                />
              </div>

              <div className="space-y-1">
                <label className="text-xs font-bold text-stone-700">
                  Marketplace CPC (TZS / Click)
                </label>
                <input
                  type="number"
                  min={10}
                  step={10}
                  value={marketplaceCpc}
                  onChange={(e) => setMarketplaceCpc(Number(e.target.value))}
                  className="w-full text-xs px-3 py-2 rounded-xl border border-stone-300 font-mono"
                />
              </div>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 items-center">
              <label className="flex items-center gap-2.5 text-xs font-semibold text-stone-800 cursor-pointer p-3 rounded-xl bg-stone-50 border border-stone-200">
                <input
                  type="checkbox"
                  checked={enforcePaymentOnAll}
                  onChange={(e) => setEnforcePaymentOnAll(e.target.checked)}
                  className="rounded border-stone-300"
                />
                <span>
                  Dai Malipo (PAID Invoice) kwa Kampeni Zote Zilizoidhinishwa Kabla ya Kurushwa
                </span>
              </label>

              <div className="flex gap-2">
                <input
                  type="text"
                  value={changeReason}
                  onChange={(e) => setChangeReason(e.target.value)}
                  placeholder="Sababu ya kubadilisha bei (kwa ukaguzi wa fedha)..."
                  className="flex-1 text-xs px-3 py-2 rounded-xl border border-stone-300"
                />
                <button
                  type="submit"
                  disabled={savingPricing}
                  className="px-4 py-2 rounded-xl bg-stone-900 text-white text-xs font-bold hover:bg-stone-800 disabled:opacity-50 shrink-0"
                >
                  {savingPricing ? 'Inahifadhi...' : 'Hifadhi Toleo Jipya la Bei'}
                </button>
              </div>
            </div>
          </form>
        </div>
      )}

      {/* Admin Invoices Review Table */}
      {data && (
        <div className="bg-white rounded-2xl border border-stone-200 p-5 space-y-4">
          <h3 className="text-sm font-bold text-stone-900 flex items-center gap-2">
            <FileText className="w-4 h-4 text-stone-700" />
            Ankara Zote za Makampuni ({data.invoices.length})
          </h3>

          {data.invoices.length === 0 ? (
            <div className="p-6 text-center text-xs text-stone-500 border border-dashed border-stone-200 rounded-xl">
              Hakuna ankara zilizoundwa bado.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-stone-200 text-[11px] text-stone-500 uppercase">
                    <th className="py-2.5 px-3">Ankara / Oda</th>
                    <th className="py-2.5 px-3">Kampuni &amp; Kampeni</th>
                    <th className="py-2.5 px-3">Snapshot ya Bei</th>
                    <th className="py-2.5 px-3">Kiasi (TZS)</th>
                    <th className="py-2.5 px-3">Hali</th>
                    <th className="py-2.5 px-3">Mtoa Huduma / Ref</th>
                    <th className="py-2.5 px-3 text-right">Hatua za Admin</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {data.invoices.map((inv) => (
                    <tr key={inv.invoiceId} className="hover:bg-stone-50/70">
                      <td className="py-3 px-3">
                        <div className="font-mono font-bold text-stone-900">{inv.orderNumber}</div>
                        <div className="font-mono text-[10px] text-stone-500">{inv.invoiceId}</div>
                      </td>
                      <td className="py-3 px-3">
                        <div className="font-bold text-stone-900">{inv.advertiserName}</div>
                        <div className="text-[11px] text-stone-600">{inv.campaignName}</div>
                      </td>
                      <td className="py-3 px-3">
                        <div className="font-mono font-semibold text-stone-800">
                          {inv.priceSnapshot.pricingModel} • {inv.priceSnapshot.versionTag}
                        </div>
                        <div className="text-[11px] text-stone-500">
                          {inv.priceSnapshot.packageNameSw || `Units: ${inv.priceSnapshot.quantityUnits}`}
                        </div>
                      </td>
                      <td className="py-3 px-3 font-mono font-bold text-stone-900">
                        TZS {inv.amountTzs.toLocaleString()}
                      </td>
                      <td className="py-3 px-3">{renderStatusBadge(inv.status)}</td>
                      <td className="py-3 px-3 font-mono text-[11px] text-stone-600">
                        <div>{inv.paymentProvider || '—'}</div>
                        <div className="text-[10px] text-stone-500">
                          {inv.providerReference || inv.externalId}
                        </div>
                      </td>
                      <td className="py-3 px-3 text-right">
                        {inv.status === 'PAID' && (
                          <button
                            onClick={() => setRefundTarget(inv)}
                            className="px-2.5 py-1 rounded-lg border border-purple-300 bg-purple-50 text-purple-900 text-[11px] font-bold hover:bg-purple-100"
                          >
                            Rekodi Refund
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Immutable Settlement Ledger & Financial Audit Trail */}
      {data && (
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-5">
          {/* Settlement Ledger */}
          <div className="bg-white rounded-2xl border border-stone-200 p-5 space-y-3">
            <h3 className="text-sm font-bold text-stone-900 flex items-center gap-2">
              <BookOpen className="w-4 h-4 text-emerald-700" />
              Daftari la Uhasibu (Immutable Settlement Ledger — {data.settlementLedger.length})
            </h3>
            <div className="max-h-72 overflow-y-auto divide-y divide-stone-100 text-xs">
              {data.settlementLedger.length === 0 ? (
                <div className="p-4 text-stone-500 text-center">Hakuna maingizo ya uhasibu.</div>
              ) : (
                data.settlementLedger.map((entry) => (
                  <div key={entry.ledgerEntryId} className="py-2.5 space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="font-mono font-bold text-stone-900">
                        {entry.entryType} • {entry.orderNumber}
                      </span>
                      <span className="font-mono font-bold text-emerald-800">
                        TZS {entry.grossAmountTzs.toLocaleString()}
                      </span>
                    </div>
                    <div className="text-[11px] text-stone-600">{entry.notes}</div>
                    <div className="text-[10px] font-mono text-stone-400">
                      Status: {entry.settlementStatus} | Net: TZS{' '}
                      {entry.platformNetAmountTzs.toLocaleString()} | RealPayout:{' '}
                      {String(entry.realPayoutExecuted)}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>

          {/* Financial Audit Trail */}
          <div className="bg-white rounded-2xl border border-stone-200 p-5 space-y-3">
            <h3 className="text-sm font-bold text-stone-900 flex items-center gap-2">
              <History className="w-4 h-4 text-amber-700" />
              Kumbukumbu za Ukaguzi wa Fedha (Financial Audit Log — {data.financialAudits.length})
            </h3>
            <div className="max-h-72 overflow-y-auto divide-y divide-stone-100 text-xs">
              {data.financialAudits.length === 0 ? (
                <div className="p-4 text-stone-500 text-center">Hakuna kumbukumbu za ukaguzi.</div>
              ) : (
                data.financialAudits.map((aud) => (
                  <div key={aud.financialAuditId} className="py-2.5 space-y-1">
                    <div className="flex items-center justify-between">
                      <span className="font-mono font-bold text-stone-900">{aud.action}</span>
                      <span className="font-mono text-[10px] text-stone-500">
                        {new Date(aud.timestamp).toLocaleString()}
                      </span>
                    </div>
                    <div className="text-[11px] text-stone-700">{aud.reason || '—'}</div>
                    <div className="text-[10px] font-mono text-stone-400">
                      Actor: {aud.actorUid} ({aud.actorRole}) • PV-{aud.pricingVersion}
                    </div>
                  </div>
                ))
              )}
            </div>
          </div>
        </div>
      )}

      {/* Admin Refund Modal */}
      {refundTarget && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-stone-200 max-w-md w-full p-5 space-y-4">
            <h4 className="text-sm font-bold text-stone-900">
              Rekodi Marejesho ya Malipo (Refund) — {refundTarget.orderNumber}
            </h4>
            <p className="text-xs text-stone-600">
              Hatua hii itabadilisha hali ya ankara kuwa <strong>REFUNDED</strong> na kuingiza
              kumbukumbu isiyofutika kwenye Settlement Ledger bila kutuma malipo ya kiotomatiki nje
              ya mfumo.
            </p>
            <form onSubmit={handleRefundInvoice} className="space-y-3">
              <textarea
                value={refundReason}
                onChange={(e) => setRefundReason(e.target.value)}
                placeholder="Andika sababu rasmi ya kurejesha malipo..."
                className="w-full text-xs p-3 rounded-xl border border-stone-300 h-24"
                required
              />
              <div className="flex justify-end gap-2">
                <button
                  type="button"
                  onClick={() => setRefundTarget(null)}
                  className="px-3 py-2 rounded-xl border border-stone-300 text-xs"
                >
                  Ghairi
                </button>
                <button
                  type="submit"
                  disabled={processingRefund || !refundReason.trim()}
                  className="px-4 py-2 rounded-xl bg-purple-700 text-white text-xs font-bold hover:bg-purple-800 disabled:opacity-50"
                >
                  {processingRefund ? 'Inachakata...' : 'Thibitisha Refund'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
};
