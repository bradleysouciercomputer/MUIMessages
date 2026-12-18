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
const MAX_PROFILE_PHOTO_BYTES = 5 * 1024 * 1024;
const MESSAGE_PHOTO_BUCKET = "message-photos";

function jsonResponse(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function isJpeg(bytes: Uint8Array): boolean {
  return (
    bytes.length >= 16 &&
    bytes[0] === 0xff &&
    bytes[1] === 0xd8 &&
    bytes[2] === 0xff &&
    bytes[bytes.length - 2] === 0xff &&
    bytes[bytes.length - 1] === 0xd9
  );
}

function errorDetails(error: unknown): Record<string, string> {
  if (error instanceof Error) {
    return {
      name: error.name,
      message: error.message.slice(0, 300),
    };
  }
  if (error && typeof error === "object") {
    const item = error as Record<string, unknown>;
    const details: Record<string, string> = {};
    for (const key of ["name", "message", "code", "status", "statusCode", "hint"]) {
      const value = item[key];
      if (typeof value === "string" || typeof value === "number") {
        details[key] = String(value).slice(0, 300);
      }
    }
    return Object.keys(details).length ? details : { type: "non_error_object" };
  }
  return { type: typeof error, message: String(error).slice(0, 300) };
}

type ConversationVerification =
  | { ok: true; conversation: any; memberIds: string[] }
  | { ok: false; response: Response };

async function verifyConversation(
  admin: any,
  userId: string,
  conversationId: string,
  markStage: (value: string) => void,
): Promise<ConversationVerification> {
  markStage("conversation lookup");
  const { data: conversation, error: conversationError } = await admin
    .from("conversations")
    .select("id, conversation_type, moderation_mode")
    .eq("id", conversationId)
    .maybeSingle();

  if (conversationError) throw conversationError;
  if (!conversation) {
    return { ok: false, response: jsonResponse(403, { error: "You don't have access to this conversation." }) };
  }

  markStage("active membership verification");
  const { data: memberships, error: membershipError } = await admin
    .from("conversation_members")
    .select("user_id")
    .eq("conversation_id", conversationId)
    .is("left_at", null);

  if (membershipError) throw membershipError;
  const memberIds = [...new Set((memberships || []).map((item: any) => item.user_id))];
  if (!memberIds.includes(userId)) {
    return { ok: false, response: jsonResponse(403, { error: "You don't have access to this conversation." }) };
  }

  markStage("conversation profile verification");
  const { data: profiles, error: profilesError } = await admin
    .from("profiles")
    .select("id, is_deleted")
    .in("id", memberIds);

  if (profilesError) throw profilesError;
  if (!profiles || profiles.length !== memberIds.length || profiles.some((profile: any) => profile.is_deleted)) {
    return { ok: false, response: jsonResponse(403, { error: "Messaging is unavailable in this conversation." }) };
  }

  if (conversation.conversation_type === "direct") {
    if (memberIds.length !== 2) {
      return { ok: false, response: jsonResponse(403, { error: "This direct conversation could not be verified." }) };
    }
    const peerId = memberIds.find((id) => id !== userId);
    if (!peerId) {
      return { ok: false, response: jsonResponse(403, { error: "This direct conversation could not be verified." }) };
    }

    markStage("conversation block verification");
    const blockFilter =
      "and(blocker_id.eq." + userId + ",blocked_id.eq." + peerId +
      "),and(blocker_id.eq." + peerId + ",blocked_id.eq." + userId + ")";
    const { data: blocks, error: blocksError } = await admin
      .from("user_blocks")
      .select("blocker_id")
      .or(blockFilter)
      .limit(1);

    if (blocksError) throw blocksError;
    if (blocks?.length) {
      return {
        ok: false,
        response: jsonResponse(403, { error: "Messaging is unavailable in this conversation." }),
      };
    }
  }

  return { ok: true, conversation, memberIds };
}

async function updateProfile(
  request: Request,
  userSupabase: any,
  admin: any,
  userId: string,
) {
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return jsonResponse(400, { error: "The profile update request is invalid." });
  }

  const displayName = String(form.get("display_name") || "").trim();
  const bio = String(form.get("bio") || "").trim();
  const removeAvatar = form.get("remove_avatar") === "true";
  const avatarValue = form.get("avatar");
  const avatar = avatarValue instanceof File ? avatarValue : null;

  if (!displayName || displayName.length > 40) {
    return jsonResponse(400, { error: "Enter a display name up to 40 characters long." });
  }
  if (bio.length > 280) {
    return jsonResponse(400, { error: "Your bio must be 280 characters or fewer." });
  }
  if (avatar && (
    avatar.type !== "image/jpeg" ||
    avatar.size <= 0 ||
    avatar.size > MAX_PROFILE_PHOTO_BYTES
  )) {
    return jsonResponse(415, { error: "Profile photos must be processed JPG images up to 5 MB." });
  }

  const { data: identity, error: identityError } = await userSupabase
    .from("profiles")
    .select("id, is_deleted")
    .eq("id", userId)
    .maybeSingle();

  if (identityError) throw identityError;
  if (!identity || identity.is_deleted) {
    return jsonResponse(403, { error: "This account cannot update its profile." });
  }

  const { data: current, error: currentError } = await userSupabase
    .from("profile_details")
    .select("id, avatar_path")
    .eq("id", userId)
    .maybeSingle();

  if (currentError) throw currentError;
  if (!current) return jsonResponse(404, { error: "Your profile could not be found." });

  let avatarBytes: Uint8Array | null = null;
  if (avatar) {
    avatarBytes = new Uint8Array(await avatar.arrayBuffer());
    if (!isJpeg(avatarBytes)) {
      return jsonResponse(415, { error: "The profile photo is not a valid processed JPG." });
    }
  }

  const moderationInputs: Array<
    { type: "text"; text: string } |
    { type: "image_url"; image_url: { url: string } }
  > = [
    {
      type: "text",
      text: "Profile display name:\n" + displayName + "\nProfile bio:\n" + bio,
    },
  ];

  if (avatarBytes && avatar) {
    moderationInputs.push({
      type: "image_url",
      image_url: { url: imageDataUrl(avatarBytes, "image/jpeg") },
    });
  }

  const moderation = await moderateWithOmni(moderationInputs);
  if (moderation.flagged) {
    return jsonResponse(422, {
      error: "Your profile update was flagged by AI moderation. Please revise the name, bio, or photo and try again.",
      code: "CONTENT_MODERATED",
      categories: Object.keys(moderation.categories),
    });
  }

  let nextAvatarPath = removeAvatar ? null : current.avatar_path;
  let uploadedAvatarPath: string | null = null;

  if (avatarBytes) {
    uploadedAvatarPath = userId + "/" + crypto.randomUUID() + ".jpg";
    const { error: uploadError } = await admin.storage
      .from("avatars")
      .upload(uploadedAvatarPath, avatarBytes, {
        contentType: "image/jpeg",
        cacheControl: "60",
        upsert: false,
      });

    if (uploadError) throw uploadError;
    nextAvatarPath = uploadedAvatarPath;
  }

  const { data: updated, error: updateError } = await admin
    .from("profile_details")
    .update({
      display_name: displayName,
      bio,
      avatar_path: nextAvatarPath,
    })
    .eq("id", userId)
    .select("id, display_name, bio, avatar_path")
    .single();

  if (updateError || !updated) {
    if (uploadedAvatarPath) {
      const { error: cleanupError } = await admin.storage
        .from("avatars")
        .remove([uploadedAvatarPath]);
      if (cleanupError) console.error("Could not clean up rejected profile upload", cleanupError.message);
    }
    if (updateError) throw updateError;
    throw new Error("The profile could not be saved.");
  }

  let avatarCleanupWarning = false;
  if (current.avatar_path && current.avatar_path !== nextAvatarPath) {
    const { error: removeOldError } = await admin.storage
      .from("avatars")
      .remove([current.avatar_path]);
    if (removeOldError) {
      avatarCleanupWarning = true;
      console.error("Could not remove replaced profile photo", {
        userId,
        error: removeOldError.message,
      });
    }
  }

  return jsonResponse(200, { profile: updated, avatarCleanupWarning });
}

