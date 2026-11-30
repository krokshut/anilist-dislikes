import {
  type Env,
  isPlainObject,
  isValidTargetId,
  validateAvatarUrl,
  validateUsername,
} from './security';

export interface AuthClaims {
  userId: number;
  username: string;
  avatarUrl: string | null;
}

function base64UrlDecodeBytes(input: string): Uint8Array {
  if (!/^[A-Za-z0-9_-]+$/.test(input)) {
    throw new Error('Invalid base64url input');
  }
  const padded =
    input.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - (input.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function base64UrlDecodeText(input: string): string {
  return new TextDecoder().decode(base64UrlDecodeBytes(input));
}

async function importVerifyHmacKey(secret: string): Promise<CryptoKey> {
  if (!secret) {
    throw new Error('JWT_SECRET is not configured');
  }
  return crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(secret),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['verify'],
  );
}

export async function verifyJwt(token: string, secret: string): Promise<AuthClaims | null> {
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const [headerEncoded, payloadEncoded, signatureEncoded] = parts;
  if (!headerEncoded || !payloadEncoded || !signatureEncoded) return null;

  try {
    const headerRaw: unknown = JSON.parse(base64UrlDecodeText(headerEncoded));
    if (!isPlainObject(headerRaw) || headerRaw.alg !== 'HS256') {
      return null;
    }
    if (headerRaw.typ !== undefined && headerRaw.typ !== 'JWT') {
      return null;
    }

    const signatureBytes = base64UrlDecodeBytes(signatureEncoded);
    const signingInputBytes = new TextEncoder().encode(`${headerEncoded}.${payloadEncoded}`);

    const key = await importVerifyHmacKey(secret);
    const isValid = await crypto.subtle.verify('HMAC', key, signatureBytes, signingInputBytes);
    if (!isValid) return null;

    const payloadRaw: unknown = JSON.parse(base64UrlDecodeText(payloadEncoded));
    if (!isPlainObject(payloadRaw)) return null;

    if (!isValidTargetId(payloadRaw.sub)) return null;
    const username = validateUsername(payloadRaw.username);
    if (!username) return null;

    let avatarUrl: string | null = null;
    if (payloadRaw.avatar_url !== null && payloadRaw.avatar_url !== undefined) {
      avatarUrl = validateAvatarUrl(payloadRaw.avatar_url);
      if (!avatarUrl) return null;
    }

    if (
      typeof payloadRaw.iat !== 'number' ||
      !Number.isFinite(payloadRaw.iat) ||
      typeof payloadRaw.exp !== 'number' ||
      !Number.isFinite(payloadRaw.exp)
    ) {
      return null;
    }

    const now = Math.floor(Date.now() / 1000);
    if (payloadRaw.exp <= now) {
      return null;
    }

    return {
      userId: payloadRaw.sub,
      username,
      avatarUrl,
    };
  } catch {
    return null;
  }
}

export function extractBearerToken(request: Request): string | null {
  const authHeader = request.headers.get('Authorization');
  if (!authHeader) return null;
  const match = /^Bearer\s+([A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)$/i.exec(
    authHeader.trim(),
  );
  return match?.[1] ?? null;
}

export async function authenticateRequest(
  request: Request,
  env: Env,
): Promise<AuthClaims | null> {
  const token = extractBearerToken(request);
  if (!token || !env.JWT_SECRET) return null;
  return verifyJwt(token, env.JWT_SECRET);
}
