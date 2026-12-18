import { createClient } from "npm:@supabase/supabase-js@2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Headers": "authorization, x-client-info, apikey, content-type",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
};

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
      // Fall back to the legacy injected key for older project runtimes.
    }
  }

  const legacyKey = Deno.env.get(legacyVariable);
  if (legacyKey) return legacyKey;

  throw new Error("A required Supabase API key is not available to this function.");
}

async function collectAvatarPaths(
  admin: ReturnType<typeof createClient>,
  userId: string,
): Promise<string[]> {
  const paths: string[] = [];

  async function walk(folder: string) {
    let offset = 0;
    while (true) {
      const { data, error } = await admin.storage
        .from("avatars")
        .list(folder, { limit: 1000, offset });

      if (error) throw error;

      const entries = data ?? [];
      for (const entry of entries) {
        const path = folder + "/" + entry.name;
        if (entry.id || entry.metadata) {
          paths.push(path);
        } else {
          await walk(path);
        }
      }

      if (entries.length < 1000) break;
      offset += entries.length;
    }
  }

  await walk(userId);
  return paths;
}


async function collectOwnedGroupPhotos(
  admin: ReturnType<typeof createClient>,
  userId: string,
): Promise<Array<{ id: string; photo_path: string }>> {
  const { data: memberships, error: membershipError } = await admin
    .from("conversation_members")
    .select("conversation_id")
    .eq("user_id", userId)
    .eq("role", "owner")
    .is("left_at", null);

  if (membershipError) throw membershipError;
  const groupIds = [...new Set((memberships || []).map((item) => item.conversation_id))];
  if (!groupIds.length) return [];

  const { data: groups, error: groupsError } = await admin
    .from("conversations")
    .select("id, photo_path")
    .in("id", groupIds)
    .eq("conversation_type", "group")
    .not("photo_path", "is", null);

  if (groupsError) throw groupsError;
  return (groups || []) as Array<{ id: string; photo_path: string }>;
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

    const url = Deno.env.get("SUPABASE_URL");
    if (!url) throw new Error("Supabase URL is not configured.");

    const publishableKey = readDefaultKey(
      "SUPABASE_PUBLISHABLE_KEYS",
      "SUPABASE_ANON_KEY",
    );
    const secretKey = readDefaultKey(
      "SUPABASE_SECRET_KEYS",
      "SUPABASE_SERVICE_ROLE_KEY",
    );

    const userClient = createClient(url, publishableKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });
    const { data: userResult, error: userError } = await userClient.auth.getUser(tokenMatch[1]);
    if (userError || !userResult.user) {
      return jsonResponse(401, { error: "Your session could not be verified. Please sign in again." });
    }

    let body: { confirmation?: unknown };
    try {
      body = await request.json();
    } catch {
      return jsonResponse(400, { error: "A confirmation username is required." });
    }

    const admin = createClient(url, secretKey, {
      auth: {
        persistSession: false,
        autoRefreshToken: false,
        detectSessionInUrl: false,
      },
    });

    const { data: identity, error: identityError } = await admin
      .from("profiles")
      .select("username")
      .eq("id", userResult.user.id)
      .maybeSingle();

    if (identityError) throw identityError;
    if (!identity?.username) {
      return jsonResponse(404, { error: "The account profile could not be found." });
    }
    if (body.confirmation !== identity.username) {
      return jsonResponse(400, { error: "The confirmation username does not match." });
    }

    // Auth refuses to delete users who still own Storage objects. Remove every
    // object in this user's private avatar folder before deleting the Auth row.
    const avatarPaths = await collectAvatarPaths(admin, userResult.user.id);
    for (let index = 0; index < avatarPaths.length; index += 100) {
      const batch = avatarPaths.slice(index, index + 100);
      const { error: storageError } = await admin.storage.from("avatars").remove(batch);
      if (storageError) throw storageError;
    }

    // If deleting this account also deletes a group it owns (because no other
    // active members remain), clean up that group's private photo afterward.
    const ownedGroupPhotos = await collectOwnedGroupPhotos(admin, userResult.user.id);

    // A database BEFORE DELETE trigger removes profile details, blocks, read
    // receipts and group memberships, transfers ownership when needed, and
    // deletes a group with no remaining members. Conversations/messages otherwise remain.
    const { error: deleteError } = await admin.auth.admin.deleteUser(userResult.user.id);
    if (deleteError) throw deleteError;

    let groupPhotoCleanupWarning = false;
    if (ownedGroupPhotos.length) {
      const groupIds = ownedGroupPhotos.map((group) => group.id);
      const { data: remainingGroups, error: remainingError } = await admin
        .from("conversations")
        .select("id")
        .in("id", groupIds);
      if (remainingError) {
        console.error("Could not check deleted-account group photo cleanup", remainingError.message);
        groupPhotoCleanupWarning = true;
      } else {
        const remainingIds = new Set((remainingGroups || []).map((group) => group.id));
        const orphanedPhotos = ownedGroupPhotos
          .filter((group) => !remainingIds.has(group.id))
          .map((group) => group.photo_path);
        for (let index = 0; index < orphanedPhotos.length; index += 100) {
          const batch = orphanedPhotos.slice(index, index + 100);
          const { error: storageError } = await admin.storage.from("group-photos").remove(batch);
          if (storageError) {
            console.error("Could not clean up group photos after account deletion", storageError.message);
            groupPhotoCleanupWarning = true;
          }
        }
      }
    }

    return jsonResponse(200, {
      success: true,
      ...(groupPhotoCleanupWarning ? { cleanupWarning: "Your account was deleted, but a group photo file may need cleanup." } : {}),
    });
  } catch (error) {
    const message = error instanceof Error ? error.message : "Account deletion failed.";
    return jsonResponse(500, { error: message });
  }
});
