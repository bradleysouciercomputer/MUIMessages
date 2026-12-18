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
  const message = error instanceof Error ? error.message : "The group action could not be completed.";
  const allowed = [
    "Enter a group name of 1–60 characters.",
    "A group needs at least two other people and can have at most 50 members.",
    "A person can only be added once.",
    "At least two active members are required.",
    "That person is already in this group.",
    "The group creator account is unavailable.",
    "One or more selected accounts are unavailable.",
    "A group cannot include people who have blocked one another.",
    "The group could not be found.",
    "Only group owners and admins can add members.",
    "Choose another person to add.",
    "That account is unavailable.",
    "This group has reached the 50-member limit.",
    "That person cannot be added because they have blocked or been blocked by a current group member.",
    "That person is not an active group member.",
    "Use Leave group to remove yourself.",
    "The group owner cannot be removed.",
    "Admins can only remove regular members.",
    "Only group owners and admins can remove members.",
    "You are no longer a member of this group.",
    "Group names must contain 1–60 characters.",
    "Only group owners and admins can rename a group.",
    "Choose a valid group role.",
    "Only the owner can change administrator roles.",
    "That group member could not be updated.",
  ];
  return allowed.find((item) => message.includes(item)) || "The group action could not be completed. Please refresh and try again.";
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

    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return jsonResponse(400, { error: "The request body is invalid." });
    }

    const action = body.action;
    const conversationId = body.conversation_id;
    if (action !== "create" && (typeof conversationId !== "string" || !UUID_PATTERN.test(conversationId))) {
      return jsonResponse(400, { error: "The group is invalid." });
    }

    let rpcName = "";
    let rpcArgs: Record<string, unknown> = {};

    if (action === "create") {
      const title = typeof body.title === "string" ? body.title.trim() : "";
      const memberIds = Array.isArray(body.member_ids) ? body.member_ids : [];
      if (!title || title.length > 60) return jsonResponse(400, { error: "Group names must contain 1–60 characters." });
      if (memberIds.length < 2 || memberIds.length > 49 || memberIds.some((id) => typeof id !== "string" || !UUID_PATTERN.test(id))) {
        return jsonResponse(400, { error: "Select at least two other people and no more than 49." });
      }
      rpcName = "create_group_conversation";
      rpcArgs = { p_creator_id: userId, p_title: title, p_member_ids: memberIds };
    } else if (action === "add-member") {
      if (typeof body.user_id !== "string" || !UUID_PATTERN.test(body.user_id)) return jsonResponse(400, { error: "Choose a valid person." });
      rpcName = "add_group_member";
      rpcArgs = { p_conversation_id: conversationId, p_actor_id: userId, p_target_id: body.user_id };
    } else if (action === "remove-member") {
      if (typeof body.user_id !== "string" || !UUID_PATTERN.test(body.user_id)) return jsonResponse(400, { error: "Choose a valid group member." });
      rpcName = "remove_group_member";
      rpcArgs = { p_conversation_id: conversationId, p_actor_id: userId, p_target_id: body.user_id };
    } else if (action === "leave") {
      rpcName = "leave_group";
      rpcArgs = { p_conversation_id: conversationId, p_user_id: userId };
    } else if (action === "rename") {
      const title = typeof body.title === "string" ? body.title.trim() : "";
      if (!title || title.length > 60) return jsonResponse(400, { error: "Group names must contain 1–60 characters." });
      rpcName = "update_group_title";
      rpcArgs = { p_conversation_id: conversationId, p_actor_id: userId, p_title: title };
    } else if (action === "set-role") {
      if (typeof body.user_id !== "string" || !UUID_PATTERN.test(body.user_id) || !["admin", "member"].includes(String(body.role))) {
        return jsonResponse(400, { error: "Choose a valid member and role." });
      }
      rpcName = "set_group_member_role";
      rpcArgs = { p_conversation_id: conversationId, p_actor_id: userId, p_target_id: body.user_id, p_role: body.role };
    } else {
      return jsonResponse(400, { error: "The group action is invalid." });
    }

    const { data, error } = await admin.rpc(rpcName, rpcArgs);
    if (error) {
      console.error("manage-groups RPC failed", { action, code: error.code, message: error.message });
      return jsonResponse(403, { error: safeError(error) });
    }

    if (action === "create") {
      const createdId = data;
      const { data: conversation, error: fetchError } = await admin
        .from("conversations")
        .select("id, conversation_type, title, created_by, created_at, moderation_mode")
        .eq("id", createdId)
        .single();
      if (fetchError) throw fetchError;
      return jsonResponse(200, { conversation });
    }

    if (action === "leave") return jsonResponse(200, { success: true });

    const { data: conversation, error: fetchError } = await admin
      .from("conversations")
      .select("id, conversation_type, title, created_by, created_at, moderation_mode, unrestricted_requested_by, unrestricted_requested_at")
      .eq("id", conversationId)
      .maybeSingle();
    if (fetchError) throw fetchError;
    return jsonResponse(200, { success: true, conversation });
  } catch (error) {
    console.error("manage-groups failed", error);
    return jsonResponse(500, { error: "The group action couldn't be completed. Please try again." });
  }
});
