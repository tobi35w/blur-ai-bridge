import { createHash } from "node:crypto";

function jwtExpiryMs(token) {
  const parts = String(token ?? "").split(".");
  if (parts.length !== 3) return null;
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    return Number.isFinite(payload?.exp) ? payload.exp * 1000 : null;
  } catch {
    return null;
  }
}

export function createSupabaseBridgeClient({
  supabaseUrl,
  supabaseAnonKey,
  supabaseServiceRoleKey,
  authCacheTtlMs = 45000,
  authCacheMaxEntries = 500,
  now = Date.now,
}) {
  const authCache = new Map();
  function hasSupabaseConfig() {
    return Boolean(supabaseUrl && supabaseAnonKey);
  }

  function hasSupabaseAdminConfig() {
    return Boolean(supabaseUrl && supabaseServiceRoleKey);
  }

  async function supabaseRest({ path, method = "GET", token, body, prefer }) {
    if (!hasSupabaseConfig()) {
      throw new Error("Missing SUPABASE_URL/SUPABASE_ANON_KEY in bridge env");
    }
    if (!token) throw new Error("Missing user auth token");

    const headers = {
      apikey: supabaseAnonKey,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    };
    if (prefer) headers.Prefer = prefer;

    const res = await fetch(`${supabaseUrl}${path}`, {
      method,
      headers,
      signal: AbortSignal.timeout(15000),
      body: body ? JSON.stringify(body) : undefined
    });

    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}

    if (!res.ok) {
      throw new Error(`supabase_error:${res.status} ${text}`);
    }
    return json;
  }

  async function supabaseAdminRest({ path, method = "GET", body, prefer, token }) {
    if (!hasSupabaseAdminConfig()) {
      throw new Error("Missing SUPABASE_URL/SUPABASE_SERVICE_ROLE_KEY in bridge env");
    }

    const headers = {
      apikey: supabaseServiceRoleKey,
      Authorization: `Bearer ${supabaseServiceRoleKey}`,
      "Content-Type": "application/json"
    };
    if (prefer) headers.Prefer = prefer;
    if (token) headers.Authorization = `Bearer ${token}`;

    const res = await fetch(`${supabaseUrl}${path}`, {
      method,
      headers,
      signal: AbortSignal.timeout(15000),
      body: body ? JSON.stringify(body) : undefined
    });

    const text = await res.text();
    let json = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {}

    if (!res.ok) {
      throw new Error(`supabase_admin_error:${res.status} ${text}`);
    }
    return json;
  }

  async function getUserIdFromRequest(req) {
    if (req.userId) return req.userId
    const token = String(req.headers?.authorization ?? "")
      .replace(/^Bearer\s+/i, "")
      .trim();
    if (!token) throw Object.assign(new Error("Missing auth token"), { statusCode: 401 });

    const tokenKey = createHash("sha256").update(token).digest("hex");
    const cached = authCache.get(tokenKey);
    if (cached) {
      if (cached.expiresAt > now()) return cached.userId;
      authCache.delete(tokenKey);
    }

    const useServiceRole = hasSupabaseAdminConfig();
    const headers = {
      apikey: useServiceRole ? supabaseServiceRoleKey : supabaseAnonKey,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json"
    };
    const res = await fetch(`${supabaseUrl}/auth/v1/user`, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(15000)
    });
    const text = await res.text();
    if (!res.ok) throw Object.assign(new Error(`Invalid auth token: ${text}`), { statusCode: res.status === 401 || res.status === 403 ? 401 : 503 });
    let user = null;
    try {
      user = text ? JSON.parse(text) : null;
    } catch {}
    const userId = user?.id;
    if (!userId) throw Object.assign(new Error("Invalid auth token"), { statusCode: 401 });
    const normalizedId = String(userId);
    const jwtExp = jwtExpiryMs(token);
    const expiresAt = Math.min(now() + authCacheTtlMs, jwtExp != null ? jwtExp - 5000 : Infinity);
    if (authCacheTtlMs > 0 && expiresAt > now()) {
      if (authCache.size >= authCacheMaxEntries) {
        const oldest = authCache.keys().next().value;
        if (oldest !== undefined) authCache.delete(oldest);
      }
      authCache.set(tokenKey, { userId: normalizedId, expiresAt });
    }
    return normalizedId;
  }

  return {
    hasSupabaseConfig,
    hasSupabaseAdminConfig,
    supabaseRest,
    supabaseAdminRest,
    getUserIdFromRequest,
  };
}
