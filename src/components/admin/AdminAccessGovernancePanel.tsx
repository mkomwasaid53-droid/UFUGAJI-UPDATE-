import React, { useEffect, useState, useCallback } from 'react';
import {
  Shield,
  ShieldAlert,
  ShieldCheck,
  UserPlus,
  UserX,
  History,
  RefreshCw,
  Loader2,
  AlertCircle,
  CheckCircle2,
  Lock
} from 'lucide-react';
import { useAuth } from '../../context/AuthContext';
import { adminGovernanceClientService } from '../../services/adminGovernanceClientService';
import type {
  PlatformAdminAuditEvent,
  PlatformAdminGrantRecord,
  PlatformAdminLevel
} from '../../types/adminGovernance';

export interface AdminAccessGovernancePanelViewProps {
  actorUid: string | null;
  actorIsSuperAdmin: boolean;
  actorAdminLevel: PlatformAdminLevel | null;
  activeSuperAdminCount: number;
  grants: PlatformAdminGrantRecord[];
  audits: PlatformAdminAuditEvent[];
  isLoading: boolean;
  errorMsg: string | null;
  statusMsg: { text: string; isError?: boolean } | null;
  onRefresh: () => void;
  onGrantSubmit: (input: {
    targetUid: string;
    adminLevel: PlatformAdminLevel;
    targetEmail?: string;
    targetDisplayName?: string;
    reason: string;
  }) => Promise<void>;
  onRevokeSubmit: (input: { targetUid: string; reason: string }) => Promise<void>;
}

