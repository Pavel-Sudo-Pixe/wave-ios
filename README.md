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
- Legacy audio proxy endpoints: `/api/stream/:trackId` and `/api/stream-hls/:trackId` (not used by the current player)

### Client ID cache

A KV namespace is optional and is not required for deployment. By default, the Worker caches the public SoundCloud `client_id` in memory for three hours per Worker isolate.

The client_id is scraped from SoundCloud's public assets only when the cache is empty, or when SoundCloud answers 401 or 403 for the cached id.

To enable a persistent KV cache later:

1. Run `npx wrangler kv namespace create CLIENT_ID_CACHE`.
2. Add the returned namespace ID to `wrangler.jsonc` under `kv_namespaces`, using the binding name `CLIENT_ID_CACHE`.

Do not use a placeholder value as a KV namespace ID.

### Error responses

Any failure while talking to SoundCloud (network error, non-2xx status, or an unusable reply) returns HTTP 503 with `Content-Type: application/json` and the body `{"error": "<code>", "message": "<text>" }`. The Worker does not return 502 for these cases.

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

## Playback architecture

The web player uses the SoundCloud Widget API as its primary playback engine, matching the Android APK architecture:
- One persistent SoundCloud iframe is kept off-screen at 300×120 pixels.
- The first track is prepared while the app starts, before the user presses Play.
- Play, pause, next, previous, seek, and volume are controlled by the SCWave interface.
- SoundCloud chooses and decodes the available progressive/HLS/DRM stream; the browser player does not proxy or decode the track audio itself.
- The Worker remains necessary for SoundCloud API metadata and public client ID requests.

The host WebView still controls autoplay policy. Android APK can set `mediaPlaybackRequiresUserGesture=false`; a Telegram Mini App cannot change the iOS or Android Telegram WebView settings. A user tap is therefore required, and autoplay/background behavior must be verified on each host.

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
