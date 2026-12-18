import {
  imageDataUrl,
  moderateWithOmni,
  OmniModerationError,
} from "../_shared/omni_moderation.ts";
import { createSupabaseContext } from "npm:@supabase/server";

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

function isStartOfFrame(marker: number) {
  return (
    marker === 0xc0 || marker === 0xc1 || marker === 0xc2 || marker === 0xc3 ||
    marker === 0xc5 || marker === 0xc6 || marker === 0xc7 ||
    marker === 0xc9 || marker === 0xca || marker === 0xcb ||
    marker === 0xcd || marker === 0xce || marker === 0xcf
  );
}

// The endpoint only stores normalized still JPEG photos.
function inspectJpeg(bytes: Uint8Array): boolean {
  if (
    bytes.length < 16 ||
    bytes[0] !== 0xff ||
    bytes[1] !== 0xd8 ||
    bytes[2] !== 0xff ||
    bytes[bytes.length - 2] !== 0xff ||
    bytes[bytes.length - 1] !== 0xd9
  ) return false;

  let offset = 2;
  let foundFrame = false;
  let foundScan = false;

  while (offset < bytes.length - 2) {
    if (bytes[offset] !== 0xff) return false;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) return false;

    const marker = bytes[offset++];
    if (marker === 0xd9) break;

    if (marker === 0xda) {
      if (offset + 2 > bytes.length) return false;
      const scanLength = (bytes[offset] << 8) | bytes[offset + 1];
      if (scanLength < 2 || offset + scanLength > bytes.length - 2) return false;
      foundScan = true;
      break;
    }

    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
    if (marker === 0xd8 || offset + 2 > bytes.length) return false;

    const segmentLength = (bytes[offset] << 8) | bytes[offset + 1];
    if (segmentLength < 2 || offset + segmentLength > bytes.length) return false;

    if (isStartOfFrame(marker)) {
      if (segmentLength < 7) return false;
      const height = (bytes[offset + 3] << 8) | bytes[offset + 4];
      const width = (bytes[offset + 5] << 8) | bytes[offset + 6];
      if (
        !width || !height ||
        width > 12000 || height > 12000 ||
        width * height > 40000000
      ) return false;
      foundFrame = true;
    }

    offset += segmentLength;
  }

  return foundFrame && foundScan;
}

Deno.serve(async (request: Request) => {
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (request.method !== "POST") {
    return jsonResponse(405, { error: "Method not allowed." });
  }

  let stage = "authentication";
  try {
    // Use Supabase's supported server context to resolve current publishable
    // and secret keys correctly, including the separate admin client.
    const { data: context, error: contextError } = await createSupabaseContext(
      request,
      { auth: "user" },
    );
    if (contextError || !context) {
      return jsonResponse(contextError?.status || 401, {
        error: "Your session could not be verified. Please sign in again.",
      });
    }

    const userSupabase = context.supabase;
    const admin = context.supabaseAdmin;
    const userId = context.userClaims?.id;
    if (typeof userId !== "string" || !userId) {
      return jsonResponse(401, { error: "A signed-in account is required." });
    }

    stage = "request validation";
    const contentLength = Number(request.headers.get("content-length") || "0");
    if (contentLength > MAX_PHOTO_BYTES + 1024 * 1024) {
      return jsonResponse(413, { error: "Photos must be 10 MB or smaller." });
    }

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
      return jsonResponse(400, { error: "Choose one photo to upload." });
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

    stage = "conversation authorization";
    const { data: conversation, error: conversationError } = await userSupabase
      .from("conversations")
      .select("id, user_a, user_b, moderation_mode")
      .eq("id", conversationId)
      .maybeSingle();

    if (conversationError) throw conversationError;
    if (!conversation || (conversation.user_a !== userId && conversation.user_b !== userId)) {
      return jsonResponse(403, { error: "You don't have access to this conversation." });
    }

    const peerId = conversation.user_a === userId ? conversation.user_b : conversation.user_a;
    const { data: profiles, error: profilesError } = await userSupabase
      .from("profiles")
      .select("id, is_deleted")
      .in("id", [userId, peerId]);

    if (profilesError) throw profilesError;
    if (!profiles || profiles.length !== 2 || profiles.some((profile) => profile.is_deleted)) {
      return jsonResponse(403, { error: "Photos can't be sent to or from a deleted account." });
    }

    const blockFilter =
      "and(blocker_id.eq." + userId + ",blocked_id.eq." + peerId +
      "),and(blocker_id.eq." + peerId + ",blocked_id.eq." + userId + ")";
    const { data: blocks, error: blocksError } = await userSupabase
      .from("user_blocks")
      .select("blocker_id")
      .or(blockFilter)
      .limit(1);

    if (blocksError) throw blocksError;
    if (blocks?.length) {
      return jsonResponse(403, { error: "Messaging is unavailable in this conversation." });
    }

    if (conversation.moderation_mode !== "unrestricted") {
      stage = "photo moderation";
      const moderation = await moderateWithOmni([{
        type: "image_url",
        image_url: { url: imageDataUrl(bytes, "image/jpeg") },
      }]);
      if (moderation.flagged) {
        return jsonResponse(422, {
          error: "This photo was flagged by AI moderation and was not sent. Please choose a different photo.",
          code: "CONTENT_MODERATED",
          categories: Object.keys(moderation.categories),
        });
      }
    }

    stage = "photo storage";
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
    if (error instanceof OmniModerationError) {
      console.error("Message-photo moderation unavailable", { status: error.status });
      return jsonResponse(error.status, { error: error.message, code: "MODERATION_UNAVAILABLE" });
    }
    const message = error instanceof Error ? error.message : "Unknown upload error";
    const code = typeof error === "object" && error !== null && "code" in error
      ? String((error as { code?: unknown }).code || "")
      : "";
    console.error("upload-message-photo failed", { stage, message, code });

    const safeMessage = stage === "photo storage"
      ? "The photo could not be stored. Please try again."
      : stage === "conversation authorization"
        ? "Your conversation could not be verified. Please refresh and try again."
        : "The photo upload failed. Please try again.";

    return jsonResponse(500, { error: safeMessage, code: "PHOTO_UPLOAD_FAILED" });
  }
});