export const AdminAccessGovernancePanelView: React.FC<AdminAccessGovernancePanelViewProps> = ({
  actorUid,
  actorIsSuperAdmin,
  actorAdminLevel,
  activeSuperAdminCount,
  grants,
  audits,
  isLoading,
  errorMsg,
  statusMsg,
  onRefresh,
  onGrantSubmit,
  onRevokeSubmit
}) => {
  const [targetUid, setTargetUid] = useState('');
  const [targetEmail, setTargetEmail] = useState('');
  const [targetDisplayName, setTargetDisplayName] = useState('');
  const [grantLevel, setGrantLevel] = useState<PlatformAdminLevel>('ADMIN');
  const [grantReason, setGrantReason] = useState('');
  const [isGrantSubmitting, setIsGrantSubmitting] = useState(false);

  const [revokingUid, setRevokingUid] = useState<string | null>(null);
  const [revokeReason, setRevokeReason] = useState('');
  const [isRevokeSubmitting, setIsRevokeSubmitting] = useState(false);

  const handleGrant = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanedUid = targetUid.trim();
    if (!cleanedUid || cleanedUid === actorUid) return;
    if (grantReason.trim().length < 5) return;

    setIsGrantSubmitting(true);
    try {
      await onGrantSubmit({
        targetUid: cleanedUid,
        adminLevel: grantLevel,
        targetEmail: targetEmail.trim() || undefined,
        targetDisplayName: targetDisplayName.trim() || undefined,
        reason: grantReason.trim()
      });
      setTargetUid('');
      setTargetEmail('');
      setTargetDisplayName('');
      setGrantLevel('ADMIN');
      setGrantReason('');
    } finally {
      setIsGrantSubmitting(false);
    }
  };

  const handleConfirmRevoke = async (uidToRevoke: string) => {
    if (revokeReason.trim().length < 5) return;
    setIsRevokeSubmitting(true);
    try {
      await onRevokeSubmit({ targetUid: uidToRevoke, reason: revokeReason.trim() });
      setRevokingUid(null);
      setRevokeReason('');
    } finally {
      setIsRevokeSubmitting(false);
    }
  };

  const isSelfGrantAttempt = Boolean(actorUid && targetUid.trim() === actorUid);

  return (
    <div data-testid="admin-access-governance-panel" className="space-y-4">
      {/* Header Banner */}
      <div className="bg-stone-900 text-white rounded-2xl p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
        <div className="space-y-1">
          <div className="flex items-center gap-2 flex-wrap">
            <span className="p-1.5 rounded-lg bg-amber-500/20 text-amber-300 border border-amber-500/40">
              <ShieldCheck className="w-4 h-4" />
            </span>
            <h3 className="text-sm font-bold">Usimamizi wa Akaunti za Wasimamizi (Multi-Admin)</h3>
            <span className="text-[10px] font-bold px-2 py-0.5 rounded-full bg-stone-800 border border-stone-700 text-amber-300">
              Ngazi Yako: {actorAdminLevel || 'ADMIN'}
            </span>
          </div>
          <p className="text-xs text-stone-300 leading-relaxed">
            Mamlaka ya wasimamizi huhifadhiwa pekee kwenye seva (<code>/platformAdminGrants</code>) kwa Firebase Auth UID bila kubadili cheo cha kawaida cha mfugaji (<code>User.role</code>).
          </p>
        </div>

        <button
          type="button"
          onClick={onRefresh}
          disabled={isLoading}
          className="px-3 py-1.5 rounded-xl bg-stone-800 hover:bg-stone-700 disabled:opacity-50 text-xs font-semibold flex items-center gap-1.5 transition-colors cursor-pointer self-start sm:self-center min-h-[38px]"
        >
          <RefreshCw className={`w-3.5 h-3.5 ${isLoading ? 'animate-spin' : ''}`} />
          <span>Pakia Upya</span>
        </button>
      </div>

      {/* Feedback Banners */}
      {statusMsg && (
        <div
          role={statusMsg.isError ? 'alert' : 'status'}
          className={`p-3 rounded-xl text-xs flex items-center gap-2 border ${
            statusMsg.isError
              ? 'bg-red-50 text-red-800 border-red-200'
              : 'bg-emerald-50 text-emerald-900 border-emerald-200'
          }`}
        >
          {statusMsg.isError ? (
            <AlertCircle className="w-4 h-4 shrink-0" />
          ) : (
            <CheckCircle2 className="w-4 h-4 text-emerald-700 shrink-0" />
          )}
          <span>{statusMsg.text}</span>
        </div>
      )}

      {errorMsg && (
        <div
          role="alert"
          className="p-3.5 rounded-xl bg-red-50 border border-red-200 text-red-800 text-xs flex items-start gap-2"
        >
          <ShieldAlert className="w-4 h-4 shrink-0 mt-0.5" />
          <span>{errorMsg}</span>
        </div>
      )}

      {/* Grant Admin Form (SUPER_ADMIN only) */}
      {actorIsSuperAdmin ? (
        <form
          onSubmit={handleGrant}
          data-testid="admin-grant-form"
          className="bg-white border border-stone-200 rounded-2xl p-4 space-y-3 shadow-2xs"
        >
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <UserPlus className="w-4 h-4 text-emerald-700" />
              <h4 className="text-xs font-bold text-stone-900 uppercase tracking-wide">
                Ongeza Msimamizi Mpya (Grant Admin Access)
              </h4>
            </div>
            <span className="text-[11px] font-semibold text-stone-500">
              SUPER_ADMIN Hai: <strong className="text-stone-900">{activeSuperAdminCount}</strong>
            </span>
          </div>

          <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
            <div>
              <label htmlFor="admin-grant-uid" className="block text-[11px] font-semibold text-stone-700 mb-1">
                Firebase Auth UID ya Mtumiaji *
              </label>
              <input
                id="admin-grant-uid"
                type="text"
                required
                value={targetUid}
                onChange={(e) => setTargetUid(e.target.value)}
                placeholder="Mfano: xY9aBc123..."
                className="w-full px-3 py-2 text-xs bg-stone-50 border border-stone-300 rounded-xl text-stone-900 focus:outline-none focus:ring-2 focus:ring-emerald-600"
              />
            </div>

            <div>
              <label htmlFor="admin-grant-level" className="block text-[11px] font-semibold text-stone-700 mb-1">
                Ngazi ya Mamlaka *
              </label>
              <select
                id="admin-grant-level"
                value={grantLevel}
                onChange={(e) => setGrantLevel(e.target.value as PlatformAdminLevel)}
                className="w-full px-3 py-2 text-xs bg-stone-50 border border-stone-300 rounded-xl text-stone-900 focus:outline-none focus:ring-2 focus:ring-emerald-600"
              >
                <option value="ADMIN">ADMIN (Usimamizi wa Kawaida)</option>
                <option value="SUPER_ADMIN">SUPER_ADMIN (Anaweza Kutoa/Kuondoa Wasimamizi)</option>
              </select>
            </div>

            <div>
              <label htmlFor="admin-grant-email" className="block text-[11px] font-semibold text-stone-700 mb-1">
                Barua Pepe (Hiari — kwa kumbukumbu)
              </label>
              <input
                id="admin-grant-email"
                type="email"
                value={targetEmail}
                onChange={(e) => setTargetEmail(e.target.value)}
                placeholder="msimamizi2@ufugaji.tz"
                className="w-full px-3 py-2 text-xs bg-stone-50 border border-stone-300 rounded-xl text-stone-900 focus:outline-none focus:ring-2 focus:ring-emerald-600"
              />
            </div>

            <div>
              <label htmlFor="admin-grant-name" className="block text-[11px] font-semibold text-stone-700 mb-1">
                Jina la Utambulisho (Hiari)
              </label>
              <input
                id="admin-grant-name"
                type="text"
                value={targetDisplayName}
                onChange={(e) => setTargetDisplayName(e.target.value)}
                placeholder="Mfano: Neema Msimamizi"
                className="w-full px-3 py-2 text-xs bg-stone-50 border border-stone-300 rounded-xl text-stone-900 focus:outline-none focus:ring-2 focus:ring-emerald-600"
              />
            </div>
          </div>

          <div>
            <label htmlFor="admin-grant-reason" className="block text-[11px] font-semibold text-stone-700 mb-1">
              Sababu ya Kutoa Mamlaka (Angalau herufi 5) *
            </label>
            <input
              id="admin-grant-reason"
              type="text"
              required
              minLength={5}
              value={grantReason}
              onChange={(e) => setGrantReason(e.target.value)}
              placeholder="Mfano: Msimamizi wa uhakiki wa madaktari kanda ya Kaskazini"
              className="w-full px-3 py-2 text-xs bg-stone-50 border border-stone-300 rounded-xl text-stone-900 focus:outline-none focus:ring-2 focus:ring-emerald-600"
            />
          </div>

          {isSelfGrantAttempt && (
            <p className="text-[11px] text-red-700 font-semibold">
              Huruhusiwi kujipa au kujibadilishia mamlaka ya msimamizi mwenyewe.
            </p>
          )}

          <button
            type="submit"
            disabled={isGrantSubmitting || isSelfGrantAttempt || !targetUid.trim() || grantReason.trim().length < 5}
            className="px-4 py-2.5 bg-emerald-700 hover:bg-emerald-800 disabled:opacity-50 text-white font-bold text-xs rounded-xl inline-flex items-center gap-1.5 transition-colors cursor-pointer min-h-[40px]"
          >
            {isGrantSubmitting ? <Loader2 className="w-3.5 h-3.5 animate-spin" /> : <UserPlus className="w-3.5 h-3.5" />}
            <span>Toa Mamlaka ya Msimamizi</span>
          </button>
        </form>
      ) : (
        <div
          data-testid="admin-super-admin-only-notice"
          className="p-3.5 rounded-xl bg-amber-50 border border-amber-200 text-amber-900 text-xs flex items-start gap-2"
        >
          <Lock className="w-4 h-4 shrink-0 mt-0.5 text-amber-700" />
          <span>
            Umeingia kama <strong>ADMIN</strong>. Unaweza kuona orodha na kumbukumbu za wasimamizi, lakini <strong>SUPER_ADMIN</strong> pekee ndiye anayeweza kutoa au kuondoa mamlaka ya wasimamizi.
          </span>
        </div>
      )}

      {/* Authorized & Revoked Admin Accounts List */}
      <div className="bg-white border border-stone-200 rounded-2xl p-4 space-y-3 shadow-2xs">
        <div className="flex items-center justify-between">
          <h4 className="text-xs font-bold text-stone-900 uppercase tracking-wide flex items-center gap-1.5">
            <Shield className="w-4 h-4 text-amber-700" />
            <span>Orodha ya Wasimamizi ({grants.length})</span>
          </h4>
        </div>

        {isLoading ? (
          <div className="py-6 flex flex-col items-center justify-center gap-2 text-stone-500">
            <Loader2 className="w-5 h-5 animate-spin text-emerald-700" />
            <span className="text-xs">Inapakia mamlaka za wasimamizi...</span>
          </div>
        ) : grants.length === 0 ? (
          <p className="text-xs text-stone-500 py-4 text-center">
            Hakuna rekodi za wasimamizi zilizopatikana kwenye <code>/platformAdminGrants</code> bado.
          </p>
        ) : (
          <div className="divide-y divide-stone-100 space-y-2.5">
            {grants.map((g) => {
              const isSelf = actorUid === g.uid;
              const isLastSuperAdmin =
                g.status === 'ACTIVE' && g.adminLevel === 'SUPER_ADMIN' && activeSuperAdminCount <= 1;
              const canRevoke = actorIsSuperAdmin && g.status === 'ACTIVE' && !isSelf && !isLastSuperAdmin;

              return (
                <div key={g.uid} className="pt-2.5 first:pt-0 space-y-2">
                  <div className="flex items-start justify-between gap-2 flex-wrap">
                    <div className="space-y-0.5">
                      <div className="flex items-center gap-1.5 flex-wrap">
                        <span className="text-xs font-bold text-stone-900">
                          {g.displayName || g.email || g.uid}
                        </span>
                        {isSelf && (
                          <span className="text-[10px] px-1.5 py-0.5 rounded bg-stone-100 text-stone-600 font-semibold">
                            Wewe
                          </span>
                        )}
                        <span
                          className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                            g.adminLevel === 'SUPER_ADMIN'
                              ? 'bg-amber-100 text-amber-900 border-amber-300'
                              : 'bg-blue-100 text-blue-900 border-blue-300'
                          }`}
                        >
                          {g.adminLevel}
                        </span>
                        <span
                          className={`text-[10px] font-bold px-2 py-0.5 rounded-full border ${
                            g.status === 'ACTIVE'
                              ? 'bg-emerald-100 text-emerald-900 border-emerald-300'
                              : 'bg-red-100 text-red-900 border-red-300'
                          }`}
                        >
                          {g.status === 'ACTIVE' ? 'HAI (ACTIVE)' : 'IMEONDOLEWA (REVOKED)'}
                        </span>
                      </div>
                      <p className="text-[11px] text-stone-600 font-mono">UID: {g.uid}</p>
                      {g.email && <p className="text-[11px] text-stone-500">{g.email}</p>}
                      <p className="text-[10px] text-stone-400">
                        Ilipewa na: {g.grantedByUid} | {new Date(g.grantedAt).toLocaleString()}
                      </p>
                      {g.status === 'REVOKED' && g.revokeReason && (
                        <p className="text-[11px] text-red-700">
                          Sababu ya kuondolewa: {g.revokeReason} (na {g.revokedByUid})
                        </p>
                      )}
                    </div>

                    <div className="flex items-center gap-2">
                      {isLastSuperAdmin && (
                        <span className="text-[10px] font-semibold px-2 py-1 rounded-lg bg-amber-50 text-amber-800 border border-amber-200">
                          SUPER_ADMIN Pekee (Imelindwa)
                        </span>
                      )}
                      {canRevoke && revokingUid !== g.uid && (
                        <button
                          type="button"
                          onClick={() => {
                            setRevokingUid(g.uid);
                            setRevokeReason('');
                          }}
                          className="px-2.5 py-1.5 rounded-xl bg-red-50 hover:bg-red-100 text-red-700 border border-red-200 text-[11px] font-bold inline-flex items-center gap-1 cursor-pointer"
                        >
                          <UserX className="w-3.5 h-3.5" />
                          <span>Ondoa Mamlaka</span>
                        </button>
                      )}
                    </div>
                  </div>

                  {revokingUid === g.uid && (
                    <div className="p-3 bg-red-50/70 border border-red-200 rounded-xl space-y-2">
                      <label className="block text-[11px] font-bold text-red-900">
                        Sababu ya kuondoa mamlaka ya {g.uid} (Lazima, angalau herufi 5):
                      </label>
                      <input
                        type="text"
                        value={revokeReason}
                        onChange={(e) => setRevokeReason(e.target.value)}
                        placeholder="Mfano: Mabadiliko ya majukumu ya timu ya usimamizi"
                        className="w-full px-3 py-2 text-xs bg-white border border-red-300 rounded-lg text-stone-900"
                      />
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={isRevokeSubmitting || revokeReason.trim().length < 5}
                          onClick={() => handleConfirmRevoke(g.uid)}
                          className="px-3 py-1.5 rounded-lg bg-red-700 hover:bg-red-800 disabled:opacity-50 text-white text-[11px] font-bold cursor-pointer"
                        >
                          {isRevokeSubmitting ? 'Inaondoa...' : 'Thibitisha Kuondoa'}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setRevokingUid(null);
                            setRevokeReason('');
                          }}
                          className="px-3 py-1.5 rounded-lg bg-white border border-stone-300 text-stone-700 text-[11px] font-semibold cursor-pointer"
                        >
                          Ghairi
                        </button>
                      </div>
                    </div>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Append-Only Grant / Revocation Audit History */}
      <div className="bg-white border border-stone-200 rounded-2xl p-4 space-y-3 shadow-2xs">
        <h4 className="text-xs font-bold text-stone-900 uppercase tracking-wide flex items-center gap-1.5">
          <History className="w-4 h-4 text-stone-600" />
          <span>Kumbukumbu za Utoaji &amp; Uondoaji wa Mamlaka ({audits.length})</span>
        </h4>

        {audits.length === 0 ? (
          <p className="text-xs text-stone-500">Hakuna matukio ya ukaguzi yaliyorekodiwa bado.</p>
        ) : (
          <div className="space-y-2 max-h-64 overflow-y-auto pr-1">
            {audits.map((evt) => (
              <div
                key={evt.auditId}
                className="p-2.5 rounded-xl bg-stone-50 border border-stone-200/80 text-[11px] space-y-0.5"
              >
                <div className="flex items-center justify-between gap-2 flex-wrap">
                  <span className="font-bold text-stone-900">{evt.action}</span>
                  <span className="text-[10px] text-stone-500">
                    {new Date(evt.createdAt).toLocaleString()}
                  </span>
                </div>
                <p className="text-stone-700">
                  Lengo: <code className="font-mono">{evt.targetUid}</code> | Mtekelezaji:{' '}
                  <code className="font-mono">{evt.actorUid}</code>
                </p>
                <p className="text-stone-600">
                  Hali: {evt.previousStatus} → <strong>{evt.newStatus}</strong>
                  {evt.newAdminLevel ? ` (${evt.newAdminLevel})` : ''}
                </p>
                <p className="text-stone-500">Sababu: {evt.reason}</p>
              </div>
            ))}
          </div>
        )}
      </div>
    </div>
  );
};

export const AdminAccessGovernancePanel: React.FC = () => {
  const { currentUser, isSuperAdmin, adminLevel } = useAuth();
  const [grants, setGrants] = useState<PlatformAdminGrantRecord[]>([]);
  const [audits, setAudits] = useState<PlatformAdminAuditEvent[]>([]);
  const [activeSuperAdminCount, setActiveSuperAdminCount] = useState<number>(0);
  const [serverActorIsSuperAdmin, setServerActorIsSuperAdmin] = useState<boolean>(isSuperAdmin);
  const [serverActorLevel, setServerActorLevel] = useState<PlatformAdminLevel | null>(adminLevel);
  const [isLoading, setIsLoading] = useState<boolean>(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [statusMsg, setStatusMsg] = useState<{ text: string; isError?: boolean } | null>(null);

  const loadData = useCallback(async () => {
    setIsLoading(true);
    setErrorMsg(null);
    try {
      const [grantsRes, auditsRes] = await Promise.all([
        adminGovernanceClientService.listGrants(),
        adminGovernanceClientService.listAudits(50)
      ]);
      setGrants(grantsRes.grants);
      setActiveSuperAdminCount(grantsRes.activeSuperAdminCount);
      setServerActorIsSuperAdmin(grantsRes.actorIsSuperAdmin);
      setServerActorLevel(grantsRes.actorAdminLevel);
      setAudits(auditsRes.audits);
    } catch (err: any) {
      setErrorMsg(err?.message || 'Imeshindwa kupakia orodha ya wasimamizi.');
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    loadData();
  }, [loadData]);

  const handleGrant = async (input: {
    targetUid: string;
    adminLevel: PlatformAdminLevel;
    targetEmail?: string;
    targetDisplayName?: string;
    reason: string;
  }) => {
    setStatusMsg(null);
    try {
      const res = await adminGovernanceClientService.grantAdminAccess(input);
      setStatusMsg({
        text: `Mamlaka ya ${res.grant.adminLevel} yametolewa kwa UID ${res.grant.uid}.`
      });
      await loadData();
    } catch (err: any) {
      setStatusMsg({
        text: err?.message || 'Imeshindwa kutoa mamlaka ya msimamizi.',
        isError: true
      });
    }
  };

  const handleRevoke = async (input: { targetUid: string; reason: string }) => {
    setStatusMsg(null);
    try {
      const res = await adminGovernanceClientService.revokeAdminAccess(input);
      setStatusMsg({
        text: `Mamlaka ya msimamizi kwa UID ${res.grant.uid} yameondolewa.`
      });
      await loadData();
    } catch (err: any) {
      setStatusMsg({
        text: err?.message || 'Imeshindwa kuondoa mamlaka ya msimamizi.',
        isError: true
      });
    }
  };

  return (
    <AdminAccessGovernancePanelView
      actorUid={currentUser?.uid ?? null}
      actorIsSuperAdmin={serverActorIsSuperAdmin}
      actorAdminLevel={serverActorLevel}
      activeSuperAdminCount={activeSuperAdminCount}
      grants={grants}
      audits={audits}
      isLoading={isLoading}
      errorMsg={errorMsg}
      statusMsg={statusMsg}
      onRefresh={loadData}
      onGrantSubmit={handleGrant}
      onRevokeSubmit={handleRevoke}
    />
  );
};
