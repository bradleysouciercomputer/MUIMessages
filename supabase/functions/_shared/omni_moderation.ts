export class OmniModerationError extends Error {
  status: number;

  constructor(message: string, status = 503) {
    super(message);
    this.name = "OmniModerationError";
    this.status = status;
  }
}

export type OmniModerationInput =
  | string
  | Array<
    | { type: "text"; text: string }
    | { type: "image_url"; image_url: { url: string } }
  >;

export type OmniModerationSummary = {
  flagged: boolean;
  categories: Record<string, boolean>;
  responseId: string | null;
};

export function imageDataUrl(bytes: Uint8Array, mimeType: string): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
  }
  return "data:" + mimeType + ";base64," + btoa(binary);
}

export async function moderateWithOmni(
  input: OmniModerationInput,
): Promise<OmniModerationSummary> {
  const apiKey = Deno.env.get("OPENAI_API_KEY")?.trim();
  if (!apiKey) {
    throw new OmniModerationError(
      "AI moderation is not configured yet. Please contact the site owner.",
      503,
    );
  }

  let response: Response;
  try {
    response = await fetch("https://api.openai.com/v1/moderations", {
      method: "POST",
      headers: {
        "Authorization": "Bearer " + apiKey,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        model: "omni-moderation-latest",
        input,
      }),
      signal: AbortSignal.timeout(20_000),
    });
  } catch {
    throw new OmniModerationError(
      "AI moderation is temporarily unavailable. Your content was not saved. Please try again.",
      503,
    );
  }

  if (!response.ok) {
    // Never expose the API key or raw provider response to the browser.
    const message = response.status === 401
      ? "AI moderation is not configured correctly. Please contact the site owner."
      : "AI moderation is temporarily unavailable. Your content was not saved. Please try again.";
    throw new OmniModerationError(message, 503);
  }

  let payload: {
    id?: string;
    results?: Array<{
      flagged?: boolean;
      categories?: Record<string, boolean>;
    }>;
  };
  try {
    payload = await response.json();
  } catch {
    throw new OmniModerationError(
      "AI moderation returned an invalid response. Your content was not saved. Please try again.",
      503,
    );
  }

  if (!Array.isArray(payload.results) || payload.results.length === 0) {
    throw new OmniModerationError(
      "AI moderation returned no result. Your content was not saved. Please try again.",
      503,
    );
  }

  const categories: Record<string, boolean> = {};
  let flagged = false;
  for (const result of payload.results) {
    if (result.flagged === true) flagged = true;
    for (const [category, isFlagged] of Object.entries(result.categories || {})) {
      if (isFlagged === true) categories[category] = true;
    }
  }

  return {
    flagged,
    categories,
    responseId: typeof payload.id === "string" ? payload.id : null,
  };
}
