/**
 * Ufugaji Update — Daktari Mtaani Kwako V2.1
 * Phase 1D — Step 2A Corrective: Split-Token (Selector + Secret) Account-Linking Code Foundation (Server-Side Only)
 *
 * Security invariants:
 * 1. Each linking code consists of TWO independent CSPRNG components generated via separate
 *    Node.js `crypto.randomBytes(16)` calls (128 bits of entropy each):
 *    - `tokenId` (opaque random selector): 26-character Crockford Base32, encodes NO professionalId,
 *      Firebase UID, timestamp, or PII; used as the Firestore document ID `/professionalLinkTokens/{tokenId}`.
 *    - `secret`: 26-character Crockford Base32 preserving full 128-bit entropy losslessly.
 * 2. Canonical grouped format: `DAK-{26-character-selector}-{26-character-secret}`.
 * 3. Input parsing & normalization strips permitted separators (`-`, whitespace, `_`), uppercases,
 *    applies standard Crockford transcription mapping (`O` -> `0`, `I`/`L` -> `1`), splits into
 *    the 26-char selector and 26-char secret, and strictly verifies lossless 128-bit decoding
 *    (strict Crockford alphabet + zero trailing 2 padding bits) for BOTH components.
 * 4. ONLY the normalized secret (`DAK_SECRET:<26-char-secret>`) is hashed via HMAC-SHA256 using
 *    the server-only secret pepper from `process.env.DAKTARI_LINK_TOKEN_PEPPER` (failing closed
 *    whenever missing or shorter than 16 characters).
 * 5. Because `tokenId` locates `/professionalLinkTokens/{tokenId}` independently of the secret,
 *    incorrect secrets reliably increment `failedAttempts` and atomically lock the intended token
 *    at `maxAttempts`, while unknown selectors reveal nothing.
 * 6. Never logs or persists the full code, raw secret, or pepper.
 * 7. Uses `crypto.timingSafeEqual()` with explicit 64-char hex / 32-byte length verification.
 */

import crypto from 'node:crypto';

export const LINKING_CODE_ENTROPY_BYTES = 16 as const;
export const LINKING_CODE_SELECTOR_LENGTH = 26 as const;
export const LINKING_CODE_SECRET_LENGTH = 26 as const;
/** @deprecated Alias kept for backward compatibility; equals 26-char component length. */
export const LINKING_CODE_BASE32_LENGTH = 26 as const;
export const LINKING_CODE_PREFIX = 'DAK' as const;
export const LINKING_SECRET_DOMAIN_PREFIX = 'DAK_SECRET' as const;

export const LINKING_CODE_DEFAULT_TTL_HOURS = 48 as const;
export const LINKING_CODE_MIN_TTL_HOURS = 1 as const;
export const LINKING_CODE_MAX_TTL_HOURS = 72 as const;
export const LINKING_CODE_DEFAULT_MAX_ATTEMPTS = 5 as const;

export const LINKING_CODE_PEPPER_ENV_KEY = 'DAKTARI_LINK_TOKEN_PEPPER' as const;
const MIN_PEPPER_LENGTH = 16;

// Standard Crockford Base32 alphabet (excludes I, L, O, U to avoid human transcription ambiguity)
const CROCKFORD_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const CROCKFORD_DECODE_MAP: Readonly<Record<string, number>> = (() => {
  const map: Record<string, number> = {};
  for (let i = 0; i < CROCKFORD_ALPHABET.length; i++) {
    map[CROCKFORD_ALPHABET[i]] = i;
  }
  return Object.freeze(map);
})();

const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/;

export class DaktariLinkCryptoError extends Error {
  public readonly code:
    | 'LINK_TOKEN_PEPPER_MISSING'
    | 'INVALID_LINKING_CODE'
    | 'INVALID_LINKING_CODE_TTL'
    | 'INVALID_ENTROPY_BUFFER';

  constructor(
    code:
      | 'LINK_TOKEN_PEPPER_MISSING'
      | 'INVALID_LINKING_CODE'
      | 'INVALID_LINKING_CODE_TTL'
      | 'INVALID_ENTROPY_BUFFER',
    message: string
  ) {
    super(message);
    this.name = 'DaktariLinkCryptoError';
    this.code = code;
  }
}

