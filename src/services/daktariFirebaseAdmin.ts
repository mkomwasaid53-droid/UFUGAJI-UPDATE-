/**
 * Ufugaji Update — Daktari Mtaani Kwako V2.1
 * Phase 1C.1 — Step 3.2: Server-Only Firebase Admin Singleton (App + Firestore)
 *
 * Responsibilities:
 * 1. Maintains ONE shared Firebase Admin SDK singleton App across server modules
 *    (reused by both Firebase Admin Auth and Firebase Admin Firestore).
 * 2. Initializes Firebase Admin Firestore (`firebase-admin/firestore`) using
 *    Application Default Credentials (ADC) or Firestore Emulator when configured.
 * 3. Fails closed when required project configuration or Admin credentials are missing.
 *
 * Security & Architecture Invariants:
 * - Strictly server-only (`firebase-admin/app` and `firebase-admin/firestore` ONLY).
 * - Never imports Firebase Web Client SDK (`firebase/app` or `firebase/firestore`).
 * - Never embeds service-account private keys, fake credentials, or fallback credentials.
 * - Never claims live ADC connectivity without configured environment credentials.
 */

import fs from 'node:fs';
import path from 'node:path';
import {
  initializeApp as initFirebaseAdminApp,
  getApps as getFirebaseAdminApps,
  getApp as getFirebaseAdminApp,
  type App as FirebaseAdminApp
} from 'firebase-admin/app';
import {
  getFirestore as getFirebaseAdminFirestore,
  type Firestore as FirebaseAdminFirestore
} from 'firebase-admin/firestore';

export type FirebaseAdminFirestoreMode =
  | 'EMULATOR'
  | 'ADC_CREDENTIALS_FILE'
  | 'CLOUD_RUNTIME_ADC'
  | 'UNAVAILABLE';

export interface FirebaseAdminReadinessResult {
  ready: boolean;
  mode: FirebaseAdminFirestoreMode;
  projectId: string | null;
  databaseId: string | null;
  reasonCode: string;
  message: string;
}

export type FirebaseAdminFirestoreInitResult =
  | {
      available: true;
      mode: Exclude<FirebaseAdminFirestoreMode, 'UNAVAILABLE'>;
      app: FirebaseAdminApp;
      firestore: FirebaseAdminFirestore;
      projectId: string;
      databaseId: string | null;
      reusedExistingApp: boolean;
    }
  | {
      available: false;
      mode: 'UNAVAILABLE';
      app: null;
      firestore: null;
      projectId: string | null;
      databaseId: string | null;
      reasonCode: string;
      message: string;
    };

export interface FirebaseAdminConfigResolutionOptions {
  env?: NodeJS.ProcessEnv;
  cwd?: string;
  existsSync?: (filePath: string) => boolean;
  readFileSync?: (filePath: string, encoding: BufferEncoding) => string;
}

let cachedFirestoreInstance: FirebaseAdminFirestore | null = null;
let cachedFirestoreProjectId: string | null = null;
let cachedFirestoreDatabaseId: string | null = null;

/**
 * Resolves configured Firebase projectId from server environment variables or
 * server-side `firebase-applet-config.json` (never hardcoded secrets).
 */
export function resolveConfiguredFirebaseProjectId(
  options?: FirebaseAdminConfigResolutionOptions
): string | null {
  const env = options?.env ?? process.env;
  const fromEnv =
    env.FIREBASE_PROJECT_ID || env.GCLOUD_PROJECT || env.GOOGLE_CLOUD_PROJECT;
  if (typeof fromEnv === 'string' && fromEnv.trim()) {
    return fromEnv.trim();
  }

  try {
    const baseDir = options?.cwd ?? process.cwd();
    const exists = options?.existsSync ?? fs.existsSync;
    const readFile = options?.readFileSync ?? fs.readFileSync;
    const cfgPath = path.join(baseDir, 'firebase-applet-config.json');
    if (exists(cfgPath)) {
      const parsed = JSON.parse(readFile(cfgPath, 'utf8'));
      if (parsed && typeof parsed.projectId === 'string' && parsed.projectId.trim()) {
        return parsed.projectId.trim();
      }
    }
  } catch {
    // Fail closed if config JSON cannot be parsed
  }

  return null;
}

/**
 * Resolves optional named Firestore database ID (returns null for default database).
 */
