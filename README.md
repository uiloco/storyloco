# Storyloco

A collection of slick Storyblok field plugins built with Svelte 5, TypeScript, and Tailwind CSS. Each plugin is designed to be lightweight, performant, and a joy to use.

## 🚀 What's Included

### Field Plugins

- **🎬 Mux Video** - Upload, manage, and configure videos with Mux integration
- **📎 Asset Plus** - Enhanced asset picker with search, filters, and previews
- **📝 Heading** - Simple heading editor with level selection (H1-H6)
- **🎨 Theme** - Color theme selector with visual previews
- **🔗 Link** - Link editor with support for internal, external, email, and asset links
- **🔍 SEO** - SEO metadata editor with support for title, description, OG tags, Twitter cards, noindex, nofollow and a canonical URL, plus an opt-in Organisation section for the site's schema.org entity
- **🏗️ Plans** - Floor plan manager with drag-and-drop sorting for types, floors, dimensions, and rooms
- **📝 Input** - Comprehensive form input field with support for all HTML input types, checkboxes, radio buttons, selects, and textareas
- **⏰ Time** - Simple time input field with step control
- **💷 Currency** - Amount input with a currency selector; configure allowed codes via the `currencies` and `default_currency` options
- **📅 Dates** - List of dates, each with an optional time, end date and end time, plus a timezone picker; configure via the `min`, `max` and `auto_sort` options
- **⛪ ChurchSuite Categories** - Multi-select of ChurchSuite calendar categories, read from your site's endpoint via the `endpoint` option

### Vite Plugins

- **📋 Storyblok Schema** - Automatically generate TypeScript types from your Storyblok components
- **🔄 Storyblok Redirects** - Generate and handle redirects from Storyblok datasource entries

### Storyblok Client

- **🎯 StoryblokClient** - Reactive wrapper for Storyblok with Svelte 5 integration
- **🔧 Utilities** - `attrs` for wiring a block to the visual editor, plus `Block`, `editable`, and `richtext`
- **⚛️ React and Next.js** - The same client, blocks, server reads and in-place editor for an App Router site, from `storyloco/react` and `storyloco/next`

### Shared Components

A comprehensive UI component library built with:

- **Svelte 5** - Latest reactive framework
- **Tailwind CSS** - Utility-first styling
- **Bits UI** - Headless component primitives
- **TypeScript** - Full type safety

## 📦 Installation

```bash
bun add storyloco
```

The client reads through `storyblok-js-client` (a peer, at 7), renders rich text with
`@storyblok/richtext` and listens to the visual editor through `@storyblok/live-preview`, both of
which come with it. `@storyblok/svelte` isn't needed: `StoryblokClient`, `Block`, `attrs` and
`richtext` cover what a site used it for. A site that has it anyway needs version 8, whose
`onStoryblokEditorEvent` then shares the one bridge with `client.connect()`. Version 7's
`StoryblokComponent` and `useStoryblokApi` no longer see what the client registered.

A React site needs none of the Svelte side: see [Use with React and Next.js](#use-with-react-and-nextjs).

## 🎯 Usage

### Import Types

```typescript
// Import specific plugin types
import type { Video } from 'storyloco/mux'
import type { Heading } from 'storyloco/heading'
import type { Link } from 'storyloco/link'
import type { Input } from 'storyloco/input'
import type { Asset } from 'storyloco/asset'
import type { SEO } from 'storyloco/seo'

// Or import everything
import type { Video, Heading, Link, Input, Asset, SEO } from 'storyloco'
```

### Describe the Organisation

Every site has one schema.org Organization. The SEO field can hold it: on the story with the
site-wide settings, include the group in the field's schema, and the field gains a collapsed
Organisation section. Every other `seo()` field is unchanged.

```typescript
import { block, seo } from 'storyloco/schema'

block('layout', { seo: seo({ include: ['organization'] }) })
```

The value gains one optional key, `organization`, with everything in it optional:

```typescript
import type { Organization } from 'storyloco/seo'

const value: Organization = {
	legal_name: 'EA Technology Limited',
	founding_date: '1966-04-01',
	description: 'Power engineering consultancy.',
	disambiguating_description: 'UK power engineering firm, not the US IT firm EA Technologies.',
	same_as: ['https://www.linkedin.com/company/ea-technology'],
	brands: ['VisNet', 'Fundamentals'],
	entities: [
		{
			name: 'EA Technology Limited',
			street: 'Capenhurst Technology Park, Capenhurst',
			locality: 'Chester',
			postal_code: 'CH1 6ES',
			country: 'GB',
			head_office: true
		},
		{
			name: 'EA Technology, LLC',
			street: '400 Morris Avenue, Suite 240',
			locality: 'Denville',
			region: 'NJ',
			postal_code: '07834',
			country: 'US'
		}
	]
}
```

`organization(value, { origin, logo?, name?, url? })` turns it into the entity for the page's
JSON-LD:

```typescript
import { organization } from 'storyloco/seo'

const entity = organization(layout.content.seo?.organization, {
	origin: url.origin,
	logo: `${url.origin}/logo.png`,
	name: 'EA Technology',
	url: `${url.origin}/`
})
```

- Its `@id` is `${origin}/#organization`, for other entities to point at.
- The head office's address is the organisation's `address`; every other entity is a
  `subOrganization` with its `name`, `legalName` and own `PostalAddress`.
- `brands` become `Brand` objects, and `same_as` keeps only full `http(s)` URLs.
- Empty properties are left out, and it returns `undefined` when the group is absent or blank, so
  it can be called on any SEO value. Spread anything else the site knows onto the result
  (`contactPoint`, say).

### Canonical and Robots Tags

The SEO field can hide a page (`noindex`), stop its links being followed (`nofollow`), or give it a
canonical address. Three helpers in `storyloco/seo` turn those into tags:

```svelte
<script lang="ts">
	import { page } from '$app/state'
	import { canonical_url, robots } from 'storyloco/seo'

	let { seo, origin } = $props() // the page's SEO field, and the production origin

	const canonical = $derived(canonical_url(origin, page.url.pathname, seo?.canonical))
	const directives = $derived(robots(seo))
</script>

<svelte:head>
	<link rel="canonical" href={canonical} />
	{#if directives}<meta name="robots" content={directives} />{/if}
</svelte:head>
```

- `canonical_url(origin, pathname, canonical?)` is the field's canonical when it's a usable
  `http(s)` address (a path resolves against `origin`), otherwise the page's own. The query string
  is never part of it, so filtered, sorted and paged views all point at the page. An address on the
  site loses its fragment and trailing slash, so a canonical typed as `/products/` doesn't point at
  a redirect.
- `robots(seo)` is `noindex`, `nofollow`, both, or `undefined` when the tag is best left out. Pass
  only the page's own field: a site-wide default would hide every page.
- `noindex(directives?)` adds `noindex` to whatever else there is, for a page the site knows
  shouldn't be listed whatever its field says, like an empty listing (Google calls those soft 404s).

### Write the Sitemap

`storyblok.sitemap()` lists every published story at the URL the site serves it on, whatever
version the request is for:

```typescript
// src/routes/sitemap.xml/+server.ts
import { storyblok } from '$lib/storyblok.server.js'

export const GET = () => storyblok.sitemap({ origin: 'https://example.com', exclude: ['layout'] })
```

A story's URL is its full slug (a folder's start page without its slash, and `home` at `/`), never
Storyblok's `real_path`: that's set by hand story by story, and a new story whose editor didn't set
it would list an address the site redirects or 404s. Left out are:

- content types in `exclude`, which are never a page of their own (`layout`, a team member);
- pages whose SEO field says `noindex`, or gives a canonical that's another page.

Where routes don't follow the folders, say so. Every option has a default:

```typescript
import { story_path } from 'storyloco/sitemap'

storyblok.sitemap({
	origin: 'https://example.com',
	// the path the site serves a story at, or null when no route renders it
	path: story =>
		story.full_slug.startsWith('products/items/') ? `/products/${story.slug}` : story_path(story.full_slug),
	// a page that's there, but not worth listing
	include: story => !story.full_slug.includes('/author'),
	// where the SEO field is, when it isn't `content.seo`
	seo: story => story.content.metatags,
	// pages routes build without a story behind them
	paths: ['/products'],
	// stories to read, narrowed
	params: { excluding_slugs: 'drafts/*' }
})
```

Where a story's URL depends on other stories, pass a function instead: it gets every story and
returns the options, once, so what it works out is shared by every `path` and `include`. Say a
catalogue serves `/products/<name>` from a product if there is one, and from a category otherwise,
and lists a category only when something is filed in it:

```typescript
export const GET = () =>
	storyblok.sitemap(
		stories => {
			const products = new Set(stories.filter(s => s.content.component === 'product').map(s => s.slug))
			const filed = new Set(stories.flatMap(s => s.content.categories ?? []))
			return {
				origin: 'https://example.com',
				path: story =>
					story.content.component === 'category' && products.has(story.slug)
						? null // the product of the same name is what the route serves
						: story_path(story.full_slug),
				include: story => story.content.component !== 'category' || filed.has(story.uuid)
			}
		},
		{ excluding_fields: 'body' } // the stories to read, narrowed
	)
```

The response is `application/xml` and its caching is left to the `cache` hook; without it, set a
header on the response before returning it. To build it elsewhere, `storyloco/sitemap` has the
parts: `sitemap_entries(stories, options)` for the `{ path, lastmod }` list, `sitemap_xml(entries,
origin)` for its XML, and `sitemap(stories, options)` for both. Each takes the options or the
function that makes them.

One sitemap holds up to 50,000 URLs, as the protocol allows; a site with more needs a sitemap index
of its own.

### Write Currency Values

Map spreadsheet cells or plain numbers to the currency field's stored shape, e.g. for a Management API import:

