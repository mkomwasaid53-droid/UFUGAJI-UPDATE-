/**
 * Ufugaji Update — Daktari Mtaani Kwako V2.1
 * Phase 1C.1 — Step 3.3: Cold-Start Hydration & Safe Verification Authority Seeding
 *
 * Responsibilities (Server-Only):
 * 1. Builds canonical non-active verification authority seeds (`status: 'UNCONFIGURED'`,
 *    `officialReferenceUrl: null`) without inventing partnership claims or overriding admin decisions.
 * 2. Seeds missing `/verificationAuthorities/{authorityId}` documents idempotently
 *    (create-if-absent inside Firestore transaction).
 * 3. Hydrates authoritative `/verificationAuthorities` and `/professionals` collections
 *    using cursor pagination into the server registry runtime.
 * 4. Manages explicit registry readiness transitions:
 *    - `INITIALIZING` -> `READY` (after authoritative hydration succeeds)
 *    - `INITIALIZING` -> `UNAVAILABLE` (when Firestore Admin adapter is unavailable/unreachable)
 *    - `INITIALIZING` -> `HYDRATION_FAILED` (when hydration fails unexpectedly)
 * 5. Never reads `/professionalCredentials` or `/professionalUniqueRegistryKeys` into public
 *    runtime objects, never mutates stored professional records, never converts legacy records
 *    to `VERIFIED`, and never makes `DEMO_ARCHIVE` records public.
 */

import {
  DEFAULT_VERIFICATION_AUTHORITY_CONFIGS,
  evaluateProfessionalPublicEligibility
} from './daktariRegistryFoundation';
import {
  buildAuthoritativePublicDirectoryProjection,
  buildProjectionSyncInput
} from './daktariPublicProjectionService';
import type { DaktariRegistryBackendService } from './daktariRegistryBackendService';
import type {
  DaktariRegistryHydrationResult,
  DurableDaktariRegistryPersistenceContract,
  FirestoreTimestampValue,
  ProfessionalRegistryRecord,
  PublicDirectoryProfessionalDocument,
  PublicProjectionRebuildSummary,
  VerificationAuthorityConfig
} from '../types/daktari';

const DEFAULT_HYDRATION_PAGE_SIZE = 200;
const MAX_HYDRATION_PAGES = 1000;

/**
 * Canonical verification authority seed definitions for `/verificationAuthorities`.
 *
 * Strictly derived from existing canonical registry authority codes:
 * - Newly seeded authorities ALWAYS start as `'UNCONFIGURED'` (NEVER `'ACTIVE'`).
 * - `officialReferenceUrl` is strictly `null` (no fabricated government URLs or partnership claims).
 * - Category compatibility matches `DEFAULT_VERIFICATION_AUTHORITY_CONFIGS`.
 */
export const CANONICAL_VERIFICATION_AUTHORITY_SEEDS: readonly VerificationAuthorityConfig[] =
  Object.freeze(
    DEFAULT_VERIFICATION_AUTHORITY_CONFIGS.map((cfg) =>
      Object.freeze({
        ...cfg,
        applicableCategories: [...cfg.applicableCategories],
        officialReferenceUrl: null,
        status: 'UNCONFIGURED' as const,
        seededBySystem: true
      })
    )
  );

export interface HydrateDaktariRegistryOptions {
  service: DaktariRegistryBackendService;
  adapter: DurableDaktariRegistryPersistenceContract | null;
  pageSize?: number;
  seedAuthorities?: boolean;
  authoritySeeds?: readonly VerificationAuthorityConfig[];
  /**
   * Rebuilds `/publicDirectoryProfessionals` strictly from authoritative `/professionals`,
   * `/verificationAuthorities`, and point-checked accepted credentials without trusting any
   * pre-existing public projection documents. Defaults to `true`.
   */
  rebuildPublicProjections?: boolean;
  referenceTime?: FirestoreTimestampValue;
  logger?: (level: 'info' | 'warn', message: string) => void;
}

function isFirestoreUnavailabilityError(err: unknown): boolean {
  const codeNum = typeof (err as any)?.code === 'number' ? (err as any).code : null;
  const codeStr = typeof (err as any)?.code === 'string' ? (err as any).code.toLowerCase() : '';
  const errorCode =
    typeof (err as any)?.result?.errorCode === 'string'
      ? (err as any).result.errorCode
      : typeof (err as any)?.errorCode === 'string'
      ? (err as any).errorCode
      : '';
  const msg = typeof (err as any)?.message === 'string' ? (err as any).message.toLowerCase() : '';

  return (
    errorCode === 'PERSISTENCE_UNAVAILABLE' ||
    codeNum === 14 ||
    codeNum === 4 ||
    codeNum === 16 ||
    codeNum === 7 ||
    codeStr.includes('unavailable') ||
    codeStr.includes('deadline-exceeded') ||
    codeStr.includes('unauthenticated') ||
    codeStr.includes('permission-denied') ||
    msg.includes('could not load the default credentials') ||
    msg.includes('unavailable') ||
    msg.includes('econnrefused') ||
    msg.includes('etimedout')
  );
}

