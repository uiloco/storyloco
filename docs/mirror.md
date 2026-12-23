# Storyblok mirror: a clone of a space on Cloudflare D1

A brief for building it. Nothing here exists yet.

## The problem

Storyblok plans meter Content Delivery API requests. A request its CDN answers from cache is free;
one that reaches the origin counts. The CDN's cache is keyed by the space's cache version (`cv`),
and **every publish changes the `cv`**, so after a publish every distinct read is uncached once
more. Storyloco also purges the whole site on a publish (one tag, `storyloco`, see
`packages/vite/src/lib/purge.ts`), so each page's next render pays for all of its reads again.

The cost is therefore roughly **publishes × pages × reads per page**, whatever the traffic. An
800-page site at 4 reads a page is about 3,000 requests per publish (an estimate, not measured).
One space is already over its plan: 1.05M of 1M requests, with 824 stories.

## The idea

A Cloudflare Worker with a D1 database that holds a copy of the space's published content and
answers `/v2/cdn/*` in Storyblok's own response shape. Sites read from it; only the mirror reads
from Storyblok, and only when something changes.

## Why it's good

- **A publish costs a handful of Storyblok requests**, not thousands: the mirror re-reads the one
  story that changed. Page renders cost Storyblok nothing.
- **Usage stops depending on Storyblok's pricing.** If quotas shrink or a site grows, the number
  of requests Storyblok sees stays tied to how often editors publish.
- **Opting in is one line, and so is opting out.** `ClientOptions.api` already takes
  `{ endpoint }` (`packages/vite/src/lib/storyblok.svelte.ts:60`). No site code changes.
- **Relations are always current.** Stories are stored unresolved and joined at read time, so a
  change to a related story shows everywhere without re-reading the pages that embed it.
- **Sites keep working if Storyblok is slow or down**, for everything the mirror answers itself.
- **Content becomes queryable in SQL**: search, or queries across stories that Storyblok's
  filters can't express.

## How it works

**Storage.** One row per published story, kept exactly as the CDN returned it (unresolved), with
the columns queries need pulled out and indexed: `space_id`, `id`, `uuid`, `full_slug`,
`component`, `parent_id`, `position`, `is_startpage`, the date fields, `tag_list`. Datasource
entries get their own table. A `spaces` row holds the token, the mirror's own `cv` and when it
last synced.

**Sync, in three parts:**

1. **Seed.** Page through `cdn/stories` (100 a request), `cdn/links` and
   `cdn/datasource_entries`. About 15 requests for a 1,000-story space.
2. **Webhook.** On `published`, `unpublished`, `deleted` or `moved`, re-read that story and upsert
   or delete it, then bump the mirror's `cv`. On `entries_updated`, re-read that datasource. On a
   release merge or pipeline deploy, run the catch-up below. The space's existing webhook already
   posts to `/__storyloco/purge` and is forwarded on to moxy (`passed_on` in `purge.ts`); forward
   it to the mirror the same way, since Storyblok plans count webhooks.
3. **Reconcile.** Storyblok doesn't retry a webhook. A cron compares `cdn/spaces/me`'s version
   with the last one seen; if it moved with no webhook, read `cdn/stories` sorted by
   `updated_at:desc` back to the last sync, and diff ids against `cdn/links` to find deletions.

**Reads.** What storyloco asks for is in `packages/vite/src/lib/server.ts` and
`packages/vite/src/lib/next/index.ts`: `cdn/stories/:slug`, `cdn/stories`, `cdn/links`,
`cdn/datasource_entries`, `cdn/spaces/me`. It sends `resolve_links: "url"`, `resolve_relations`
and `resolve_assets: 1` by default, and sites spread their own params on top (`filter_query`,
`sort_by`, `starts_with`, `by_uuids`, `search_term`, paging). SQLite's JSON functions cover most
filters. List responses need the `total` header, and bodies need `cv`, `rels` and `links` as
Storyblok sends them.

## Rules that keep it correct

- **Fall through.** Any param or endpoint the mirror doesn't implement is proxied to Storyblok and
  cached per `cv`. It must never guess: a wrong answer is worse than a counted request.
- **Published only.** No webhook for a draft save was found, so `version=draft` always goes
  straight to Storyblok, uncached. Drafts are editors, previews and staging: little traffic.
- **Fail open.** If D1 errors, proxy to Storyblok rather than fail the page.
- **Same token.** Sites send the public token they already have; the mirror maps it to a space.
  Give the mirror a public (published-only) token, never a preview one.

## Where it lives

`packages/mirror`, beside `packages/backup`, which is the pattern to copy: a plain Worker with
`wrangler.jsonc`, a cron and a queue, on the same Cloudflare account. `packages/backup/worker.js`
already has paging and 429 back-off helpers for Storyblok. EU region only, like the backup.

## Build order

1. The Worker as a pass-through cache with the `cv` handling. Correct from day one, no D1 yet.
2. D1, seed and webhook sync, serving `cdn/stories/:slug`, `cdn/links`, `cdn/datasource_entries`.
3. Listings: `content_type`, `starts_with`, `by_uuids`, `sort_by`, paging, then `filter_query`.
4. The reconcile cron.
5. Compare the mirror's answers with Storyblok's for a real site's reads before switching it over.

## Not checked yet

- Storyblok's exact response shape for each endpoint (headers and `rels`/`links` especially).
  Record real responses and test against them.
- D1's current size and row limits, against the largest story in the space.
- Whether a draft-save webhook exists on any plan.
- Field-level translations (`language=`). Fall through until a site needs them.

## Related, and separate

- A fix so storyloco keeps sending `cv` between publishes is being made separately. It cuts
  requests per render; the mirror cuts requests per publish.
- Purging per story rather than the whole site would shrink "pages" in the cost above with far
  less to build. It's worth doing first; the mirror is for taking Storyblok out of the read path.
- Assets are metered as traffic, not requests, and aren't part of this. They'd be a caching proxy
  on R2 in front of `a.storyblok.com`.