export function resolveConfiguredFirestoreDatabaseId(
  options?: FirebaseAdminConfigResolutionOptions
): string | null {
  const env = options?.env ?? process.env;
  const envDbId = env.FIREBASE_FIRESTORE_DATABASE_ID;
  if (typeof envDbId === 'string' && envDbId.trim() && envDbId.trim() !== '(default)') {
    return envDbId.trim();
  }

  try {
    const baseDir = options?.cwd ?? process.cwd();
    const exists = options?.existsSync ?? fs.existsSync;
    const readFile = options?.readFileSync ?? fs.readFileSync;
    const cfgPath = path.join(baseDir, 'firebase-applet-config.json');
    if (exists(cfgPath)) {
      const parsed = JSON.parse(readFile(cfgPath, 'utf8'));
      if (
        parsed &&
        typeof parsed.firestoreDatabaseId === 'string' &&
        parsed.firestoreDatabaseId.trim() &&
        parsed.firestoreDatabaseId.trim() !== '(default)'
      ) {
        return parsed.firestoreDatabaseId.trim();
      }
    }
  } catch {
    // Ignore optional config errors; default database remains null
  }

  return null;
}

/**
 * Determines whether Firebase Admin Firestore has valid runtime configuration
 * (Emulator, ADC credentials file, or explicitly bound Cloud Run/GCP ADC runtime).
 *
 * Fail-closed design:
 * - Never falls back to fake/placeholder credentials.
 * - Never assumes a sandbox container with `K_SERVICE` alone has live Firestore ADC
 *   access unless project-bound Cloud Run env (`GOOGLE_CLOUD_PROJECT`/`GCLOUD_PROJECT`/
 *   `FIREBASE_PROJECT_ID`) or explicit `DAKTARI_USE_CLOUD_RUN_ADC=true` is configured.
 */
export function detectFirebaseAdminFirestoreReadiness(
  options?: FirebaseAdminConfigResolutionOptions
): FirebaseAdminReadinessResult {
  const env = options?.env ?? process.env;
  const exists = options?.existsSync ?? fs.existsSync;
  const projectId = resolveConfiguredFirebaseProjectId(options);
  const databaseId = resolveConfiguredFirestoreDatabaseId(options);

  if (!projectId) {
    return {
      ready: false,
      mode: 'UNAVAILABLE',
      projectId: null,
      databaseId,
      reasonCode: 'MISSING_FIREBASE_PROJECT_ID',
      message: 'Firebase Admin projectId haijasanidiwa.'
    };
  }

  // 1. Firestore Emulator explicitly configured
  const emulatorHost =
    typeof env.FIRESTORE_EMULATOR_HOST === 'string'
      ? env.FIRESTORE_EMULATOR_HOST.trim()
      : '';
  if (emulatorHost) {
    return {
      ready: true,
      mode: 'EMULATOR',
      projectId,
      databaseId,
      reasonCode: 'FIRESTORE_EMULATOR_CONFIGURED',
      message: 'Firebase Admin Firestore inatumia Firestore Emulator.'
    };
  }

  // 2. Application Default Credentials JSON file configured via GOOGLE_APPLICATION_CREDENTIALS
  const adcCredsPath =
    typeof env.GOOGLE_APPLICATION_CREDENTIALS === 'string'
      ? env.GOOGLE_APPLICATION_CREDENTIALS.trim()
      : '';
  if (adcCredsPath) {
    if (!exists(adcCredsPath)) {
      return {
        ready: false,
        mode: 'UNAVAILABLE',
        projectId,
        databaseId,
        reasonCode: 'MISSING_ADC_CREDENTIALS_FILE',
        message: 'Faili ya GOOGLE_APPLICATION_CREDENTIALS haikupatikana.'
      };
    }
    return {
      ready: true,
      mode: 'ADC_CREDENTIALS_FILE',
      projectId,
      databaseId,
      reasonCode: 'ADC_CREDENTIALS_FILE_CONFIGURED',
      message: 'Firebase Admin Firestore imesanidiwa kupitia GOOGLE_APPLICATION_CREDENTIALS (ADC).'
    };
  }

  // 3. Google Cloud Run / App Engine / Cloud Functions ADC runtime explicitly bound to a Firebase/GCP project
  const isExplicitCloudRunAdc = env.DAKTARI_USE_CLOUD_RUN_ADC === 'true';
  const hasExplicitProjectEnv = Boolean(
    (typeof env.FIREBASE_PROJECT_ID === 'string' && env.FIREBASE_PROJECT_ID.trim()) ||
      (typeof env.GCLOUD_PROJECT === 'string' && env.GCLOUD_PROJECT.trim()) ||
      (typeof env.GOOGLE_CLOUD_PROJECT === 'string' && env.GOOGLE_CLOUD_PROJECT.trim())
  );
  const isGcpManagedRuntime = Boolean(
    (typeof env.K_SERVICE === 'string' && env.K_SERVICE.trim()) ||
      (typeof env.FUNCTION_TARGET === 'string' && env.FUNCTION_TARGET.trim()) ||
      (typeof env.GAE_APPLICATION === 'string' && env.GAE_APPLICATION.trim())
  );

  if (isExplicitCloudRunAdc || (isGcpManagedRuntime && hasExplicitProjectEnv)) {
    return {
      ready: true,
      mode: 'CLOUD_RUNTIME_ADC',
      projectId,
      databaseId,
      reasonCode: 'CLOUD_RUNTIME_ADC_CONFIGURED',
      message: 'Firebase Admin Firestore imesanidiwa kutumia Application Default Credentials (Cloud Runtime).'
    };
  }

  return {
    ready: false,
    mode: 'UNAVAILABLE',
    projectId,
    databaseId,
    reasonCode: 'MISSING_ADMIN_CREDENTIALS',
    message:
      'Firebase Admin Firestore haipatikani: hakuna Application Default Credentials wala Firestore Emulator iliyosanidiwa.'
  };
}