async function sendMessage(
  body: Record<string, unknown>,
  userSupabase: any,
  admin: any,
  userId: string,
  markStage: (value: string) => void,
) {
  markStage("message validation");
  const conversationId = body.conversation_id;
  const text = typeof body.body === "string" ? body.body.trim() : "";
  const imagePath = body.image_path === null || body.image_path === undefined
    ? null
    : body.image_path;

  if (typeof conversationId !== "string" || !UUID_PATTERN.test(conversationId)) {
    return jsonResponse(400, { error: "The conversation is invalid." });
  }
  if (typeof body.body !== "string" || text.length > 4000 || (!text && !imagePath)) {
    return jsonResponse(400, { error: "Enter a message or attach a photo." });
  }

  const verified = await verifyConversation(admin, userId, conversationId, markStage);
  if (!verified.ok) return verified.response;

  if (text && verified.conversation.moderation_mode !== "unrestricted") {
    markStage("OpenAI text moderation");
    const moderation = await moderateWithOmni(text);
    if (moderation.flagged) {
      return jsonResponse(422, {
        error: "This message was flagged by AI moderation. Please revise it and try again.",
        code: "CONTENT_MODERATED",
        categories: Object.keys(moderation.categories),
      });
    }
  }

  if (imagePath !== null) {
    markStage("message photo reference validation");
    if (typeof imagePath !== "string") {
      return jsonResponse(400, { error: "The photo attachment is invalid." });
    }
    const parts = imagePath.split("/");
    if (
      parts.length !== 3 ||
      parts[0] !== conversationId ||
      parts[1] !== userId ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$/i.test(parts[2])
    ) {
      return jsonResponse(400, { error: "The photo attachment is invalid." });
    }

    markStage("message photo duplicate check");
    const { data: existingMessage, error: existingMessageError } = await admin
      .from("messages")
      .select("id")
      .eq("image_path", imagePath)
      .limit(1)
      .maybeSingle();

    if (existingMessageError) throw existingMessageError;
    if (existingMessage) {
      return jsonResponse(409, { error: "This photo has already been attached to a message." });
    }

    markStage("message photo storage check");
    const parentPath = parts[0] + "/" + parts[1];
    const { data: objects, error: listError } = await admin.storage
      .from(MESSAGE_PHOTO_BUCKET)
      .list(parentPath, { search: parts[2], limit: 50 });

    if (listError) throw listError;
    if (!(objects || []).some((item: any) => item.name === parts[2] && (item.id || item.metadata))) {
      return jsonResponse(404, { error: "The uploaded photo could not be found. Please choose it again." });
    }

    if (verified.conversation.moderation_mode !== "unrestricted") {
      markStage("OpenAI photo moderation");
      const { data: photoFile, error: photoDownloadError } = await admin.storage
        .from(MESSAGE_PHOTO_BUCKET)
        .download(imagePath);
      if (photoDownloadError || !photoFile) {
        if (photoDownloadError) throw photoDownloadError;
        throw new Error("The attached photo could not be read for moderation.");
      }
      const photoBytes = new Uint8Array(await photoFile.arrayBuffer());
      if (photoBytes.length <= 0 || photoBytes.length > 10 * 1024 * 1024 || !isJpeg(photoBytes)) {
        return jsonResponse(415, { error: "The attached photo is invalid. Please choose it again." });
      }
      const photoModeration = await moderateWithOmni([{
        type: "image_url",
        image_url: { url: imageDataUrl(photoBytes, "image/jpeg") },
      }]);
      if (photoModeration.flagged) {
        return jsonResponse(422, {
          error: "This photo was flagged by AI moderation and was not sent. Please choose a different photo.",
          code: "CONTENT_MODERATED",
          categories: Object.keys(photoModeration.categories),
        });
      }
    }
  }

  markStage("database message insert");
  const { data: insertedRows, error: insertError } = await admin.rpc(
    "insert_message_with_moderation_mode",
    {
      p_conversation_id: conversationId,
      p_sender_id: userId,
      p_body: text,
      p_image_path: imagePath,
      p_image_content_type: imagePath ? "image/jpeg" : null,
      p_expected_moderation_mode: verified.conversation.moderation_mode,
    },
  );

  if (insertError) throw insertError;
  const message = Array.isArray(insertedRows) ? insertedRows[0] : null;
  if (!message) {
    return jsonResponse(409, {
      error: "Chat moderation settings changed while you were sending. Please try again.",
      code: "MODERATION_MODE_CHANGED",
    });
  }
  return jsonResponse(200, { message });
}

