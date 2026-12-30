import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';

export const ALLOWED_ORIGINS = ['https://anilist.co', 'https://anifeed.luckyc.dev'];
export const OAUTH_STATE_COOKIE = 'anilist_oauth_state';
export const OAUTH_STATE_TTL_SECONDS = 300;
export const JWT_TTL_SECONDS = 365 * 24 * 60 * 60; // 365 days

export interface AuthClaims {
  userId: number;
  username: string;
  avatarUrl: string | null;
}

export function setBaseSecurityHeaders(res: ServerResponse): void {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Cache-Control', 'no-store');
}

export function sendJsonError(
  res: ServerResponse,
  statusCode: number,
  message: string,
  extraHeaders?: Record<string, string | string[]>,
): void {
  setBaseSecurityHeaders(res);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  if (extraHeaders) {
    for (const [key, value] of Object.entries(extraHeaders)) {
      res.setHeader(key, value);
    }
  }
  res.statusCode = statusCode;
  res.end(JSON.stringify({ error: message }));
}

export function constantTimeEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash('sha256').update(a, 'utf8').digest();
  const hashB = crypto.createHash('sha256').update(b, 'utf8').digest();
  return crypto.timingSafeEqual(hashA, hashB) && a.length === b.length;
}

export function buildStateCookie(value: string, maxAgeSeconds: number): string {
  return `${OAUTH_STATE_COOKIE}=${encodeURIComponent(value)}; HttpOnly; Secure; SameSite=Lax; Path=/api/auth; Max-Age=${maxAgeSeconds}`;
}

export function getCookieValue(cookieHeader: string | undefined, name: string): string | null {
  if (!cookieHeader) return null;
  const cookies = cookieHeader.split(';');
  for (const part of cookies) {
    const eqIndex = part.indexOf('=');
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    if (key === name) {
      const rawValue = part.slice(eqIndex + 1).trim();
      try {
        return decodeURIComponent(rawValue);
      } catch {
        return null;
      }
    }
  }
  return null;
}

function getHeaderSingleValue(value: string | string[] | undefined): string {
  if (!value) return '';
  const first = Array.isArray(value) ? (value[0] ?? '') : value;
  return (first.split(',')[0] ?? '').trim();
}

export function getExactCallbackUrl(req: IncomingMessage): string | null {
  const host =
    getHeaderSingleValue(req.headers['x-forwarded-host']) ||
    getHeaderSingleValue(req.headers.host);

  if (!host || !/^[a-z0-9.-]+(:\d+)?$/i.test(host)) {
    return null;
  }

  const forwardedProto = getHeaderSingleValue(req.headers['x-forwarded-proto']).toLowerCase();
  const isLocalHost = host.startsWith('localhost:') || host.startsWith('127.0.0.1:');
  const proto = isLocalHost && forwardedProto === 'http' ? 'http' : 'https';

  return `${proto}://${host}/api/auth/callback`;
}

export function getRequestUrl(req: IncomingMessage): URL | null {
  const callbackUrl = getExactCallbackUrl(req);
  if (!callbackUrl) return null;
  const origin = new URL(callbackUrl).origin;
  try {
    return new URL(req.url ?? '/', origin);
  } catch {
    return null;
  }
}

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

export function isValidPositiveInt(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function validateUsername(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 100) return null;
  return trimmed;
}

export function validateAvatarUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed.startsWith('https://') || trimmed.length > 512) return null;
  try {
    const parsed = new URL(trimmed);
    return parsed.protocol === 'https:' ? parsed.toString() : null;
  } catch {
    return null;
  }
}

export function mintJwt(claims: AuthClaims, secret: string): string {
  if (!secret) {
    throw new Error('JWT_SECRET is not configured');
  }

  const iat = Math.floor(Date.now() / 1000);
  const exp = iat + JWT_TTL_SECONDS;

  const headerEncoded = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' }), 'utf8').toString(
    'base64url',
  );
  const payloadEncoded = Buffer.from(
    JSON.stringify({
      sub: claims.userId,
      username: claims.username,
      avatar_url: claims.avatarUrl,
      iat,
      exp,
    }),
    'utf8',
  ).toString('base64url');

  const signingInput = `${headerEncoded}.${payloadEncoded}`;
  const signatureEncoded = crypto
    .createHmac('sha256', Buffer.from(secret, 'utf8'))
    .update(signingInput, 'utf8')
    .digest('base64url');

  return `${signingInput}.${signatureEncoded}`;
}

export function renderCallbackHtml(token: string): string {
  const safePayload = JSON.stringify({
    type: 'ANILIST_DISLIKES_AUTH',
    token,
  }).replace(/</g, '\\u003c');
  const safeTargetOrigins = JSON.stringify(ALLOWED_ORIGINS).replace(/</g, '\\u003c');

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>AniList Dislikes Auth</title>
</head>
<body>
  <p>Authentication complete. You may close this window.</p>
  <script>
    (function () {
      var message = ${safePayload};
      if (window.opener && !window.opener.closed) {
        // The browser only delivers this to the site that opened the popup
        ${safeTargetOrigins}.forEach(function (origin) {
          window.opener.postMessage(message, origin);
        });
      }
      window.close();
    })();
  </script>
</body>
</html>`;
}
