import { authenticateRequest } from './auth';
import {
  MAX_PREVIEW_USERS,
  type Env,
  checkToggleRateLimit,
  errorResponse,
  jsonResponse,
  readJsonBody,
  validateAvatarUrl,
  validateBatchPayload,
  validateTargetItem,
} from './security';

interface BatchQueryRow {
  id: number;
  username: string;
  avatar_url: string | null;
  total_count: number;
  disliked_by_me: number;
}

interface CountRow {
  count: number;
}

interface BatchTargetSummary {
  count: number;
  dislikedByMe: boolean;
  users: Array<{
    id: number;
    username: string;
    avatar_url: string | null;
  }>;
}

const BATCH_QUERY_WITH_USER = `
  SELECT
    user_id AS id,
    username,
    avatar_url,
    COUNT(*) OVER() AS total_count,
    MAX(CASE WHEN user_id = ? THEN 1 ELSE 0 END) OVER() AS disliked_by_me
  FROM dislikes
  WHERE target_type = ? AND target_id = ?
  ORDER BY created_at DESC
  LIMIT ${MAX_PREVIEW_USERS}
`;

const BATCH_QUERY_ANONYMOUS = `
  SELECT
    user_id AS id,
    username,
    avatar_url,
    COUNT(*) OVER() AS total_count,
    0 AS disliked_by_me
  FROM dislikes
  WHERE target_type = ? AND target_id = ?
  ORDER BY created_at DESC
  LIMIT ${MAX_PREVIEW_USERS}
`;

export async function handleBatchRead(request: Request, env: Env): Promise<Response> {
  const bodyResult = await readJsonBody(request);
  if (!bodyResult.ok) {
    return bodyResult.response;
  }

  const validation = validateBatchPayload(bodyResult.data);
  if (!validation.ok) {
    return errorResponse(validation.message, 400);
  }

  const items = validation.items;
  if (items.length === 0) {
    return jsonResponse({});
  }

  const claims = await authenticateRequest(request, env);
  const viewerUserId = claims?.userId ?? null;

  const statements = items.map((item) => {
    if (viewerUserId !== null) {
      return env.DB.prepare(BATCH_QUERY_WITH_USER).bind(viewerUserId, item.type, item.id);
    }
    return env.DB.prepare(BATCH_QUERY_ANONYMOUS).bind(item.type, item.id);
  });

  const batchResults = await env.DB.batch<BatchQueryRow>(statements);
  const responseMap: Record<string, BatchTargetSummary> = {};

  for (let i = 0; i < items.length; i++) {
    const item = items[i]!;
    const rows = batchResults[i]?.results ?? [];
    const firstRow = rows[0];

    responseMap[`${item.type}:${item.id}`] = {
      count: firstRow ? Number(firstRow.total_count) : 0,
      dislikedByMe: firstRow ? Number(firstRow.disliked_by_me) === 1 : false,
      users: rows.map((row) => ({
        id: Number(row.id),
        username: row.username,
        avatar_url: row.avatar_url ?? null,
      })),
    };
  }

  return jsonResponse(responseMap);
}

export async function handleToggleDislike(request: Request, env: Env): Promise<Response> {
  const claims = await authenticateRequest(request, env);
  if (!claims) {
    return errorResponse('Unauthorized', 401);
  }

  const rateLimit = await checkToggleRateLimit(env, claims.userId);
  if (!rateLimit.allowed) {
    return errorResponse('Too many toggle requests. Please slow down.', 429, {
      'Retry-After': String(rateLimit.retryAfterSeconds),
    });
  }

  const bodyResult = await readJsonBody(request);
  if (!bodyResult.ok) {
    return bodyResult.response;
  }

  const item = validateTargetItem(bodyResult.data);
  if (!item) {
    return errorResponse(
      'Body must be an object with a positive integer "id" and valid "type" (activity, reply, review)',
      400,
    );
  }

  const deleteResult = await env.DB.prepare(
    'DELETE FROM dislikes WHERE target_id = ? AND target_type = ? AND user_id = ?',
  )
    .bind(item.id, item.type, claims.userId)
    .run();

  if ((deleteResult.meta.changes ?? 0) > 0) {
    const countRow = await env.DB.prepare(
      'SELECT COUNT(*) AS count FROM dislikes WHERE target_type = ? AND target_id = ?',
    )
      .bind(item.type, item.id)
      .first<CountRow>();

    return jsonResponse(
      {
        disliked: false,
        count: Number(countRow?.count ?? 0),
      },
      200,
      { 'Cache-Control': 'no-store' },
    );
  }

  const now = Math.floor(Date.now() / 1000);
  const safeAvatarUrl = claims.avatarUrl ? validateAvatarUrl(claims.avatarUrl) : null;

  const [, countResult] = await env.DB.batch<CountRow>([
    env.DB.prepare(
      'INSERT OR IGNORE INTO dislikes (target_id, target_type, user_id, username, avatar_url, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    ).bind(item.id, item.type, claims.userId, claims.username, safeAvatarUrl, now),
    env.DB.prepare(
      'SELECT COUNT(*) AS count FROM dislikes WHERE target_type = ? AND target_id = ?',
    ).bind(item.type, item.id),
  ]);

  const count = Number(countResult?.results?.[0]?.count ?? 0);

  return jsonResponse(
    {
      disliked: true,
      count,
    },
    200,
    { 'Cache-Control': 'no-store' },
  );
}

export async function handleDeleteMe(request: Request, env: Env): Promise<Response> {
  const claims = await authenticateRequest(request, env);
  if (!claims) {
    return errorResponse('Unauthorized', 401);
  }

  await env.DB.prepare('DELETE FROM dislikes WHERE user_id = ?')
    .bind(claims.userId)
    .run();

  return jsonResponse(
    { deleted: true },
    200,
    { 'Cache-Control': 'no-store' },
  );
}