async function editMessage(
  body: Record<string, unknown>,
  userSupabase: any,
  admin: any,
  userId: string,
  markStage: (value: string) => void,
) {
  markStage("edited message lookup");
  const messageId = body.message_id;
  const text = typeof body.body === "string" ? body.body.trim() : "";
  if (typeof messageId !== "string" || !UUID_PATTERN.test(messageId)) {
    return jsonResponse(400, { error: "The message is invalid." });
  }
  if (!text || text.length > 4000) {
    return jsonResponse(400, { error: "Messages must contain 1–4000 characters." });
  }

  const { data: message, error: messageError } = await admin
    .from("messages")
    .select("id, conversation_id, sender_id")
    .eq("id", messageId)
    .maybeSingle();

  if (messageError) throw messageError;
  if (!message || message.sender_id !== userId) {
    return jsonResponse(404, { error: "This message could not be found." });
  }

  const verified = await verifyConversation(admin, userId, message.conversation_id, markStage);
  if (!verified.ok) return verified.response;

  if (verified.conversation.moderation_mode !== "unrestricted") {
    markStage("OpenAI edited-message moderation");
    const moderation = await moderateWithOmni(text);
    if (moderation.flagged) {
      return jsonResponse(422, {
        error: "This edited message was flagged by AI moderation. Please revise it and try again.",
        code: "CONTENT_MODERATED",
        categories: Object.keys(moderation.categories),
      });
    }
  }

  markStage("database message update");
  const { data: updatedRows, error: updateError } = await admin.rpc(
    "update_message_with_moderation_mode",
    {
      p_message_id: messageId,
      p_sender_id: userId,
      p_body: text,
      p_expected_moderation_mode: verified.conversation.moderation_mode,
    },
  );

  if (updateError) throw updateError;
  const updated = Array.isArray(updatedRows) ? updatedRows[0] : null;
  if (!updated) {
    return jsonResponse(409, {
      error: "Chat moderation settings changed while you were editing. Please try again.",
      code: "MODERATION_MODE_CHANGED",
    });
  }
  return jsonResponse(200, { message: updated });
}

