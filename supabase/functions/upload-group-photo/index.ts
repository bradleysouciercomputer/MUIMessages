import { createSupabaseContext } from "npm:@supabase/server";
import {
  imageDataUrl,
  moderateWithOmni,
  OmniModerationError,
} from "../_shared/omni_moderation.ts";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_GROUP_PHOTO_BYTES = 2 * 1024 * 1024;

function jsonResponse(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function isJpeg(bytes: Uint8Array): boolean {
  return bytes.length >= 16 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff &&
    bytes[bytes.length - 2] === 0xff &&
    bytes[bytes.length - 1] === 0xd9;
}

Deno.serve(async (request: Request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return jsonResponse(405, { error: "Method not allowed." });

  try {
    const { data: context, error: contextError } = await createSupabaseContext(request, { auth: "user" });
    if (contextError || !context) {
      return jsonResponse(contextError?.status || 401, { error: "Your session could not be verified. Please sign in again." });
    }

    const userId = context.userClaims?.id;
    const admin = context.supabaseAdmin;
    if (typeof userId !== "string" || !UUID_PATTERN.test(userId)) {
      return jsonResponse(401, { error: "A signed-in account is required." });
    }

    let form: FormData;
    try {
      form = await request.formData();
    } catch {
      return jsonResponse(400, { error: "The group photo upload request is invalid." });
    }

    const conversationId = form.get("conversation_id");
    const photoValue = form.get("photo");
    if (typeof conversationId !== "string" || !UUID_PATTERN.test(conversationId)) {
      return jsonResponse(400, { error: "The group is invalid." });
    }
    if (!(photoValue instanceof File) || photoValue.type !== "image/jpeg" ||
        photoValue.size <= 0 || photoValue.size > MAX_GROUP_PHOTO_BYTES) {
      return jsonResponse(415, { error: "Group photos must be processed JPG images up to 2 MB." });
    }

    const { data: conversation, error: conversationError } = await admin
      .from("conversations")
      .select("id, conversation_type")
      .eq("id", conversationId)
      .maybeSingle();
    if (conversationError) throw conversationError;
    if (!conversation || conversation.conversation_type !== "group") {
      return jsonResponse(404, { error: "The group could not be found." });
    }

    const { data: membership, error: membershipError } = await admin
      .from("conversation_members")
      .select("role, left_at")
      .eq("conversation_id", conversationId)
      .eq("user_id", userId)
      .is("left_at", null)
      .maybeSingle();
    if (membershipError) throw membershipError;
    if (!membership || membership.role !== "owner") {
      return jsonResponse(403, { error: "Only the group owner can change the group photo." });
    }

    const { data: identity, error: identityError } = await admin
      .from("profiles")
      .select("id, is_deleted")
      .eq("id", userId)
      .maybeSingle();
    if (identityError) throw identityError;
    if (!identity || identity.is_deleted) {
      return jsonResponse(403, { error: "This account cannot update the group photo." });
    }

    const bytes = new Uint8Array(await photoValue.arrayBuffer());
    if (bytes.length <= 0 || bytes.length > MAX_GROUP_PHOTO_BYTES || !isJpeg(bytes)) {
      return jsonResponse(415, { error: "The group photo is not a valid processed JPG." });
    }

    const moderation = await moderateWithOmni([{
      type: "image_url",
      image_url: { url: imageDataUrl(bytes, "image/jpeg") },
    }]);
    if (moderation.flagged) {
      return jsonResponse(422, {
        error: "This group photo was flagged by AI moderation and was not saved. Please choose a different photo.",
        code: "CONTENT_MODERATED",
        categories: Object.keys(moderation.categories),
      });
    }

    const path = conversationId + "/" + userId + "/" + crypto.randomUUID() + ".jpg";
    const { error: uploadError } = await admin.storage
      .from("group-photos")
      .upload(path, bytes, {
        contentType: "image/jpeg",
        cacheControl: "60",
        upsert: false,
      });
    if (uploadError) throw uploadError;

    return jsonResponse(200, { path, contentType: "image/jpeg" });
  } catch (error) {
    if (error instanceof OmniModerationError) {
      return jsonResponse(error.status, {
        error: error.message,
        code: "MODERATION_UNAVAILABLE",
      });
    }
    console.error("upload-group-photo failed", {
      error: error instanceof Error ? error.message.slice(0, 400) : "unknown_error",
    });
    return jsonResponse(500, { error: "The group photo couldn't be uploaded. Please try again." });
  }
});