/**
 * Performs authoritative cold-start hydration of the Daktari Registry from Firestore Admin.
 *
 * Guarantees:
 * - Idempotent: running multiple times replaces internal caches atomically without creating
 *   duplicates or modifying stored Firestore records.
 * - Paginated: iterates cursor pages until all `/verificationAuthorities` and `/professionals`
 *   documents are loaded.
 * - Fail-closed: if adapter is unavailable or any page read fails, clears stale runtime data
 *   and transitions readiness to `'UNAVAILABLE'` or `'HYDRATION_FAILED'` without crashing the app.
 */
export async function hydrateDaktariRegistryFromFirestore(
  options: HydrateDaktariRegistryOptions
): Promise<DaktariRegistryHydrationResult> {
  const {
    service,
    adapter,
    pageSize = DEFAULT_HYDRATION_PAGE_SIZE,
    seedAuthorities = true,
    authoritySeeds = CANONICAL_VERIFICATION_AUTHORITY_SEEDS,
    rebuildPublicProjections = true,
    referenceTime,
    logger
  } = options;

  const log = (level: 'info' | 'warn', msg: string) => {
    if (logger) {
      logger(level, msg);
    } else if (level === 'warn') {
      console.warn(`[DaktariHydration] ${msg}`);
    } else {
      console.log(`[DaktariHydration] ${msg}`);
    }
  };

  // 1. Enter INITIALIZING state before touching Firestore
  service.setReadinessState('INITIALIZING', {
    reasonCode: 'HYDRATION_STARTED',
    message: 'Daftari la wataalamu linaanzisha upakiaji kutoka Firestore.',
    source: adapter && adapter.isReady() ? 'FIRESTORE_ADMIN' : 'NONE'
  });
  log('info', 'Registry readiness transition -> INITIALIZING (starting Firestore hydration).');

  // 2. Fail closed immediately if durable Firestore Admin adapter is unavailable
  if (
    !adapter ||
    !adapter.isReady() ||
    typeof adapter.listProfessionalsPaginated !== 'function' ||
    typeof adapter.listVerificationAuthoritiesPaginated !== 'function'
  ) {
    service.clearHydratedRuntimeState();
    service.setReadinessState('UNAVAILABLE', {
      reasonCode: 'PERSISTENCE_UNAVAILABLE',
      message: 'Firestore Admin persistence adapter haipatikani; daftari liko katika hali ya UNAVAILABLE.',
      source: 'NONE'
    });
    log('warn', 'Registry readiness transition -> UNAVAILABLE (Firestore Admin adapter not ready).');

    return {
      ok: false,
      state: 'UNAVAILABLE',
      hydratedProfessionalCount: 0,
      hydratedAuthorityCount: 0,
      professionalPagesRead: 0,
      authorityPagesRead: 0,
      seededAuthorityIds: [],
      existingAuthorityIds: [],
      hydratedAt: null,
      reasonCode: 'PERSISTENCE_UNAVAILABLE',
      message: 'Firestore Admin persistence adapter haipatikani.'
    };
  }

  let seededAuthorityIds: string[] = [];
  let existingAuthorityIds: string[] = [];
  let authorityPagesRead = 0;
  let professionalPagesRead = 0;

  try {
    // 3. Safe idempotent create-if-absent seeding of /verificationAuthorities
    if (seedAuthorities && typeof adapter.seedVerificationAuthoritiesIfAbsent === 'function') {
      const seedRes = await adapter.seedVerificationAuthoritiesIfAbsent(authoritySeeds);
      if (seedRes.ok === false) {
        const nextState =
          seedRes.errorCode === 'PERSISTENCE_UNAVAILABLE' ? 'UNAVAILABLE' : 'HYDRATION_FAILED';
        service.clearHydratedRuntimeState();
        service.setReadinessState(nextState, {
          reasonCode: seedRes.errorCode,
          message: seedRes.message,
          source: 'FIRESTORE_ADMIN'
        });
        log(
          'warn',
          `Registry readiness transition -> ${nextState} (authority seeding failed: ${seedRes.errorCode}).`
        );

        return {
          ok: false,
          state: nextState,
          hydratedProfessionalCount: 0,
          hydratedAuthorityCount: 0,
          professionalPagesRead: 0,
          authorityPagesRead: 0,
          seededAuthorityIds: [],
          existingAuthorityIds: [],
          hydratedAt: null,
          reasonCode: seedRes.errorCode,
          message: seedRes.message
        };
      }
      seededAuthorityIds = [...seedRes.createdAuthorityIds];
      existingAuthorityIds = [...seedRes.existingAuthorityIds];
    }

    // 4. Paginated read of authoritative /verificationAuthorities
    const hydratedAuthorities: VerificationAuthorityConfig[] = [];
    const seenAuthorityIds = new Set<string>();
    let authCursor: unknown = null;
    let authHasMore = true;

    while (authHasMore) {
      if (authorityPagesRead >= MAX_HYDRATION_PAGES) {
        throw new Error('HYDRATION_AUTHORITY_PAGINATION_LIMIT_EXCEEDED');
      }
      const page = await adapter.listVerificationAuthoritiesPaginated({
        pageSize,
        cursor: authCursor
      });
      authorityPagesRead += 1;
      for (const item of page.items) {
        if (item && typeof item.authorityId === 'string' && !seenAuthorityIds.has(item.authorityId)) {
          seenAuthorityIds.add(item.authorityId);
          hydratedAuthorities.push(item);
        }
      }
      authHasMore = Boolean(page.hasMore && page.nextCursor !== null && page.nextCursor !== undefined);
      authCursor = page.nextCursor;
    }

    // 5. Paginated read of authoritative /professionals (zero private credentials or unique key hashes)
    const hydratedProfessionals: ProfessionalRegistryRecord[] = [];
    const seenProfessionalIds = new Set<string>();
    let profCursor: unknown = null;
    let profHasMore = true;

    while (profHasMore) {
      if (professionalPagesRead >= MAX_HYDRATION_PAGES) {
        throw new Error('HYDRATION_PROFESSIONAL_PAGINATION_LIMIT_EXCEEDED');
      }
      const page = await adapter.listProfessionalsPaginated({
        pageSize,
        cursor: profCursor
      });
      professionalPagesRead += 1;
      for (const item of page.items) {
        if (
          item &&
          typeof item.professionalId === 'string' &&
          !seenProfessionalIds.has(item.professionalId)
        ) {
          seenProfessionalIds.add(item.professionalId);
          hydratedProfessionals.push(item);
        }
      }
      profHasMore = Boolean(page.hasMore && page.nextCursor !== null && page.nextCursor !== undefined);
      profCursor = page.nextCursor;
    }

    // 6. Rebuild public directory projections strictly from authoritative registry records
    //    and authority configurations (NEVER trusting pre-existing /publicDirectoryProfessionals docs).
    //    Never bulk-reads /professionalCredentials; performs targeted point checks ONLY for
    //    candidates that already pass all /professionals + /verificationAuthorities Option A gates.
    const hydratedAt = new Date().toISOString();
    const rebuiltProjections: PublicDirectoryProfessionalDocument[] = [];
    const eligibleProjectionIds = new Set<string>();
    let removedStaleCount = 0;
    let failedProjectionCount = 0;

    if (rebuildPublicProjections) {
      const authoritativePolicy = {
        authorities: hydratedAuthorities,
        requireAcceptedEvidence: true
      };

      for (const prof of hydratedProfessionals) {
        const baseEval = evaluateProfessionalPublicEligibility(prof, {
          referenceTime,
          policy: authoritativePolicy
        });

        let hasAcceptedEvidence = false;
        if (baseEval.eligible && typeof adapter.getCredentialsByProfessionalId === 'function') {
          const credDoc = await adapter.getCredentialsByProfessionalId(prof.professionalId);
          const credValidation = service.hasValidAcceptedCredentialEvidence(
            prof.professionalId,
            prof,
            {
              policy: authoritativePolicy,
              overrideCredentials: credDoc
            }
          );
          hasAcceptedEvidence = credValidation.valid;
        }

        const buildRes = buildAuthoritativePublicDirectoryProjection(prof, {
          hasAcceptedCredentialEvidence: hasAcceptedEvidence,
          referenceTime,
          policy: authoritativePolicy,
          nowIso: hydratedAt
        });

        if (typeof adapter.syncPublicDirectoryProjectionAtomically === 'function') {
          const syncRes = await adapter.syncPublicDirectoryProjectionAtomically(
            prof.professionalId,
            buildProjectionSyncInput(buildRes)
          );
          if (syncRes.ok === false) {
            failedProjectionCount += 1;
            const errObj: any = new Error(syncRes.message);
            errObj.errorCode = syncRes.errorCode;
            throw errObj;
          }
          if (syncRes.action === 'DELETED') {
            removedStaleCount += 1;
          }
        }

        if (buildRes.eligible) {
          rebuiltProjections.push(buildRes.projection);
          eligibleProjectionIds.add(prof.professionalId);
        }
      }

      // Purge any orphaned, forged, or stale projections whose professionalId is no longer
      // present in authoritative /professionals or is no longer eligible
      if (
        typeof adapter.listPublicDirectoryProjectionsPaginated === 'function' &&
        typeof adapter.syncPublicDirectoryProjectionAtomically === 'function'
      ) {
        let projCursor: unknown = null;
        let projHasMore = true;
        let projPagesRead = 0;

        while (projHasMore) {
          if (projPagesRead >= MAX_HYDRATION_PAGES) {
            throw new Error('HYDRATION_PROJECTION_PAGINATION_LIMIT_EXCEEDED');
          }
          const projPage = await adapter.listPublicDirectoryProjectionsPaginated({
            pageSize,
            cursor: projCursor
          });
          projPagesRead += 1;

          for (const existingProj of projPage.items) {
            const existingId = existingProj?.professionalId;
            if (!existingId || eligibleProjectionIds.has(existingId)) {
              continue;
            }
            const delRes = await adapter.syncPublicDirectoryProjectionAtomically(existingId, {
              action: 'DELETE',
              reasons: ['ORPHANED_OR_INELIGIBLE_PROJECTION']
            });
            if (delRes.ok === false) {
              failedProjectionCount += 1;
              const errObj: any = new Error(delRes.message);
              errObj.errorCode = delRes.errorCode;
              throw errObj;
            }
            if (delRes.action === 'DELETED') {
              removedStaleCount += 1;
            }
          }

          projHasMore = Boolean(
            projPage.hasMore && projPage.nextCursor !== null && projPage.nextCursor !== undefined
          );
          projCursor = projPage.nextCursor;
        }
      }
    }

    const publicProjectionRebuild: PublicProjectionRebuildSummary | null = rebuildPublicProjections
      ? {
          rebuiltEligibleCount: rebuiltProjections.length,
          removedStaleCount,
          failedCount: failedProjectionCount,
          rebuiltAt: hydratedAt
        }
      : null;

    // 7. Atomically replace hydrated runtime snapshot and announce READY
    service.applyAuthoritativeHydrationSnapshot({
      professionals: hydratedProfessionals,
      authorities: hydratedAuthorities,
      publicProjections: rebuiltProjections,
      hydratedAt
    });

    log(
      'info',
      `Registry readiness transition -> READY (professionals=${hydratedProfessionals.length}, authorities=${hydratedAuthorities.length}, publicProjections=${rebuiltProjections.length}, removedStale=${removedStaleCount}, seededNew=${seededAuthorityIds.length}).`
    );

    return {
      ok: true,
      state: 'READY',
      hydratedProfessionalCount: hydratedProfessionals.length,
      hydratedAuthorityCount: hydratedAuthorities.length,
      professionalPagesRead,
      authorityPagesRead,
      seededAuthorityIds,
      existingAuthorityIds,
      hydratedAt,
      reasonCode: 'HYDRATION_COMPLETED',
      message: 'Daftari la wataalamu limepakiwa kikamilifu kutoka Firestore.',
      publicProjectionRebuild
    };
  } catch (err) {
    const isUnavailable = isFirestoreUnavailabilityError(err);
    const nextState = isUnavailable ? 'UNAVAILABLE' : 'HYDRATION_FAILED';
    const reasonCode = isUnavailable ? 'PERSISTENCE_UNAVAILABLE' : 'HYDRATION_READ_FAILED';
    const safeMessage = isUnavailable
      ? 'Muunganisho wa Firestore Admin haupatikani wakati wa kupakia daftari.'
      : 'Imeshindwa kupakia rekodi za daftari kutoka Firestore (HYDRATION_FAILED).';

    // Clear stale runtime cache so no stale data can ever be served after failed hydration
    service.clearHydratedRuntimeState();
    service.setReadinessState(nextState, {
      reasonCode,
      message: safeMessage,
      source: 'FIRESTORE_ADMIN'
    });

    log('warn', `Registry readiness transition -> ${nextState} (reasonCode=${reasonCode}).`);

    return {
      ok: false,
      state: nextState,
      hydratedProfessionalCount: 0,
      hydratedAuthorityCount: 0,
      professionalPagesRead,
      authorityPagesRead,
      seededAuthorityIds,
      existingAuthorityIds,
      hydratedAt: null,
      reasonCode,
      message: safeMessage
    };
  }
}
