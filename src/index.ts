import { handleBatchRead, handleDeleteMe, handleToggleDislike } from './routes';
import { ALLOWED_ORIGINS, type Env, errorResponse, handlePreflight, jsonResponse } from './security';

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const response = await handleRequest(request, env);

    // Browsers only accept one origin here, so answer with the one that asked
    const origin = request.headers.get('Origin');
    if (origin && ALLOWED_ORIGINS.includes(origin)) {
      response.headers.set('Access-Control-Allow-Origin', origin);
    }
    return response;
  },
} satisfies ExportedHandler<Env>;

async function handleRequest(request: Request, env: Env): Promise<Response> {
  if (request.method === 'OPTIONS') {
    return handlePreflight();
  }

  const url = new URL(request.url);
  const { pathname } = url;
  const method = request.method.toUpperCase();

  try {
    if (pathname === '/health') {
      if (method !== 'GET') {
        return errorResponse('Method not allowed', 405, { Allow: 'GET, OPTIONS' });
      }
      return jsonResponse({ status: 'ok' });
    }

    if (pathname === '/api/batch') {
      if (method !== 'POST') {
        return errorResponse('Method not allowed', 405, { Allow: 'POST, OPTIONS' });
      }
      return await handleBatchRead(request, env);
    }

    if (pathname === '/api/toggle') {
      if (method !== 'POST') {
        return errorResponse('Method not allowed', 405, { Allow: 'POST, OPTIONS' });
      }
      return await handleToggleDislike(request, env);
    }

    if (pathname === '/api/me') {
      if (method !== 'DELETE') {
        return errorResponse('Method not allowed', 405, { Allow: 'DELETE, OPTIONS' });
      }
      return await handleDeleteMe(request, env);
    }

    return errorResponse('Not found', 404);
  } catch {
    // Never log request headers, Authorization tokens, or secrets
    return errorResponse('Internal server error', 500);
  }
}