export interface LinkingCodePepperOptions {
  /** Optional explicit env map for isolated server tests; defaults to `process.env`. */
  env?: NodeJS.ProcessEnv;
  /** Optional explicit nodeEnv override for isolated tests; defaults to `env.NODE_ENV || 'production'`. */
  nodeEnv?: string;
}

/**
 * Resolves the server-only HMAC pepper from environment configuration.
 * Fails closed whenever the pepper is missing, blank, or shorter than 16 characters.
 * Never returns or logs the pepper outside server-side crypto helpers.
 */
export function resolveLinkingCodePepper(options?: LinkingCodePepperOptions): string {
  const env = options?.env ?? process.env;
  const rawPepper = env?.[LINKING_CODE_PEPPER_ENV_KEY];
  const trimmed = typeof rawPepper === 'string' ? rawPepper.trim() : '';

  if (!trimmed || trimmed.length < MIN_PEPPER_LENGTH) {
    throw new DaktariLinkCryptoError(
      'LINK_TOKEN_PEPPER_MISSING',
      `Server configuration error: ${LINKING_CODE_PEPPER_ENV_KEY} must be configured with at least ${MIN_PEPPER_LENGTH} characters (Fail-Closed).`
    );
  }

  return trimmed;
}

/**
 * Encodes 16 raw bytes (128 bits) into 26 Crockford Base32 characters without entropy loss.
 * 16 bytes = 128 bits; 26 * 5 = 130 bits (final 2 trailing padding bits are strictly 0).
 */
export function encodeBytesToCrockfordBase32(bytes: Buffer): string {
  if (!Buffer.isBuffer(bytes) || bytes.length !== LINKING_CODE_ENTROPY_BYTES) {
    throw new DaktariLinkCryptoError(
      'INVALID_ENTROPY_BUFFER',
      `Expected exactly ${LINKING_CODE_ENTROPY_BYTES} bytes of CSPRNG entropy.`
    );
  }

  let output = '';
  let bitBuffer = 0;
  let bitsInBuffer = 0;

  for (let i = 0; i < bytes.length; i++) {
    bitBuffer = (bitBuffer << 8) | bytes[i];
    bitsInBuffer += 8;

    while (bitsInBuffer >= 5) {
      bitsInBuffer -= 5;
      const index = (bitBuffer >>> bitsInBuffer) & 0x1f;
      output += CROCKFORD_ALPHABET[index];
    }
  }

  if (bitsInBuffer > 0) {
    const index = (bitBuffer << (5 - bitsInBuffer)) & 0x1f;
    output += CROCKFORD_ALPHABET[index];
  }

  return output;
}

/**
 * Decodes a 26-character canonical Crockford Base32 component back to the exact 16-byte buffer.
 * Returns `null` if invalid characters, wrong length, or non-zero trailing padding bits are detected.
 */
export function decodeCrockfordBase32ToBytes(canonicalComponent: string): Buffer | null {
  if (
    typeof canonicalComponent !== 'string' ||
    canonicalComponent.length !== LINKING_CODE_BASE32_LENGTH
  ) {
    return null;
  }

  const out = Buffer.alloc(LINKING_CODE_ENTROPY_BYTES);
  let bitBuffer = 0;
  let bitsInBuffer = 0;
  let byteIndex = 0;

  for (let i = 0; i < canonicalComponent.length; i++) {
    const val = CROCKFORD_DECODE_MAP[canonicalComponent[i]];
    if (val === undefined) {
      return null;
    }

    bitBuffer = (bitBuffer << 5) | val;
    bitsInBuffer += 5;

    if (bitsInBuffer >= 8) {
      bitsInBuffer -= 8;
      if (byteIndex < LINKING_CODE_ENTROPY_BYTES) {
        out[byteIndex++] = (bitBuffer >>> bitsInBuffer) & 0xff;
      }
      bitBuffer &= (1 << bitsInBuffer) - 1;
    }
  }

  // Remaining 2 trailing padding bits MUST be 0 for a valid 128-bit encoding
  if (byteIndex !== LINKING_CODE_ENTROPY_BYTES || bitsInBuffer !== 2 || bitBuffer !== 0) {
    return null;
  }

  return out;
}

/**
 * Validates that a candidate selector (`tokenId`) is a strictly canonical 26-character
 * Crockford Base32 encoding of 128 random bits.
 */
