import { createClient } from "@supabase/supabase-js";
import { NextResponse } from "next/server";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const REDIRECT_CATEGORIES = new Set(["events", "jobs", "scholarships"]);
const CACHE_CONTROL = "no-store, no-cache, must-revalidate";

type LookupResult = {
  data: unknown;
  error: unknown;
};

export type RedirectLookup = (
  category: string,
  id: string,
) => Promise<LookupResult>;

async function lookupRedirect(
  category: string,
  id: string,
): Promise<LookupResult> {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseAnonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if (!supabaseUrl || !supabaseAnonKey) {
    throw new Error("Public Supabase configuration is missing");
  }

  const supabase = createClient(supabaseUrl, supabaseAnonKey, {
    auth: { persistSession: false },
  });
  return supabase.rpc("resolve_bot_link_redirect", {
    p_category: category,
    p_id: id,
  });
}

function jsonResponse(status: number, message: string) {
  return NextResponse.json(
    { error: message },
    { status, headers: { "Cache-Control": CACHE_CONTROL } },
  );
}

function isWithinTargetLength(target: string) {
  const characters = target[Symbol.iterator]();
  for (let length = 0; length <= 2048; length += 1) {
    if (characters.next().done) {
      return true;
    }
  }
  return false;
}

function isSafeTarget(target: unknown): target is string {
  if (
    typeof target !== "string" ||
    target.length === 0 ||
    !isWithinTargetLength(target) ||
    /\s/.test(target)
  ) {
    return false;
  }

  try {
    const url = new URL(target);
    return (
      (url.protocol === "http:" || url.protocol === "https:") &&
      url.hostname.length > 0 &&
      url.username.length === 0 &&
      url.password.length === 0
    );
  } catch {
    return false;
  }
}

export function createRedirectGetHandler(
  category: string,
  resolve: RedirectLookup = lookupRedirect,
) {
  return async (
    _request: Request,
    context: { params: Promise<{ id: string }> },
  ) => {
    const { id } = await context.params;
    if (
      !REDIRECT_CATEGORIES.has(category) ||
      typeof id !== "string" ||
      !UUID_PATTERN.test(id)
    ) {
      return jsonResponse(400, "Invalid redirect");
    }

    let result: LookupResult;
    try {
      result = await resolve(category, id);
    } catch {
      console.error("[bot-redirect] Resolver request failed");
      return jsonResponse(503, "Redirect unavailable");
    }

    if (
      !result ||
      typeof result !== "object" ||
      !("data" in result) ||
      !("error" in result) ||
      result.error !== null
    ) {
      console.error("[bot-redirect] Resolver returned an error");
      return jsonResponse(503, "Redirect unavailable");
    }

    if (!Array.isArray(result.data)) {
      console.error("[bot-redirect] Resolver returned malformed data");
      return jsonResponse(503, "Redirect unavailable");
    }

    if (result.data.length === 0) {
      return jsonResponse(404, "Redirect not found");
    }

    if (
      result.data.length !== 1 ||
      !result.data[0] ||
      typeof result.data[0] !== "object" ||
      !("target_url" in result.data[0]) ||
      !isSafeTarget(result.data[0].target_url)
    ) {
      console.error("[bot-redirect] Resolver returned an invalid mapping");
      return jsonResponse(503, "Redirect unavailable");
    }

    return NextResponse.redirect(new URL(result.data[0].target_url), {
      status: 307,
      headers: { "Cache-Control": CACHE_CONTROL },
    });
  };
}
