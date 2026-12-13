import React, { useState, useEffect, useCallback } from 'react';
import {
  CreditCard,
  FileText,
  CheckCircle2,
  AlertTriangle,
  Clock,
  RefreshCw,
  ShieldCheck,
  Receipt,
  XCircle,
  RotateCcw,
  Plus,
  Building2,
  Phone,
  Lock,
} from 'lucide-react';
import { auth } from '../../lib/firebase';
import { apiFetch } from '../../utils/apiClient';
import {
  CampaignPricingConfig,
  CorporateCampaignInvoice,
  CampaignSettlementLedgerEntry,
  CampaignPricingModel,
  CampaignInvoiceStatus,
} from '../../types/corporateCampaign';

interface CompanyBillingOverviewData {
  pricingConfig: CampaignPricingConfig;
  providerStatus: {
    defaultProvider: string;
    plusPesaConfigured: boolean;
    livePaymentVerificationDeferred: boolean;
    publicDeliveryEnabled: boolean;
    cpmAndCpcSandboxOnly: boolean;
    statusNoticeSwahili: string;
    commercialSettlementPolicy: {
      commercialModel: string;
      currency: string;
      unitRepresentation: string;
      policyStatementSwahili: string;
    };
  };
  summary: {
    totalInvoices: number;
    paidInvoicesCount: number;
    pendingInvoicesCount: number;
    totalBilledTzs: number;
    totalPaidTzs: number;
    totalPendingTzs: number;
    totalRefundedTzs: number;
    currency: 'TZS';
  };
  campaigns: Array<{
    campaignId: string;
    campaignName: string;
    advertiserName: string;
    placementId: string;
    governanceStatus: string;
    paymentRequired: boolean;
    paymentStatus: string;
    isPaymentSatisfiedForDelivery: boolean;
  }>;
  invoices: CorporateCampaignInvoice[];
  settlementLedger: CampaignSettlementLedgerEntry[];
}

