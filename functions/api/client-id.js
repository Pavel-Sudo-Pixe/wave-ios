function jsonResponse(value, status, origin) {
  return new Response(JSON.stringify(value), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "public, max-age=900",
      "Access-Control-Allow-Origin": origin,
      "Access-Control-Allow-Methods": "GET,OPTIONS",
      "Access-Control-Allow-Headers": "Accept",
      "Vary": "Origin"
    }
  });
}

export async function onRequest({ request }) {
  const origin = new URL(request.url).origin;
  if (request.method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "GET,OPTIONS",
        "Access-Control-Allow-Headers": "Accept"
      }
    });
  }
  if (request.method !== "GET") return jsonResponse({ error: "Method not allowed" }, 405, origin);

  try {
    const home = await fetch("https://soundcloud.com/", {
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; SCWave/1.0)",
        "Accept": "text/html"
      }
    });
    if (!home.ok) return jsonResponse({ error: "SoundCloud homepage returned " + home.status }, 502, origin);
    const html = await home.text();
    const direct = html.match(/client_id\s*[:=]\s*["']([A-Za-z0-9]{32})["']/);
    if (direct) return jsonResponse({ client_id: direct[1] }, 200, origin);

    const assets = [...html.matchAll(/src=["'](https:\/\/a-v2\.sndcdn\.com\/assets\/[^"']+\.js)["']/g)]
      .map(match => match[1]).slice(-16).reverse();

    for (const asset of assets) {
      try {
        const response = await fetch(asset, {
          headers: { "User-Agent": "Mozilla/5.0 (compatible; SCWave/1.0)" }
        });
        if (!response.ok) continue;
        const script = await response.text();
        const match = script.match(/client_id\s*[:=]\s*["']([A-Za-z0-9]{32})["']/);
        if (match) return jsonResponse({ client_id: match[1] }, 200, origin);
      } catch (_) {
        // Try the next public SoundCloud asset.
      }
    }
    return jsonResponse({ error: "SoundCloud client_id was not found in public web assets" }, 502, origin);
  } catch (error) {
    return jsonResponse({
      error: "Could not discover SoundCloud client_id",
      detail: error && error.message ? error.message : "Unknown error"
    }, 502, origin);
  }
}
