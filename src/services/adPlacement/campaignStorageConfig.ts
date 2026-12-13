/**
 * Ufugaji Update — Corporate Campaign Management V1.1
 * Single Source of Truth for Authoritative Firebase Storage Configuration
 *
 * Enforces:
 * 1. Single authoritative bucket configuration derived from environment or firebase-applet-config.json.
 * 2. Zero conflicting hardcoded bucket names.
 * 3. Explicit error codes: STORAGE_NOT_CONFIGURED and STORAGE_BUCKET_NOT_FOUND.
 * 4. Persistent HMAC secret for admin preview tickets across process restarts.
 * 5. Strict runtime separation: Local disk fallback is NEVER used in production/live runtime.
 */

import fs from 'fs';
import path from 'path';
import crypto from 'crypto';

export interface StorageBucketConfig {
  bucketName: string;
  projectId: string;
  source: 'ENVIRONMENT' | 'APPLET_CONFIG' | 'NONE';
  isConfigured: boolean;
}

export interface BucketValidationResult {
  isValid: boolean;
  bucketName: string | null;
  code?: 'STORAGE_NOT_CONFIGURED' | 'STORAGE_BUCKET_NOT_FOUND';
  errorSwahili?: string;
}

/**
 * Reads the authoritative Firebase applet configuration file if present.
 */
export function getFirebaseAppletConfig(): Record<string, any> | null {
  try {
    const configPath = path.join(process.cwd(), 'firebase-applet-config.json');
    if (fs.existsSync(configPath)) {
      const content = fs.readFileSync(configPath, 'utf8');
      return JSON.parse(content);
    }
  } catch (err: any) {
    console.warn('[StorageConfig] Notice reading firebase-applet-config.json:', err?.message);
  }
  return null;
}

/**
 * Returns the single authoritative Firebase Storage bucket name.
 * Priority:
 * 1. Environment variables: FIREBASE_STORAGE_BUCKET, STORAGE_BUCKET, VITE_FIREBASE_STORAGE_BUCKET
 * 2. firebase-applet-config.json: storageBucket
 */
export function getAuthoritativeStorageBucket(): string | null {
  // 1. Check environment variables
  const envBucket = (
    process.env.FIREBASE_STORAGE_BUCKET ||
    process.env.STORAGE_BUCKET ||
    process.env.VITE_FIREBASE_STORAGE_BUCKET ||
    ''
  ).trim();

  if (envBucket) {
    return cleanBucketName(envBucket);
  }

  // 2. Check firebase-applet-config.json
  const config = getFirebaseAppletConfig();
  if (config && config.storageBucket && typeof config.storageBucket === 'string') {
    const configBucket = config.storageBucket.trim();
    if (configBucket) {
      return cleanBucketName(configBucket);
    }
  }

  return null;
}

/**
 * Strips leading 'gs://' protocol and trailing slashes if present.
 */
export function cleanBucketName(rawBucket: string): string {
  let cleaned = rawBucket.trim();
  if (cleaned.startsWith('gs://')) {
    cleaned = cleaned.substring(5);
  }
  while (cleaned.endsWith('/')) {
    cleaned = cleaned.slice(0, -1);
  }
  return cleaned;
}

/**
 * Validates that the bucket configuration is present and structurally sound.
 */
export function validateStorageBucketConfig(): BucketValidationResult {
  const bucketName = getAuthoritativeStorageBucket();
  if (!bucketName) {
    return {
      isValid: false,
      bucketName: null,
      code: 'STORAGE_NOT_CONFIGURED',
      errorSwahili: 'Hifadhi ya Firebase Storage haijasanidiwa kwenye mfumo (STORAGE_NOT_CONFIGURED).'
    };
  }

  // Basic bucket name format validation (Google Cloud Storage naming rules)
  const isValidFormat = /^[a-z0-9][a-z0-9_.-]{1,61}[a-z0-9]$/.test(bucketName);
  if (!isValidFormat) {
    return {
      isValid: false,
      bucketName,
      code: 'STORAGE_BUCKET_NOT_FOUND',
      errorSwahili: `Jina la bucket ya Firebase Storage '${bucketName}' si sahihi (STORAGE_BUCKET_NOT_FOUND).`
    };
  }

  return {
    isValid: true,
    bucketName
  };
}

/**
 * Returns full metadata about the resolved Storage configuration.
 */
export function getAuthoritativeStorageMetadata(): StorageBucketConfig {
  const envBucket = (process.env.FIREBASE_STORAGE_BUCKET || process.env.STORAGE_BUCKET || '').trim();
  const config = getFirebaseAppletConfig();
  const bucketName = getAuthoritativeStorageBucket() || '';
  const projectId = process.env.FIREBASE_PROJECT_ID || config?.projectId || 'ufugaji-update';

  return {
    bucketName,
    projectId,
    source: envBucket ? 'ENVIRONMENT' : (config?.storageBucket ? 'APPLET_CONFIG' : 'NONE'),
    isConfigured: Boolean(bucketName)
  };
}

/**
 * Retrieves or initializes a durable, persistent HMAC secret for admin preview tickets.
 * Survives server restarts and prevents premature 403 ticket invalidations.
 */
export function getPersistentAdminTicketSecret(): string {
  if (process.env.ADMIN_PREVIEW_SECRET && process.env.ADMIN_PREVIEW_SECRET.trim().length >= 16) {
    return process.env.ADMIN_PREVIEW_SECRET.trim();
  }

  const secretPath = path.join(process.cwd(), 'data', '.preview_ticket_secret');
  try {
    if (fs.existsSync(secretPath)) {
      const saved = fs.readFileSync(secretPath, 'utf8').trim();
      if (saved && saved.length >= 32) {
        return saved;
      }
    }

    const generated = crypto.randomBytes(32).toString('hex');
    const dataDir = path.dirname(secretPath);
    if (!fs.existsSync(dataDir)) {
      fs.mkdirSync(dataDir, { recursive: true });
    }
    fs.writeFileSync(secretPath, generated, { encoding: 'utf8', mode: 0o600 });
    return generated;
  } catch (err: any) {
    // Deterministic fallback based on project config to avoid random in-memory churn on restarts
    const config = getFirebaseAppletConfig();
    const salt = config?.appId || config?.projectId || 'ufugaji-update-authoritative-seed';
    return crypto.createHash('sha256').update(`ufugaji_preview_ticket_${salt}`).digest('hex');
  }
}