export function isValidLinkingTokenSelector(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length === LINKING_CODE_SELECTOR_LENGTH &&
    decodeCrockfordBase32ToBytes(value) !== null
  );
}

/**
 * Formats a canonical 26-char selector and 26-char secret into the split-token code format:
 * `DAK-{26-character-selector}-{26-character-secret}`
 */
export function formatSplitLinkingCode(tokenId: string, canonicalSecret: string): string {
  if (!isValidLinkingTokenSelector(tokenId) || !decodeCrockfordBase32ToBytes(canonicalSecret)) {
    throw new DaktariLinkCryptoError(
      'INVALID_LINKING_CODE',
      'Invalid canonical selector or secret component.'
    );
  }
  return `${LINKING_CODE_PREFIX}-${tokenId}-${canonicalSecret}`;
}

export interface ParsedLinkingCode {
  /** Opaque 26-character Crockford Base32 selector (Firestore doc ID `/professionalLinkTokens/{tokenId}`) */
  tokenId: string;
  /** Canonical 26-character Crockford Base32 secret component — NEVER persist or log */
  canonicalSecret: string;
  /** Domain-separated canonical secret string for HMAC-SHA256 — NEVER persist or log */
  normalizedSecret: string;
  /** Full canonical representation (`DAK:<selector>:<secret>`) — NEVER persist or log */
  normalizedCode: string;
}

/**
 * Parses and normalizes a user-supplied split linking code into its independent
 * opaque `tokenId` selector and 128-bit `canonicalSecret` component.
 *
 * Normalization rules:
 * 1. Trims whitespace and rejects non-ASCII or disallowed punctuation.
 * 2. Uppercases and strips permitted separators (`-`, spaces, `_`).
 * 3. Accepts either `DAK` + 52 characters (26 selector + 26 secret) or bare 52 characters.
 * 4. Applies standard Crockford transcription mapping (`O` -> `0`, `I`/`L` -> `1`).
 * 5. Strictly validates lossless 128-bit Crockford decoding (alphabet + zero padding bits)
 *    on BOTH the 26-character selector AND the 26-character secret.
 *
 * Returns `null` if malformed or invalid.
 */
export function parseLinkingCodeInput(rawCode: unknown): ParsedLinkingCode | null {
  if (typeof rawCode !== 'string') {
    return null;
  }

  const trimmed = rawCode.trim();
  if (!trimmed || trimmed.length > 120) {
    return null;
  }

  // Only allow ASCII letters, digits, hyphens, spaces, and underscores
  if (!/^[a-zA-Z0-9\s\-_]+$/.test(trimmed)) {
    return null;
  }

  const stripped = trimmed.toUpperCase().replace(/[\s\-_]+/g, '');
  const expectedBodyLen = LINKING_CODE_SELECTOR_LENGTH + LINKING_CODE_SECRET_LENGTH; // 52
  let body = stripped;

  if (body.length === LINKING_CODE_PREFIX.length + expectedBodyLen) {
    if (!body.startsWith(LINKING_CODE_PREFIX)) {
      return null;
    }
    body = body.slice(LINKING_CODE_PREFIX.length);
  } else if (body.length !== expectedBodyLen) {
    return null;
  }

  // Standard Crockford Base32 human transcription normalization
  const transcribed = body.replace(/O/g, '0').replace(/[IL]/g, '1');

  const selector = transcribed.slice(0, LINKING_CODE_SELECTOR_LENGTH);
  const secret = transcribed.slice(LINKING_CODE_SELECTOR_LENGTH);

  // Strictly validate lossless 128-bit decoding of BOTH components
  if (!decodeCrockfordBase32ToBytes(selector) || !decodeCrockfordBase32ToBytes(secret)) {
    return null;
  }

  return {
    tokenId: selector,
    canonicalSecret: secret,
    normalizedSecret: `${LINKING_SECRET_DOMAIN_PREFIX}:${secret}`,
    normalizedCode: `${LINKING_CODE_PREFIX}:${selector}:${secret}`
  };
}

/**
 * Convenience helper returning the canonical normalized string (`DAK:<selector>:<secret>`)
 * or `null` if invalid.
 */
export function normalizeLinkingCodeInput(rawCode: unknown): string | null {
  const parsed = parseLinkingCodeInput(rawCode);
  return parsed ? parsed.normalizedCode : null;
}

