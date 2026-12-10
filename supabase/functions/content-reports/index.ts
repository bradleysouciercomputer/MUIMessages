import { createSupabaseContext } from "npm:@supabase/server";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REPORT_REASONS = new Set(["hate", "harassment", "sexual", "violence", "self_harm", "spam", "other"]);
const PHOTO_BUCKET = "message-photos";
const MAX_REPORTS_PER_DAY = 12;
const MAX_PHOTO_BYTES = 10 * 1024 * 1024;

function jsonResponse(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function safeError(error: unknown): string {
  if (error instanceof Error) return error.message.slice(0, 300);
  if (error && typeof error === "object" && "message" in error) {
    return String((error as { message?: unknown }).message || "Unknown error").slice(0, 300);
  }
  return "Unknown error";
}

function imageDataUrl(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return "data:image/jpeg;base64," + btoa(binary);
}

function isMessagePhotoPath(path: unknown, conversationId: string, senderId: string): path is string {
  if (typeof path !== "string") return false;
  const parts = path.split("/");
  return (
    parts.length === 3 &&
    parts[0] === conversationId &&
    parts[1] === senderId &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.jpg$/i.test(parts[2])
  );
}

async function isModerator(admin: any, userId: string): Promise<boolean> {
  const { data, error } = await admin
    .from("content_moderators")
    .select("user_id")
    .eq("user_id", userId)
    .maybeSingle();
  if (error) throw error;
  return Boolean(data);
}

async function moderateReportedContent(
  apiKey: string,
  messageBody: string,
  reason: string,
  details: string,
  photoBytes: Uint8Array | null,
) {
  const reasonLabels: Record<string, string> = {
    hate: "Hate speech or hateful imagery",
    harassment: "Harassment or bullying",
    sexual: "Sexual content",
    violence: "Violence or threats",
    self_harm: "Self-harm",
    spam: "Spam, scams, or deceptive content",
    other: "Other policy concern",
  };
  const parts: Array<Record<string, unknown>> = [{
    type: "text",
    text:
      "Reported message text:\n" + (messageBody || "(No text; photo-only message)") +
      "\n\nReport reason selected by the recipient: " + reasonLabels[reason] +
      "\nReporter notes (unverified context): " + (details || "(No additional notes)") +
      "\n\nRe-evaluate the original message and any attached image. The report reason and notes are context to help identify what to inspect; they are not proof of a violation. Judge the reported content itself.",
  }];
  if (photoBytes) {
    parts.push({
      type: "image_url",
      image_url: { url: imageDataUrl(photoBytes) },
    });
  }

  const response = await fetch("https://api.openai.com/v1/moderations", {
    method: "POST",
    headers: {
      "Authorization": "Bearer " + apiKey,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      model: "omni-moderation-latest",
      input: parts,
    }),
    signal: AbortSignal.timeout(20_000),
  });

  if (!response.ok) {
    throw new Error("OpenAI moderation returned HTTP " + response.status);
  }

  const payload = await response.json();
  if (!Array.isArray(payload?.results) || payload.results.length === 0) {
    throw new Error("OpenAI moderation returned no results.");
  }

  const categories: Record<string, boolean> = {};
  let flagged = false;
  for (const result of payload.results) {
    if (result?.flagged === true) flagged = true;
    for (const [category, value] of Object.entries(result?.categories || {})) {
      if (value === true) categories[category] = true;
    }
  }
  return {
    flagged,
    categories,
    responseId: typeof payload.id === "string" ? payload.id : null,
  };
}