```ts
import { to_currency } from 'storyloco/currency/utils'

to_currency('£1,234.50') // currency defaults to GBP
// { plugin: 'uiloco-currency', currency: 'GBP', amount: 1234.5, formatted: '£1,234.50' }
to_currency('', 'GBP') // null
to_currency('POA', 'GBP') // throws, as do negatives and too many decimal places
```

`format_currency(amount, code)` gives the same `formatted` string the plugin writes.

### Display Dates

Timed entries carry UTC instants, so the site formats them natively in the field's zone. All-day entries are dates, not moments: use `start_date`/`end_date` as they are.

```ts
import type { DateEntry, Dates } from 'storyloco/dates'

const show = ({ timezone }: Dates, entry: DateEntry) =>
	entry.utc_start
		? new Intl.DateTimeFormat('en-GB', {
				timeZone: timezone,
				dateStyle: 'medium',
				timeStyle: 'short'
			}).formatRange(new Date(entry.utc_start), new Date(entry.utc_end ?? entry.utc_start))
		: [entry.start_date, entry.end_date].filter(Boolean).join(' – ')
```

### Use Storyblok Client

#### 1. Create your Storyblok client

**`$lib/storyblok.ts`:**

```typescript
import { StoryblokClient } from 'storyloco'
import { PUBLIC_STORYBLOK_ACCESS_TOKEN } from '$env/static/public'

export const client = new StoryblokClient({
	token: PUBLIC_STORYBLOK_ACCESS_TOKEN,
	relations: ['shared.items'],
	components: import.meta.glob(['$blocks/**/*.svelte', '$templates/*.svelte'])
})
```

Everything is configured here rather than by subclassing, and `init()` runs on its own — the
API methods await it, so you never call it on the server. `components` takes the result of
`import.meta.glob`: Vite has to see the literal pattern to rewrite it, so the glob has to stay
at your call site rather than move into the client.

`api` goes to `storyblok-js-client` as its config. To keep the token off the browser, read through a
proxy of your own that adds it, and give the client a stand-in:

```typescript
export const client = new StoryblokClient({
	token: 'proxy',
	// the SDK wants a whole URL
	api: { endpoint: `${browser ? location.origin : 'http://localhost'}/api/storyblok` }
})
```

The editor then takes the real token from `STORYBLOK_ACCESS_TOKEN`.

`client.handle_error` is on the instance, so `.catch(client.handle_error)` works without
wrapping anything.

Errors carry only a `message` by default. If your `App.Error` needs more, pass `error` to shape
the body of every 404 and 500 storyloco raises — it's typed against your own `App.Error`:

```typescript
export const client = new StoryblokClient({
	token: PUBLIC_STORYBLOK_ACCESS_TOKEN,
	error: status => ({
		message: status === 404 ? 'Story not found' : 'Storyblok request failed',
		code: status === 404 ? 'NOT_FOUND' : 'STORYBLOK'
	})
})
```

#### 2. Use in your Svelte components

**`+page.svelte`:**

```svelte
<script lang="ts">
	import { Block } from 'storyloco'
	import { client } from '$lib/storyblok.js'

	let { data: _data } = $props()

	// Connect story for live preview updates
	const data = $derived(client.connect(_data.story))
</script>

<!-- Render blocks -->
{#each data.story?.content.blocks || [] as blok}
	<Block {blok} />
{/each}
```

`Block` renders a blok through the component the client registered under its `component` name,
passing it as `blok` beside any other props.

#### 3. Create your component structure

**`$lib/blocks/hero.svelte`:**

```svelte
<script lang="ts">
	import { attrs } from 'storyloco'

   // This is auto-generated by the Storyblok Schema plugin
   import type { Blok, Hero } from '$lib/components.schema.js'

   interface Props {
      blok: Blok<Hero>
   }

	let { blok } = $props()
</script>

<section {...attrs(blok)}>
	<h1>{blok.headline}</h1>
	<p>{blok.subheadline}</p>
</section>
```

`attrs` makes the block editable in the visual editor, and in place, and gives it the block's
`anchor` field as its `id` when it has one, so sections can be linked to. Spread it anywhere the
block shows, as many times as it does, like a shared layout story across a header and a footer.

The bloks nested inside need nothing of their own. Text that one of them holds edits in place, and
the element showing only that blok's text stands in for it, so clicking a menu item selects the
item, with its bar and settings. When two fields hold the same words, like "About" in both the
header's menu and the footer's, the one meant is the one from the part of the page clicked in. Spread
`attrs` on a nested blok too when its element should be exact, or when its text isn't its own, like
a label showing the linked page's name.

Prefer it to `use:editable`. Being an attachment rather than an action it spreads, so the
element keeps its own attributes, and you can wrap it to add project-specific ones in one
place rather than repeating them in every block:

```typescript
// Mapping section fields onto CSS custom properties is left to you — the field names and
// the design tokens are yours. Wrap `attrs` rather than reaching past it:
//
// export function section<T extends SectionFields>(blok: Blok<T>) {
//    let style = ''
//    if (blok.theme) style += `--theme: var(--c-${blok.theme});`
//    if (blok.pad_top) style += `--pt: var(--s-${blok.pad_top});`
//    return { ...attrs(blok), style }
// }
```

`editable` is still exported for anything `attrs` doesn't cover, as an action: `use:editable={blok}`.

**Images:** `image(asset, attrs?, options?)` gives an `<img>` everything it needs for a Storyblok
asset, resized by Storyblok's image service. Spread it:

```svelte
<script lang="ts">
	import { image } from 'storyloco'
</script>

<img {...image(blok.photo)} />
<img {...image(blok.photo, { width: 1048, height: 587, loading: 'eager' })} />
```

- A `srcset` of widths up to the asset's own, so a phone fetches and decodes an image its own
  size rather than the original. Pass `width` and `height` to crop to them.
- The asset's focal point centres the crop and sets `object-position`; without one, Storyblok's
  smart crop. `--aspect` is set from the size, for CSS to keep the space.
- Alt text from the asset, `loading="lazy"` and `decoding="async"`, any of them overridden by
  `attrs`. `options.quality` defaults to 85.
- Nothing for an empty asset, so a field left blank spreads as nothing. `image.exists(asset)`
  narrows to an asset with a file. SVGs pass through; an asset whose size isn't known is served
  as it is, filters only.

### Link to Stories

`href` resolves a link field to its address, and `link_attrs` to the attributes of its `<a>`.

```svelte
<script lang="ts">
	import { href, link_attrs } from 'storyloco'
</script>

<a {...link_attrs(blok.link)}>{blok.label}</a>
<a href={href(blok.link)}>{blok.label}</a>
```

- Story links are root-relative, with their anchor or the link plugin's suffix. A resolved
  `story.url` wins over `cached_url`, which goes stale when a story moves, so fetch with
  `resolve_links: "url"`.
- A folder's start page has a slash on the end of its slug (`about/`). SvelteKit serves routes
  without one and redirects the rest, so story links lose it: `/about`.
- Email links become `mailto:`; URL and asset links pass through as they are. A field that links
  nowhere has no `href`, so its `<a>` renders without one.

### Play Mux Video

`video`, from `storyloco/mux`, is to a Mux field what `image` is to an asset: spread it on a
`<video>` and it plays.

```svelte
<script lang="ts">
	import { video } from 'storyloco/mux'
</script>

<video {...video(blok.video)}></video>
<video {...video(blok.background, { autoplay: true, loop: true, controls: false })}></video>
```

- The poster, and autoplay, muted, loop, controls and playsinline as the editor set them. The
  second argument overrides any of them, or adds a `class` and the like.
- An autoplaying video is muted, since a browser won't start one with sound.
- hls.js is only downloaded when a video needs it: as the video nears the screen, or once the
  page has loaded for an autoplaying one.
- Nothing of the video itself is fetched until someone presses play, playback buffers 10 seconds
  ahead, and no rendition bigger than the element is downloaded.
- Nothing for an empty field, so a field left blank spreads as nothing. `video.exists(field)`
  narrows to one with a stream.

`stream(element, url, { autoplay })` is the part that plays, for a `<video>` you set up
yourself; it returns its own clean-up.

### Read Content on the Server

`storyloco/server` binds a client to the current request, so reads carry the version from
the `version` hook and the resolve options you'd otherwise repeat everywhere. Server-only,
since it reads the active request.

**`$lib/storyblok.server.ts`:**

```typescript
import { setup } from 'storyloco/server'
import { client } from './storyblok.js'

export const storyblok = setup(client)
```

Then anywhere on the server:

```typescript
import { storyblok } from '$lib/storyblok.server.js'

// A single story, with the client's `relations` resolved
await storyblok.story('layout')

// A list. `total` is the unpaged count, for "showing n of m"
const { stories, total } = await storyblok.stories({ content_type: 'blog', per_page: 2 })

// Everything that matches, paged through the API's 100-per-page cap
const products = await storyblok.all({ content_type: 'product' })

// The link tree, flattened — Storyblok returns it keyed by uuid
const links = await storyblok.links({ starts_with: 'blog/' })
```

Reads with a `content_type` are typed from your generated schema: the plugin registers
the space's content types with storyloco, so `stories({ content_type: 'product' })` yields
product stories and `content_type: 'product,category'` a union of both — no type argument
needed, and unknown names are rejected. Until a schema has been generated, any name is
accepted and the content is the SDK's permissive type. An explicit type argument always wins.

Your params are spread last, so any default can be overridden:

```typescript
await storyblok.story('layout', { resolve_assets: 0 })
```

`story` treats a missing story as a 404. Where a slug is allowed not to exist, `find` returns
`null` instead — the miss is then neither raised nor logged:

```typescript
const product = await storyblok.find<Product>(`products/${slug}`)
if (!product) error(404, 'Product not found')
```

