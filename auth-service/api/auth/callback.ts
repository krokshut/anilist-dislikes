import type { IncomingMessage, ServerResponse } from 'node:http';
import {
  OAUTH_STATE_COOKIE,
  buildStateCookie,
  constantTimeEqual,
  getCookieValue,
  getExactCallbackUrl,
  getRequestUrl,
  isPlainObject,
  isValidPositiveInt,
  mintJwt,
  renderCallbackHtml,
  sendJsonError,
  setBaseSecurityHeaders,
  validateAvatarUrl,
  validateUsername,
} from '../../lib/auth.js';

const ANILIST_TOKEN_URL = 'https://anilist.co/api/v2/oauth/token';
const ANILIST_GRAPHQL_URL = 'https://graphql.anilist.co';

export default async function handler(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const clearCookie = buildStateCookie('', 0);

  if ((req.method ?? 'GET').toUpperCase() !== 'GET') {
    sendJsonError(res, 405, 'Method not allowed', { Allow: 'GET', 'Set-Cookie': clearCookie });
    return;
  }

  const clientId = process.env.ANILIST_CLIENT_ID?.trim();
  const clientSecret = process.env.ANILIST_CLIENT_SECRET?.trim();
  const jwtSecret = process.env.JWT_SECRET;

  if (!clientId || !clientSecret || !jwtSecret) {
    sendJsonError(res, 500, 'Server OAuth configuration is incomplete', {
      'Set-Cookie': clearCookie,
    });
    return;
  }

  const requestUrl = getRequestUrl(req);
  const exactCallbackUrl = getExactCallbackUrl(req);
  if (!requestUrl || !exactCallbackUrl) {
    sendJsonError(res, 400, 'Invalid request URL or Host header', { 'Set-Cookie': clearCookie });
    return;
  }

  if (requestUrl.searchParams.has('error')) {
    sendJsonError(res, 400, 'AniList authorization was denied or failed', {
      'Set-Cookie': clearCookie,
    });
    return;
  }

  const code = requestUrl.searchParams.get('code');
  const state = requestUrl.searchParams.get('state');
  const cookieState = getCookieValue(req.headers.cookie, OAUTH_STATE_COOKIE);

  if (!state || !cookieState || state.length > 512) {
    sendJsonError(res, 403, 'Invalid or missing OAuth state', { 'Set-Cookie': clearCookie });
    return;
  }

  if (!constantTimeEqual(state, cookieState)) {
    sendJsonError(res, 403, 'OAuth state mismatch', { 'Set-Cookie': clearCookie });
    return;
  }

  if (!code || code.length > 2048) {
    sendJsonError(res, 400, 'Missing or invalid authorization code', {
      'Set-Cookie': clearCookie,
    });
    return;
  }

  // Hold the AniList access token in memory only long enough to fetch the Viewer ID.
  let anilistAccessToken: string | null = null;
  let viewerRaw: unknown = null;

  try {
    const tokenResponse = await fetch(ANILIST_TOKEN_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'AniList-Dislikes-Auth/1.0',
      },
      body: JSON.stringify({
        grant_type: 'authorization_code',
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: exactCallbackUrl,
        code,
      }),
    });

    if (!tokenResponse.ok) {
      let errorCode: string | null = null;
      let errorDescription: string | null = null;
      let errorMessage: string | null = null;
      try {
        const errBody: unknown = await tokenResponse.json();
        if (isPlainObject(errBody)) {
          if (typeof errBody.error === 'string') errorCode = errBody.error;
          if (typeof errBody.error_description === 'string') {
            errorDescription = errBody.error_description;
          }
          if (typeof errBody.message === 'string') errorMessage = errBody.message;
        }
      } catch {
        // Ignore non-JSON error bodies
      }
      console.error(
        JSON.stringify({
          event: 'anilist_token_exchange_failed',
          status: tokenResponse.status,
          error: errorCode,
          error_description: errorDescription,
          message: errorMessage,
        }),
      );
      sendJsonError(res, 502, 'Failed to exchange authorization code with AniList', {
        'Set-Cookie': clearCookie,
      });
      return;
    }

    const tokenJson: unknown = await tokenResponse.json();
    if (
      !isPlainObject(tokenJson) ||
      typeof tokenJson.access_token !== 'string' ||
      !tokenJson.access_token
    ) {
      sendJsonError(res, 502, 'Invalid token response from AniList', {
        'Set-Cookie': clearCookie,
      });
      return;
    }

    anilistAccessToken = tokenJson.access_token;

    const viewerResponse = await fetch(ANILIST_GRAPHQL_URL, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${anilistAccessToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/json',
        'User-Agent': 'AniList-Dislikes-Auth/1.0',
      },
      body: JSON.stringify({
        query: 'query { Viewer { id name avatar { medium } } }',
      }),
    });

    if (!viewerResponse.ok) {
      console.error(
        JSON.stringify({
          event: 'anilist_viewer_fetch_failed',
          status: viewerResponse.status,
        }),
      );
      sendJsonError(res, 502, 'Failed to fetch AniList viewer profile', {
        'Set-Cookie': clearCookie,
      });
      return;
    }

    viewerRaw = await viewerResponse.json();
  } catch {
    sendJsonError(res, 502, 'Upstream AniList request failed', { 'Set-Cookie': clearCookie });
    return;
  } finally {
    // Discard AniList access token immediately
    anilistAccessToken = null;
  }

  if (
    !isPlainObject(viewerRaw) ||
    !isPlainObject(viewerRaw.data) ||
    !isPlainObject(viewerRaw.data.Viewer)
  ) {
    sendJsonError(res, 502, 'Invalid viewer response from AniList', {
      'Set-Cookie': clearCookie,
    });
    return;
  }

  const viewer = viewerRaw.data.Viewer;
  if (!isValidPositiveInt(viewer.id)) {
    sendJsonError(res, 502, 'Invalid AniList user ID', { 'Set-Cookie': clearCookie });
    return;
  }

  const username = validateUsername(viewer.name);
  if (!username) {
    sendJsonError(res, 502, 'Invalid AniList username', { 'Set-Cookie': clearCookie });
    return;
  }

  let avatarUrl: string | null = null;
  if (isPlainObject(viewer.avatar)) {
    avatarUrl = validateAvatarUrl(viewer.avatar.medium);
  }

  const jwt = mintJwt(
    {
      userId: viewer.id,
      username,
      avatarUrl,
    },
    jwtSecret,
  );

  const html = renderCallbackHtml(jwt);

  setBaseSecurityHeaders(res);
  res.setHeader('Content-Type', 'text/html; charset=utf-8');
  res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'unsafe-inline'");
  res.setHeader('Set-Cookie', clearCookie);
  res.statusCode = 200;
  res.end(html);
}
