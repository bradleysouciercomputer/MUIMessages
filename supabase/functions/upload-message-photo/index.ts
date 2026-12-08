import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const BUCKET = "message-photos";

function jsonResponse(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function readDefaultKey(keysVariable: string, legacyVariable: string): string {
  const rawKeys = Deno.env.get(keysVariable);
  if (rawKeys) {
    try {
      const keys = JSON.parse(rawKeys);
      if (typeof keys.default === "string" && keys.default) return keys.default;
    } catch {
      // Fall back to the legacy key variables for older project runtimes.
    }
  }

  const legacyKey = Deno.env.get(legacyVariable);
  if (legacyKey) return legacyKey;
  throw new Error("A required Supabase API key is not available to this function.");
}

function isStartOfFrame(marker: number) {
  return (
    marker === 0xc0 || marker === 0xc1 || marker === 0xc2 || marker === 0xc3 ||
    marker === 0xc5 || marker === 0xc6 || marker === 0xc7 ||
    marker === 0xc9 || marker === 0xca || marker === 0xcb ||
    marker === 0xcd || marker === 0xce || marker === 0xcf
  );
}

// Only well-formed, static JPEG images are accepted by this endpoint.
// The browser decodes and re-encodes user-selected raster photos as JPEG first.
// Direct Storage uploads are disabled for authenticated clients.
function inspectJpeg(bytes: Uint8Array): { width: number; height: number } | null {
  if (
    bytes.length < 16 ||
    bytes[0] !== 0xff ||
    bytes[1] !== 0xd8 ||
    bytes[2] !== 0xff ||
    bytes[bytes.length - 2] !== 0xff ||
    bytes[bytes.length - 1] !== 0xd9
  ) return null;

  let offset = 2;
  let width = 0;
  let height = 0;
  let foundFrame = false;
  let foundScan = false;

  while (offset < bytes.length - 2) {
    if (bytes[offset] !== 0xff) return null;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) return null;

    const marker = bytes[offset++];
    if (marker === 0xd9) break;
    if (marker === 0xda) {
      if (offset + 2 > bytes.length) return null;
      const scanLength = (bytes[offset] << 8) | bytes[offset + 1];
      if (scanLength < 2 || offset + scanLength > bytes.length - 2) return null;
      offset += scanLength;
      foundScan = true;
      break;
    }

    // Stand-alone markers have no length field.
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd8 || offset + 2 > bytes.length) return null;

    const segmentLength = (bytes[offset] << 8) | bytes[offset + 1];
    if (segmentLength < 2 || offset + segmentLength > bytes.length) return null;

    if (isStartOfFrame(marker)) {
      if (segmentLength < 7) return null;
      height = (bytes[offset + 3] << 8) | bytes[offset + 4];
      width = (bytes[offset + 5] << 8) | bytes[offset + 6];
      if (
        !width ||
        !height ||
        width > 12000 ||
        height > 12000 ||
        width * height > 40000000
      ) return null;
      foundFrame = true;
    }

    offset += segmentLength;
  }

  if (!foundFrame || !foundScan || offset >= bytes.length - 2) return null;
  return { width, height };
}

Deno.serve(async (request: Request) => {
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (request.method !== "POST") {
    return jsonResponse(405, { error: "Method not allowed." });
  }

  try {
    const authorization = request.headers.get("Authorization") ?? "";
    const tokenMatch = authorization.match(/^Bearer\s+(.+)$/i);
    if (!tokenMatch) {
      return jsonResponse(401, { error: "A signed-in session is required." });
    }

    const contentLength = Number(request.headers.get("content-length") || "0");
    if (contentLength > MAX_PHOTO_BYTES + 1024 * 1024) {
      return jsonResponse(413, { error: "Photos must be 10 MB or smaller." });
    }

    const url = Deno.env.get("SUPABASE_URL");
    if (!url) throw new Error("Supabase URL is not configured.");

    const publishableKey = readDefaultKey("SUPABASE_PUBLISHABLE_KEYS", "SUPABASE_ANON_KEY");
    const secretKey = readDefaultKey("SUPABASE_SECRET_KEYS", "SUPABASE_SERVICE_ROLE_KEY");

    const authClient = createClient(url, publishableKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
    const { data: userResult, error: userError } = await authClient.auth.getUser(tokenMatch[1]);
    if (userError || !userResult.user) {
      return jsonResponse(401, { error: "Your session could not be verified. Please sign in again." });
    }
    const userId = userResult.user.id;

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return jsonResponse(400, { error: "Choose one photo to upload." });
    }

    const conversationId = form.get("conversation_id");
    const photo = form.get("photo");
    if (
      typeof conversationId !== "string" ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(conversationId)
    ) {
      return jsonResponse(400, { error: "The conversation is invalid." });
    }
    if (!(photo instanceof File)) {
      return jsonResponse(400, { error: "Choose a photo to upload." });
    }
    if (
      photo.type !== "image/jpeg" ||
      !/^photo\.jpe?g$/i.test(photo.name) ||
      photo.size <= 0 ||
      photo.size > MAX_PHOTO_BYTES
    ) {
      return jsonResponse(415, { error: "Only processed JPEG photos up to 10 MB are accepted." });
    }

    const bytes = new Uint8Array(await photo.arrayBuffer());
    if (!inspectJpeg(bytes)) {
      return jsonResponse(415, { error: "The uploaded file is not a valid still JPEG photo." });
    }

    const admin = createClient(url, secretKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });

    const { data: conversation, error: conversationError } = await admin
      .from("conversations")
      .select("id, user_a, user_b")
      .eq("id", conversationId)
      .maybeSingle();

    if (conversationError) throw conversationError;
    if (!conversation || (conversation.user_a !== userId && conversation.user_b !== userId)) {
      return jsonResponse(403, { error: "You don't have access to this conversation." });
    }

    const peerId = conversation.user_a === userId ? conversation.user_b : conversation.user_a;
    const { data: profiles, error: profilesError } = await admin
      .from("profiles")
      .select("id, is_deleted")
      .in("id", [userId, peerId]);

    if (profilesError) throw profilesError;
    if (!profiles || profiles.length !== 2 || profiles.some((profile) => profile.is_deleted)) {
      return jsonResponse(403, { error: "Photos can't be sent to or from a deleted account." });
    }

    const blockFilter = "and(blocker_id.eq." + userId + ",blocked_id.eq." + peerId +
      "),and(blocker_id.eq." + peerId + ",blocked_id.eq." + userId + ")";
    const { data: blocks, error: blocksError } = await admin
      .from("user_blocks")
      .select("blocker_id")
      .or(blockFilter)
      .limit(1);

    if (blocksError) throw blocksError;
    if (blocks?.length) {
      return jsonResponse(403, { error: "Messaging is unavailable in this conversation." });
    }

    const path = conversationId + "/" + userId + "/" + crypto.randomUUID() + ".jpg";
    const { error: uploadError } = await admin.storage
      .from(BUCKET)
      .upload(path, bytes, {
        contentType: "image/jpeg",
        cacheControl: "3600",
        upsert: false,
      });

    if (uploadError) throw uploadError;
    return jsonResponse(200, { path, contentType: "image/jpeg" });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Photo upload failed.";
    return jsonResponse(500, { error: message });
  }
});
