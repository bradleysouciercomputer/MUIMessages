import { createSupabaseContext } from "npm:@supabase/server";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function jsonResponse(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 400);
  if (error && typeof error === "object") {
    const item = error as Record<string, unknown>;
    const details: Record<string, string> = {};
    for (const key of ["name", "message", "code", "details", "hint", "status", "statusCode"]) {
      const value = item[key];
      if (typeof value === "string" || typeof value === "number") {
        details[key] = String(value).slice(0, 400);
      }
    }
    return Object.keys(details).length
      ? JSON.stringify(details)
      : JSON.stringify({ type: "unknown_object_error" });
  }
  return String(error || "Unknown error").slice(0, 400);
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
    const { data: context, error: contextError } = await createSupabaseContext(
      request,
      { auth: "user" },
    );
    if (contextError || !context) {
      return jsonResponse(contextError?.status || 401, {
        error: "Your session could not be verified. Please sign in again.",
      });
    }

    const admin = context.supabaseAdmin;
    const userId = context.userClaims?.id;
    if (typeof userId !== "string" || !userId) {
      return jsonResponse(401, { error: "A signed-in account is required." });
    }

    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return jsonResponse(400, { error: "The request body is invalid." });
    }

    const conversationId = body.conversation_id;
    const action = body.action;
    if (typeof conversationId !== "string" || !UUID_PATTERN.test(conversationId)) {
      return jsonResponse(400, { error: "The conversation is invalid." });
    }
    if (!["request-unrestricted", "accept-unrestricted", "decline-unrestricted", "cancel-unrestricted", "set-protected"].includes(String(action))) {
      return jsonResponse(400, { error: "The moderation setting action is invalid." });
    }

    stage = "conversation authorization";
    const { data: conversation, error: conversationError } = await admin
      .from("conversations")
      .select("id, user_a, user_b, moderation_mode, unrestricted_requested_by, unrestricted_requested_at")
      .eq("id", conversationId)
      .maybeSingle();

    if (conversationError) throw conversationError;
    if (!conversation || (conversation.user_a !== userId && conversation.user_b !== userId)) {
      return jsonResponse(403, { error: "You don't have access to this conversation." });
    }

    // Either participant can immediately restore Protected mode, including while
    // an unrestricted request is waiting for a response.
    if (action === "set-protected") {
      stage = "restore protected mode";
      const { data: updated, error: updateError } = await admin
        .from("conversations")
        .update({
          moderation_mode: "protected",
          unrestricted_requested_by: null,
          unrestricted_requested_at: null,
        })
        .eq("id", conversationId)
        .select("id, moderation_mode, unrestricted_requested_by, unrestricted_requested_at")
        .single();

      if (updateError) throw updateError;
      return jsonResponse(200, { conversation: updated });
    }

    const peerId = conversation.user_a === userId ? conversation.user_b : conversation.user_a;

    if (action === "request-unrestricted" || action === "accept-unrestricted") {
      stage = "participant status verification";
      const { data: participants, error: participantsError } = await admin
        .from("profiles")
        .select("id, is_deleted")
        .in("id", [userId, peerId]);

      if (participantsError) throw participantsError;
      if (!participants || participants.length !== 2 || participants.some((person: any) => person.is_deleted)) {
        return jsonResponse(403, { error: "Unrestricted mode isn't available when an account has been deleted." });
      }

      stage = "block verification";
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
        return jsonResponse(403, { error: "Unrestricted mode can't be changed while either participant has blocked the other." });
      }
    }

    if (action === "request-unrestricted") {
      if (conversation.moderation_mode === "unrestricted") {
        return jsonResponse(200, { conversation });
      }
      if (conversation.unrestricted_requested_by === userId) {
        return jsonResponse(200, { conversation });
      }
      if (conversation.unrestricted_requested_by && conversation.unrestricted_requested_by !== userId) {
        return jsonResponse(409, {
          error: "The other participant has already requested unrestricted mode. Respond to their request instead.",
          code: "REQUEST_FROM_PEER",
          conversation,
        });
      }

      stage = "create unrestricted request";
      const { data: updated, error: updateError } = await admin
        .from("conversations")
        .update({
          unrestricted_requested_by: userId,
          unrestricted_requested_at: new Date().toISOString(),
        })
        .eq("id", conversationId)
        .eq("moderation_mode", "protected")
        .is("unrestricted_requested_by", null)
        .select("id, moderation_mode, unrestricted_requested_by, unrestricted_requested_at")
        .maybeSingle();

      if (updateError) throw updateError;
      if (!updated) {
        return jsonResponse(409, { error: "The conversation changed. Refresh and try again." });
      }
      return jsonResponse(200, { conversation: updated });
    }

    if (action === "cancel-unrestricted") {
      if (conversation.unrestricted_requested_by !== userId) {
        return jsonResponse(409, { error: "You don't have an outstanding request to cancel." });
      }

      stage = "cancel unrestricted request";
      const { data: updated, error: updateError } = await admin
        .from("conversations")
        .update({
          unrestricted_requested_by: null,
          unrestricted_requested_at: null,
        })
        .eq("id", conversationId)
        .eq("moderation_mode", "protected")
        .eq("unrestricted_requested_by", userId)
        .select("id, moderation_mode, unrestricted_requested_by, unrestricted_requested_at")
        .maybeSingle();

      if (updateError) throw updateError;
      if (!updated) return jsonResponse(409, { error: "The request changed. Refresh and try again." });
      return jsonResponse(200, { conversation: updated });
    }

    if (conversation.moderation_mode !== "protected" || !conversation.unrestricted_requested_by) {
      return jsonResponse(409, { error: "There isn't an unrestricted-mode request to respond to." });
    }
    if (conversation.unrestricted_requested_by === userId) {
      return jsonResponse(403, { error: "The person who made the request can't approve their own request." });
    }

    stage = action === "accept-unrestricted" ? "accept unrestricted request" : "decline unrestricted request";
    const nextValues = action === "accept-unrestricted"
      ? { moderation_mode: "unrestricted", unrestricted_requested_by: null, unrestricted_requested_at: null }
      : { unrestricted_requested_by: null, unrestricted_requested_at: null };
    const { data: updated, error: updateError } = await admin
      .from("conversations")
      .update(nextValues)
      .eq("id", conversationId)
      .eq("moderation_mode", "protected")
      .eq("unrestricted_requested_by", peerId)
      .select("id, moderation_mode, unrestricted_requested_by, unrestricted_requested_at")
      .maybeSingle();

    if (updateError) throw updateError;
    if (!updated) return jsonResponse(409, { error: "The request changed. Refresh and try again." });
    return jsonResponse(200, { conversation: updated });
  } catch (error) {
    console.error("conversation-moderation failed", {
      stage,
      error: errorMessage(error).slice(0, 400),
    });
    return jsonResponse(500, { error: "The conversation's moderation setting couldn't be updated. Please try again." });
  }
});
