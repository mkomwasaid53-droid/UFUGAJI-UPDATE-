import React from 'react';
import { useNavigate } from 'react-router-dom';
import { Stethoscope, ArrowRight, AlertTriangle, Lock } from 'lucide-react';
import { AiDoctorAction } from '../../types/aiDoctorAction';
import {
  GENERIC_DAKTARI_CTA_LABEL,
  GENERIC_DAKTARI_DIRECTORY_ROUTE,
  GENERIC_DAKTARI_EMERGENCY_SUBTEXT,
  GENERIC_DAKTARI_STANDARD_SUBTEXT,
  sanitizeDoctorActionForFrontend
} from '../../utils/aiHistorySanitizer';

interface AiDoctorActionCtaProps {
  action: AiDoctorAction;
  onActionClick?: (action: AiDoctorAction) => void;
}

/**
 * V2.1 AI–Daktari Policy (DIRECTORY_HANDOFF_ONLY)
 *
 * Strictly renders a single generic directory handoff CTA to `/daktari`.
 * Never renders individual doctor cards, doctor names, photos, locations,
 * phone/WhatsApp links, doctor profiles, matched-doctor counts, or verification claims.
 */
export const AiDoctorActionCta: React.FC<AiDoctorActionCtaProps> = ({
  action,
  onActionClick
}) => {
  const navigate = useNavigate();

  const safeAction = sanitizeDoctorActionForFrontend(action);
  if (!safeAction) {
    return null;
  }

  const isEmergency =
    safeAction.reason === 'EMERGENCY_DETECTED' ||
    safeAction.filters?.emergency === true;

  const handleNavigate = () => {
    const normalizedAction: AiDoctorAction = {
      ...safeAction,
      label: GENERIC_DAKTARI_CTA_LABEL,
      destination: GENERIC_DAKTARI_DIRECTORY_ROUTE
    };

    if (onActionClick) {
      onActionClick(normalizedAction);
      return;
    }

    navigate(GENERIC_DAKTARI_DIRECTORY_ROUTE);
  };

  return (
    <div
      data-testid="ai-doctor-directory-handoff-cta"
      className={`mt-3 p-3.5 sm:p-4 rounded-2xl border transition-all ${
        isEmergency
          ? 'bg-red-50/70 border-red-200/90 text-red-950 shadow-2xs'
          : 'bg-emerald-50/60 border-emerald-200/90 text-emerald-950 shadow-2xs'
      }`}
    >
      <div className="flex items-start justify-between gap-2 pb-2">
        <div className="flex items-center gap-2">
          <div
            className={`w-7 h-7 rounded-xl flex items-center justify-center shrink-0 ${
              isEmergency
                ? 'bg-red-100 text-red-700'
                : 'bg-emerald-100 text-emerald-800'
            }`}
          >
            {isEmergency ? (
              <AlertTriangle className="w-4 h-4 text-red-600" />
            ) : (
              <Stethoscope className="w-4 h-4 text-emerald-700" />
            )}
          </div>
          <div>
            <h4 className="text-xs sm:text-sm font-bold leading-tight flex items-center gap-1.5">
              <span>{isEmergency ? 'Hali ya Dharura ya Mifugo' : 'Daktari Mtaani Kwako'}</span>
            </h4>
            <p className="text-[11px] text-stone-700 leading-tight pt-0.5">
              {isEmergency
                ? GENERIC_DAKTARI_EMERGENCY_SUBTEXT
                : GENERIC_DAKTARI_STANDARD_SUBTEXT}
            </p>
          </div>
        </div>

        <span
          className={`text-[10px] font-bold uppercase tracking-wider px-2 py-0.5 rounded-md border shrink-0 ${
            isEmergency
              ? 'bg-red-100 text-red-800 border-red-300'
              : 'bg-emerald-100 text-emerald-800 border-emerald-300'
          }`}
        >
          {isEmergency ? 'Dharura' : 'Orodha Rasmi'}
        </span>
      </div>

      <div className="pt-2 flex flex-col sm:flex-row items-stretch sm:items-center justify-between gap-2">
        <button
          type="button"
          onClick={handleNavigate}
          data-destination={GENERIC_DAKTARI_DIRECTORY_ROUTE}
          className={`px-4 py-2.5 rounded-xl font-bold text-xs flex items-center justify-center gap-2 shadow-2xs transition-colors cursor-pointer min-h-[40px] ${
            isEmergency
              ? 'bg-red-600 hover:bg-red-700 active:bg-red-800 text-white'
              : 'bg-emerald-700 hover:bg-emerald-800 active:bg-emerald-900 text-white'
          }`}
        >
          <Stethoscope className="w-3.5 h-3.5" />
          <span>{GENERIC_DAKTARI_CTA_LABEL}</span>
          <ArrowRight className="w-3.5 h-3.5 ml-0.5" />
        </button>

        <div className="flex items-center gap-1 text-[10px] text-stone-500 justify-center sm:justify-end">
          <Lock className="w-3 h-3 text-stone-400 shrink-0" />
          <span>Vinjari na chagua mtaalamu mwenyewe kupitia Daktari Mtaani Kwako.</span>
        </div>
      </div>
    </div>
  );
};
