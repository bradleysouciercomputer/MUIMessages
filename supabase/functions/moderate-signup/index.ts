import { Webhook } from "https://esm.sh/standardwebhooks@1.0.0";
import {
  moderateWithOmni,
  OmniModerationError,
} from "../_shared/omni_moderation.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type, webhook-id, webhook-timestamp, webhook-signature",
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

async function checkSignupNames(usernameInput: unknown, displayNameInput: unknown) {
  const username = typeof usernameInput === "string" ? usernameInput.trim().toLowerCase() : "";
  const displayName = typeof displayNameInput === "string" ? displayNameInput.trim() : "";

  if (!/^[a-z0-9_]{3,24}$/.test(username) || !displayName || displayName.length > 40) {
    return {
      allowed: false,
      error: "Enter a valid username and display name.",
      categories: [] as string[],
    };
  }

  const moderation = await moderateWithOmni(
    "Sign-up username: " + username + "\nSign-up display name: " + displayName,
  );
  return {
    allowed: !moderation.flagged,
    error: moderation.flagged
      ? "These sign-up details were flagged by AI moderation. Please choose a different username or display name."
      : null,
    categories: Object.keys(moderation.categories),
  };
}

async function handleBeforeUserCreatedHook(request: Request) {
  const secretValue = Deno.env.get("BEFORE_USER_CREATED_HOOK_SECRET")?.trim();
  if (!secretValue) {
    return jsonResponse(503, {
      error: {
        http_code: 503,
        message: "The account moderation hook is not configured. Please contact the site owner.",
      },
    });
  }

  const secret = secretValue.replace(/^v1,whsec_/, "");
  const payload = await request.text();

  let event: { user?: { user_metadata?: Record<string, unknown> } };
  try {
    const webhook = new Webhook(secret);
    event = webhook.verify(payload, Object.fromEntries(request.headers)) as typeof event;
  } catch {
    return jsonResponse(401, {
      error: {
        http_code: 401,
        message: "The account moderation request could not be verified.",
      },
    });
  }

  const metadata = event.user?.user_metadata || {};
  try {
    const result = await checkSignupNames(metadata.username, metadata.display_name);
    if (!result.allowed) {
      return jsonResponse(422, {
        error: {
          http_code: 422,
          message: result.error,
        },
      });
    }
    return jsonResponse(200, {});
  } catch (error) {
    console.error("Before User Created moderation failed", {
      error: error instanceof Error ? error.message : "Unknown moderation error",
    });
    const message = error instanceof OmniModerationError
      ? error.message
      : "AI moderation is temporarily unavailable. Please try again.";
    return jsonResponse(503, {
      error: {
        http_code: 503,
        message,
      },
    });
  }
}

Deno.serve(async (request: Request) => {
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (request.method !== "POST") {
    return jsonResponse(405, { error: "Method not allowed." });
  }

  // Supabase's signed Before User Created Auth Hook is the authoritative
  // signup check. The JSON branch below provides immediate feedback in the app.
  if (request.headers.has("webhook-id") || request.headers.has("webhook-signature")) {
    return await handleBeforeUserCreatedHook(request);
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

  try {
    const result = await checkSignupNames(body.username, body.display_name);
    if (!result.allowed) {
      return jsonResponse(422, {
        allowed: false,
        error: result.error,
        code: "CONTENT_MODERATED",
        categories: result.categories,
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
