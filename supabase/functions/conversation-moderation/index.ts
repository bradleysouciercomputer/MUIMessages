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

function safeError(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const known = [
    "The conversation could not be found.",
    "You are not an active member of this conversation.",
    "At least two active members are required.",
    "Unrestricted mode cannot be changed while either participant has blocked the other.",
    "There is already an unrestricted-mode request to respond to.",
    "There is no unrestricted-mode request to accept.",
    "The person who made the request cannot approve their own request.",
    "You do not have an unrestricted-mode request to cancel.",
    "There is no request from another member to decline.",
    "The moderation action is invalid.",
  ];
  return known.find((item) => message.includes(item)) || "The conversation's moderation setting couldn't be updated. Please try again.";
}

Deno.serve(async (request: Request) => {
  if (request.method === "OPTIONS") return new Response("ok", { headers: corsHeaders });
  if (request.method !== "POST") return jsonResponse(405, { error: "Method not allowed." });

  let stage = "authentication";
  try {
    const { data: context, error: contextError } = await createSupabaseContext(request, { auth: "user" });
    if (contextError || !context) {
      return jsonResponse(contextError?.status || 401, { error: "Your session could not be verified. Please sign in again." });
    }
    const admin = context.supabaseAdmin;
    const userId = context.userClaims?.id;
    if (typeof userId !== "string" || !UUID_PATTERN.test(userId)) {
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

    const rpcByAction: Record<string, { name: string; args: Record<string, unknown> }> = {
      "request-unrestricted": {
        name: "request_conversation_unrestricted",
        args: { p_conversation_id: conversationId, p_user_id: userId },
      },
      "accept-unrestricted": {
        name: "accept_conversation_unrestricted",
        args: { p_conversation_id: conversationId, p_user_id: userId },
      },
      "decline-unrestricted": {
        name: "clear_conversation_unrestricted_request",
        args: { p_conversation_id: conversationId, p_user_id: userId, p_action: "decline" },
      },
      "cancel-unrestricted": {
        name: "clear_conversation_unrestricted_request",
        args: { p_conversation_id: conversationId, p_user_id: userId, p_action: "cancel" },
      },
      "set-protected": {
        name: "clear_conversation_unrestricted_request",
        args: { p_conversation_id: conversationId, p_user_id: userId, p_action: "protect" },
      },
    };

    const operation = rpcByAction[String(action)];
    if (!operation) return jsonResponse(400, { error: "The moderation setting action is invalid." });

    stage = "membership authorization and moderation consent";
    const { data, error } = await admin.rpc(operation.name, operation.args);
    if (error) {
      console.error("conversation-moderation RPC failed", {
        stage,
        action,
        code: error.code,
        message: error.message,
      });
      const status = /not an active member/i.test(error.message || "") ? 403
        : /request|consent|approve|decline|cancel/i.test(error.message || "") ? 409
          : 400;
      return jsonResponse(status, { error: safeError(error) });
    }

    if (action === "decline-unrestricted" || action === "cancel-unrestricted" || action === "set-protected") {
      return jsonResponse(200, { conversation: data, accepted_count: 0, required_count: 0 });
    }
    return jsonResponse(200, data || {});
  } catch (error) {
    console.error("conversation-moderation failed", {
      stage,
      error: error instanceof Error ? error.message.slice(0, 400) : "unknown_error",
    });
    return jsonResponse(500, { error: "The conversation's moderation setting couldn't be updated. Please try again." });
  }
});