The content type can be a union. Each member becomes its own story type, so `is_component`
can narrow the result — checking `story.content.component` yourself narrows only `content`,
not the story:

```typescript
import { is_component } from 'storyloco'

const story = await storyblok.find<Product | Category>(`products/${slug}`)
if (is_component(story, 'product')) story.content.sku // ISbStoryData<Product>
if (is_component(story, 'category')) story.content.description // ISbStoryData<Category>
```

It's callable too, for anything the methods don't cover:

```typescript
const { client, version } = storyblok()
await client.get('cdn/datasource_entries', { version })
```

Errors go through `client.handle_error`, so a missing story is a 404 and anything else a 500, shaped by the client's `error` option.

### Edit on the Site

Anyone with a role in the space can edit the real site in place, signed in with their own
Storyblok account, so their permissions apply and every change is credited to them. Changes
save as drafts; Publish in the corner badge lists what will go live, block by block, first.

It needs the **Site Editor** app installed in the space (Storyblok › Apps), with the site's
origin allowed on the app's page. `localhost` always is, and a pattern like
`https://*-team.vercel.app` covers every preview. Then three lines:

```typescript
// hooks.server.ts
import { editor } from 'storyloco/editor/server'

export const handle = sequence(editor, version /* , ...the rest */)
```

```svelte
<!-- +layout.svelte -->
<script lang="ts">
	import { EditBar } from 'storyloco/editor'
</script>

<EditBar />
```

`event.locals.editor`, and the `version` hook's `event.locals.version`, are typed by the import:
there's nothing to add to `app.d.ts`. A site that declares them there already can leave them, as
long as the types are the same ones.

`/admin` and `/a` are the ways in by default. A site with a page there, or that wants another, sets its own
with `editor({ entry })`: a path, taken only where the site has no page, or a `?param` that
signs in to edit whichever page it's on, or a list of them.

```typescript
export const handle = sequence(editor({ entry: ['/cms', '?edit'] }), version)
```

A site with a Content Security Policy needs `wss://moxy.uilo.co` in its `connect-src`, for the
multiplayer socket, and `'self'` in its `frame-ancestors`, for the phone and tablet preview.

The editor itself isn't in the site's bundle. `EditBar` loads it for editors, guests and previews
from `/__storyloco/editor/`, which passes on storyloco's published build of it, at the release moxy
names. A change to the editor reaches every site without a release of theirs, and from the site's
own origin, so its Content Security Policy needn't name anywhere new. Only the parts that wire it to
the site (`attrs`, `connect`, `EditBar` and the hook) come with a bump. `STORYLOCO_EDITOR=local`
(or `editor({ app: false })`) uses the copy in the installed package instead; a URL there takes the
files from another build, like a local one served while working on the editor.

On staging (localhost, a Vercel preview deployment, or a `next.` or `staging.` subdomain;
`STORYLOCO_STAGING=true` or `false` for one that's none of those), `version` shows drafts to anyone
who asks with a bare `?_storyblok`, and the edit bar gives visitors a Draft | Published switch.
`event.locals.preview` says how a preview's drafts came, `"signed"` (the visual editor's) or
`"staging"`, so a staging site behind a password can let the visual editor through and no one else:

```typescript
// before the password check: the visual editor's preview, editors and guests skip it
if (event.locals.version === 'draft' && event.locals.preview !== 'staging') return resolve(event)
```

A site serving several spaces checks a preview with the token of the space a request shows:
`version({ token: (event) => token_for(event) })`.

A site that picks its own content version rather than using `version` asks `editor_version(event)`
(from `storyloco/editor/server`) first: draft for editors and guests, published for the live view. A site that caches pages at
its CDN (`s-maxage`) needs editors, and guests (`sl_guest…`), on a cache key of their own, or
whoever signs in on the live site is handed the cached visitor page, with no edit bar. The CDN
answers before the hook runs and won't vary on cookies, so it takes Routing Middleware: when a
request carries an `sl_editor…` cookie, rewrite it onto a `?_storyloco=1` URL, and never cache
responses there.

