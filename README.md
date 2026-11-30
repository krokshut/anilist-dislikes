# AniList Dislikes

Userscript and backend for showing and toggling dislikes on AniList activities, replies, and reviews. Works in ScriptCat, Tampermonkey, and Violentmonkey.

## What It Does

- Adds a dislike button and count next to the comment/like controls on home feeds, user profiles, activity pages, replies, and reviews.
- Shows a tooltip listing up to 10 recent dislikers when hovering over a count.
- Adapts to AniList Light, Dark, and High Contrast themes.
- Lets anyone view counts without logging in, and prompts AniList OAuth login only when you click dislike.

## Installation

1. Install a userscript manager (ScriptCat, Tampermonkey, or Violentmonkey).
2. Install the script:
   - GreasyFork: [AniList Dislikes on GreasyFork](https://greasyfork.org/en/scripts/608197-anilist-dislikes)
   - Direct install from GitHub: [userscript/anilist-dislikes.user.js](https://raw.githubusercontent.com/krokshut/anilist-dislikes/main/userscript/anilist-dislikes.user.js)

## Privacy

The database ([`migrations/0001_init.sql`](migrations/0001_init.sql)) stores only the target type and ID, your AniList user ID, username, avatar URL, and timestamp. It never stores IP addresses, User-Agents, emails, or OAuth tokens.

AniList OAuth tokens have full account permissions, so [`auth-service/api/auth/callback.ts`](auth-service/api/auth/callback.ts) exchanges the authorization code, queries `Viewer { id name avatar { medium } }` once in memory, discards the AniList token immediately, and issues a signed 365-day session JWT for the dislike API only.

Session JWTs are stored in your userscript manager (`GM_setValue`) keyed by active AniList username, keeping alt accounts and private windows isolated and preventing page scripts from reading your token. You can remove all of your dislike rows from the server (`DELETE /api/me`) and clear your local token at any time via **Delete All My Dislike Data** in the script menu.

## Self-Hosting

The backend is split into two small services because AniList's Cloudflare WAF blocks outbound `fetch()` requests from Cloudflare Workers IP ranges:

- `src/` runs on Cloudflare Workers + D1 for `/health`, `/api/batch`, `/api/toggle`, and `/api/me`.
- `auth-service/` runs on Vercel (Node.js runtime) for `/api/auth/login` and `/api/auth/callback`.

### Cloudflare Worker + D1

```bash
npm install
npx wrangler login
npx wrangler d1 create anilist-dislikes
# Add the returned database_id to wrangler.toml
npx wrangler d1 migrations apply anilist-dislikes --remote

openssl rand -base64 32 | npx wrangler secret put JWT_SECRET
npx wrangler deploy
```

### Vercel Auth Service

Create an AniList developer client at https://anilist.co/settings/developer with the redirect URL `https://<your-vercel-domain>/api/auth/callback`, then deploy `auth-service/`:

```bash
cd auth-service
npm install
npx vercel login
npx vercel link
npx vercel env add ANILIST_CLIENT_ID production
npx vercel env add ANILIST_CLIENT_SECRET production
npx vercel env add JWT_SECRET production # Must match the Cloudflare Worker secret
npx vercel --prod
```

Update `API_ORIGIN`, `AUTH_ORIGIN`, and `@connect` in `userscript/anilist-dislikes.user.js` to point to your own Worker and Vercel domains.

## License

[MIT](LICENSE)