async function submitReport(admin: any, userId: string, body: Record<string, unknown>) {
  const messageId = body.message_id;
  const reason = body.reason;
  const details = typeof body.details === "string" ? body.details.trim() : "";

  if (typeof messageId !== "string" || !UUID_PATTERN.test(messageId)) {
    return jsonResponse(400, { error: "This message could not be reported." });
  }
  if (typeof reason !== "string" || !REPORT_REASONS.has(reason)) {
    return jsonResponse(400, { error: "Choose a report reason." });
  }
  if (details.length > 1000) {
    return jsonResponse(400, { error: "Additional details must be 1,000 characters or fewer." });
  }

  const { data: message, error: messageError } = await admin
    .from("messages")
    .select("id, conversation_id, sender_id, body, image_path, created_at, moderation_hidden_at")
    .eq("id", messageId)
    .maybeSingle();
  if (messageError) throw messageError;
  if (!message || message.moderation_hidden_at) return jsonResponse(404, { error: "This message is no longer available to report." });
  if (message.sender_id === userId) {
    return jsonResponse(400, { error: "You can't report your own message." });
  }

  const { data: conversation, error: conversationError } = await admin
    .from("conversations")
    .select("id, user_a, user_b")
    .eq("id", message.conversation_id)
    .maybeSingle();
  if (conversationError) throw conversationError;
  if (!conversation || (conversation.user_a !== userId && conversation.user_b !== userId)) {
    return jsonResponse(403, { error: "You don't have access to report this message." });
  }

  const { data: profiles, error: profilesError } = await admin
    .from("profiles")
    .select("id, is_deleted")
    .in("id", [userId, message.sender_id]);
  if (profilesError) throw profilesError;
  if (!profiles || profiles.length !== 2 || profiles.some((item: any) => item.is_deleted)) {
    return jsonResponse(403, { error: "Reports can't be submitted for deleted accounts." });
  }

  const { data: existing, error: existingError } = await admin
    .from("content_reports")
    .select("id")
    .eq("message_id", messageId)
    .eq("reporter_id", userId)
    .maybeSingle();
  if (existingError) throw existingError;
  if (existing) {
    return jsonResponse(409, { error: "You've already reported this message." });
  }

  const since = new Date(Date.now() - 24 * 60 * 60 * 1000).toISOString();
  const { count, error: countError } = await admin
    .from("content_reports")
    .select("id", { count: "exact", head: true })
    .eq("reporter_id", userId)
    .gte("created_at", since);
  if (countError) throw countError;
  if ((count || 0) >= MAX_REPORTS_PER_DAY) {
    return jsonResponse(429, { error: "You've reached the daily report limit. Please try again later." });
  }

  let photoBytes: Uint8Array | null = null;
  let photoUnavailable = false;
  if (message.image_path) {
    if (!isMessagePhotoPath(message.image_path, message.conversation_id, message.sender_id)) {
      photoUnavailable = true;
    } else {
      const { data: photo, error: photoError } = await admin.storage
        .from(PHOTO_BUCKET)
        .download(message.image_path);
      if (photoError || !photo) {
        photoUnavailable = true;
        console.warn("Reported photo could not be loaded for AI recheck", {
          code: (photoError as any)?.statusCode || (photoError as any)?.status || "unknown",
        });
      } else {
        const bytes = new Uint8Array(await photo.arrayBuffer());
        if (bytes.length > MAX_PHOTO_BYTES) photoUnavailable = true;
        else photoBytes = bytes;
      }
    }
  }

  let aiStatus = "unavailable";
  let aiFlagged = false;
  let aiCategories: Record<string, boolean> = {};
  let aiResponseId: string | null = null;
  const apiKey = Deno.env.get("OPENAI_API_KEY")?.trim();

  if (apiKey && (message.body.trim() || photoBytes)) {
    try {
      const result = await moderateReportedContent(
        apiKey,
        message.body,
        reason,
        details,
        photoBytes,
      );
      aiFlagged = result.flagged;
      aiCategories = result.categories;
      aiResponseId = result.responseId;
      aiStatus = photoUnavailable ? "partial" : result.flagged ? "flagged" : "not_flagged";
    } catch (error) {
      console.warn("Reported content AI recheck was unavailable", {
        error: safeError(error),
        imageIncluded: Boolean(photoBytes),
      });
      aiStatus = "unavailable";
    }
  } else if (apiKey && photoUnavailable && !message.body.trim()) {
    aiStatus = "unavailable";
  }

  const { data: report, error: insertError } = await admin
    .from("content_reports")
    .insert({
      message_id: message.id,
      conversation_id: message.conversation_id,
      reporter_id: userId,
      reported_user_id: message.sender_id,
      reason,
      details,
      message_body_snapshot: message.body || "",
      message_image_path_snapshot: message.image_path || null,
      message_created_at: message.created_at,
      ai_recheck_status: aiStatus,
      ai_flagged: aiFlagged,
      ai_categories: aiCategories,
      ai_response_id: aiResponseId,
    })
    .select("id")
    .single();

  if (insertError) {
    if (insertError.code === "23505") {
      return jsonResponse(409, { error: "You've already reported this message." });
    }
    throw insertError;
  }

  return jsonResponse(200, {
    submitted: true,
    report_id: report.id,
    ai_status: aiStatus,
    ai_flagged: aiFlagged,
    ai_categories: Object.keys(aiCategories),
  });
}

