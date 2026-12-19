const SOUNDCLOUD_API = "https://api-v2.soundcloud.com";
const SOUNDCLOUD_HOME = "https://soundcloud.com/";
const USER_AGENT = "Mozilla/5.0 (compatible; SCWave/1.0)";

function jsonResponse(value, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      ...extraHeaders
    }
  });
}

async function handleClientId() {
  try {
    const home = await fetch(SOUNDCLOUD_HOME, {
      headers: { "User-Agent": USER_AGENT, "Accept": "text/html" },
      cf: { cacheTtl: 300, cacheEverything: true }
    });
    if (!home.ok) {
      return jsonResponse({ error: "SoundCloud homepage returned " + home.status }, 502);
    }

    const html = await home.text();
    const direct = html.match(/client_id\s*[:=]\s*["']([A-Za-z0-9]{32})["']/);
    if (direct) {
      return jsonResponse({ client_id: direct[1] }, 200, {
        "Cache-Control": "public, max-age=900"
      });
    }

    const assets = [...html.matchAll(/src=["'](https:\/\/a-v2\.sndcdn\.com\/assets\/[^"']+\.js)["']/g)]
      .map(match => match[1])
      .slice(-16)
      .reverse();

    for (const asset of assets) {
      try {
        const response = await fetch(asset, {
          headers: { "User-Agent": USER_AGENT },
          cf: { cacheTtl: 300, cacheEverything: true }
        });
        if (!response.ok) continue;
        const script = await response.text();
        const found = script.match(/client_id\s*[:=]\s*["']([A-Za-z0-9]{32})["']/);
        if (found) {
          return jsonResponse({ client_id: found[1] }, 200, {
            "Cache-Control": "public, max-age=900"
          });
        }
      } catch (_) {
        // Try the next public SoundCloud frontend asset.
      }
    }

    return jsonResponse({
      error: "SoundCloud client_id was not found in public web assets"
    }, 502);
  } catch (error) {
    return jsonResponse({
      error: "Could not discover SoundCloud client_id",
      detail: error && error.message ? error.message : "Unknown error"
    }, 502);
  }
}

async function proxySoundCloud(request) {
  const incoming = new URL(request.url);
  const apiPath = incoming.pathname.replace(/^\/api(?=\/|$)/, "") || "/";

  if (!apiPath.startsWith("/") || apiPath.startsWith("//") || apiPath.split("/").includes("..")) {
    return jsonResponse({ error: "Invalid API path" }, 400);
  }

  const upstreamURL = new URL(apiPath, SOUNDCLOUD_API);
  upstreamURL.search = incoming.search;

  const headers = new Headers();
  for (const name of ["accept", "authorization", "content-type"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  headers.set("Origin", "https://soundcloud.com");
  headers.set("Referer", "https://soundcloud.com/");
  headers.set("User-Agent", USER_AGENT);

  const init = {
    method: request.method,
    headers,
    redirect: "follow"
  };
  if (!["GET", "HEAD"].includes(request.method)) init.body = request.body;

  try {
    const upstream = await fetch(upstreamURL.toString(), init);
    const responseHeaders = new Headers(upstream.headers);
    for (const name of [
      "content-encoding", "content-length", "set-cookie", "transfer-encoding",
      "connection", "keep-alive"
    ]) responseHeaders.delete(name);
    responseHeaders.set("Cache-Control", "no-store");
    responseHeaders.set("X-Content-Type-Options", "nosniff");

    return new Response(upstream.body, {
      status: upstream.status,
      statusText: upstream.statusText,
      headers: responseHeaders
    });
  } catch (error) {
    return jsonResponse({
      error: "SoundCloud API proxy request failed",
      detail: error && error.message ? error.message : "Unknown error"
    }, 502);
  }
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);

    if (url.pathname === "/api/client-id") {
      if (request.method !== "GET" && request.method !== "HEAD") {
        return jsonResponse({ error: "Method not allowed" }, 405, { Allow: "GET, HEAD" });
      }
      return handleClientId();
    }

    if (url.pathname.startsWith("/api/")) {
      if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(request.method)) {
        return jsonResponse({ error: "Method not allowed" }, 405);
      }
      return proxySoundCloud(request);
    }

    return env.ASSETS.fetch(request);
  }
};
