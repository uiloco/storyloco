# reads

A Cloudflare Worker that keeps Storyblok's published answers past a publish, so a publish costs a
space only the reads it changed, and a space past its allowance goes on being served.

- `GET /v2/cdn/*?token=…` is answered from what's kept, or asked of Storyblok and kept. The
  `x-storyloco-reads` header says which: `hit`, `miss`, `stale` (Storyblok refused, the last
  answer served), `absent` (no published story at that slug, by the link tree), `pass` (a draft or
  a release, not kept) or `refused` (Storyblok refused and nothing was kept).
- `POST /purge?key=<PURGE_KEY>` takes Storyblok's webhook. A story's publish makes stale the
  answers that story reaches; anything else makes all of the space's stale.
- Hourly, each space's cache version is looked at, for a publish no webhook told of. A version also
  moves when a draft is saved, or just ahead of a publish's webhook, so the Worker asks Storyblok
  what was published since and whether the link tree changed, and refreshes only that. When it
  can't tell, it refreshes everything.

## Setting up

```sh
bunx wrangler d1 create storyloco-reads   # its id goes in wrangler.jsonc
bun run schema
bunx wrangler secret put PURGE_KEY
bunx wrangler secret put STATS_KEY
bun run deploy
```

`SPACES` in `wrangler.jsonc` names the spaces served, comma-separated; a token of any other is
refused. A site then reads through it and passes its webhook on: see "A publish that costs only
what it changed" in the README at the root.

## Seeing that it works

`GET /stats?key=<STATS_KEY>` is a page that says, for each space, whether it's working, what
share of the last day's reads were answered without asking Storyblok, and how reads were answered
hour by hour for two days; `&json` for the figures alone. Saved answers should dwarf fetched ones,
and fetched ones follow a publish. If Storyblok is refusing the space, the page says so first.

`STATS_KEY` only opens that page, so its address can be shared with the team; keep `PURGE_KEY` to
the webhook. When updating a Worker that's already running, run `bun run schema` before
`bun run deploy`: it adds the tables that are new and leaves the rest.
