import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  createRedirectGetHandler,
  type RedirectLookup,
} from "../app/r/redirect-handler";

const id = "01234567-89ab-cdef-0123-456789abcdef";
const target = "https://example.org/apply?source=discord#form";

function makeRequest(category: string, routeId = id) {
  return new Request(
    `https://website.example/r/${category}/${routeId}?url=https://attacker.example`,
  );
}

function lookupReturning(data: unknown, error: unknown = null): RedirectLookup {
  return async () => ({ data, error });
}

test("redirects all supported categories using the exact RPC arguments", async () => {
  for (const category of ["events", "jobs", "scholarships"]) {
    let actualArgs: [string, string] | undefined;
    const handler = createRedirectGetHandler(
      category,
      async (actualCategory, actualId) => {
        actualArgs = [actualCategory, actualId];
        return { data: [{ target_url: target }], error: null };
      },
    );

    const response = await handler(makeRequest(category), {
      params: Promise.resolve({ id }),
    });

    assert.deepEqual(actualArgs, [category, id]);
    assert.equal(response.status, 307);
    assert.equal(response.headers.get("location"), target);
    assert.equal(
      response.headers.get("cache-control"),
      "no-store, no-cache, must-revalidate",
    );
  }
});

test("rejects invalid category and non-canonical UUIDs before calling the resolver", async () => {
  let calls = 0;
  const resolve: RedirectLookup = async () => {
    calls += 1;
    return { data: [], error: null };
  };

  const invalidCategory = await createRedirectGetHandler(
    "unknown",
    resolve,
  )(makeRequest("unknown"), { params: Promise.resolve({ id }) });
  const invalidIds = ["", "not-a-uuid", `${id}0`, "01234567-89ab-cdef-0123-456789abcdeG"];

  assert.equal(invalidCategory.status, 400);
  for (const invalidId of invalidIds) {
    const response = await createRedirectGetHandler("events", resolve)(
      makeRequest("events", invalidId),
      { params: Promise.resolve({ id: invalidId }) },
    );
    assert.equal(response.status, 400);
  }
  assert.equal(calls, 0);
});

test("a canonical UUID is accepted regardless of RFC version or variant bits", async () => {
  const nonstandardUuid = "00000000-0000-0000-0000-000000000000";
  let resolvedId: string | undefined;
  const handler = createRedirectGetHandler("events", async (_category, actualId) => {
    resolvedId = actualId;
    return { data: [{ target_url: target }], error: null };
  });

  const response = await handler(makeRequest("events", nonstandardUuid), {
    params: Promise.resolve({ id: nonstandardUuid }),
  });

  assert.equal(response.status, 307);
  assert.equal(resolvedId, nonstandardUuid);
});

test("allows valid HTTP destinations as well as HTTPS", async () => {
  const httpTarget = "http://example.org/apply?source=staging#form";
  const response = await createRedirectGetHandler(
    "jobs",
    lookupReturning([{ target_url: httpTarget }]),
  )(makeRequest("jobs"), { params: Promise.resolve({ id }) });

  assert.equal(response.status, 307);
  assert.equal(response.headers.get("location"), httpTarget);
});

test("returns 404 for an unmapped UUID", async () => {
  const response = await createRedirectGetHandler(
    "events",
    lookupReturning([]),
  )(makeRequest("events"), { params: Promise.resolve({ id }) });

  assert.equal(response.status, 404);
  assert.equal(response.headers.has("location"), false);
  assert.equal(response.headers.get("cache-control"), "no-store, no-cache, must-revalidate");
});

test("fails closed for RPC errors, thrown failures, and malformed or duplicate rows", async () => {
  const invalidResults: Array<Promise<{ data: unknown; error: unknown }>> = [
    Promise.resolve({ data: null, error: new Error("private SQL details") }),
    Promise.resolve({ data: null, error: null }),
    Promise.resolve({ data: [{ target_url: target }], error: undefined }),
    Promise.resolve({ data: [{ target_url: target }], error: "" }),
    Promise.resolve({ data: { target_url: target }, error: null }),
    Promise.resolve({ data: [{}], error: null }),
    Promise.resolve({
      data: [{ target_url: target }, { target_url: target }],
      error: null,
    }),
    Promise.reject(new Error("private network details")),
  ];

  for (const result of invalidResults) {
    const response = await createRedirectGetHandler(
      "events",
      async () => result,
    )(makeRequest("events"), { params: Promise.resolve({ id }) });

    assert.equal(response.status, 503);
    assert.equal(response.headers.has("location"), false);
    assert.equal(await response.text(), '{"error":"Redirect unavailable"}');
  }
});

test("rejects unsafe destinations", async (t) => {
  const invalidTargets = [
    "relative/path",
    "https://",
    "javascript:alert(1)",
    "ftp://example.org/file",
    "https://user:password@example.org/path",
    "https://example.org/a path",
    `https://example.org/${"x".repeat(2048)}`,
  ];

  for (const invalidTarget of invalidTargets) {
    await t.test(invalidTarget.slice(0, 50), async () => {
      const response = await createRedirectGetHandler(
        "events",
        lookupReturning([{ target_url: invalidTarget }]),
      )(makeRequest("events"), { params: Promise.resolve({ id }) });

      assert.equal(response.status, 503);
      assert.equal(response.headers.has("location"), false);
    });
  }
});

test("applies the 2048-character limit consistently with PostgreSQL character length", async () => {
  const targetPrefix = "https://example.org/";
  const exactLimitTarget =
    targetPrefix + "x".repeat(2048 - targetPrefix.length);
  const handler = createRedirectGetHandler(
    "events",
    lookupReturning([{ target_url: exactLimitTarget }]),
  );

  const exactLimitResponse = await handler(makeRequest("events"), {
    params: Promise.resolve({ id }),
  });
  assert.equal(exactLimitResponse.status, 307);

  const unicodeTarget = `https://example.org/${"🙂".repeat(1024)}`;
  const unicodeResponse = await createRedirectGetHandler(
    "events",
    lookupReturning([{ target_url: unicodeTarget }]),
  )(makeRequest("events"), { params: Promise.resolve({ id }) });
  assert.equal(unicodeTarget.length > 2048, true);
  assert.equal(unicodeResponse.status, 307);

  const oversizedResponse = await createRedirectGetHandler(
    "events",
    lookupReturning([
      { target_url: targetPrefix + "x".repeat(2049 - targetPrefix.length) },
    ]),
  )(makeRequest("events"), { params: Promise.resolve({ id }) });
  assert.equal(oversizedResponse.status, 503);
  assert.equal(oversizedResponse.headers.has("location"), false);
});

test("migration encodes the resolver permission boundary", async () => {
  const sql = await readFile(
    new URL("../docs/sql/2027-01-01_bot_link_redirects.sql", import.meta.url),
    "utf8",
  );

  assert.match(sql, /alter table public\.bot_link_redirects enable row level security/i);
  assert.match(
    sql,
    /revoke all on table public\.bot_link_redirects from anon, authenticated, service_role/i,
  );
  assert.match(
    sql,
    /grant select, insert, update on table public\.bot_link_redirects to service_role/i,
  );
  assert.doesNotMatch(
    sql,
    /grant[^;]*\bdelete\b[^;]*on table public\.bot_link_redirects/i,
  );
  assert.match(
    sql,
    /revoke all on function public\.resolve_bot_link_redirect\(text, uuid\) from public/i,
  );
  assert.match(
    sql,
    /grant execute on function public\.resolve_bot_link_redirect\(text, uuid\) to anon, authenticated, service_role/i,
  );
});