Deno.serve(async (request: Request) => {
  if (request.method === "OPTIONS") {
    return new Response("ok", { headers: corsHeaders });
  }
  if (request.method !== "POST") return jsonResponse(405, { error: "Method not allowed." });

  let stage = "authentication";
  try {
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

    const contentType = request.headers.get("content-type") || "";
    if (contentType.toLowerCase().includes("multipart/form-data")) {
      stage = "profile validation and moderation";
      return await updateProfile(request, userSupabase, admin, userId);
    }

    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return jsonResponse(400, { error: "The request body is invalid." });
    }

    if (body.action === "send-message") {
      const markStage = (value: string) => { stage = value; };
      return await sendMessage(body, userSupabase, admin, userId, markStage);
    }
    if (body.action === "edit-message") {
      const markStage = (value: string) => { stage = value; };
      return await editMessage(body, userSupabase, admin, userId, markStage);
    }

    return jsonResponse(400, { error: "The moderation action is invalid." });
  } catch (error) {
    if (error instanceof OmniModerationError) {
      console.error("Moderation service unavailable", { stage, status: error.status });
      return jsonResponse(error.status, { error: error.message, code: "MODERATION_UNAVAILABLE" });
    }

    console.error("moderate-content failed", { stage, error: errorDetails(error) });
    return jsonResponse(500, {
      error: "Your content could not be saved. Please try again.",
      code: "CONTENT_SAVE_FAILED",
    });
  }
});
