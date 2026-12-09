import {
  moderateWithOmni,
  OmniModerationError,
} from "../_shared/omni_moderation.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const recentRequests = new Map<string, { windowStartedAt: number; count: number }>();
const WINDOW_MS = 60_000;
const MAX_REQUESTS_PER_WINDOW = 8;

function jsonResponse(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function isRateLimited(request: Request): boolean {
  const forwarded = request.headers.get("cf-connecting-ip") ||
    request.headers.get("x-forwarded-for")?.split(",")[0]?.trim() ||
    "unknown";
  const key = forwarded || "unknown";
  const now = Date.now();
  const current = recentRequests.get(key);

  if (!current || now - current.windowStartedAt >= WINDOW_MS) {
    recentRequests.set(key, { windowStartedAt: now, count: 1 });
  } else {
    if (current.count >= MAX_REQUESTS_PER_WINDOW) return true;
    current.count++;
  }

  if (recentRequests.size > 10_000) {
    for (const [ip, entry] of recentRequests.entries()) {
      if (now - entry.windowStartedAt >= WINDOW_MS) recentRequests.delete(ip);
    }
  }
  return false;
}

Deno.serve(async (request: Request) => {
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (request.method !== "POST") {
    return jsonResponse(405, { error: "Method not allowed." });
  }
  if (isRateLimited(request)) {
    return jsonResponse(429, { error: "Too many sign-up checks. Please wait a minute and try again." });
  }

  let body: Record<string, unknown>;
  try {
    body = await request.json();
  } catch {
    return jsonResponse(400, { error: "The sign-up details are invalid." });
  }

  const username = typeof body.username === "string" ? body.username.trim().toLowerCase() : "";
  const displayName = typeof body.display_name === "string" ? body.display_name.trim() : "";
  if (!/^[a-z0-9_]{3,24}$/.test(username) || !displayName || displayName.length > 40) {
    return jsonResponse(400, { error: "Enter a valid username and display name." });
  }

  try {
    const moderation = await moderateWithOmni(
      "Sign-up username: " + username + "\nSign-up display name: " + displayName,
    );
    if (moderation.flagged) {
      return jsonResponse(422, {
        allowed: false,
        error: "These sign-up details were flagged by AI moderation. Please choose a different username or display name.",
        code: "CONTENT_MODERATED",
        categories: Object.keys(moderation.categories),
      });
    }
    return jsonResponse(200, { allowed: true });
  } catch (error) {
    if (error instanceof OmniModerationError) {
      return jsonResponse(error.status, {
        error: error.message,
        code: "MODERATION_UNAVAILABLE",
      });
    }
    console.error("moderate-signup failed", {
      error: error instanceof Error ? error.message : "Unknown moderation error",
    });
    return jsonResponse(503, {
      error: "AI moderation is temporarily unavailable. Your account was not created. Please try again.",
      code: "MODERATION_UNAVAILABLE",
    });
  }
});