/**
 * Returns the single shared Firebase Admin App singleton.
 * Reuses an already initialized default Admin App (`getApps().length > 0`) and
 * never creates a duplicate second Admin App.
 */
export function getOrInitDaktariFirebaseAdminApp(
  options?: FirebaseAdminConfigResolutionOptions
): { app: FirebaseAdminApp; reusedExistingApp: boolean } {
  if (getFirebaseAdminApps().length > 0) {
    return {
      app: getFirebaseAdminApp(),
      reusedExistingApp: true
    };
  }

  const projectId = resolveConfiguredFirebaseProjectId(options);
  const app = initFirebaseAdminApp(projectId ? { projectId } : undefined);
  return {
    app,
    reusedExistingApp: false
  };
}

/**
 * Initializes (or returns the cached singleton) server-only Firebase Admin Firestore client.
 * Fails closed (`available: false`) whenever project configuration or Admin credentials
 * are absent or initialization throws.
 */
export function initDaktariFirebaseAdminFirestore(
  options?: FirebaseAdminConfigResolutionOptions
): FirebaseAdminFirestoreInitResult {
  const readiness = detectFirebaseAdminFirestoreReadiness(options);
  if (!readiness.ready || !readiness.projectId || readiness.mode === 'UNAVAILABLE') {
    return {
      available: false,
      mode: 'UNAVAILABLE',
      app: null,
      firestore: null,
      projectId: readiness.projectId,
      databaseId: readiness.databaseId,
      reasonCode: readiness.reasonCode,
      message: readiness.message
    };
  }

  try {
    const { app, reusedExistingApp } = getOrInitDaktariFirebaseAdminApp(options);

    if (
      cachedFirestoreInstance &&
      cachedFirestoreProjectId === readiness.projectId &&
      cachedFirestoreDatabaseId === readiness.databaseId
    ) {
      return {
        available: true,
        mode: readiness.mode,
        app,
        firestore: cachedFirestoreInstance,
        projectId: readiness.projectId,
        databaseId: readiness.databaseId,
        reusedExistingApp
      };
    }

    const firestore = readiness.databaseId
      ? getFirebaseAdminFirestore(app, readiness.databaseId)
      : getFirebaseAdminFirestore(app);

    cachedFirestoreInstance = firestore;
    cachedFirestoreProjectId = readiness.projectId;
    cachedFirestoreDatabaseId = readiness.databaseId;

    return {
      available: true,
      mode: readiness.mode,
      app,
      firestore,
      projectId: readiness.projectId,
      databaseId: readiness.databaseId,
      reusedExistingApp
    };
  } catch {
    cachedFirestoreInstance = null;
    cachedFirestoreProjectId = null;
    cachedFirestoreDatabaseId = null;
    return {
      available: false,
      mode: 'UNAVAILABLE',
      app: null,
      firestore: null,
      projectId: readiness.projectId,
      databaseId: readiness.databaseId,
      reasonCode: 'FIREBASE_ADMIN_FIRESTORE_INIT_FAILED',
      message: 'Imeshindwa kuanzisha Firebase Admin Firestore (fail-closed).'
    };
  }
}

/**
 * Test-only cache reset helper. Never deletes the Firebase Admin App singleton.
 */
export function resetDaktariFirebaseAdminFirestoreCacheForTesting(): void {
  cachedFirestoreInstance = null;
  cachedFirestoreProjectId = null;
  cachedFirestoreDatabaseId = null;
}