/**
 * Computes the deterministic HMAC-SHA256 hex digest of a canonical normalized secret
 * (`DAK_SECRET:<26-char-secret>`) using the server-only secret pepper.
 * Fails closed if pepper is missing/short or secret format is invalid.
 */
export function hashNormalizedLinkingSecret(
  normalizedSecret: string,
  options?: LinkingCodePepperOptions
): string {
  const expectedPrefix = `${LINKING_SECRET_DOMAIN_PREFIX}:`;
  if (typeof normalizedSecret !== 'string' || !normalizedSecret.startsWith(expectedPrefix)) {
    throw new DaktariLinkCryptoError('INVALID_LINKING_CODE', 'Normalized linking secret is invalid.');
  }

  const secretPayload = normalizedSecret.slice(expectedPrefix.length);
  if (!decodeCrockfordBase32ToBytes(secretPayload)) {
    throw new DaktariLinkCryptoError(
      'INVALID_LINKING_CODE',
      'Normalized linking secret payload is invalid.'
    );
  }

  const pepper = resolveLinkingCodePepper(options);
  return crypto.createHmac('sha256', pepper).update(normalizedSecret, 'utf8').digest('hex');
}

/**
 * Parses a raw user-supplied linking code into `{ tokenId, codeHash, normalizedSecret, normalizedCode }`
 * where `codeHash` is the HMAC-SHA256 digest of ONLY the normalized secret component.
 *
 * Always fails closed if `DAKTARI_LINK_TOKEN_PEPPER` is missing/short BEFORE validating input.
 * Returns `null` if the input code format is malformed.
 */
export function parseAndHashLinkingCode(
  rawCode: unknown,
  options?: LinkingCodePepperOptions
): {
  tokenId: string;
  codeHash: string;
  normalizedSecret: string;
  normalizedCode: string;
} | null {
  // Always fail closed if pepper is missing before validating input
  resolveLinkingCodePepper(options);

  const parsed = parseLinkingCodeInput(rawCode);
  if (!parsed) {
    return null;
  }

  const codeHash = hashNormalizedLinkingSecret(parsed.normalizedSecret, options);
  return {
    tokenId: parsed.tokenId,
    codeHash,
    normalizedSecret: parsed.normalizedSecret,
    normalizedCode: parsed.normalizedCode
  };
}

/**
 * Alias for `parseAndHashLinkingCode` retained for clean call-site clarity.
 */
export const normalizeAndHashLinkingCode = parseAndHashLinkingCode;

/**
 * Constant-time comparison of two 64-char hex HMAC-SHA256 digests using `crypto.timingSafeEqual()`.
 * Strictly validates format and byte lengths before comparison.
 */
export function timingSafeCompareCodeHashes(hashA: unknown, hashB: unknown): boolean {
  if (typeof hashA !== 'string' || typeof hashB !== 'string') {
    return false;
  }
  const a = hashA.trim().toLowerCase();
  const b = hashB.trim().toLowerCase();
  if (!SHA256_HEX_REGEX.test(a) || !SHA256_HEX_REGEX.test(b)) {
    return false;
  }

  const bufA = Buffer.from(a, 'hex');
  const bufB = Buffer.from(b, 'hex');
  if (bufA.length !== 32 || bufB.length !== 32 || bufA.length !== bufB.length) {
    return false;
  }

  return crypto.timingSafeEqual(bufA, bufB);
}

/**
 * Validates and resolves linking-code TTL in hours (default 48h, min 1h, max 72h).
 */
export function resolveLinkingCodeExpiry(params?: {
  ttlHours?: unknown;
  nowMs?: number;
}): { ttlHours: number; issuedAt: string; expiresAt: string; expiresAtMs: number } {
  const nowMs =
    typeof params?.nowMs === 'number' && Number.isFinite(params.nowMs) ? params.nowMs : Date.now();

  let ttlHours: number = LINKING_CODE_DEFAULT_TTL_HOURS;
  if (params?.ttlHours !== undefined && params?.ttlHours !== null) {
    if (
      typeof params.ttlHours !== 'number' ||
      !Number.isFinite(params.ttlHours) ||
      params.ttlHours < LINKING_CODE_MIN_TTL_HOURS ||
      params.ttlHours > LINKING_CODE_MAX_TTL_HOURS
    ) {
      throw new DaktariLinkCryptoError(
        'INVALID_LINKING_CODE_TTL',
        `Muda wa uhalali wa kodi ya kuunganisha lazima uwe kati ya saa ${LINKING_CODE_MIN_TTL_HOURS} na saa ${LINKING_CODE_MAX_TTL_HOURS}.`
      );
    }
    ttlHours = params.ttlHours;
  }

  const expiresAtMs = Math.floor(nowMs + ttlHours * 60 * 60 * 1000);
  return {
    ttlHours,
    issuedAt: new Date(nowMs).toISOString(),
    expiresAt: new Date(expiresAtMs).toISOString(),
    expiresAtMs
  };
}

