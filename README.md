# SCWave

SCWave web player, PWA installation shell, and Cloudflare Worker backend.

## Cloudflare Worker

This repository is the one connected to Cloudflare: `Pavel-Sudo-Pixe/wave-ios`.

The Worker is configured by `wrangler.jsonc`:
- Worker name: `wave-ios`
- Worker entry point: `worker/index.js`
- Static web app directory: `web/`
- SoundCloud API proxy: `/api/*`
- SoundCloud public client ID endpoint: `/api/client-id`
- Audio proxy (Range-aware, redirects followed inside the Worker): `/api/stream/:trackId`
- KV binding `CLIENT_ID_CACHE`: caches the SoundCloud client_id for 3 hours

### KV namespace for the client_id cache

The Worker stores the public SoundCloud client_id in Workers KV under the binding name `CLIENT_ID_CACHE`. The client_id is scraped from SoundCloud's public assets only when the cache is empty, or when SoundCloud answers 401 or 403 for the cached id.

`wrangler.jsonc` contains a placeholder `id`. Before the first deploy:

1. Run `npx wrangler kv namespace create CLIENT_ID_CACHE`.
2. Replace `REPLACE_WITH_KV_NAMESPACE_ID` in `wrangler.jsonc` with the returned `id`.

Without the binding the Worker still runs, but it keeps the client_id only in memory for each instance.

### Error responses

Any failure while talking to SoundCloud (network error, non-2xx status, or an unusable reply) returns HTTP 503 with `Content-Type: application/json` and the body `{"error": "<code>", "message": "<text>"}`. The Worker does not return 502 for these cases.

### Cloudflare Builds settings

Open Cloudflare → Workers & Pages → `wave-ios` → Settings → Builds.

Use these values:

| Setting | Value |
|---|---|
| Git repository | `Pavel-Sudo-Pixe/wave-ios` |
| Production branch | `main` |
| Root directory | repository root / blank |
| Build command | leave empty |
| Deploy command | `npm run deploy` |

Save and trigger a new deployment. The deployment command runs Wrangler, which reads `wrangler.jsonc` and uploads both the Worker and static assets from `web/`.

The production address remains `https://wave-ios.gorkusinpavel.workers.dev`.

## iPhone installation

1. Open the Worker URL in Safari.
2. Tap Share → Add to Home Screen.
3. Confirm. Launch SCWave using the new home-screen icon.

On Android, open it in Chrome and choose Install app / Add to Home screen.

## Telegram Mini App

After confirming the site works, assign this same HTTPS URL to a Telegram bot through [@BotFather](https://t.me/BotFather). See [TELEGRAM.md](./TELEGRAM.md).

## Known limitations

- SoundCloud API requests are proxied by the Worker. Public SoundCloud client ID discovery reads SoundCloud public frontend assets and can break if their website changes.
- The former Android/iOS cookie login based on `oauth_token` is not available in a normal web page. The web version currently supports public tracks and public profile links; it does not yet provide full personal-account OAuth.
- Media Session can expose track details and playback buttons, but iOS Safari or Telegram may suspend playback from the embedded SoundCloud player when the app is backgrounded or the screen is locked. Background playback is not guaranteed.
- Search and streaming need an internet connection. The service worker caches only the application shell.
- Cloudflare deployment, SoundCloud playback, and iPhone background behavior still need real-device verification.
