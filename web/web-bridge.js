/* SCWave browser bridge. The Cloudflare Worker provides /api/* and /api/client-id. */
(() => {
  "use strict";
  const API_PREFIX = "/api";
  const MEDIA_ACTIONS = {
    play: "play", pause: "pause",
    previoustrack: "prev", nexttrack: "next",
  };

  function json(value) {
    try { return JSON.stringify(value); } catch (_) { return "{}"; }
  }
  function deliver(id, status, body) {
    const payload = { status, body: typeof body === "string" ? body : json(body) };
    const send = () => {
      if (typeof window.__bridgeResult === "function") window.__bridgeResult(id, payload);
      else window.setTimeout(send, 20);
    };
    send();
  }
  function notify(message) {
    const show = () => {
      let node = document.getElementById("scwave-web-notice");
      if (!node) {
        node = document.createElement("div");
        node.id = "scwave-web-notice";
        node.setAttribute("role", "status");
        Object.assign(node.style, {
          position: "fixed", zIndex: "999999", left: "16px", right: "16px",
          bottom: "calc(18px + env(safe-area-inset-bottom, 0px))",
          padding: "13px 16px", borderRadius: "14px", color: "#fff",
          background: "rgba(30, 20, 48, .96)", border: "1px solid rgba(255,255,255,.2)",
          boxShadow: "0 8px 28px rgba(0,0,0,.35)", font: "14px/1.45 system-ui, sans-serif",
          textAlign: "center"
        });
        document.body.appendChild(node);
      }
      node.textContent = message;
      node.hidden = false;
      clearTimeout(node._scwaveTimer);
      node._scwaveTimer = setTimeout(() => { node.hidden = true; }, 5500);
    };
    if (document.body) show();
    else document.addEventListener("DOMContentLoaded", show, { once: true });
  }

  function apiURL(path, params) {
    let parsed;
    try { parsed = new URL(path || "/", window.location.href); }
    catch (_) { parsed = new URL("/", window.location.href); }
    const url = new URL(API_PREFIX + parsed.pathname, window.location.href);
    if (parsed.search) {
      new URLSearchParams(parsed.search).forEach((value, key) => url.searchParams.append(key, value));
    }
    let authorization = "";
    Object.entries(params || {}).forEach(([key, value]) => {
      if (key.toLowerCase() === "authorization") {
        authorization = String(value || "");
        return;
      }
      if (value === undefined || value === null) return;
      url.searchParams.set(key, typeof value === "object" ? JSON.stringify(value) : String(value));
    });
    return { url, authorization };
  }

  async function request(id, httpMethod, path, paramsJSON, bodyJSON) {
    try {
      const params = JSON.parse(paramsJSON || "{}");
      const method = String(httpMethod || "GET").toUpperCase();
      const { url, authorization } = apiURL(path, params);
      const headers = { Accept: "application/json" };
      if (authorization) headers.Authorization = authorization;
      let body;
      if (!["GET", "HEAD"].includes(method) && bodyJSON && bodyJSON !== "null") {
        body = bodyJSON;
        headers["Content-Type"] = "application/json";
      }
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      try {
        const response = await fetch(url.pathname + url.search, {
          method, headers, body, credentials: "same-origin", cache: "no-store",
          signal: controller.signal
        });
        deliver(id, response.status, await response.text());
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      deliver(id, 0, { error: error && error.message ? error.message : "Network error" });
    }
  }

  async function fetchClientId(id) {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 10000);
      try {
        const response = await fetch("/api/client-id", {
          headers: { Accept: "application/json" },
          credentials: "same-origin",
          signal: controller.signal
        });
        deliver(id, response.status, await response.text());
      } finally {
        clearTimeout(timer);
      }
    } catch (error) {
      deliver(id, 0, { error: error && error.message ? error.message : "SoundCloud client_id request failed" });
    }
  }

  function setMediaMetadata(title, artist, artworkURL, playing, durationMilliseconds) {
    if (!("mediaSession" in navigator)) return;
    try {
      if ("MediaMetadata" in window) {
        const artwork = artworkURL ? [
          { src: artworkURL, sizes: "96x96", type: "image/jpeg" },
          { src: artworkURL, sizes: "256x256", type: "image/jpeg" },
          { src: artworkURL, sizes: "512x512", type: "image/jpeg" }
        ] : [];
        navigator.mediaSession.metadata = new MediaMetadata({
          title: title || "SCWave", artist: artist || "SoundCloud",
          album: "SCWave", artwork
        });
      }
      navigator.mediaSession.playbackState = playing ? "playing" : "paused";
      if (!window.__scwaveMediaHandlersInstalled) {
        Object.entries(MEDIA_ACTIONS).forEach(([action, command]) => {
          try {
            navigator.mediaSession.setActionHandler(action, () => {
              if (typeof window.__mediaCommand === "function") window.__mediaCommand(command);
            });
          } catch (_) {}
        });
        try {
          navigator.mediaSession.setActionHandler("stop", () => {
            if (typeof window.__mediaCommand === "function") window.__mediaCommand("pause");
          });
        } catch (_) {}
        window.__scwaveMediaHandlersInstalled = true;
      }
      if (durationMilliseconds > 0 && navigator.mediaSession.setPositionState) {
        try {
          navigator.mediaSession.setPositionState({
            duration: durationMilliseconds / 1000, playbackRate: 1, position: 0
          });
        } catch (_) {}
      }
    } catch (error) {
      console.debug("[SCWave] Media Session metadata unavailable", error);
    }
  }

  function initTelegram() {
    const webApp = window.Telegram && window.Telegram.WebApp;
    if (!webApp) return;
    try {
      webApp.ready();
      webApp.expand();
      if (typeof webApp.disableVerticalSwipes === "function") webApp.disableVerticalSwipes();
      document.documentElement.dataset.host = "telegram";
      window.SCWaveTelegram = webApp;
    } catch (error) {
      console.debug("[SCWave] Telegram WebApp setup skipped", error);
    }
  }

  window.SCBridge = {
    request: (id, method, path, paramsJSON, bodyJSON) => request(id, method, path, paramsJSON, bodyJSON),
    fetchClientId: (id) => fetchClientId(id),
    getToken: (id) => deliver(id, 200, { token: "" }),
    startLogin: () => {
      try { localStorage.removeItem("loginPending"); } catch (_) {}
      notify("Вход в личный аккаунт SoundCloud пока не подключён в веб-версии. Публичную музыку можно искать без входа; публичный профиль можно подключить ссылкой в настройках.");
    },
    clearCookies: () => {},
    updateMedia: (title, artist, artworkURL, durationMilliseconds, liked, playing) =>
      setMediaMetadata(title, artist, artworkURL, !!playing, Number(durationMilliseconds) || 0),
    setViz: () => {},
    setLightBars: (light) => {
      const theme = document.querySelector('meta[name="theme-color"]');
      if (theme) theme.content = light ? "#f6f6fb" : "#0b0620";
    },
    getInsets: () => "0,0,0,0"
  };

  if ("serviceWorker" in navigator && /^https?:$/.test(window.location.protocol)) {
    const registerShellCache = () => {
      navigator.serviceWorker.register("./sw.js", { scope: "./" })
        .catch(error => console.warn("[SCWave] Service worker registration failed", error));
    };
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", registerShellCache, { once: true });
    } else {
      registerShellCache();
    }
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", initTelegram, { once: true });
  else initTelegram();
})();
