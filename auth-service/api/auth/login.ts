import crypto from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  OAUTH_STATE_TTL_SECONDS,
  buildStateCookie,
  getExactCallbackUrl,
  sendJsonError,
  setBaseSecurityHeaders,
} from '../../lib/auth.js';

const ANILIST_AUTHORIZE_URL = 'https://anilist.co/api/v2/oauth/authorize';

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
    sendJsonError(res, 405, 'Method not allowed', { Allow: 'GET' });
    return;
  }

  const clientId = process.env.ANILIST_CLIENT_ID?.trim();
  if (!clientId) {
    sendJsonError(res, 500, 'OAuth client is not configured');
    return;
  }

  const exactCallbackUrl = getExactCallbackUrl(req);
  if (!exactCallbackUrl) {
    sendJsonError(res, 400, 'Invalid Host header');
    return;
  }

  const state = crypto.randomBytes(32).toString('base64url');

  const authorizeUrl = new URL(ANILIST_AUTHORIZE_URL);
  authorizeUrl.searchParams.set('client_id', clientId);
  authorizeUrl.searchParams.set('redirect_uri', exactCallbackUrl);
  authorizeUrl.searchParams.set('response_type', 'code');
  authorizeUrl.searchParams.set('state', state);

  setBaseSecurityHeaders(res);
  res.setHeader('Location', authorizeUrl.toString());
  res.setHeader('Set-Cookie', buildStateCookie(state, OAUTH_STATE_TTL_SECONDS));
  res.statusCode = 302;
  res.end();
}