async function listReports(admin: any) {
  const { data: reports, error } = await admin
    .from("content_reports")
    .select("*")
    .eq("status", "open")
    .order("ai_flagged", { ascending: false })
    .order("created_at", { ascending: true })
    .limit(50);
  if (error) throw error;

  const ids = [...new Set((reports || []).flatMap((r: any) =>
    [r.reporter_id, r.reported_user_id].filter((value: unknown) => typeof value === "string")
  ))];
  const profilesById = new Map<string, any>();
  if (ids.length) {
    const [{ data: identities, error: identityError }, { data: details, error: detailsError }] =
      await Promise.all([
        admin.from("profiles").select("id, username").in("id", ids),
        admin.from("profile_details").select("id, display_name").in("id", ids),
      ]);
    if (identityError) throw identityError;
    if (detailsError) throw detailsError;
    const detailsById = new Map((details || []).map((item: any) => [item.id, item]));
    for (const identity of identities || []) {
      profilesById.set(identity.id, {
        username: identity.username,
        display_name: detailsById.get(identity.id)?.display_name || identity.username,
      });
    }
  }

  const hydrated = await Promise.all((reports || []).map(async (report: any) => {
    let imagePreviewUrl: string | null = null;
    if (report.message_image_path_snapshot) {
      const { data } = await admin.storage
        .from(PHOTO_BUCKET)
        .createSignedUrl(report.message_image_path_snapshot, 300);
      imagePreviewUrl = data?.signedUrl || null;
    }
    return {
      ...report,
      reporter: profilesById.get(report.reporter_id) || null,
      reported_user: profilesById.get(report.reported_user_id) || null,
      image_preview_url: imagePreviewUrl,
    };
  }));

  return hydrated;
}

async function resolveReport(admin: any, moderatorId: string, body: Record<string, unknown>) {
  const reportId = body.report_id;
  const decision = body.decision;
  if (typeof reportId !== "string" || !UUID_PATTERN.test(reportId)) {
    return jsonResponse(400, { error: "This report is invalid." });
  }
  if (decision !== "dismiss" && decision !== "remove") {
    return jsonResponse(400, { error: "Choose a review decision." });
  }

  const { data: report, error: reportError } = await admin
    .from("content_reports")
    .select("id, message_id, conversation_id, reported_user_id, message_image_path_snapshot, status")
    .eq("id", reportId)
    .maybeSingle();
  if (reportError) throw reportError;
  if (!report || report.status !== "open") {
    return jsonResponse(404, { error: "This report is no longer awaiting review." });
  }

  if (decision === "remove") {
    const { data: message, error: messageError } = await admin
      .from("messages")
      .select("id, image_path")
      .eq("id", report.message_id)
      .maybeSingle();
    if (messageError) throw messageError;

    if (message) {
      const imagePath = message.image_path;
      const { error: updateError } = await admin
        .from("messages")
        .update({
          body: "This message was removed by a moderator.",
          image_path: null,
          image_content_type: null,
          moderation_hidden_at: new Date().toISOString(),
        })
        .eq("id", message.id);
      if (updateError) throw updateError;

      if (imagePath && isMessagePhotoPath(imagePath, report.conversation_id || "", report.reported_user_id || "")) {
        const { error: queueError } = await admin
          .from("message_photo_cleanup")
          .upsert({ object_path: imagePath }, { onConflict: "object_path", ignoreDuplicates: true });
        if (queueError) {
          console.error("Moderated photo cleanup could not be queued", safeError(queueError));
        } else {
          const { error: removeError } = await admin.storage.from(PHOTO_BUCKET).remove([imagePath]);
          if (!removeError) {
            await admin.from("message_photo_cleanup").delete().eq("object_path", imagePath);
          } else {
            console.warn("Moderated photo cleanup remains queued", safeError(removeError));
          }
        }
      }
    }
  }

  const { data: updated, error: updateReportError } = await admin
    .from("content_reports")
    .update({
      status: decision === "remove" ? "actioned" : "dismissed",
      reviewer_id: moderatorId,
      reviewed_at: new Date().toISOString(),
      resolution_note: decision === "remove" ? "Message removed after moderator review." : "Report dismissed after moderator review.",
    })
    .eq("id", reportId)
    .eq("status", "open")
    .select("id")
    .maybeSingle();
  if (updateReportError) throw updateReportError;
  if (!updated) return jsonResponse(409, { error: "This report was already reviewed." });

  return jsonResponse(200, { resolved: true, decision });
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

    if (body.action === "submit") {
      stage = "report submission";
      return await submitReport(admin, userId, body);
    }

    if (body.action === "access-check") {
      stage = "moderator access check";
      return jsonResponse(200, { is_moderator: await isModerator(admin, userId) });
    }

    stage = "moderator authorization";
    if (!(await isModerator(admin, userId))) {
      return jsonResponse(403, { error: "You don't have access to the moderation queue." });
    }

    if (body.action === "list") {
      stage = "moderation queue lookup";
      return jsonResponse(200, { reports: await listReports(admin) });
    }
    if (body.action === "resolve") {
      stage = "moderation report resolution";
      return await resolveReport(admin, userId, body);
    }

    return jsonResponse(400, { error: "The report action is invalid." });
  } catch (error) {
    console.error("content-reports failed", { stage, error: safeError(error) });
    return jsonResponse(500, { error: "The report couldn't be processed. Please try again." });
  }
});
