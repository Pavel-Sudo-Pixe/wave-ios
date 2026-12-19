const UPSTREAM = "https://api-v2.soundcloud.com";

function corsHeaders(origin) {
  return {
    "Access-Control-Allow-Origin": origin,
    "Access-Control-Allow-Methods": "GET,HEAD,POST,PUT,PATCH,DELETE,OPTIONS",
    "Access-Control-Allow-Headers": "Authorization,Content-Type,Accept",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

export async function onRequest({ request }) {
  const origin = new URL(request.url).origin;
  const cors = corsHeaders(origin);
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });

  if (!["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"].includes(request.method)) {
    return new Response(JSON.stringify({ error: "Method not allowed" }), {
      status: 405, headers: { ...cors, "Content-Type": "application/json" }
    });
  }

  const incoming = new URL(request.url);
  const apiPath = incoming.pathname.replace(/^\/api(?=\/|$)/, "") || "/";
  if (apiPath.includes("..") || apiPath.startsWith("//")) {
    return new Response(JSON.stringify({ error: "Invalid API path" }), {
      status: 400, headers: { ...cors, "Content-Type": "application/json" }
    });
  }

  const upstreamURL = new URL(apiPath, UPSTREAM);
  upstreamURL.search = incoming.search;
  const headers = new Headers();
  for (const name of ["accept", "authorization", "content-type"]) {
    const value = request.headers.get(name);
    if (value) headers.set(name, value);
  }
  headers.set("Origin", "https://soundcloud.com");
  headers.set("Referer", "https://soundcloud.com/");
  headers.set("User-Agent", "Mozilla/5.0 (compatible; SCWave/1.0)");

  const init = { method: request.method, headers, redirect: "follow" };
  if (!["GET", "HEAD"].includes(request.method)) init.body = request.body;

  try {
    const upstream = await fetch(upstreamURL.toString(), init);
    const outHeaders = new Headers(upstream.headers);
    for (const name of ["content-encoding", "content-length", "set-cookie", "transfer-encoding"]) outHeaders.delete(name);
    for (const [name, value] of Object.entries(cors)) outHeaders.set(name, value);
    outHeaders.set("Cache-Control", "no-store");
    return new Response(upstream.body, {
      status: upstream.status, statusText: upstream.statusText, headers: outHeaders
    });
  } catch (error) {
    return new Response(JSON.stringify({
      error: "SoundCloud API proxy request failed",
      detail: error && error.message ? error.message : "Unknown error"
    }), {
      status: 502, headers: { ...cors, "Content-Type": "application/json" }
    });
  }
}
