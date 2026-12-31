# Bot announcement redirect links

The cross-repository feature tracker is [aggregator issue #33](https://github.com/pulchowk-events/aggregator/issues/33), which covers the website route/schema handoff as well as the bot behavior.

The bot can publish stable links using these website routes:

- `/r/events/{id}`
- `/r/jobs/{id}`
- `/r/scholarships/{id}`

Each route accepts only a canonical hexadecimal UUID in `8-4-4-4-12` form. UUID version and variant bits are not checked. It calls only `resolve_bot_link_redirect(p_category, p_id)` with the route's category and ID. The route does not read a destination from the request or its query string.

A single matching mapping produces a temporary `307` redirect. A missing mapping returns `404`; invalid route parameters return `400`; RPC failures or invalid results return a generic `503`. Every route response has `Cache-Control: no-store, no-cache, must-revalidate`. Destinations must be absolute HTTP(S) URLs, at most 2048 characters, with a hostname, no credentials, and no whitespace. Their query strings and fragments are retained. Redirect records are durable: do not expire, prune, or delete them during rollback.

The routes use the website's existing `NEXT_PUBLIC_SUPABASE_URL` and `NEXT_PUBLIC_SUPABASE_ANON_KEY` at server runtime. The public/anon key can execute the narrowly scoped resolver; it cannot read the table directly. The website never uses a service-role key for resolving redirects. Do not add service-role credentials to browser code.

## Database migration

The versioned migration is [`docs/sql/2027-01-01_bot_link_redirects.sql`](./sql/2027-01-01_bot_link_redirects.sql). It implements the supplied `public.bot_link_redirects` and `public.resolve_bot_link_redirect(text, uuid)` contract, including RLS and grants.

This repository currently keeps SQL changes as versioned files under `docs/sql/`, and its existing SQL instructions say to apply them manually in the Supabase SQL Editor. There is no Supabase CLI migration workflow in this checkout. Do not run the migration against production as part of code review or local testing.

Before applying it, confirm the selected project is the **website's intended staging Supabase project**, not the aggregator/bot project and not production. In Supabase Dashboard, select the project, check its project ref in the project URL/settings, and compare it with the Supabase URL configured for the staging website. The site's current Cloudflare configuration has an existing project ref, but that alone does not prove which project is staging or authorize applying SQL there. Never copy a key into chat. If either object already exists, inspect its columns, constraints, function definition, and grants first; stop if anything differs rather than running `CREATE TABLE IF NOT EXISTS` or replacing a function over an incompatible object.

This checkout has a default Cloudflare Worker configuration but no separate staging Worker environment/project configuration. Treat the configured Worker and Supabase project as the existing deployment, not as staging. Do not use them for the smoke test unless a separate staging website and Supabase project are confirmed.

Use this read-only preflight in the selected project's SQL Editor:

```sql
select
  to_regclass('public.bot_link_redirects') as redirect_table,
  to_regprocedure('public.resolve_bot_link_redirect(text,uuid)') as resolver_function;
```

If either value is present, compare the existing object with the migration before proceeding. Only when both are absent and the project identity is confirmed should you apply the complete versioned migration once in that project's SQL Editor. This manual application is the repository's current convention; do not separately run a second, competing copy of the schema.

Afterward, verify the permission boundary in the same project's SQL Editor:

```sql
select
  has_table_privilege('anon', 'public.bot_link_redirects', 'select') as anon_can_select,
  has_function_privilege('anon', 'public.resolve_bot_link_redirect(text,uuid)', 'execute') as anon_can_resolve,
  has_table_privilege('service_role', 'public.bot_link_redirects', 'select') as service_can_select,
  has_table_privilege('service_role', 'public.bot_link_redirects', 'insert') as service_can_insert,
  has_table_privilege('service_role', 'public.bot_link_redirects', 'update') as service_can_update,
  has_table_privilege('service_role', 'public.bot_link_redirects', 'delete') as service_can_delete;
```

Expected: `false, true, true, true, true, false`. Service-role upsert requires its select/insert/update grants; delete is intentionally not granted.

## Configuration and deployment order

No new website environment variable is introduced. Confirm the website's deployed server runtime uses the matching staging Supabase URL and public anon key before testing. The values must belong to the same website Supabase project where the migration is applied.

`WEBSITE_PUBLIC_URL` and `WEBSITE_REDIRECTS_ENABLED` are **bot-runtime settings**, not website Supabase configuration. The bot's public URL must be the stable HTTPS origin serving these routes, not the Supabase URL, a temporary preview hostname, or a deployment-specific URL that may later disappear. Keep the bot redirect flag false until the route and schema are deployed and verified.

Safe rollout order:

1. Review this website change and merge/deploy it to a staging or preview website only after approval.
2. Apply and verify the migration on the confirmed staging website Supabase project.
3. Run the website staging smoke test below.
4. Review the bot change independently; it must not be merged without review. Use only the DEV bot checkout for integration testing and point it to the staging website origin and staging website Supabase project. Keep production bot settings and process untouched.
5. Before any production rollout, separately confirm the canonical production website origin, production website Supabase project, migration, deployed routes, and bot PR review/merge. Update the production bot only in an approved maintenance window after inspecting all incoming commits and identifying its process supervisor.

## Local validation

Run:

```powershell
npm test
npx tsc --noEmit
npm run lint
npm run build
```

The redirect tests use mocked RPC results and a static check of the SQL permission statements. They do not prove a live Supabase deployment or database grants.

## Staging smoke test

Use a non-production website and Supabase project only. Do not use production credentials or public Discord channels.

1. Apply the migration to the staging website Supabase project after the preflight above.
2. In that staging project's SQL Editor, create one controlled mapping per category. These examples use the reserved `example.org` domain and generate fresh IDs and dedup keys; keep the returned IDs for the requests below. Leave these harmless rows in place.

   ```sql
   insert into public.bot_link_redirects (id, category, bot_dedup_key, target_url)
   values (gen_random_uuid(), 'events', 'redirect-smoke:' || gen_random_uuid()::text, 'https://example.org/?source=staging#events')
   returning id;

   insert into public.bot_link_redirects (id, category, bot_dedup_key, target_url)
   values (gen_random_uuid(), 'jobs', 'redirect-smoke:' || gen_random_uuid()::text, 'https://example.org/?source=staging#jobs')
   returning id;

   insert into public.bot_link_redirects (id, category, bot_dedup_key, target_url)
   values (gen_random_uuid(), 'scholarships', 'redirect-smoke:' || gen_random_uuid()::text, 'https://example.org/?source=staging#scholarships')
   returning id;
   ```

3. From PowerShell, request each route without following redirects. Replace the three IDs with the corresponding values returned above:

   ```powershell
   $origin = "https://YOUR-STAGING-WEBSITE-ORIGIN"
   $ids = @{
     events = "YOUR-EVENTS-UUID"
     jobs = "YOUR-JOBS-UUID"
     scholarships = "YOUR-SCHOLARSHIPS-UUID"
   }
   foreach ($category in $ids.Keys) {
     curl.exe -sS -D - -o NUL "$origin/r/$category/$($ids[$category])?url=https://attacker.example"
   }
   ```

   Expected for each: `307`, a `Location` matching the controlled SQL target (including its query/fragment), and `Cache-Control: no-store` (or the stricter value emitted by the handler). The supplied attacker URL must not appear as the destination.
4. Request an unused valid UUID and expect `404` with no `Location`; generate one with `$missingId = [guid]::NewGuid().ToString()`. Try a malformed UUID such as `not-a-uuid` and expect `400` without a redirect.
5. If the checks fail, keep bot redirects disabled. Check that the staging website and SQL use the same project, inspect migration grants and deployment logs without sharing secrets, and repeat only after correcting staging.

## Rollback

First set `WEBSITE_REDIRECTS_ENABLED=false` on the bot to restore direct links. Do not remove the website route, table, resolver, or rows: already-published Discord links may still be in use. Keep the feature disabled while diagnosing or rolling back the website deployment.
