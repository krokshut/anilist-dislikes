export const ALLOWED_ORIGINS = ['https://anilist.co', 'https://anifeed.luckyc.dev'];
export const MAX_BATCH_ITEMS = 50;
export const MAX_BODY_BYTES = 16 * 1024; // 16 KB
export const MAX_PREVIEW_USERS = 10;

export const TARGET_TYPES = ['activity', 'reply', 'review'] as const;
export type TargetType = (typeof TARGET_TYPES)[number];

export interface TargetItem {
  id: number;
  type: TargetType;
}

export interface Env {
  DB: D1Database;
  TOGGLE_RATE_LIMITER?: RateLimit;
  JWT_SECRET: string;
}

const BASE_SECURITY_HEADERS: Record<string, string> = {
  'X-Content-Type-Options': 'nosniff',
  'X-Frame-Options': 'DENY',
  'Referrer-Policy': 'no-referrer',
};

const CORS_HEADERS: Record<string, string> = {
  'Access-Control-Allow-Origin': 'https://anilist.co',
  'Access-Control-Allow-Methods': 'GET, POST, DELETE, OPTIONS',
  'Access-Control-Allow-Headers': 'Authorization, Content-Type',
  'Access-Control-Max-Age': '86400',
  Vary: 'Origin',
};

/**
 * Applies mandatory security and CORS headers to every outgoing response.
 */
export function withSecurityHeaders(
  response: Response,
  extraHeaders?: Record<string, string>,
): Response {
  const headers = new Headers(response.headers);
  for (const [key, value] of Object.entries(BASE_SECURITY_HEADERS)) {
    headers.set(key, value);
  }
  for (const [key, value] of Object.entries(CORS_HEADERS)) {
    headers.set(key, value);
  }
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      headers.set(key, value);
    }
  }
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function jsonResponse(
  data: unknown,
  status = 200,
  extraHeaders?: Record<string, string>,
): Response {
  const headers: Record<string, string> = {
    'Content-Type': 'application/json; charset=utf-8',
    ...extraHeaders,
  };
  return withSecurityHeaders(new Response(JSON.stringify(data), { status, headers }));
}

export function errorResponse(
  message: string,
  status: number,
  extraHeaders?: Record<string, string>,
): Response {
  return jsonResponse({ error: message }, status, extraHeaders);
}

export function handlePreflight(): Response {
  return withSecurityHeaders(new Response(null, { status: 204 }));
}

/**
 * Reads and parses a JSON request body while strictly enforcing the 16 KB size cap
 * on both Content-Length and the actual streamed byte count.
 */
export async function readJsonBody(
  request: Request,
): Promise<{ ok: true; data: unknown } | { ok: false; response: Response }> {
  const contentType = request.headers.get('Content-Type') ?? '';
  const mediaType = (contentType.split(';', 1)[0] ?? '').trim().toLowerCase();
  if (mediaType !== 'application/json') {
    return {
      ok: false,
      response: errorResponse('Content-Type must be application/json', 415),
    };
  }

  const contentLengthHeader = request.headers.get('Content-Length');
  if (contentLengthHeader !== null) {
    const contentLength = Number(contentLengthHeader);
    if (!Number.isFinite(contentLength) || contentLength < 0) {
      return { ok: false, response: errorResponse('Invalid Content-Length header', 400) };
    }
    if (contentLength > MAX_BODY_BYTES) {
      return { ok: false, response: errorResponse('Request body exceeds 16 KB limit', 413) };
    }
  }

  if (!request.body) {
    return { ok: false, response: errorResponse('Request body is required', 400) };
  }

  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value) {
        totalBytes += value.byteLength;
        if (totalBytes > MAX_BODY_BYTES) {
          await reader.cancel();
          return {
            ok: false,
            response: errorResponse('Request body exceeds 16 KB limit', 413),
          };
        }
        chunks.push(value);
      }
    }
  } catch {
    return { ok: false, response: errorResponse('Failed to read request body', 400) };
  }

  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(combined));
  } catch {
    return { ok: false, response: errorResponse('Invalid JSON payload', 400) };
  }

  return { ok: true, data: parsed };
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isValidTargetType(value: unknown): value is TargetType {
  return typeof value === 'string' && (TARGET_TYPES as readonly string[]).includes(value);
}

export function isValidTargetId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function validateTargetItem(value: unknown): TargetItem | null {
  if (!isPlainObject(value)) return null;
  if (!isValidTargetId(value.id) || !isValidTargetType(value.type)) return null;
  return { id: value.id, type: value.type };
}

export function validateBatchPayload(
  value: unknown,
): { ok: true; items: TargetItem[] } | { ok: false; message: string } {
  if (!isPlainObject(value) || !Array.isArray(value.items)) {
    return { ok: false, message: 'Body must be an object with an "items" array' };
  }

  if (value.items.length > MAX_BATCH_ITEMS * 4) {
    return {
      ok: false,
      message: `Too many items in request (maximum ${MAX_BATCH_ITEMS} unique targets)`,
    };
  }

  const deduped = new Map<string, TargetItem>();
  for (const rawItem of value.items) {
    const item = validateTargetItem(rawItem);
    if (!item) {
      return {
        ok: false,
        message: 'Each item must have a positive integer "id" and valid "type" (activity, reply, review)',
      };
    }
    const key = `${item.type}:${item.id}`;
    if (!deduped.has(key)) {
      deduped.set(key, item);
      if (deduped.size > MAX_BATCH_ITEMS) {
        return {
          ok: false,
          message: `Maximum ${MAX_BATCH_ITEMS} unique targets allowed per batch request`,
        };
      }
    }
  }

  return { ok: true, items: Array.from(deduped.values()) };
}

export function validateAvatarUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith('https://') || trimmed.length > 512) {
    return null;
  }
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

export function validateUsername(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 100) {
    return null;
  }
  return trimmed;
}

// Per-isolate fallback when the Cloudflare rate-limiter binding is unavailable
const fallbackCooldowns = new Map<number, number>();
const FALLBACK_COOLDOWN_MS = 1000;

export async function checkToggleRateLimit(
  env: Env,
  userId: number,
): Promise<{ allowed: boolean; retryAfterSeconds: number }> {
  if (env.TOGGLE_RATE_LIMITER) {
    const outcome = await env.TOGGLE_RATE_LIMITER.limit({
      key: `toggle:user:${userId}`,
    });
    return {
      allowed: outcome.success,
      retryAfterSeconds: outcome.success ? 0 : 60,
    };
  }

  const now = Date.now();
  const lastToggle = fallbackCooldowns.get(userId);
  if (lastToggle !== undefined && now - lastToggle < FALLBACK_COOLDOWN_MS) {
    return { allowed: false, retryAfterSeconds: 1 };
  }

  if (fallbackCooldowns.size > 5000) {
    fallbackCooldowns.clear();
  }
  fallbackCooldowns.set(userId, now);
  return { allowed: true, retryAfterSeconds: 0 };
}