export const CompanyCampaignBillingView: React.FC = () => {
  const [data, setData] = useState<CompanyBillingOverviewData | null>(null);
  const [loading, setLoading] = useState<boolean>(true);
  const [error, setError] = useState<string | null>(null);
  const [actionMessage, setActionMessage] = useState<{
    type: 'success' | 'error';
    text: string;
  } | null>(null);

  // Create Invoice Form State
  const [selectedCampaignId, setSelectedCampaignId] = useState<string>('');
  const [selectedPricingModel, setSelectedPricingModel] =
    useState<CampaignPricingModel>('FIXED_PACKAGE');
  const [selectedPackageId, setSelectedPackageId] = useState<string>('');
  const [targetImpressions, setTargetImpressions] = useState<number>(10000);
  const [targetClicks, setTargetClicks] = useState<number>(200);
  const [creatingInvoice, setCreatingInvoice] = useState<boolean>(false);

  // Payment Initiation Modal State
  const [payingInvoice, setPayingInvoice] = useState<CorporateCampaignInvoice | null>(null);
  const [customerPhone, setCustomerPhone] = useState<string>('0754123456');
  const [providerNetwork, setProviderNetwork] = useState<string>('Mpesa');
  const [submittingPayment, setSubmittingPayment] = useState<boolean>(false);

  // Selected Receipt Modal
  const [receiptInvoice, setReceiptInvoice] = useState<CorporateCampaignInvoice | null>(null);

  const getAuthHeaders = useCallback(async (): Promise<Record<string, string>> => {
    const headers: Record<string, string> = {};
    if (auth.currentUser) {
      try {
        const token = await auth.currentUser.getIdToken();
        if (token) headers['Authorization'] = `Bearer ${token}`;
      } catch {
        // ignore token fetch error
      }
    }
    return headers;
  }, []);

  const loadOverview = useCallback(async () => {
    setLoading(true);
    setError(null);
    try {
      const headers = await getAuthHeaders();
      const res = await apiFetch<any>('/api/corporate-campaigns/monetization/company', {
        method: 'GET',
        headers,
      });
      if (!res.ok || !res.data?.success) {
        throw new Error(res.error || 'Imeshindwa kupakia ankara na malipo ya kampuni.');
      }
      setData(res.data);
      if (res.data.campaigns?.length > 0 && !selectedCampaignId) {
        const firstCamp = res.data.campaigns[0];
        setSelectedCampaignId(firstCamp.campaignId);
        const matchingPkg = res.data.pricingConfig?.fixedPackages?.find(
          (p: any) => p.placementId === firstCamp.placementId && p.isActive
        );
        if (matchingPkg) setSelectedPackageId(matchingPkg.packageId);
      }
    } catch (err: any) {
      setError(err.message || 'Hitilafu imetokea wakati wa kupakia ankara za kampuni.');
    } finally {
      setLoading(false);
    }
  }, [getAuthHeaders, selectedCampaignId]);

  useEffect(() => {
    loadOverview();
  }, [loadOverview]);

  const handleCreateInvoice = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedCampaignId) return;
    setCreatingInvoice(true);
    setActionMessage(null);
    try {
      const headers = await getAuthHeaders();
      const res = await apiFetch<any>('/api/corporate-campaigns/monetization/invoices', {
        method: 'POST',
        headers,
        body: JSON.stringify({
          campaignId: selectedCampaignId,
          pricingModel: selectedPricingModel,
          packageId: selectedPricingModel === 'FIXED_PACKAGE' ? selectedPackageId : null,
          targetImpressions: selectedPricingModel === 'CPM' ? targetImpressions : null,
          targetClicks: selectedPricingModel === 'CPC' ? targetClicks : null,
          idempotencyKey: `ui_inv_${selectedCampaignId}_${Date.now()}`,
        }),
      });
      if (!res.ok || !res.data?.success) {
        throw new Error(res.error || 'Imeshindwa kuunda ankara ya kampeni.');
      }
      setActionMessage({
        type: 'success',
        text: `Ankara ${res.data.invoice.orderNumber} imeundwa kikamilifu (${res.data.invoice.amountTzs.toLocaleString()} TZS).`,
      });
      await loadOverview();
    } catch (err: any) {
      setActionMessage({
        type: 'error',
        text: err.message || 'Hitilafu wakati wa kuunda ankara.',
      });
    } finally {
      setCreatingInvoice(false);
    }
  };

  const handleInitiatePayment = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!payingInvoice) return;
    setSubmittingPayment(true);
    setActionMessage(null);
    try {
      const headers = await getAuthHeaders();
      const isSandbox =
        Boolean(data?.providerStatus.livePaymentVerificationDeferred) ||
        payingInvoice.priceSnapshot.isSandboxOnlyPricing;

      const res = await apiFetch<any>(
        `/api/corporate-campaigns/monetization/invoices/${encodeURIComponent(payingInvoice.invoiceId)}/pay`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({
            customerPhone,
            providerNetwork,
            sandboxTestMode: isSandbox,
          }),
        }
      );
      if (!res.ok || !res.data?.success) {
        throw new Error(res.error || 'Imeshindwa kuanzisha malipo ya ankara.');
      }
      setActionMessage({
        type: 'success',
        text: `Ombi la malipo la ${payingInvoice.orderNumber} limetumwa (${res.data.paymentInstructions || 'PENDING_PAYMENT'}).`,
      });
      setPayingInvoice(null);
      await loadOverview();
    } catch (err: any) {
      setActionMessage({
        type: 'error',
        text: err.message || 'Hitilafu wakati wa kuanzisha malipo.',
      });
    } finally {
      setSubmittingPayment(false);
    }
  };

  const handlePollStatus = async (invoiceId: string) => {
    setActionMessage(null);
    try {
      const headers = await getAuthHeaders();
      const res = await apiFetch<any>(
        `/api/corporate-campaigns/monetization/invoices/${encodeURIComponent(invoiceId)}/poll`,
        {
          method: 'POST',
          headers,
        }
      );
      if (!res.ok || !res.data?.success) {
        throw new Error(res.error || 'Imeshindwa kuhakiki hali ya malipo.');
      }
      setActionMessage({
        type: 'success',
        text: res.data.transitionedToPaid
          ? `Malipo ya ankara yamethibitishwa (PAID)!`
          : `Hali ya ankara imekaguliwa: ${res.data.invoice.status}.`,
      });
      await loadOverview();
    } catch (err: any) {
      setActionMessage({
        type: 'error',
        text: err.message || 'Hitilafu wakati wa kuhakiki malipo.',
      });
    }
  };

  const handleCancelInvoice = async (invoiceId: string) => {
    setActionMessage(null);
    try {
      const headers = await getAuthHeaders();
      const res = await apiFetch<any>(
        `/api/corporate-campaigns/monetization/invoices/${encodeURIComponent(invoiceId)}/cancel`,
        {
          method: 'POST',
          headers,
          body: JSON.stringify({ reason: 'Imefutwa na mwakilishi wa kampuni' }),
        }
      );
      if (!res.ok || !res.data?.success) {
        throw new Error(res.error || 'Imeshindwa kufuta ankara.');
      }
      setActionMessage({
        type: 'success',
        text: `Ankara ${res.data.invoice.orderNumber} imefutwa (CANCELLED).`,
      });
      await loadOverview();
    } catch (err: any) {
      setActionMessage({
        type: 'error',
        text: err.message || 'Hitilafu wakati wa kufuta ankara.',
      });
    }
  };

  const renderStatusBadge = (status: CampaignInvoiceStatus) => {
    switch (status) {
      case 'PAID':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-bold bg-emerald-50 text-emerald-800 border border-emerald-200 rounded">
            <CheckCircle2 className="w-3 h-3" /> PAID (Imelipwa)
          </span>
        );
      case 'PENDING_PAYMENT':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-bold bg-amber-50 text-amber-800 border border-amber-200 rounded">
            <Clock className="w-3 h-3" /> PENDING_PAYMENT
          </span>
        );
      case 'DRAFT':
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-bold bg-stone-100 text-stone-700 border border-stone-300 rounded">
            <FileText className="w-3 h-3" /> DRAFT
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
      case 'CANCELLED':
      default:
        return (
          <span className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-bold bg-stone-100 text-stone-500 border border-stone-200 rounded">
            CANCELLED
          </span>
        );
    }
  };

  if (loading && !data) {
    return (
      <div className="p-6 bg-white border border-stone-200 rounded-2xl text-center text-xs text-stone-600">
        Inapakia ankara na mfumo wa malipo wa kampuni...
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* Sandbox / Deferred Live Payment & Public Delivery Disclosure Banner */}
      <div className="p-4 rounded-2xl bg-amber-50/90 border border-amber-300 text-amber-950 space-y-1.5">
        <div className="flex items-center justify-between flex-wrap gap-2">
          <div className="flex items-center gap-2 font-bold text-xs">
            <AlertTriangle className="w-4 h-4 text-amber-700 shrink-0" />
            <span>
              Ilani ya Kibiashara (Phase 5): Usambazaji wa Umma Umezimwa &amp; Hali ya Malipo
            </span>
          </div>
          <span className="text-[11px] font-mono font-bold px-2 py-0.5 bg-amber-100 border border-amber-300 rounded">
            Sarafu: TZS (INTEGER_TZS) • {data?.pricingConfig.versionTag || 'PV-1'}
          </span>
        </div>
        <p className="text-xs text-amber-900 leading-relaxed">
          {data?.providerStatus.statusNoticeSwahili} Aidha, malipo ya ankara hayatabadilisha
          kiotomatiki uamuzi wa uidhinishaji wa kampeni (Approval), na uidhinishaji wa kampeni
          hautaiweka ankara kuwa imelipwa.
        </p>
      </div>

      {error && (
        <div className="p-4 rounded-xl bg-rose-50 border border-rose-200 text-xs text-rose-800 font-medium">
          {error}
        </div>
      )}

      {actionMessage && (
        <div
          className={`p-3.5 rounded-xl border text-xs font-medium flex items-center justify-between ${
            actionMessage.type === 'success'
              ? 'bg-emerald-50 border-emerald-200 text-emerald-900'
              : 'bg-rose-50 border-rose-200 text-rose-900'
          }`}
        >
          <span>{actionMessage.text}</span>
          <button
            onClick={() => setActionMessage(null)}
            className="text-[11px] underline ml-4 shrink-0"
          >
            Funga
          </button>
        </div>
      )}

      {/* Summary KPI Cards */}
      {data && (
        <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-4 gap-3.5">
          <div className="p-4 bg-white rounded-2xl border border-stone-200">
            <div className="text-[11px] font-semibold text-stone-500 uppercase">
              Jumla ya Ankara za Kampuni
            </div>
            <div className="mt-1 text-xl font-black text-stone-900">
              {data.summary.totalInvoices}
            </div>
            <div className="mt-1 text-[11px] text-stone-500">
              {data.summary.paidInvoicesCount} zimelipwa • {data.summary.pendingInvoicesCount}{' '}
              zinasubiri
            </div>
          </div>

          <div className="p-4 bg-white rounded-2xl border border-stone-200">
            <div className="text-[11px] font-semibold text-stone-500 uppercase">
              Kiasi Kilicholipwa (Verified Paid)
            </div>
            <div className="mt-1 text-xl font-black text-emerald-700 font-mono">
              TZS {data.summary.totalPaidTzs.toLocaleString()}
            </div>
            <div className="mt-1 text-[11px] text-stone-500">
              Imethibitishwa na seva (PlusPesa / Sandbox)
            </div>
          </div>

          <div className="p-4 bg-white rounded-2xl border border-stone-200">
            <div className="text-[11px] font-semibold text-stone-500 uppercase">
              Salio Linalodaiwa (Pending)
            </div>
            <div className="mt-1 text-xl font-black text-amber-700 font-mono">
              TZS {data.summary.totalPendingTzs.toLocaleString()}
            </div>
            <div className="mt-1 text-[11px] text-stone-500">
              Ankara zilizo katika DRAFT / PENDING_PAYMENT
            </div>
          </div>

          <div className="p-4 bg-white rounded-2xl border border-stone-200">
            <div className="text-[11px] font-semibold text-stone-500 uppercase">
              Marejesho (Refunded)
            </div>
            <div className="mt-1 text-xl font-black text-stone-800 font-mono">
              TZS {data.summary.totalRefundedTzs.toLocaleString()}
            </div>
            <div className="mt-1 text-[11px] text-stone-500">
              Kumbukumbu za uhasibu (Settlement Ledger)
            </div>
          </div>
        </div>
      )}

      {/* Pricing Catalog & Create Invoice Section */}
      {data && (
        <div className="grid grid-cols-1 lg:grid-cols-12 gap-5">
          {/* Left: Official Pricing Packages */}
          <div className="lg:col-span-7 bg-white rounded-2xl border border-stone-200 p-5 space-y-4">
            <div className="flex items-center justify-between border-b border-stone-100 pb-3">
              <div>
                <h3 className="text-sm font-bold text-stone-900 flex items-center gap-2">
                  <Building2 className="w-4 h-4 text-amber-700" />
                  Orodha Rasmi ya Bei za Matangazo ({data.pricingConfig.versionTag})
                </h3>
                <p className="text-[11px] text-stone-500">
                  Bei zote zimewekwa na kudhibitiwa na seva kwa sarafu ya TZS (namba kamili).
                </p>
              </div>
              <button
                onClick={loadOverview}
                className="text-xs px-2.5 py-1.5 rounded-lg border border-stone-200 hover:bg-stone-50 flex items-center gap-1 text-stone-700"
              >
                <RefreshCw className="w-3.5 h-3.5" /> Onyesha Upya
              </button>
            </div>

            <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
              {data.pricingConfig.fixedPackages.map((pkg) => (
                <div
                  key={pkg.packageId}
                  className="p-3.5 rounded-xl border border-stone-200 bg-stone-50/60 space-y-1.5"
                >
                  <div className="flex items-center justify-between">
                    <span className="text-[11px] font-mono font-bold text-amber-800">
                      {pkg.packageId}
                    </span>
                    <span className="text-[11px] font-bold px-2 py-0.5 bg-white border border-stone-200 rounded">
                      Siku {pkg.durationDays}
                    </span>
                  </div>
                  <div className="text-xs font-bold text-stone-900">{pkg.displayNameSw}</div>
                  <div className="text-sm font-black text-emerald-800 font-mono">
                    TZS {pkg.priceTzs.toLocaleString()}
                  </div>
                  <div className="text-[11px] text-stone-500">
                    Hadi {pkg.includedImpressionsCap.toLocaleString()} Impressions •{' '}
                    {pkg.includedClicksCap.toLocaleString()} Clicks
                  </div>
                </div>
              ))}
            </div>

            <div className="p-3 rounded-xl bg-stone-100 border border-stone-200 text-[11px] text-stone-700 space-y-1">
              <div className="font-bold text-stone-900">
                Viwango vya CPM na CPC (Sandbox-Only Wakati Public Delivery Imezimwa):
              </div>
              <div>
                • <strong>CPM (Kwa Impressions 1,000):</strong> Gulio Top Banner:{' '}
                <span className="font-mono font-bold">
                  TZS {data.pricingConfig.cpmRateTzsPerThousand.GULIO_TOP_BANNER.toLocaleString()}
                </span>{' '}
                | Marketplace Top Banner:{' '}
                <span className="font-mono font-bold">
                  TZS{' '}
                  {data.pricingConfig.cpmRateTzsPerThousand.MARKETPLACE_TOP_BANNER.toLocaleString()}
                </span>
              </div>
              <div>
                • <strong>CPC (Kwa Bofyo 1 Halali):</strong> Gulio Top Banner:{' '}
                <span className="font-mono font-bold">
                  TZS {data.pricingConfig.cpcRateTzsPerClick.GULIO_TOP_BANNER.toLocaleString()}
                </span>{' '}
                | Marketplace Top Banner:{' '}
                <span className="font-mono font-bold">
                  TZS{' '}
                  {data.pricingConfig.cpcRateTzsPerClick.MARKETPLACE_TOP_BANNER.toLocaleString()}
                </span>
              </div>
            </div>
          </div>

          {/* Right: Create Order / Invoice Form */}
          <div className="lg:col-span-5 bg-white rounded-2xl border border-stone-200 p-5 space-y-4">
            <div className="border-b border-stone-100 pb-3">
              <h3 className="text-sm font-bold text-stone-900 flex items-center gap-2">
                <Plus className="w-4 h-4 text-emerald-700" />
                Unda Ankara ya Kampeni (Create Campaign Invoice)
              </h3>
              <p className="text-[11px] text-stone-500">
                Kiasi cha ankara na snapshot ya bei vinakokotolewa na seva pekee.
              </p>
            </div>

            {data.campaigns.length === 0 ? (
              <div className="p-4 rounded-xl bg-stone-50 border border-stone-200 text-xs text-stone-600">
                Akaunti yako haina kampeni iliyosajiliwa kwa sasa.
              </div>
            ) : (
              <form onSubmit={handleCreateInvoice} className="space-y-3.5">
                <div className="space-y-1">
                  <label className="text-xs font-bold text-stone-700">Chagua Kampeni Yako</label>
                  <select
                    value={selectedCampaignId}
                    onChange={(e) => {
                      const cId = e.target.value;
                      setSelectedCampaignId(cId);
                      const camp = data.campaigns.find((c) => c.campaignId === cId);
                      if (camp) {
                        const pkg = data.pricingConfig.fixedPackages.find(
                          (p) => p.placementId === camp.placementId && p.isActive
                        );
                        if (pkg) setSelectedPackageId(pkg.packageId);
                      }
                    }}
                    className="w-full text-xs px-3 py-2 rounded-xl border border-stone-300 bg-white"
                  >
                    {data.campaigns.map((c) => (
                      <option key={c.campaignId} value={c.campaignId}>
                        {c.campaignName} ({c.placementId} • Utawala: {c.governanceStatus} • Malipo:{' '}
                        {c.paymentStatus})
                      </option>
                    ))}
                  </select>
                </div>

                <div className="space-y-1">
                  <label className="text-xs font-bold text-stone-700">Mfumo wa Bei</label>
                  <select
                    value={selectedPricingModel}
                    onChange={(e) =>
                      setSelectedPricingModel(e.target.value as CampaignPricingModel)
                    }
                    className="w-full text-xs px-3 py-2 rounded-xl border border-stone-300 bg-white"
                  >
                    <option value="FIXED_PACKAGE">
                      FIXED_PACKAGE — Kifurushi cha Muda Maalum
                    </option>
                    <option value="CPM">
                      CPM — Gharama kwa Impressions 1,000 (Sandbox-Only)
                    </option>
                    <option value="CPC">CPC — Gharama kwa Kila Bofyo (Sandbox-Only)</option>
                  </select>
                </div>

                {selectedPricingModel === 'FIXED_PACKAGE' && (
                  <div className="space-y-1">
                    <label className="text-xs font-bold text-stone-700">Chagua Kifurushi</label>
                    <select
                      value={selectedPackageId}
                      onChange={(e) => setSelectedPackageId(e.target.value)}
                      className="w-full text-xs px-3 py-2 rounded-xl border border-stone-300 bg-white"
                    >
                      {data.pricingConfig.fixedPackages
                        .filter((p) => {
                          const camp = data.campaigns.find(
                            (c) => c.campaignId === selectedCampaignId
                          );
                          return !camp || p.placementId === camp.placementId;
                        })
                        .map((pkg) => (
                          <option key={pkg.packageId} value={pkg.packageId}>
                            {pkg.displayNameSw} — TZS {pkg.priceTzs.toLocaleString()}
                          </option>
                        ))}
                    </select>
                  </div>
                )}

                {selectedPricingModel === 'CPM' && (
                  <div className="space-y-1">
                    <label className="text-xs font-bold text-stone-700">
                      Idadi ya Impressions Zinazolengwa (Min: 1,000)
                    </label>
                    <input
                      type="number"
                      min={1000}
                      step={1000}
                      value={targetImpressions}
                      onChange={(e) => setTargetImpressions(Number(e.target.value))}
                      className="w-full text-xs px-3 py-2 rounded-xl border border-stone-300 font-mono"
                    />
                  </div>
                )}

                {selectedPricingModel === 'CPC' && (
                  <div className="space-y-1">
                    <label className="text-xs font-bold text-stone-700">
                      Idadi ya Clicks Zinazolengwa (Min: 10)
                    </label>
                    <input
                      type="number"
                      min={10}
                      step={10}
                      value={targetClicks}
                      onChange={(e) => setTargetClicks(Number(e.target.value))}
                      className="w-full text-xs px-3 py-2 rounded-xl border border-stone-300 font-mono"
                    />
                  </div>
                )}

                <button
                  type="submit"
                  disabled={creatingInvoice || !selectedCampaignId}
                  className="w-full py-2.5 px-4 rounded-xl bg-stone-900 text-white text-xs font-bold hover:bg-stone-800 disabled:opacity-50"
                >
                  {creatingInvoice ? 'Inaunda Ankara...' : 'Tengeneza Ankara ya Kampeni'}
                </button>
              </form>
            )}
          </div>
        </div>
      )}

      {/* Company Invoices Table */}
      {data && (
        <div className="bg-white rounded-2xl border border-stone-200 p-5 space-y-4">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-bold text-stone-900 flex items-center gap-2">
                <FileText className="w-4 h-4 text-stone-700" />
                Ankara na Oda za Kampuni Yako ({data.invoices.length})
              </h3>
              <p className="text-[11px] text-stone-500">
                Kila ankara huhifadhi toleo la bei (Price Snapshot) lililotumika wakati wa kuundwa.
              </p>
            </div>
          </div>

          {data.invoices.length === 0 ? (
            <div className="p-6 text-center text-xs text-stone-500 border border-dashed border-stone-200 rounded-xl">
              Hakuna ankara zilizoundwa kwa kampuni yako bado.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-stone-200 text-[11px] text-stone-500 uppercase">
                    <th className="py-2.5 px-3">Ankara / Oda</th>
                    <th className="py-2.5 px-3">Kampeni</th>
                    <th className="py-2.5 px-3">Mfumo &amp; Toleo la Bei</th>
                    <th className="py-2.5 px-3">Kiasi (TZS)</th>
                    <th className="py-2.5 px-3">Hali ya Malipo</th>
                    <th className="py-2.5 px-3">Mtoa Huduma / Ref</th>
                    <th className="py-2.5 px-3 text-right">Hatua</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {data.invoices.map((inv) => (
                    <tr key={inv.invoiceId} className="hover:bg-stone-50/70">
                      <td className="py-3 px-3">
                        <div className="font-mono font-bold text-stone-900">{inv.orderNumber}</div>
                        <div className="text-[11px] text-stone-500 font-mono">{inv.invoiceId}</div>
                      </td>
                      <td className="py-3 px-3">
                        <div className="font-bold text-stone-800">{inv.campaignName}</div>
                        <div className="text-[11px] text-stone-500">{inv.placementId}</div>
                      </td>
                      <td className="py-3 px-3">
                        <div className="font-semibold text-stone-800">
                          {inv.priceSnapshot.pricingModel} ({inv.priceSnapshot.versionTag})
                        </div>
                        <div className="text-[11px] text-stone-500">
                          {inv.priceSnapshot.packageNameSw || inv.priceSnapshot.packageId}
                        </div>
                        {inv.isSandboxTransaction && (
                          <span className="inline-block mt-0.5 text-[10px] font-mono px-1.5 py-0.2 bg-amber-100 text-amber-900 rounded">
                            SANDBOX_MODE
                          </span>
                        )}
                      </td>
                      <td className="py-3 px-3 font-mono font-bold text-stone-900">
                        TZS {inv.amountTzs.toLocaleString()}
                      </td>
                      <td className="py-3 px-3">{renderStatusBadge(inv.status)}</td>
                      <td className="py-3 px-3">
                        <div className="font-mono text-[11px] text-stone-700">
                          {inv.paymentProvider || '—'}
                        </div>
                        <div className="font-mono text-[10px] text-stone-500">
                          {inv.providerReference || inv.externalId}
                        </div>
                      </td>
                      <td className="py-3 px-3 text-right space-x-1.5">
                        {(inv.status === 'DRAFT' || inv.status === 'FAILED') && (
                          <button
                            onClick={() => setPayingInvoice(inv)}
                            className="px-2.5 py-1 rounded-lg bg-emerald-700 text-white text-[11px] font-bold hover:bg-emerald-800"
                          >
                            Lipa Sasa
                          </button>
                        )}
                        {inv.status === 'PENDING_PAYMENT' && (
                          <button
                            onClick={() => handlePollStatus(inv.invoiceId)}
                            className="px-2.5 py-1 rounded-lg bg-amber-600 text-white text-[11px] font-bold hover:bg-amber-700"
                          >
                            Hakiki Malipo
                          </button>
                        )}
                        {(inv.status === 'DRAFT' ||
                          inv.status === 'PENDING_PAYMENT' ||
                          inv.status === 'FAILED') && (
                          <button
                            onClick={() => handleCancelInvoice(inv.invoiceId)}
                            className="px-2 py-1 rounded-lg border border-stone-300 text-stone-700 text-[11px] hover:bg-stone-100"
                          >
                            Futa
                          </button>
                        )}
                        {inv.status === 'PAID' && (
                          <button
                            onClick={() => setReceiptInvoice(inv)}
                            className="px-2.5 py-1 rounded-lg border border-emerald-300 bg-emerald-50 text-emerald-900 text-[11px] font-bold hover:bg-emerald-100 inline-flex items-center gap-1"
                          >
                            <Receipt className="w-3 h-3" /> Risiti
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

      {/* Company Settlement & Accounting Ledger */}
      {data && (
        <div className="bg-white rounded-2xl border border-stone-200 p-5 space-y-3">
          <div className="flex items-center justify-between">
            <div>
              <h3 className="text-sm font-bold text-stone-900 flex items-center gap-2">
                <ShieldCheck className="w-4 h-4 text-emerald-700" />
                Daftari la Uhasibu wa Kampuni (Immutable Settlement Ledger)
              </h3>
              <p className="text-[11px] text-stone-500">
                {data.providerStatus.commercialSettlementPolicy.policyStatementSwahili}
              </p>
            </div>
          </div>

          {data.settlementLedger.length === 0 ? (
            <div className="p-4 text-center text-xs text-stone-500">
              Hakuna kumbukumbu za daftari la uhasibu kwa sasa.
            </div>
          ) : (
            <div className="overflow-x-auto">
              <table className="w-full text-left border-collapse text-xs">
                <thead>
                  <tr className="border-b border-stone-200 text-[11px] text-stone-500 uppercase">
                    <th className="py-2 px-3">Tarehe</th>
                    <th className="py-2 px-3">Aina ya Ingizo</th>
                    <th className="py-2 px-3">Oda</th>
                    <th className="py-2 px-3">Kiasi Ghafi (TZS)</th>
                    <th className="py-2 px-3">Hali ya Uhasibu</th>
                    <th className="py-2 px-3">Maelezo</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-stone-100">
                  {data.settlementLedger.map((entry) => (
                    <tr key={entry.ledgerEntryId}>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-stone-600">
                        {new Date(entry.createdAt).toLocaleString()}
                      </td>
                      <td className="py-2.5 px-3 font-mono font-bold text-stone-800">
                        {entry.entryType}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-stone-700">{entry.orderNumber}</td>
                      <td className="py-2.5 px-3 font-mono font-bold text-stone-900">
                        TZS {entry.grossAmountTzs.toLocaleString()}
                      </td>
                      <td className="py-2.5 px-3 font-mono text-[11px] text-stone-700">
                        {entry.settlementStatus}
                      </td>
                      <td className="py-2.5 px-3 text-stone-600">{entry.notes}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      {/* Payment Initiation Modal */}
      {payingInvoice && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-stone-200 max-w-md w-full p-5 space-y-4">
            <div className="flex items-center justify-between border-b border-stone-100 pb-3">
              <h4 className="text-sm font-bold text-stone-900 flex items-center gap-2">
                <CreditCard className="w-4 h-4 text-emerald-700" />
                Lipa Ankara {payingInvoice.orderNumber}
              </h4>
              <button
                onClick={() => setPayingInvoice(null)}
                className="text-xs text-stone-500 hover:text-stone-800"
              >
                Funga
              </button>
            </div>

            <div className="p-3 rounded-xl bg-stone-50 border border-stone-200 text-xs space-y-1">
              <div className="flex justify-between">
                <span className="text-stone-500">Kampeni:</span>
                <span className="font-bold text-stone-900">{payingInvoice.campaignName}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-stone-500">Kiasi cha Kulipa:</span>
                <span className="font-mono font-black text-emerald-800">
                  TZS {payingInvoice.amountTzs.toLocaleString()}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-stone-500">Mfumo wa Bei:</span>
                <span className="font-mono text-stone-700">
                  {payingInvoice.priceSnapshot.pricingModel} ({payingInvoice.priceSnapshot.versionTag})
                </span>
              </div>
            </div>

            <form onSubmit={handleInitiatePayment} className="space-y-3">
              <div className="space-y-1">
                <label className="text-xs font-bold text-stone-700 flex items-center gap-1">
                  <Phone className="w-3.5 h-3.5" /> Namba ya Simu ya Malipo (Tanzania)
                </label>
                <input
                  type="text"
                  value={customerPhone}
                  onChange={(e) => setCustomerPhone(e.target.value)}
                  placeholder="0754123456"
                  className="w-full text-xs px-3 py-2 rounded-xl border border-stone-300 font-mono"
                  required
                />
              </div>

              <div className="space-y-1">
                <label className="text-xs font-bold text-stone-700">Mtandao wa Simu</label>
                <select
                  value={providerNetwork}
                  onChange={(e) => setProviderNetwork(e.target.value)}
                  className="w-full text-xs px-3 py-2 rounded-xl border border-stone-300 bg-white"
                >
                  <option value="Mpesa">Vodacom M-Pesa</option>
                  <option value="Tigo">Mixx by Yas (Tigo Pesa)</option>
                  <option value="Airtel">Airtel Money</option>
                  <option value="Halopesa">Halopesa</option>
                </select>
              </div>

              <div className="p-2.5 rounded-xl bg-amber-50 border border-amber-200 text-[11px] text-amber-900 flex items-start gap-2">
                <Lock className="w-3.5 h-3.5 text-amber-700 shrink-0 mt-0.5" />
                <span>
                  Ankara itaingia kwenye hali ya <strong>PENDING_PAYMENT</strong> hadi uthibitisho
                  rasmi wa mtoa huduma utakapopokelewa na kuhakikiwa na seva.
                </span>
              </div>

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setPayingInvoice(null)}
                  className="px-3 py-2 rounded-xl border border-stone-300 text-xs text-stone-700"
                >
                  Ghairi
                </button>
                <button
                  type="submit"
                  disabled={submittingPayment}
                  className="px-4 py-2 rounded-xl bg-emerald-700 text-white text-xs font-bold hover:bg-emerald-800 disabled:opacity-50"
                >
                  {submittingPayment ? 'Inatuma Ombi...' : 'Tuma Ombi la Malipo'}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Official Receipt Modal */}
      {receiptInvoice && (
        <div className="fixed inset-0 z-50 bg-black/50 flex items-center justify-center p-4">
          <div className="bg-white rounded-2xl border border-stone-200 max-w-md w-full p-5 space-y-4">
            <div className="flex items-center justify-between border-b border-stone-100 pb-3">
              <h4 className="text-sm font-bold text-stone-900 flex items-center gap-2">
                <Receipt className="w-4 h-4 text-emerald-700" />
                Risiti Rasmi ya Malipo ({receiptInvoice.receiptNumber})
              </h4>
              <button
                onClick={() => setReceiptInvoice(null)}
                className="text-xs text-stone-500 hover:text-stone-800"
              >
                Funga
              </button>
            </div>

            <div className="p-4 rounded-xl bg-stone-50 border border-stone-200 space-y-2 text-xs">
              <div className="flex justify-between">
                <span className="text-stone-500">Namba ya Risiti:</span>
                <span className="font-mono font-bold text-stone-900">
                  {receiptInvoice.receiptNumber}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-stone-500">Namba ya Oda / Ankara:</span>
                <span className="font-mono font-bold text-stone-900">
                  {receiptInvoice.orderNumber}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-stone-500">Kampuni / Mtangazaji:</span>
                <span className="font-bold text-stone-900">{receiptInvoice.advertiserName}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-stone-500">Kampeni:</span>
                <span className="font-semibold text-stone-800">{receiptInvoice.campaignName}</span>
              </div>
              <div className="flex justify-between">
                <span className="text-stone-500">Kiasi Kilicholipwa:</span>
                <span className="font-mono font-black text-emerald-700">
                  TZS {receiptInvoice.amountTzs.toLocaleString()}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-stone-500">Toleo la Bei (Snapshot):</span>
                <span className="font-mono text-stone-700">
                  {receiptInvoice.priceSnapshot.versionTag} ({receiptInvoice.priceSnapshot.pricingModel})
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-stone-500">Kumbukumbu ya Mtoa Huduma:</span>
                <span className="font-mono text-stone-700">
                  {receiptInvoice.providerReference || receiptInvoice.externalId}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-stone-500">Imethibitishwa na:</span>
                <span className="font-mono text-stone-700">
                  {receiptInvoice.verifiedBySource}
                </span>
              </div>
              <div className="flex justify-between">
                <span className="text-stone-500">Tarehe ya Malipo:</span>
                <span className="font-mono text-stone-700">
                  {receiptInvoice.paidAt ? new Date(receiptInvoice.paidAt).toLocaleString() : '—'}
                </span>
              </div>
            </div>

            <div className="flex justify-end">
              <button
                onClick={() => setReceiptInvoice(null)}
                className="px-4 py-2 rounded-xl bg-stone-900 text-white text-xs font-bold"
              >
                Funga Risiti
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