No secrets: sign-in runs through moxy, and the space comes from `STORYBLOK_SPACE_ID` or the
site's public token. Blocks that spread `attrs(blok)` are editable as they are; nothing marks
fields up. With edit mode on (the badge's switch, or **E**):

- **Text** edits where it is, matched to its field by what it shows. Body copy edits in place
  as rich text, with the site's own styles.
- **Images** offer Replace: the space's library or an upload, with alt text and a focus point.
- **Blocks** share one floating toolbar to move, duplicate, add after or delete (with Undo). It
  offers the block being read as the page scrolls, and a click gives it to that block and opens
  every field from its schema, nested blocks included. Drag a block by its name in the toolbar
  to put it anywhere in its list.
- **AI** suggests an image's alt text in the image picker, and rewrites a selection or
  paragraph of rich text shorter, friendlier, clearer, or with its spelling fixed.
- **Other stories** shown on the page, like cards listing the latest articles, edit as those
  stories: their text and images where they show, and a click opens them.
- **Video** uploads to Mux when the space has the Mux app connected.
- **Undo** takes back any change made from the page, and Redo makes it again: **⌘Z** and
  **⇧⌘Z** (Ctrl+Z and Ctrl+Y) outside a field, or the badge's arrows.
- **Someone else** saving the page in Storyblok while it's open shows a note with Refresh.
- **⌘K** (Ctrl+K), or the badge's ⌘ button, finds a page, a block on this one, or something
  to do: make a new page, ask someone to review this one, or preview it at phone or tablet size.
- **History** goes back through the page's saves on a timeline, the page showing itself as it
  was at each one, and restores any of them as the draft (with Undo). Pages that `connect()`
  their story show it in place; others list what restoring would change. It goes back past
  where Storyblok's own history ends, a day on some plans: the backup worker
  (`packages/backup`) sweeps each space's versions into its bucket every hour, and moxy
  reads them back.
- **Compare with live** (⌘K, or from Publish) flips the page between the draft and what
  visitors see now, scrolled to the same place (**L**), with the blocks that aren't live yet
  marked on the draft.
- **Share** the draft, like a Google Doc, with people who don't edit in Storyblok: invite them
  by email (they sign in from the link, once), or let anyone with the link look. Guests see the
  draft and, if they can comment, comment; someone from the link confirms their email with a
  code first, so no comment is anonymous. Guests never edit, resolve, or get a Storyblok token,
  and their pages aren't cached or indexed.

Everyone editing a site at once sees each other. Each person has a colour: their pointer and
name move over the page, what they've selected is outlined, and their avatars sit by the
badge. Text and rich text type together, letters merging as they're typed with everyone's
caret showing, and saves to the same story take turns, so no one's change is lost.

- **Follow** someone by clicking their avatar: the page goes where they go and scrolls with
  them. Scroll yourself, or press Escape, to stop.
- **Say something** by your pointer with **/**; the others see it as it's typed.
- **Comment** with **C**, or the badge's speech bubble, then click where it goes. Threads take
  replies, @mentions and Resolve. Anyone in one, or mentioned, finds it under the badge's bell,
  its unread count on the badge, and gets a browser notification too once they've chosen
  Notify me. A review request lands there too, and anything left unread for 15 minutes is
  emailed, guests' included.

Visitors never see any of it. On the live site, press **⌘⇧E** (Ctrl+Shift+E), or go to `/admin` or `/a`
(where the site has no page of its own) to sign in, landing in edit mode; once signed in, the badge shows on every page, and ⌘⇧E or **E** turns
edit mode on and off. It starts off, and each browser remembers how it was left. In development the badge is always there.

In edit mode, a click that puts a link's or a button's text in place to type in doesn't reach the
site's own click handler, and while it's being typed in, the pointer leaving doesn't reach whatever
holds it. So a hover menu's items are typed in without the menu closing, with no code of the site's.

An effect that takes over an element's content, like splitting a heading into words to animate
them, leaves nothing of the site's own to type in, and nothing for Page history to show a version
in. Wrap its attachment in `unless_editing`, from `storyloco/editor`, and it rests while the page is
being edited, and in Page history's window, its cleanup putting the content back; it runs again
once editing's done. `<html data-storyloco-editing>` is set at the same times, for CSS that keeps
something hidden until an animation reveals it:

```svelte
<h1 {@attach unless_editing((node) => {
	const split = new SplitText(node, { type: "words" })
	return () => split.revert()
})}>{title}</h1>

<style>
	:global(html:not([data-storyloco-editing])) h1 {
		opacity: 0;
	}
</style>
```

Links inside content don't navigate in edit mode; hold ⌘ or Ctrl to follow one. Match the
editor to a site with `--editor-bg`, `-ink`, `-muted`, `-line`, `-shadow`, `-font`,
`--editor-accent` (and `-accent-ink`), `--editor-good`, `--editor-danger`, and `--editor-pill`
for the toast and the format bar, or build a bar of your own from `editor`, `set_editing`,
`publish`, `signin` and `signout`.

A CDN in front of the site answers editors with the page it cached for visitors, before any of
the site's code runs. Routing middleware runs first, and storyloco's moves an editor onto a key of
their own, and a Storyblok preview onto `?_storyblok`:

```ts
// middleware.ts
export { default } from 'storyloco/middleware'
export const config = { matcher: '/((?!_app/(?!remote/)|.*\\.(?!json$)\\w+$).*)', runtime: 'nodejs' }
```

Vercel reads `config` from the file itself, without following imports, so it stays a literal
there; without `runtime` it runs on the deprecated edge runtime. Nor will Vercel take a
`vercel.json` `proxy.entrypoint` inside `node_modules`.

Middleware is a function call of its own on every request it matches, whether or not the answer
comes from the cache, and the matcher only takes paths, not cookies. So the one above keeps to
what a cache key matters for: pages, their `__data.json` and remote functions (`_app/remote/`),
leaving out built assets and anything else ending in a file extension, crawlers' probes for
`.php` and `.env` among them. Add the site's own prefixes that are never cached (`api/|webhooks/|`).

A remote function asked from inside Storyblok's visual editor is moved off the cache as well. Its
own address doesn't carry the page's `?_storyblok…`, and a browser that blocks third-party
cookies keeps no preview cookie in the editor's frame, so the middleware reads the page's address
from the header SvelteKit sends it in.

A link from an ad or a campaign carries tracking parameters, `?gclid=…`, `?fbclid=…`,
`?utm_source=…` and the rest of `TRACKING`. No page is rendered any differently for them, but each
click's own value is an address nothing was cached under, so every one was a fresh render, and a
fresh read of every story on the page. The middleware answers such a link with the copy everyone
shares instead. The browser's address keeps the parameters, so analytics on the page reads them as
before; the site's server no longer sees them.

How it does that depends on the CDN, which `answer` says:

- `'fetch'`, the default, is for a CDN that keeps a response under the address the visitor asked
  for, whatever a rewrite says. Vercel's does, and its cache keys can't be changed. The middleware
  asks for the page itself by its clean address, a request the CDN answers from its cache, and
  hands that back. Only a response the `cache` hook shared is handed on: a page that's the
  visitor's own, one with a policy of its own, a redirect or a failure is rendered for them as it
  always was. An editor's or a preview's request is never asked for this way.
- `'rewrite'` only moves the request onto the clean address, for a CDN that keys on where a
  request was rewritten to. On Vercel it saves nothing.

```ts
import { TRACKING, middleware } from 'storyloco/middleware'

// the site's own campaign parameter too; `tracking: false` leaves every address as it came
export default middleware(undefined, { tracking: [...TRACKING, 'campaign'] })
```

Vercel's CDN keeps a copy per region, and the middleware asks from the region the site's
functions run in, so a page can be rendered once for visitors nearby and once more for links
with tracking parameters. Vercel's ISR also ignores parameters a route doesn't list, but it
keeps whatever a function answers, a draft or a response that sets a cookie included, and
nothing in the response or the middleware can stop it. It isn't safe under an editor, so
storyloco doesn't offer it.

#### On Cloudflare

A Worker has a cache of its own, [Workers Cache](https://developers.cloudflare.com/workers/cache/),
and unlike Vercel's it lets the Worker choose the key. `cached` wraps the Cloudflare adapter and
does what the middleware does there, with no middleware file and nothing to add to
`cloudflare.config.ts`:

```ts
// vite.config.ts
import adapter from '@sveltejs/adapter-cloudflare'
import { cached } from 'storyloco/vite'

sveltekit({ adapter: cached(adapter()) })
```

The Worker it builds is two entrypoints: a gateway every request reaches, and the site behind
the cache. What the `cache` hook shares is kept, a link with tracking parameters is kept under
its page's key, so it's a hit with nothing asked for twice, and an editor's request, a
preview's and every write go past the cache altogether. A publish purges it, through the same
webhook at `/__storyloco/purge`, with nothing to set up.

```ts
import { TRACKING } from 'storyloco/middleware'

cached(adapter(), {
	// each location a cached copy of its own, as `chosen` gives it in middleware
	keys: [{ cookie: 'location', shared: 'all' }],
	// the site's own campaign parameter too; `false` keeps every parameter in the key
	tracking: [...TRACKING, 'campaign']
})
```

Two things differ from Vercel. Cloudflare doesn't serve a stale copy while a fresh one is
rendered, so the first visitor after `keep` runs out waits for the render. And each deploy
starts with an empty cache, unless `cross_version_cache` is turned on for the Worker.

The `editor` hook keeps an editor's responses out of caches and takes `_storyloco` back off
`event.url`, and the `version` hook keeps a preview going on a cookie. For cookies of the site's own, like a shop's customers, export
`middleware([{ cookies: [/^session$/, EDITOR_COOKIE], param: '_signed_in' }])` as the default
instead, the first key a request has winning, and keep its parameter's responses out of caches
yourself.

`bun run smoke <site url>…` (in `packages/vite`) checks each site loads and, signed in, that a
click on a block opens its settings. Sign in once per site with `--signin`, which opens a
window; later runs reuse it without one.

### Cache at the CDN

A site that renders every page in its function pays for the function on every visit and every
crawler, most of it spent waiting on Storyblok. The `cache` hook lets the CDN keep whatever is the
same for every visitor, so the function runs when content changes instead. Two files:

```ts
// hooks.server.ts
import { storyloco } from 'storyloco/hooks'

export const handle = sequence(storyloco(), …your own hooks)
```

```ts
// middleware.ts
export { default } from 'storyloco/middleware'
export const config = { matcher: '/((?!_app/(?!remote/)|.*\\.(?!json$)\\w+$).*)', runtime: 'nodejs' }
```

`storyloco()` is `redirects`, `editor`, `version` and `cache` in the order they need; use them
separately, `sequence(editor, version, cache, …)`, to put something between them. The middleware
is the other half: the CDN answers before any hook runs, so only it keeps editors and previews
off the shared copies.

**What's shared** is worked out for you: published pages, the `__data.json` a client-side
navigation or a hovered link asks for, remote functions that read content through
`storyloco/server`, and 404s (for a minute). **What isn't**: an editor's or guest's response, a
draft, anything behind a password, a response that sets a cookie, and anything a load or query
failed inside, including the failures a status code doesn't show (a load that threw answers a
data request with a 200, and so does a remote function).

Nor is a response whose rendering **read something only this visitor sent**: a cookie, their
country, their address. The CDN can't tell visitors apart, so a page that looked is theirs. That
makes a per-visitor page or query safe without anyone remembering to mark it, including a page
built from one of the site's own endpoints that looked. Two things it can't see, which need
`uncached()`: `event.platform`, and headers or a request copied whole (`new Headers(…)`,
`new Request(…)`) and read from the copy.

Every response says what was decided, and why, which is the first thing to look at when a page
isn't being cached:

```
x-storyloco-cache: shared
x-storyloco-cache: private; read cookie session
x-storyloco-cache: private; a load that failed
```

**Publishing purges it.** A publish made through storyloco's editor purges the cache by itself.
For publishes made in Storyblok, add a webhook there for story, datasource, asset, release and
pipeline events, pointed at `https://<site>/__storyloco/purge`: no route to write. Set its secret
as `STORYBLOK_WEBHOOK_SECRET` and requests are checked against it; on a Storyblok plan without
webhook secrets, put it in the address instead, `/__storyloco/purge?key=<secret>`. On Vercel
there's nothing to install; elsewhere, give `cache({ purge: { invalidate } })` a function that
invalidates tags.
The purge waits a few seconds, as long as a warm server can go on reading the content version it
last saw, so a page rendered the instant a publish lands isn't cached as the old one. On Vercel the
webhook is answered at once and purged after, so a purge that fails shows in the site's log
rather than Storyblok's.

**A publish purges only the pages that show the story.** Each shared response is tagged with
what it read through the client while it rendered: every story, the stories resolved into it as
links and relations, and the folder a list is of. A publish purges the tags it reaches and leaves
the rest cached, so the pages nobody changed aren't rendered again, nor their content asked of
Storyblok again. There's nothing to set up.

| A page that read                                                 | is purged by a publish of                    |
| ---------------------------------------------------------------- | -------------------------------------------- |
| a story, or one related to it (`resolve_relations`)              | that story                                   |
| a link to a story (`resolve_links`), or the links under a folder | that story, when its name or address changed |
| a link or relation to a story that isn't published               | that story, when it is                       |
| a slug with no story at it                                       | a story at that slug                         |
| a list of stories with `starts_with: "news/"`                    | anything under `news/`                       |
| a list of named stories (`by_uuids`, `by_ids`, `by_slugs`)       | one of them                                  |
| any other list of stories                                        | any story                                    |

**Rendering a page doesn't cost a Storyblok request.** Storyblok counts a read that reaches its backend, and answers one that carries the space's current cache version from its CDN, uncounted. A server has to learn that version somehow, and asking Storyblok is itself a counted request: on a quiet site, a server asking every few seconds means nearly every render pays for one. So on Vercel a live site's servers share the version in the Runtime Cache, with nothing to set up. A server reads it from there, and asks Storyblok only when there's none. The purge webhook has it forgotten when a publish lands, so the pages purged for that publish are rendered with what changed, and it runs out after 15 minutes, which is how long a publish could take to show if its webhook never arrived. It needs that webhook: a site with `purge: false` keeps asking Storyblok, as do previews and local servers, which no webhook reaches, and hosts other than Vercel.

**A page that isn't there doesn't cost one either.** Asking Storyblok for a story it has never been asked for reaches its backend, whatever version the read carries, and most such addresses are a crawler's guesses: `/wp-login.php`, `/.env`. A server reads the space's link tree once for each cache version, which is one counted request a publish, and answers "not found" itself for a slug with no published story in it. It only does when it's sure: a read by id or uuid, in a language or under one of the space's language codes, of a draft or a release, or in a space of more than 5,000 links, goes to Storyblok as before, as does every read in a browser. `new StoryblokClient({ missing: false })` turns it off.

**A menu doesn't make every publish purge every page.** A page that links to a story shows its
name and where it is, not what's in it, and most publishes change neither. So the link tree is
remembered between publishes, and one that leaves a story's link as it was purges the pages that
show the story and leaves alone the ones that only link to it: every page, for a story in the
menu. On Vercel it's kept in the Runtime Cache, with nothing to set up. It costs one read of
`cdn/links` a publish, and it's safe to lose: with nothing remembered, or anything unsure, a
publish purges those pages too. Elsewhere, say where to keep it, a KV key on Cloudflare say:

```ts
storyloco({
	cache: {
		purge: {
			remember: {
				get: () => env.KV.get('links', 'json'),
				set: links => env.KV.put('links', JSON.stringify(links)),
				clear: () => env.KV.delete('links')
			}
		}
	}
})
```

A publish from storyloco's own editor purges the same way. A story moved, unpublished or deleted,
a datasource, an asset replaced and a release still purge everything. So does a page whose reads
couldn't all be seen: one that streams, or that read nothing through the client at all.
`x-storyloco-tags` on a response says what it was tagged with, or why any publish purges it.

Getting the most from it:

- **What every page reads of a story's content, every page is purged by.** A menu of links
  costs nothing; a menu that reads each linked page's story, for a picture say, makes each of
  them purge the whole site, and a list of stories no folder bounds, read in the layout, makes
  every publish do so. `starts_with` with the folder's slash on the end is what bounds one.
- **It only sees reads made through the client, while the page renders.** Content fetched from
  Storyblok another way, or kept in a variable from an earlier request, isn't seen, and the page
  outlives a change to it by `keep`. So does a story read to find _other_ stories by (a list
  filtered on a field of it). A site that does either turns it off, and every publish purges
  every page, as before 3.6:

   ```ts
   storyloco({ cache: { stories: false } })
   ```

- **A site that purges a CDN of its own** (`purge.invalidate`) keeps the one tag, as its CDN
  was set up for, until it asks for more with `stories: true`: each response then carries
  several tags, comma-separated in `vercel-cache-tag`, for the CDN to be given.
- **A list in another language** (`language`, or a language's folder in `starts_with`) is
  purged by every publish: its slugs may be that language's, and a publish names the default's.
- **It goes by `AsyncLocalStorage`** to tell one request's reads from another's, which Node,
  Vercel and Cloudflare Workers (`nodejs_compat`) have. Without it every page is purged by any
  publish.

**A publish that costs only what it changed.** Storyblok's own CDN keeps answers by the space's
cache version, which every publish changes, so after one every read the site makes is counted
once more, whatever was published. `packages/reads` is a Cloudflare Worker that stands in front
of the Content Delivery API and keeps each published answer as Storyblok sent it, tagged with the
stories it's made of. A publish makes stale only the answers that story reaches. A stale answer
is kept until a new one replaces it, so when Storyblok refuses, as it does for a space past its
allowance, the site goes on being served what it last had. Drafts, releases and the editor go
straight to Storyblok.

A site reads through it with `new StoryblokClient({ api: { endpoint: "https://<worker>/v2" } })`,
and sets `STORYLOCO_READS_PURGE` to `https://<worker>/purge?key=<its PURGE_KEY>`: the webhook
above is then passed on to the Worker before any page is purged, so one rendered again is made of
what's new. The Worker serves only the spaces named in its `SPACES`, and looks at each one's
version hourly for a publish it wasn't told of.

**What every page reads is asked for once.** A layout, its menus and the blocks pages share are
the same for all of them, so a server keeps the published answers it's had in its memory, up to
24MB, and renders the next page with them. They're for the content version they were read at,
which a server looks up every few seconds, so a publish shows as soon as it did before. Drafts,
releases, searches and missing pages are never kept. It's on by default in Svelte;
`new StoryblokClient({ memory: false })` turns it off. Next.js has a data cache of its own, which
pages are purged by, and is left to it.

**One webhook for the space.** Storyblok plans count webhooks, so this one can stand in for moxy's
too. Add `&moxy=<key>` to its address, the key from the address of the webhook the Redirects tool
made (`UI Loco Redirects`), and point that webhook here rather than adding another. A story's
publish is then passed on for the Redirects tool to remember, and with asset events ticked, a
JPEG uploaded with a sideways EXIF orientation, which Storyblok's image service shows turned, is
replaced by one with its pixels the right way up. That takes no token on the site and nothing of
its runtime: moxy does it, with the space's grant.

**A choice kept in a cookie.** A location, a currency: something pages are rendered for. One
object says what it is, the middleware moves each value onto a copy of its own, and `choice` reads
it back:

```ts
// src/lib/location.ts
export const LOCATION = { cookie: 'location', values: ['all', 'woking', 'guildford'], shared: 'all' } as const

// middleware.ts
import { EDITORS, PREVIEW, chosen, middleware } from 'storyloco/middleware'
import { LOCATION } from './src/lib/location'

export default middleware([PREVIEW, EDITORS, chosen(LOCATION)])

// hooks.server.ts, in a hook after `storyloco()`
event.locals.location = choice(event, { ...LOCATION, asked: event.url.searchParams.get('location') })
```

A visitor who hasn't chosen carries no cookie and shares one copy with everyone else; the cookie
is only set when someone actually chooses, since a response that sets one isn't cached.

**Answers that hide a failure.** A query that returns `null` when its provider is down has
answered, as far as anyone can tell. Say so, or the gap is served to everyone until the copy
expires:

```ts
import { uncached } from 'storyloco/server'

export const get_form = query(schema, async id => {
	const form = await hubspot(id).catch(() => null)
	if (!form) uncached()
	return form
})
```

**Options**, none of them needed to start:

```ts
storyloco({
	cache: {
		// how long the CDN keeps a page before it's rendered again; an hour by default
		keep: '1 day',
		// or the whole Cache-Control, which wins over `keep`; this is the default
		policy: 'max-age=0, s-maxage=3600, stale-while-revalidate=86400',
		// remote functions to share that read something other than content, like a form's fields
		queries: ['get_form'],
		// off for a site that can't tell a missing page from a failed read
		not_found: false,
		// the site's own say
		when: event => !event.url.pathname.startsWith('/account')
	}
})
```

**How long to keep a page.** Each time a kept page runs out, the next request renders it again,
and everything it reads is asked of Storyblok again. On a plan that counts API requests that adds
up: sixty pages kept an hour, each asked for every hour, are some 1,400 renders a day. A publish
purges the cache anyway, so `keep: '1 day'` or `'weekly'` costs an editor nothing and saves most
of those. What it does cost is anything a publish doesn't change: a page that lists events from
another service, or hides what's past by today's date, shows what it showed when it was rendered
for as long as it's kept. Give such a page its own `cache-control` with `setHeaders`, which the
hook leaves alone, or keep the site for less. `keep` is typed as `refresh_every` is: `'6 hours'`,
`'1 day'`, `'weekly'`, or milliseconds as a number.

### Use with React and Next.js

Everything above has a React twin. `storyloco/react` is the client, the blocks and what they
spread; `storyloco/next` is the server's reads, the editor and the cache, for the App Router
(Next 16.3 or later, React 19). Neither needs Svelte, SvelteKit or Vite installed:

```bash
npm install storyloco storyblok-js-client
```

Six small files set it up, and after them a block is one file: its component and its schema.

**`next.config.ts`**, wrapped:

```typescript
import { storyloco } from 'storyloco/next/config'

export default storyloco({
	// your own config, as it was
})
```

It writes the component types as `next dev` and `next build` start (and as the schema changes,
in development), keeps each block's `schema` out of what's shipped, and notes what the host says
of the deployment.

**`lib/storyblok.ts`**, the client and the components its blocks render through: every file in
`blocks`, each the block it's named for:

```typescript
import { StoryblokClient } from 'storyloco/react'

export const client = new StoryblokClient({
	// the token is STORYBLOK_ACCESS_TOKEN unless one is passed
	components: import.meta.glob('../blocks/*.tsx', { eager: true }),
	relations: ['article.author']
})
```

`blocks/hero.tsx` renders `hero`, and `FeatureGrid.tsx` or `feature-grid.tsx` renders
`feature_grid`, through the file's default export or the one named for the block. The glob is
Turbopack's; with webpack, name them: `components: { page: Page, hero: Hero }`.

**`lib/storyblok.server.ts`**, the reads, at the version each request is owed, and the two
components a site renders with:

```typescript
import { setup } from 'storyloco/next'
import { client } from './storyblok'

export const storyblok = setup(client)
export const { EditBar, Story } = storyblok
```

**`proxy.ts`**, which tells editors and previews from visitors before a page is reached:

```typescript
import { storyloco } from 'storyloco/next/proxy'

export const proxy = storyloco()

export const config = {
	matcher: ['/((?!api|_next/static|_next/image|favicon.ico|sitemap.xml|robots.txt).*)']
}
```

**`app/api/storyloco/[...path]/route.ts`**, where everything under `/__storyloco` is answered:
signing in and out, shared drafts, the editor's files and Storyblok's webhook:

```typescript
import { storyblok } from '@/lib/storyblok.server'

export const { GET, POST } = storyblok.handlers
```

**`app/layout.tsx`**, with the edit bar once, after the page:

```tsx
import { EditBar } from '@/lib/storyblok.server'

export default function Layout({ children }: { children: React.ReactNode }) {
	return (
		<html lang="en">
			<body>
				{children}
				<EditBar />
			</body>
		</html>
	)
}
```

Then a page is a read and a `Story`:

```tsx
// app/[[...slug]]/page.tsx
import { Story, storyblok } from '@/lib/storyblok.server'

type Props = { params: Promise<{ slug?: Array<string> }> }

export default async function Page({ params }: Props) {
	const { slug } = await params
	// a missing story is notFound()
	return <Story story={await storyblok.story(slug?.join('/') || 'home')} />
}
```

To have the published pages built ahead of time, list them. The reads answer with what's
published where there's no request to ask who's looking, as a site is built:

```tsx
export async function generateStaticParams() {
	const links = await storyblok.links()
	return links
		.filter(link => !link.is_folder)
		.map(link => ({ slug: link.slug === 'home' ? [] : link.slug.split('/') }))
}
```

`Story` renders the story through its content type's component and tells the editor which story
the page shows. Its two halves are there for a page that lays a story out its own way:
`<Block blok={story.content} />` from `storyloco/react`, and `<storyblok.Connect story={story} />`.

A block is its schema and the component that takes its `blok`, in one file:

```tsx
// blocks/hero.tsx
import { attrs, image, link_attrs, Blocks, RichText, Video } from 'storyloco/react'
import { s, type Props } from 'storyloco/schema'

export const schema = s.block('hero', {
	headline: s.text({ required: true }),
	photo: s.asset(),
	text: s.richtext(),
	link: s.link(),
	label: s.text(),
	film: s.mux(),
	columns: s.bloks(['column'])
})

export function Hero({ blok }: Props<'hero'>) {
	return (
		<section {...attrs(blok)}>
			<h1>{blok.headline}</h1>
			<img {...image(blok.photo, { width: 1200, height: 675 })} alt={blok.photo?.alt ?? ''} />
			<RichText doc={blok.text} className="prose" />
			<a {...link_attrs(blok.link)}>{blok.label}</a>
			<Video video={blok.film} />
			<Blocks bloks={blok.columns} />
		</section>
	)
}
```

That file is the whole block. Saving it types `Props<'hero'>` from the schema above it, the
glob registers the component, and `storyloco schema push` sends the block to the space. The
`schema` never reaches a visitor: it's read from the file without running the component, and
taken out of what Next builds, with whatever only it used. See
[Schemas beside their components](#schemas-beside-their-components).

`s` is every schema helper under one name, so a field's helper never shares a name with what
renders it; each is importable by its own name too (`block`, `text`, `richtext`…).

`attrs(blok)` is what makes a block clickable in the Visual Editor and on the site, plus its
`id` when the block has an `anchor`. `image()` gives `src`, `srcSet`, `sizes`, the dimensions and
the focus point, to spread onto an `<img>`; `Video` is a `<video>` playing a Mux field's stream.

`RichText` renders a rich text field as elements, the same markup `richtext()` writes as HTML: a
block embedded in the text renders through its own component, and `components` hands any kind
of node or mark to one of the site's, `<RichText doc={blok.text} components={{ link: SiteLink }} />`
for links through `next/link`, say. It adds no element of its own unless it's given a `className`
or another attribute, and then it's a `div`, or `as`.

`Block` and `Blocks` work in Server and Client Components alike, and a block is a Server
Component unless its file says `'use client'`.

`storyblok.story`, `find`, `stories`, `all`, `links`, `sitemap` and the callable
`storyblok()` are as [Read Content on the Server](#read-content-on-the-server) describes them,
typed from the schema in the same way.

The helpers that aren't Svelte's work as they are: `storyloco/seo`, `storyloco/sitemap`,
`storyloco/currency/utils` and every field's types. A page's metadata, from its SEO field:

```tsx
import type { Metadata } from 'next'
import { canonical_url, robots } from 'storyloco/seo'

export async function generateMetadata({ params }: Props): Promise<Metadata> {
	const { slug } = await params
	const story = await storyblok.find(slug?.join('/') || 'home')
	const seo = story?.content.seo
	return {
		title: seo?.title || story?.name,
		description: seo?.description,
		robots: robots(seo),
		alternates: { canonical: canonical_url('https://example.com', `/${slug?.join('/') ?? ''}`, seo?.canonical) }
	}
}
```

#### Versions, and what's cached

Visitors get published content from pages Next builds once and shares: a read outside draft
mode never looks at the request, so a page stays static (or ISR, or whatever its route says).
Drafts are for someone signed in to edit, a guest a draft is shared with, a preview the Visual
Editor signed, a staging deployment, and `next dev`. The proxy turns Next's draft mode on for those, and off again when they're gone, so
there's no preview route to write and nothing to configure in Storyblok beyond the site's URL.
`await storyblok.version()` is the version a request is owed, and `await storyblok.editor()`
who's signed in, if a page wants either.

Every published read is tagged, and **publishing revalidates the tag**: by itself for a publish
made through the edit bar, and for publishes made in Storyblok through a webhook pointed at
`https://<site>/__storyloco/purge`, as [Cache at the CDN](#cache-at-the-cdn) describes (the
secret is `STORYBLOK_WEBHOOK_SECRET`). After changing anything else visitors see, call
`storyblok.purged()` from a route handler or a Server Action.

With `cacheComponents`, a read inside `'use cache'` can't ask who's looking, so ask outside and
pass the version in. `storyblok.tags` is what the webhook revalidates:

```tsx
import { cacheTag } from 'next/cache'

async function read(slug: string, version: 'draft' | 'published') {
	'use cache'
	cacheTag(...storyblok.tags)
	return storyblok.find(slug, { version })
}

const story = await read(slug, await storyblok.version())
```

**Staging** is a deployment the host itself calls something other than the live one, where
anyone may switch to the drafts from the badge: a Vercel preview, a Netlify deploy preview or
branch deploy, a Railway environment named `staging` or `preview` or made for a pull request, and
a Cloudflare build of a branch that isn't a production one by its name: `main`, `master`,
`production`, `prod`, `live`, `release` or `trunk` (which the config in `next.config.ts` notes as
the site is built, the only time Cloudflare says). There's nothing to set, and a deployment no
host says anything about is the live site. It's never judged from the request's hostname, which
is whatever a request claims. `STORYLOCO_STAGING` (`true` or `false`) says so outright, for a
production branch by another name, say.

**Inside Storyblok's Visual Editor**, a preview is shown by the signature Storyblok puts on its
address, so it works in a browser that blocks cross-site cookies, as Safari does: the proxy hands
the page its draft mode, and the signature stays on the address as links are followed. Nothing's
asked of the browser. On Vercel, which answers a prerendered page by the cookies a request
arrives with, the proxy asks for the page again as a request that carries draft mode, so the
preview is the draft and not the page as it was built. Where the browser does keep cookies, the preview's own is partitioned and lasts
twelve hours; where it doesn't, Storyblok's signature is good for one, and loading the story
again in Storyblok signs another.

#### Edit on the site

[Edit on the Site](#edit-on-the-site) applies as it stands: the Site Editor app in the space,
⌘⇧E (or `/admin`) to sign in, the badge in the corner, Publish, shared drafts. Two ways for a
page to take part:

- **Rendered on the server**, as above. `Story` tells the editor which story the page shows
  (through `Connect`, which renders nothing, and for visitors sends nothing). A change shows
  when it's saved: the page is rendered again in place, keeping its client state.
- **Live as it's typed.** Pass the story to a Client Component and render it through `useStory`,
  and every keystroke in the editor, or in Storyblok's Visual Editor, is on the page at once:

```tsx
// components/story.tsx
'use client'
import '@/lib/storyblok' // the client and its components, in the browser too
import { Block, useStory, type Story } from 'storyloco/react'

export function StoryView({ story }: { story: Story }) {
	return <Block blok={useStory(story).content} />
}
```

Its blocks are then Client Components. Both can live in one site, page by page.

For a block that behaves differently while it's being edited:

```tsx
'use client'
import { useEditing, useEditor, useUnlessEditing } from 'storyloco/react'

const editing = useEditing() // true in edit mode, and inside Storyblok's Visual Editor
const { user, story } = useEditor() // who's signed in, and the page's story with its publish status
const carousel = useUnlessEditing(node => start_carousel(node)) // a ref callback, left off while editing
```

`signin()`, `signout()`, `set_editing()` and `publish()` are there for a site's own controls,
and the edit bar takes the same `--editor-*` custom properties, or
`<EditBar accent="var(--brand)" />`. The components are on `storyblok` too, for a site that
would rather write `<storyblok.EditBar />`.

#### Options

```typescript
// proxy.ts
storyloco({
	// ways in to edit mode: paths the site has no page at, or a ?param on any page
	entry: ['/admin', '?edit'],
	// redirects from the space's `redirects` datasource (or the one named), live within a minute
	redirects: true,
	// the site's own proxy, for every request storyloco has nothing to say about
	next: request => (request.nextUrl.pathname.startsWith('/account') ? guard(request) : undefined),
	// where the route handler is, when it isn't app/api/storyloco
	handlers: '/api/storyloco'
})

// lib/storyblok.server.ts
setup(client, {
	space: '123456', // STORYBLOK_SPACE_ID, or else the one the token reads from
	purge: { secret, tags: ['storyloco'], actions } // or false, for a site that revalidates by itself
})
```

#### Schemas beside their components

A block's file exports its `schema` beside its component, as above, and that's all a schema in
code takes: no file listing the blocks, and no Vite to install. Any `.tsx`, `.jsx` or `.ts` file
in the project that exports a `schema` built with `storyloco/schema` is a block; a block with no
component of its own, or shared fields, can live in a `.ts` file beside the others.

- **Types.** `storyloco()` in `next.config.ts` writes `lib/components.schema.ts` (`src/lib` in a
  project with `src`), which types `Props<'hero'>` and every `content_type` read. It's written
  again as a block is saved in development. `storyloco(config, { types: { out, entry } })` moves
  it, and `{ types: false }` leaves it to `storyloco schema generate` (`--watch` to keep going).
- **The space.** `storyloco schema check` validates the blocks offline, and `storyloco schema push`
  sends them to the space (`--dry-run` first).
- **What's shipped.** The schema is taken out of each component as Next builds it, by a loader
  the config adds (for Turbopack in Next 16, and for webpack), so a Client Component doesn't carry
  the schema builders to the browser. Without it a site still works, with them in its bundle.

A file's schema is read by parsing it, never by running it, so a component may use hooks,
`'use client'`, or anything else beside its schema. What the schema itself uses is kept with it:
its imports, and constants declared above it.

A project that would rather list its blocks keeps a `schema.ts` beside `app` (or
`src/schema.ts`), as [a schema defined in code](#storyblok-schema-plugin) describes, and that
file is then the schema. With neither, the types come from the space itself, given
`STORYBLOK_PERSONAL_ACCESS_TOKEN` and `STORYBLOK_SPACE_ID`.

#### Redirects

`storyloco({ redirects: true })` in `proxy.ts` serves the redirects kept in the space's
`redirects` datasource, matched as the [Redirects plugin](#storyblok-redirects-plugin) matches
them: exact entries, `*` wildcards, and entries limited to one domain. There's nothing to build
in: the list is read on a server's first request and refreshed behind the scenes once a minute
old, so a redirect an editor adds is live without a deploy, and a Storyblok that can't be
reached leaves the last list in place.

Each refresh counts against the space's API requests, so a site whose redirects rarely change
can keep its list longer, as the SvelteKit hook can: `redirects: { refresh_every: '2hr' }`, with
`datasource` beside it for one that isn't called `redirects`.

### Use Shared Components

```typescript
import { Input, Label, Switch, Skeleton, Select, Separator } from 'storyloco/shared'
import { cn } from 'storyloco/shared/utils'
```

### Vite Plugins

#### Storyblok Schema Plugin

Automatically generate TypeScript types from your Storyblok components during development:

```typescript
// vite.config.ts
import { schema } from 'storyloco/vite'

export default defineConfig({
	plugins: [
		schema({
			output_path: 'src/lib',
			interval_ms: 60_000 // regenerate every minute
		})
	]
})
```

**Options:**

- `storyblok_personal_access_token` - Your Storyblok personal access token (defaults to `STORYBLOK_PERSONAL_ACCESS_TOKEN` env var)
- `storyblok_space_id` - Your Storyblok space ID (defaults to `STORYBLOK_SPACE_ID` env var)
- `output_path` - Where to output generated files (defaults to `src/lib`)
- `filename` - Name of the generated file (defaults to `components.schema.ts`)
- `interval_ms` - How often to regenerate types from the space (defaults to 60000ms)
- `entry` - Schema file relative to the Vite root. Automatically uses `src/schema.ts` when it exists; otherwise reads the space. Pass a custom path or `false` to always read the space.

The plugin will create a file called `components.schema.ts` (auto-generated) in the `src/lib` directory. This file will be updated automatically when you make changes to your Storyblok components as per the interval specified.

**Custom Plugin Types:**

Storyloco's own field plugins are typed for you: a `mux` field is a `Video`, a `link` a `Link`,
and so on, under the `uiloco-*` names and the older ones (`heading-field`, `loco-link-field`,
`mux-field`, `loco-input`, `loco-time`, `loco-currency`, `loco-dates`, `loco-asset`,
`seo-metatags`, `theme-field`). Only a field plugin of your own, or one you want typed
differently, needs an entry, in an interface your vite config exports:

```typescript
// vite.config.ts
import { schema } from 'storyloco/vite'

export interface StoryblokCustomPlugins {
	'my-colour-picker': { hex: string }
}

export default defineConfig({
	plugins: [
		schema({
			output_path: 'src/lib',
			interval_ms: 60000
		})
	]
})
```

The plugin will:

- Pull your component schema from Storyblok
- Generate TypeScript definitions with proper types
- Use your custom plugin types when available
- Generate types directly in-process, without a CLI download or intermediate JSON files
- Format the output with oxfmt or prettier when installed
- Lock the generated file to prevent manual edits
- Regenerate automatically when components change

**A schema defined in code:**

Create `src/schema.ts` and the existing `schema()` Vite plugin automatically uses it. No
`entry`, token, space ID, or separate schema package installation is needed for local types.
`storyloco/schema` re-exports Storyblok's helpers with shorter names and the same type inference:

```typescript
// src/schema.ts
import { schema, block, field } from 'storyloco/schema'

const hero = block({
	name: 'hero',
	fields: [field('headline', { type: 'text', required: true })]
})

const page = block({
	name: 'page',
	is_root: true,
	fields: [field('body', { type: 'bloks', allow: [hero] })]
})

export default schema({ blocks: { page, hero } })
```

The helpers are `schema`, `block`, `field`, `folder`, `datasource`, and `field_plugin`, with
`hide_when` and `required_when` for conditions, each also under the one name `s`
(`import { s } from 'storyloco/schema'`, then `s.block(…)`, `s.text()`). Upstream types and original helper names remain
available. For a named export, use `import { define_schema } from 'storyloco/schema'` followed by
`export const schema = define_schema({ blocks: { page, hero } })`.

- The entry may export a default schema or a named `schema`.
- Dev regenerates types when the entry or any file it imports changes. Restart Vite after first
  creating or migrating the default entry so the plugin switches from the space to local files.
- The output is the same `components.schema.ts` as before, including `Blok<T>`, `ContentTypes`,
  and typed `storyblok.stories`. `allow` and `deny` resolve block names, folders, and tags.
- A custom layout uses `schema({ entry: 'cms/schema.ts' })`. `schema({ entry: false })` always
  reads the GUI models, even with `src/schema.ts` present. An explicit entry that fails to load
  reports the error; it never silently generates from the space instead.

**Blocks colocated with their components:**

A block can define its schema in its own component's `<script module>`, and type its props from
it. `block(name, fields, options?)` takes fields keyed by name, in editor order, with a helper per
field type (`text`, `textarea`, `richtext`, `markdown`, `number`, `datetime`, `boolean`, `option`,
`options`, `asset`, `multiasset`, `multilink`, `table`, `section`, `tab`, `custom`, and `bloks`):

Storyloco's field plugins have helpers too, typed with their plugin's value without a
`fieldPlugins` entry: `mux`, `link`, `heading`, `input`, `currency`, `r2_asset`, `dates`, `time`,
`seo`, `hubspot_form`, `plans`, `churchsuite_categories`, `blok_select`, and `theme`. Each is a
`custom` field on the plugin's `uiloco-*` name, so `video: mux({ required: true })` gives
`blok.video` the `Video` type from `storyloco/mux`. `r2_asset` is the R2 asset plugin; `asset` is
Storyblok's own asset field. A plugin you register in `fieldPlugins` keeps its own type.
`seo({ include: ['organization'] })` adds the [Organisation section](#describe-the-organisation)
to that field.

```svelte
<!-- src/lib/bloks/hero.svelte -->
<script module lang="ts">
	import { block, text, asset, bloks, type Props } from 'storyloco/schema'

	export const schema = block('hero', {
		title: text({ required: true }),
		image: asset({ filetypes: ['images'] }),
		items: bloks(['teaser', 'card'], { minimum: 1, maximum: 6 })
	})
</script>

<script lang="ts">
	let { blok }: Props<'hero'> = $props()
</script>

<h1>{blok.title}</h1>
```

Then glob the blocks from the entry:

```typescript
// src/schema.ts
import { schema, block, bloks, type Block } from 'storyloco/schema'

const page = block('page', { body: bloks('hero') }, { is_root: true })

export default schema({
	blocks: {
		page,
		...import.meta.glob<Block>('./lib/bloks/*.svelte', { eager: true, import: 'schema' })
	}
})
```

- `Props<'hero'>` types `blok` from the generated schema, nested blocks and field plugins
  included. `Props<'hero', { class?: string }>` adds props; `Props<typeof schema>` types it from
  the definition alone, before types are generated.
- `bloks` takes the allowed blocks first, as a name or a non-empty list (folders and tags go in
  the list), then options. A lone options object, or nothing, allows every nestable block. Once
  types are generated, an unknown block name is a type error.
- The schema stays out of the app: before Svelte compiles a component, the plugin takes out its
  `export const schema` and the imports only that used, so `@storyblok/schema` never reaches the
  bundle. Line numbers are kept. A component that uses `schema` at runtime keeps it.
- Only `schema` and what it uses are read from the module script, so the rest of the component,
  the rest of that script included, can import anything the app can, `$app/state` too. `$lib`
  and your Vite aliases resolve. Dev regenerates types
  when a block file changes, is added, or is removed.
- The object form and the upstream `block({ name, fields: [...] })` form mix freely.
- `tab(name, fields)` is a tab and the fields in it, to spread into the block:
  `...tab('SEO', { seo: seo(), canonical: text() })`. The tab lists them in that order and is keyed
  `tab_seo`, so there's no `tab-<uuid>` key or `keys` list to keep. `tab({ display_name, keys })`
  still defines one by hand.

**Migrate existing GUI models:**

```sh
bunx storyloco schema migrate
# Or override the space and output layout:
bunx storyloco schema migrate --space 12345 --entry cms/schema.ts
```

The command reads `STORYBLOK_SPACE_ID` and `STORYBLOK_PERSONAL_ACCESS_TOKEN` from `.env`,
`.env.local`, or your shell (shell values take precedence). An existing Storyblok CLI login also
works. Pass `--region us` (or your space's region) when needed; environment-token authentication
defaults to `eu`. Env files contain literal values, without variable expansion.

It wraps Storyblok's [`schema init`](https://www.storyblok.com/docs/tooling/cli/schema/init), using
a pinned CLI downloaded through `bunx` (falling back to `npx` when Bun is unavailable) on first use. It exports models, folders, datasources, and
field-plugin definitions into `src/schema/`, then creates `src/schema.ts` as the entry. `--out-dir`
can choose a different supporting directory; by default it's the entry path without `.ts`.
The export uses Storyloco imports, preserving upstream helper names and generated type exports.
Known Storyloco field plugins receive their exported value types automatically; unknown plugins keep placeholder types.
No remote models or stories are changed, and existing entries or output directories are never
overwritten. Failed exports are cleaned up before the default entry is created.

Review the generated files and the CLI's warnings before adopting them. Unknown custom field
plugins receive placeholder value types; malformed custom fields without a plugin name are
reported by the exporter and need attention. Restart Vite after migration to generate local types.

**Custom fields and validation:**

Register custom fields in the schema's `fieldPlugins` using `field_plugin({ fieldType, value })`.
`value` is a Standard Schema validator, such as a Zod or Valibot schema. Generated custom-field
properties infer its output type, so local schemas no longer need `StoryblokCustomPlugins` in
`vite.config.ts`. GUI-based generation continues to use that interface.

Invalid schemas show the block and field path in Vite's error overlay. Syntax errors retain the
source file and location supplied by Vite. Fixing the schema clears the overlay. Production
builds fail on schema errors rather than succeeding with stale generated types.

**Check a schema in CI:**

```sh
bunx storyloco schema check              # Local validation, offline, no credentials
bunx storyloco schema check --remote     # Also compare with STORYBLOK_SPACE_ID
bunx storyloco schema check --entry cms/schema.ts --remote --space 12345
```

Local checks use `src/schema.ts` by default and exit nonzero on invalid definitions. Remote
checks use the same environment credentials/region as migration (or an existing CLI login),
print Storyblok's diff, and exit nonzero on differences or request errors. Remote comparison
is read-only and downloads the pinned CLI through `bunx` (falling back to `npx` when Bun is unavailable); local validation and type generation
run in-process.

The native generator retains component interface names, `Blok<T>`, `ContentTypes`, and the
Storyloco registry. Field values now follow `@storyblok/schema`'s definitions, including string
values for Storyblok number fields and precise option values. Check downstream assignments
when adopting this generator.

Push with `bunx storyloco schema push --dry-run` to review the diff, then without `--dry-run` to
apply it (`--space`, `--region`, and `--entry` work as for `check`). It runs the pinned Storyblok
CLI's `schema push` on a plain-data copy of your schema, since that CLI can't load `.svelte`
files or `import.meta.glob`; `check --remote` compares the same copy. Both the short helpers and
existing `@storyblok/schema` definitions are compatible.

For a changed field the Storyblok CLI offers to scaffold migrations, and waits for an answer.
Without a terminal to answer at, as in CI, the push goes ahead without them.

**A space shared with another site:**

When two sites keep their components in one space, each schema owns its own folders. Export
`scope` from the entry, the folder or folders this schema owns:

```typescript
// src/schema.ts
const brochure = folder({ name: 'Brochure' })

/** The Brochure folder is this site's; the rest of the space is the other site's */
export const scope = brochure
```

- Every block the schema defines must be in one of those folders, or a subfolder, so one site
  can't redefine another's component and have their pushes undo each other.
- `check --remote` compares the scope alone. The other site's components don't make it differ,
  and they're counted rather than listed.
- `push` lists only the scope's components, and tags every block it writes with the scope's
  owner tag, beside any tags of its own. The first scoped push adds it. It's `</> Brochure`, or
  `</> Prospectus` when the entry names it: `export const tag = 'Prospectus'`. `</>` marks it as
  pushed from code, so it never matches a tag someone made by hand.
- `push --delete` deletes a component only when it's in the scope's folders _and_ has that tag,
  so only what this schema pushed and no longer defines. A component made in the folder by hand,
  or moved into it from another schema's folders, is listed and left alone. At a terminal it
  asks before deleting; `--dry-run` lists what it would delete.
- Both read the space's folders through the Management API, with
  `STORYBLOK_PERSONAL_ACCESS_TOKEN` or the Storyblok CLI's login.

Without a scope, `push --delete` is refused: every component the schema doesn't name would be
stale, the other site's included.

#### Storyblok Redirects Plugin

Generate and handle redirects from Storyblok datasource entries:

```typescript
// vite.config.ts
import { redirects } from 'storyloco/vite'

export default defineConfig({
	plugins: [
		redirects({
			datasource: 'redirects',
			public_storyblok_access_token: 'your-token'
		})
	]
})
```

**Options:**

- `datasource` - The Storyblok datasource name (defaults to 'redirects')
- `public_storyblok_access_token` - Your public access token (defaults to `PUBLIC_STORYBLOK_ACCESS_TOKEN` env var)

**SvelteKit Integration:**

```typescript
// src/hooks.server.ts
import { handle_redirects } from 'storyloco/vite'

export const handle = handle_redirects
```

The plugin will:

- Fetch redirect entries from your Storyblok datasource
- Bake them into the build as a fallback
- Support exact matches and wildcard patterns, with or without a trailing slash (SvelteKit strips it before hooks run, so `/old/` matches a request for `/old`)
- Handle both internal and external redirects
- Limit a redirect to one domain when its name is a full URL: `https://old.example/pricing` only applies to requests for `old.example` (with or without `www.`) and wins there over a plain `/pricing` entry. Exact entries come before wildcards, so a plain `/blog/a` still wins over `https://old.example/blog/*`. The domain is read from the request's URL, so this needs a deployment that passes the real host through (with adapter-node, not a fixed `ORIGIN`)

Redirects stay live without a rebuild: the handle fetches the datasource on a server's first request, then serves from memory and refreshes in the background once the list is a minute old. If Storyblok can't be reached, it keeps the last list it had, or the one baked in at build.

Each refresh is a request to Storyblok per hundred redirects, on every server that's running, and each counts against the space's monthly API requests: a minute apart, two hundred redirects are up to 2,880 requests a day on one server. A site whose redirects rarely change can refresh less often, and a new redirect then shows within that long:

```typescript
// src/hooks.server.ts
export const handle = sequence(storyloco({ redirects: { refresh_every: '2hr' } }), my_hook)

// or, with the hooks used separately
import { redirects_with } from 'storyloco/hooks'
export const handle = sequence(redirects_with({ refresh_every: '1 day' }), editor, version, cache)
```

`refresh_every` is typed, so an editor completes it and a typo doesn't compile: a count and a unit (`'30s'`, `'15 min'`, `'2hr'`, `'1 day'`, `'2 weeks'`), `'hourly'`, `'daily'` or `'weekly'`, or milliseconds as a number.

## 🔧 Development

### Prerequisites

- **Bun** (recommended) or Node.js 18+
- **Storyblok** account for field plugin development

### Setup

```bash
# Clone the repo
git clone <your-repo-url>
cd storyloco

# Install dependencies
bun install

# Start development
bun run dev
```

### Project Structure

```
storyloco/
├── packages/
│   ├── mux/          # Video upload & management plugin
│   ├── heading/      # Heading editor plugin
│   ├── theme/        # Theme selector plugin
│   ├── link/         # Link editor plugin
│   ├── seo/          # SEO metadata editor plugin
│   ├── input/        # Form input field plugin
│   └── shared/       # UI component library
├── src/
│   └── index.ts      # Type exports
└── package.json      # Root workspace config
```

### Adding New Plugins

1. **Create plugin package**:

   ```bash
   bun run add-plugin
   ```

2. **Export types** in your plugin:

   Create a `types.ts` file in your plugin package:

   ```typescript
   // packages/your-plugin/types.ts
   export interface YourType {
   	// your interface here
   }
   ```

3. **Add to root exports** in `package.json`:

   ```json
   {
   	"exports": {
   		"./your-plugin": {
   			"types": "./packages/your-plugin/types.ts",
   			"import": "./packages/your-plugin/src/app.svelte"
   		}
   	}
   }
   ```

4. **Re-export in `src/index.ts`**:
   ```typescript
   export type { YourType } from '../packages/your-plugin/types'
   ```

## 🎨 Shared Components

The shared package provides a comprehensive set of UI components:

### Form Components

- `Input` - Text input with proper styling
- `Label` - Accessible form labels
- `Switch` - Toggle switch component
- `Select` - Select component
- `Separator` - Separator component

### Display Components

- `Skeleton` - Loading skeleton component

### Utilities

- `cn()` - Class name utility (clsx + tailwind-merge)
- `setup()` - Global setup function

## 🔌 Field Plugin Development

Each plugin follows the Storyblok field plugin pattern:

```svelte
<script lang="ts">
  import { createFieldPlugin, type FieldPluginResponse } from '@storyblok/field-plugin'

  interface YourData {
    // your data structure
  }

  type Plugin = FieldPluginResponse<YourData | null>

  let plugin: Plugin | null = $state(null)
  let content: YourData = $state(initial_value)

  onMount(() => {
    createFieldPlugin({
      enablePortalModal: true,
      validateContent: (c) => {
        // validation logic
        return { content: validated_content }
      },
      onUpdateState: (state) => {
        plugin = state as Plugin
      },
    })
  })
</script>
```

## 🚀 Deployment

### Deploy Individual Plugins

```bash
# From the plugin directory
cd packages/mux
bun run deploy
```

### Build Shared Package

```bash
cd packages/shared
bun run build
```

## 🛠️ Tech Stack

- **Framework**: Svelte 5 with TypeScript
- **Styling**: Tailwind CSS
- **Components**: Shadcn Svelte, Bits UI primitives
- **Build Tool**: Vite
- **Package Manager**: Bun (recommended)
- **Linting**: ESLint + oxfmt

## 📄 License

MIT License - feel free to use this however you want, you absolute legend! 🎯

## 🤝 Contributing

1. Fork the repo
2. Create your feature branch (`git checkout -b feature/amazing-feature`)
3. Commit your changes (`git commit -m 'Add some amazing feature'`)
4. Push to the branch (`git push origin feature/amazing-feature`)
5. Open a Pull Request

### Releasing

A release is a merge. Label a PR `release:patch`, `release:minor` or `release:major` before merging
it, and the Release workflow bumps the version, checks and builds it, commits "Release X.Y.Z: <the
PR's title>" to main with its tag, and publishes it to npm through trusted publishing, with no
token or login. To release main as it stands, run Actions → Release → Run workflow.

---

Built with ❤️ and a lot of swearing by the Storyloco team
