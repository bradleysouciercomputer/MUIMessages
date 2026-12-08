import { createSupabaseContext } from "npm:@supabase/server";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

const BUCKET = "message-photos";
const MAX_CLEANUP_BATCH = 50;
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function jsonResponse(status: number, body: Record<string, unknown>) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...corsHeaders, "Content-Type": "application/json" },
  });
}

function isPhotoObjectPath(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parts = value.split("/");
  return (
    parts.length === 3 &&
    UUID_PATTERN.test(parts[0]) &&
    UUID_PATTERN.test(parts[1]) &&
    parts[2].endsWith(".jpg") &&
    UUID_PATTERN.test(parts[2].slice(0, -4))
  );
}

function isMissingObject(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const item = error as { status?: unknown; statusCode?: unknown; message?: unknown };
  const status = String(item.statusCode ?? item.status ?? "");
  const message = typeof item.message === "string" ? item.message : "";
  return status === "404" || /object (was )?not found|not found/i.test(message);
}

function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message;
  if (error && typeof error === "object" && "message" in error) {
    return String((error as { message?: unknown }).message || "Unknown error");
  }
  return String(error || "Unknown error");
}

type CleanupResult = {
  attempted: number;
  cleaned: number;
  pending: number;
};

async function processCleanupQueue(admin: any, onlyPath?: string): Promise<CleanupResult> {
  let query = admin
    .from("message_photo_cleanup")
    .select("object_path, attempts")
    .order("created_at", { ascending: true })
    .limit(onlyPath ? 1 : MAX_CLEANUP_BATCH);

  if (onlyPath) query = query.eq("object_path", onlyPath);

  const { data: jobs, error: queueError } = await query;
  if (queueError) throw queueError;

  const result: CleanupResult = { attempted: 0, cleaned: 0, pending: 0 };

  for (const job of jobs || []) {
    result.attempted++;

    if (!isPhotoObjectPath(job.object_path)) {
      const { error: markError } = await admin
        .from("message_photo_cleanup")
        .update({
          attempts: Number(job.attempts || 0) + 1,
          last_attempt_at: new Date().toISOString(),
          last_error: "Rejected an invalid message-photo object path.",
        })
        .eq("object_path", job.object_path);
      if (markError) console.error("Could not record invalid photo cleanup job", errorMessage(markError));
      result.pending++;
      continue;
    }

    const { error: removeError } = await admin.storage.from(BUCKET).remove([job.object_path]);

    // A missing object is already in the desired state.
    if (removeError && !isMissingObject(removeError)) {
      const { error: updateError } = await admin
        .from("message_photo_cleanup")
        .update({
          attempts: Number(job.attempts || 0) + 1,
          last_attempt_at: new Date().toISOString(),
          last_error: errorMessage(removeError).slice(0, 500),
        })
        .eq("object_path", job.object_path);

      console.error("Message photo cleanup remains pending", {
        objectPath: job.object_path,
        error: errorMessage(removeError),
        queueUpdateError: updateError ? errorMessage(updateError) : undefined,
      });
      result.pending++;
      continue;
    }

    const { error: deleteQueueError } = await admin
      .from("message_photo_cleanup")
      .delete()
      .eq("object_path", job.object_path);

    if (deleteQueueError) {
      console.error("Photo was removed but its cleanup record remains", {
        objectPath: job.object_path,
        error: errorMessage(deleteQueueError),
      });
      result.pending++;
    } else {
      result.cleaned++;
    }
  }

  return result;
}

async function countPendingJobs(admin: any): Promise<number> {
  const { count, error } = await admin
    .from("message_photo_cleanup")
    .select("object_path", { count: "exact", head: true });
  if (error) throw error;
  return Number(count || 0);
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

    const userSupabase = context.supabase;
    const admin = context.supabaseAdmin;
    const userId = context.userClaims?.id;
    if (typeof userId !== "string" || !userId) {
      return jsonResponse(401, { error: "A signed-in account is required." });
    }

    stage = "request validation";
    let body: Record<string, unknown>;
    try {
      body = await request.json();
    } catch {
      return jsonResponse(400, { error: "The request body is invalid." });
    }

    if (body.action === "retry-cleanup") {
      stage = "photo cleanup retry";
      const cleanup = await processCleanupQueue(admin);
      const pending = await countPendingJobs(admin);
      return jsonResponse(200, { ...cleanup, pending });
    }

    const messageId = body.message_id;
    if (typeof messageId !== "string" || !UUID_PATTERN.test(messageId)) {
      return jsonResponse(400, { error: "The message is invalid." });
    }

    stage = "message authorization";
    const { data: message, error: messageError } = await userSupabase
      .from("messages")
      .select("id, sender_id, image_path")
      .eq("id", messageId)
      .maybeSingle();

    if (messageError) throw messageError;
    if (!message) {
      return jsonResponse(404, { error: "This message no longer exists." });
    }
    if (message.sender_id !== userId) {
      return jsonResponse(403, { error: "You can only delete your own messages." });
    }

    stage = "message deletion";
    const { data: deletedMessage, error: deleteError } = await userSupabase
      .from("messages")
      .delete()
      .eq("id", messageId)
      .eq("sender_id", userId)
      .select("id")
      .maybeSingle();

    if (deleteError) throw deleteError;
    if (!deletedMessage) {
      return jsonResponse(409, { error: "The message could not be deleted. Refresh and try again." });
    }

    // The database trigger records this path in the same transaction as the
    // delete. Storage cleanup is immediate when possible; otherwise the queue
    // survives and the signed-in app retries it automatically.
    let cleanup: CleanupResult = { attempted: 0, cleaned: 0, pending: 0 };
    if (message.image_path) {
      stage = "photo storage cleanup";
      try {
        cleanup = await processCleanupQueue(admin, message.image_path);
        if (cleanup.attempted === 0) {
          // Defensive fallback: never silently lose a path if a trigger is
          // temporarily unavailable during a deployment transition.
          const { error: insertError } = await admin
            .from("message_photo_cleanup")
            .upsert(
              { object_path: message.image_path },
              { onConflict: "object_path", ignoreDuplicates: true },
            );
          if (insertError) throw insertError;
          cleanup = await processCleanupQueue(admin, message.image_path);
        }
      } catch (cleanupError) {
        console.error("Immediate message photo cleanup failed", {
          objectPath: message.image_path,
          error: errorMessage(cleanupError),
        });
        cleanup.pending = 1;
      }
    }

    return jsonResponse(200, {
      deleted: true,
      photoCleanupPending: cleanup.pending > 0,
      cleanedPhotos: cleanup.cleaned,
    });
  } catch (error) {
    console.error("delete-message failed", {
      stage,
      error: errorMessage(error),
    });
    const safeMessage = stage === "message authorization"
      ? "The message could not be verified. Refresh and try again."
      : stage === "message deletion"
        ? "Your message couldn't be deleted. Please try again."
        : "The request couldn't be completed. Please try again.";
    return jsonResponse(500, { error: safeMessage });
  }
});
