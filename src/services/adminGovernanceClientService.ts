/**
 * Ufugaji Update — Admin Governance Corrective
 * Frontend API Client for Server-Authoritative Multi-Admin Governance
 *
 * Security Invariants:
 * - Acquires ID tokens strictly from the live Firebase Auth SDK (`auth.authStateReady()` + `auth.currentUser.getIdToken()`).
 * - NEVER reads tokens from `localStorage` or `sessionStorage`.
 * - NEVER sends spoofed headers (`x-is-admin`, `x-user-role`, `x-user-id`, `x-user-email`).
 * - NEVER mutates `/users/{uid}` or `User.role`.
 */

import { auth } from '../lib/firebase';
import type {
  PlatformAdminAuditEvent,
  PlatformAdminGrantRecord,
  PlatformAdminLevel,
  PlatformAdminMeResponse
} from '../types/adminGovernance';

export interface AdminGovernanceApiError extends Error {
  status: number;
  code: string;
}

function createApiError(status: number, code: string, message: string): AdminGovernanceApiError {
  const err = new Error(message) as AdminGovernanceApiError;
  err.status = status;
  err.code = code;
  return err;
}

async function getGenuineFirebaseBearerToken(forceRefresh = false): Promise<string> {
  if (typeof (auth as any)?.authStateReady === 'function') {
    try {
      await (auth as any).authStateReady();
    } catch {
      // Fall through to currentUser check
    }
  }

  const user = auth?.currentUser;
  if (!user || typeof user.getIdToken !== 'function') {
    throw createApiError(
      401,
      'AUTH_SESSION_MISSING',
      'Uthibitisho halisi wa Firebase Auth unahitajika. Tafadhali ingia kwa barua pepe na nenosiri.'
    );
  }

  const token = await user.getIdToken(forceRefresh);
  if (!token || typeof token !== 'string' || token.startsWith('admin_mock_token_')) {
    throw createApiError(
      401,
      'TOKEN_ACQUISITION_FAILED',
      'Imeshindwa kupata tokeni halisi ya uthibitisho kutoka Firebase Auth.'
    );
  }
  return token;
}

async function fetchAdminGovernanceJson<T>(
  path: string,
  options: {
    method?: 'GET' | 'POST';
    body?: Record<string, unknown>;
    signal?: AbortSignal;
    allowSafeRetryOn401?: boolean;
  } = {}
): Promise<T> {
  const method = options.method || 'GET';
  const allowRetry = Boolean(options.allowSafeRetryOn401 && method === 'GET');

  const exec = async (forceRefresh: boolean): Promise<Response> => {
    const token = await getGenuineFirebaseBearerToken(forceRefresh);
    const headers: Record<string, string> = {
      Authorization: `Bearer ${token}`
    };
    if (options.body) {
      headers['Content-Type'] = 'application/json';
    }
    return fetch(path, {
      method,
      headers,
      body: options.body ? JSON.stringify(options.body) : undefined,
      signal: options.signal
    });
  };

  let res = await exec(false);
  if (res.status === 401 && allowRetry) {
    res = await exec(true);
  }

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw createApiError(
      res.status,
      String(data?.code || data?.errorCode || `HTTP_${res.status}`),
      String(data?.error || 'Ombi la usimamizi wa wasimamizi limeshindikana.')
    );
  }
  return data as T;
}

export interface AdminGrantsListResponse {
  ok: true;
  actorUid: string;
  actorAdminLevel: PlatformAdminLevel;
  actorIsSuperAdmin: boolean;
  activeSuperAdminCount: number;
  grants: PlatformAdminGrantRecord[];
}

export interface AdminAuditsListResponse {
  ok: true;
  audits: PlatformAdminAuditEvent[];
}

export interface AdminGrantMutationResponse {
  ok: true;
  grant: PlatformAdminGrantRecord;
  auditEvent: PlatformAdminAuditEvent;
  activeSuperAdminCount: number;
}

export const adminGovernanceClientService = {
  async fetchMyAdminStatus(options?: { signal?: AbortSignal }): Promise<PlatformAdminMeResponse> {
    return fetchAdminGovernanceJson<PlatformAdminMeResponse>('/api/admin/governance/me', {
      method: 'GET',
      signal: options?.signal,
      allowSafeRetryOn401: true
    });
  },

  async listGrants(options?: { signal?: AbortSignal }): Promise<AdminGrantsListResponse> {
    return fetchAdminGovernanceJson<AdminGrantsListResponse>('/api/admin/governance/grants', {
      method: 'GET',
      signal: options?.signal,
      allowSafeRetryOn401: true
    });
  },

  async listAudits(
    limit = 50,
    options?: { signal?: AbortSignal }
  ): Promise<AdminAuditsListResponse> {
    return fetchAdminGovernanceJson<AdminAuditsListResponse>(
      `/api/admin/governance/audits?limit=${encodeURIComponent(String(limit))}`,
      {
        method: 'GET',
        signal: options?.signal,
        allowSafeRetryOn401: true
      }
    );
  },

  async grantAdminAccess(input: {
    targetUid: string;
    adminLevel: PlatformAdminLevel;
    targetEmail?: string;
    targetDisplayName?: string;
    reason: string;
  }): Promise<AdminGrantMutationResponse> {
    return fetchAdminGovernanceJson<AdminGrantMutationResponse>('/api/admin/governance/grants', {
      method: 'POST',
      body: {
        targetUid: input.targetUid.trim(),
        adminLevel: input.adminLevel,
        targetEmail: input.targetEmail?.trim() || undefined,
        targetDisplayName: input.targetDisplayName?.trim() || undefined,
        reason: input.reason.trim()
      }
    });
  },

  async revokeAdminAccess(input: {
    targetUid: string;
    reason: string;
  }): Promise<AdminGrantMutationResponse> {
    return fetchAdminGovernanceJson<AdminGrantMutationResponse>(
      `/api/admin/governance/grants/${encodeURIComponent(input.targetUid.trim())}/revoke`,
      {
        method: 'POST',
        body: {
          reason: input.reason.trim()
        }
      }
    );
  }
};