/**
 * Generates an independent 128-bit CSPRNG opaque token selector (26-character Crockford Base32)
 * used as `/professionalLinkTokens/{tokenId}`. Encodes NO professionalId, UID, or PII.
 */
export function generateOpaqueLinkTokenId(): string {
  return encodeBytesToCrockfordBase32(crypto.randomBytes(LINKING_CODE_ENTROPY_BYTES));
}

export interface GeneratedLinkingCodeBundle {
  /** Independent 128-bit CSPRNG 26-char Crockford Base32 selector (Firestore doc ID `/professionalLinkTokens/{tokenId}`) */
  tokenId: string;
  /** Full plaintext split code (`DAK-{26-selector}-{26-secret}`) for one-time admin display ONLY — NEVER persist or log */
  rawCode: string;
  /** Canonical normalized full code (`DAK:<selector>:<secret>`) — NEVER persist or log */
  normalizedCode: string;
  /** Canonical normalized secret component (`DAK_SECRET:<secret>`) — NEVER persist or log */
  normalizedSecret: string;
  /** 64-character lowercase HMAC-SHA256 hex digest of ONLY `normalizedSecret` with server pepper */
  codeHash: string;
  ttlHours: number;
  issuedAt: string;
  expiresAt: string;
  expiresAtMs: number;
  maxAttempts: number;
}

/**
 * Generates a fresh split one-time linking code bundle with two independent 128-bit CSPRNG
 * components (selector `tokenId` + 128-bit secret). Only `tokenId`, `codeHash`, and non-secret
 * metadata may be persisted.
 */
export function generateAccountLinkingCode(params?: {
  ttlHours?: number;
  nowMs?: number;
  maxAttempts?: number;
  pepperOptions?: LinkingCodePepperOptions;
}): GeneratedLinkingCodeBundle {
  // Validate pepper & TTL first (fail closed before generating)
  resolveLinkingCodePepper(params?.pepperOptions);
  const expiry = resolveLinkingCodeExpiry({
    ttlHours: params?.ttlHours,
    nowMs: params?.nowMs
  });

  const maxAttempts =
    typeof params?.maxAttempts === 'number' &&
    Number.isInteger(params.maxAttempts) &&
    params.maxAttempts >= 1 &&
    params.maxAttempts <= 10
      ? params.maxAttempts
      : LINKING_CODE_DEFAULT_MAX_ATTEMPTS;

  // Two strictly independent 128-bit CSPRNG draws
  const selectorBytes = crypto.randomBytes(LINKING_CODE_ENTROPY_BYTES);
  const secretBytes = crypto.randomBytes(LINKING_CODE_ENTROPY_BYTES);

  const tokenId = encodeBytesToCrockfordBase32(selectorBytes);
  const canonicalSecret = encodeBytesToCrockfordBase32(secretBytes);
  const rawCode = formatSplitLinkingCode(tokenId, canonicalSecret);
  const normalizedSecret = `${LINKING_SECRET_DOMAIN_PREFIX}:${canonicalSecret}`;
  const normalizedCode = `${LINKING_CODE_PREFIX}:${tokenId}:${canonicalSecret}`;
  const codeHash = hashNormalizedLinkingSecret(normalizedSecret, params?.pepperOptions);

  return {
    tokenId,
    rawCode,
    normalizedCode,
    normalizedSecret,
    codeHash,
    ttlHours: expiry.ttlHours,
    issuedAt: expiry.issuedAt,
    expiresAt: expiry.expiresAt,
    expiresAtMs: expiry.expiresAtMs,
    maxAttempts
  };
}
