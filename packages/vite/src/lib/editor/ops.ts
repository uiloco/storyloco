import {
	allowed,
	assets_in,
	date_entry,
	plugin_of,
	theme_choices,
	copy_blok,
	differences,
	fresh_blok,
	find_blok,
	is_heading,
	is_text,
	is_video,
	r2_summary,
	type R2Asset,
	locate,
	set_asset,
	set_text,
	string_at,
	trail,
	with_string,
	type Node,
	type Path,
	type Place,
} from "./content.js"
import { format_currency } from "../currency.js"
import { link_types_of, mailto, plugin_link, RELS } from "../link.js"

/*
 * What the Site Editor can do to a space, as the person signed in: read and change stories, assets
 * and Mux videos through the Management API with their own token. Nothing here knows SvelteKit, so
 * moxy runs it too, which holds that token: a change here reaches every site with moxy's next
 * deploy, rather than each site's next release
 */

export interface EditorUser {
	id: number
	name: string | null
	email: string | null
	role: string | null
	/** their Storyblok photo, and the Gravatar hash to try after it, for their face on the badge */
	photo?: string | null
	gravatar?: string | null
}

/** Where an operation comes from: moxy, the site's origin, its public token for reading what's live, and moxy's own `fetch` when it's moxy running it */
export type Site = { moxy: string; origin: string; token?: string; fetch?: typeof fetch }

/** On moxy's replies to an operation, so a site can tell an operation's own 404 from moxy not having them */
export const OPS_HEADER = "x-storyloco-ops"

export type Session = {
	space_id: string
	mapi: string
	origin: string
	user: EditorUser
	access_token: string
	expires_at: number
}

/** A Storyblok refusal, passed on to the page with its status */
export class EditorError extends Error {
	constructor(
		readonly status: number,
		message: string
	) {
		super(message)
	}
}

/** moxy, as someone; with moxy's own `fetch` when it's moxy asking, which reaches its routes without a round trip */
export type Moxy = { url: string; handle?: string; fetch?: typeof fetch }

/** A POST to moxy with a handle; moxy's own reason when it refuses */
export async function ask_moxy<T>(moxy: Moxy, path: string, body: unknown): Promise<T> {
	const res = await (moxy.fetch ?? fetch)(`${moxy.url}${path}`, {
		method: "POST",
		headers: {
			...(moxy.handle ? { authorization: `Bearer ${moxy.handle}` } : {}),
			"content-type": "application/json",
		},
		body: JSON.stringify(body),
	})
	if (!res.ok) {
		// moxy's own reason, like "Nobody to ask", is worth showing as it is
		const reason = ((await res.json().catch(() => null)) as { message?: string } | null)?.message
		throw new EditorError(
			res.status < 500 ? res.status : 502,
			reason || `Moxy refused (${res.status})`
		)
	}
	return res.status === 204 ? (undefined as T) : (res.json() as Promise<T>)
}

/** The person signed in to edit, on `event.locals.editor` */
export class Editor {
	readonly user: EditorUser
	readonly space: string
	#session: Session
	#refresh: () => Promise<Session>
	#moxy: (Moxy & { handle: string }) | null

	constructor(
		session: Session,
		refresh: () => Promise<Session>,
		moxy: (Moxy & { handle: string }) | null = null
	) {
		this.user = session.user
		this.space = session.space_id
		this.#session = session
		this.#refresh = refresh
		this.#moxy = moxy
	}

	/**
	 * The operation done by moxy, which runs these same ones, so a change to them reaches every site
	 * with moxy's deploy; null when this moxy doesn't take them yet, for the site to do it itself
	 */
	async in_moxy(body: unknown, token: string | undefined): Promise<Response | null> {
		if (!this.#moxy) return null
		const res = await fetch(`${this.#moxy.url}/apps/editor/ops`, {
			method: "POST",
			headers: {
				authorization: `Bearer ${this.#moxy.handle}`,
				"content-type": "application/json",
				...(token ? { "x-storyloco-site-token": token } : {}),
			},
			body: JSON.stringify(body),
		}).catch(() => null)
		if (!res?.headers.has(OPS_HEADER)) return null
		return new Response(res.body, {
			status: res.status,
			headers: { "content-type": res.headers.get("content-type") ?? "application/json" },
		})
	}

	/** Moxy, as this person; without one it rejects, rather than throws, so a caller's `.catch` has it */
	async broker<T>(path: string, body: unknown): Promise<T> {
		if (!this.#moxy) throw new EditorError(503, "Not connected to moxy")
		return ask_moxy<T>(this.#moxy, path, body)
	}

	/**
	 * Run a change to `story` in its turn: two people saving the same story at once would each read it
	 * before the other wrote, and the second save would drop the first. Without moxy it runs anyway.
	 */
	async locked<T>(story: number, change: () => Promise<T>): Promise<T> {
		const held = await this.broker<{ key: string }>("/apps/editor/lock", {
			op: "lock",
			story,
		}).catch((e) => {
			// the save still goes ahead: better saved without its turn than not saved
			console.warn("storyloco/editor: saving without the story's lock", e)
			return null
		})
		try {
			return await change()
		} finally {
			// awaited: a serverless function can stop once it has answered, and the next save would wait out the lease
			if (held)
				await this.broker("/apps/editor/lock", { op: "unlock", story, key: held.key }).catch(
					() => {}
				)
		}
	}

	/** The Content Delivery API in the space's region: the Management API's host, or `api.` for `mapi.` */
	get cdn() {
		return this.#session.mapi.replace("//mapi.", "//api.")
	}

	/** A Management API call as this person, under `/v1/spaces/{space}` */
	async mapi<T>(path: string, init: { method?: string; body?: unknown } = {}): Promise<T> {
		if (this.#session.expires_at < Date.now() + 30_000) this.#session = await this.#refresh()
		const res = await fetch(`${this.#session.mapi}/v1/spaces/${this.space}${path}`, {
			method: init.method,
			headers: {
				authorization: `Bearer ${this.#session.access_token}`,
				"content-type": "application/json",
			},
			body: init.body === undefined ? undefined : JSON.stringify(init.body),
		})
		if (res.status === 403)
			throw new EditorError(403, "Your role in Storyblok doesn’t allow this change")
		if (!res.ok)
			throw new EditorError(
				res.status === 404 || res.status === 422 ? res.status : 502,
				`Storyblok refused the change (${res.status})`
			)
		return res.json() as Promise<T>
	}

	/**
	 * Read the story fresh, change its content and save it as a draft. Only what `change`
	 * touches differs, so saves made in Storyblok since the page loaded survive.
	 */
	/** Change the story's draft; false, and nothing saved, when the change left it as it was */
	async patch(story: number, change: (content: Node) => void) {
		const { story: current } = await this.mapi<{ story: { content: Node } }>(`/stories/${story}`)
		const was = JSON.stringify(current.content)
		change(current.content)
		// a save of the same content would still make a version, and an Undo that does nothing
		if (JSON.stringify(current.content) === was) return false
		await this.mapi(`/stories/${story}`, { method: "PUT", body: { story: current } })
		return true
	}
}

/** The operations that read a story, change it and save it back, which take turns per story */
export const CHANGES = new Set([
	"set",
	"image",
	"move",
	"remove",
	"duplicate",
	"insert",
	"fields",
	"name",
	"restore",
	"mux_set",
	"revert",
])

type Operation =
	| { op: "set"; story: number; uid: string; field: string; value: string; path?: Path }
	| {
			op: "image"
			story: number
			uid: string
			field: string
			index?: number
			/** an image inside a plugin's value, like a floor's plan */
			path?: Path
			asset: number
			alt: string
			focus: string
	  }
	| { op: "publish"; story: number }
	| { op: "assets"; search?: string; page?: number; folder?: number }
	| { op: "folders" }
	| { op: "upload"; filename: string; size?: string; folder?: number }
	| { op: "uploaded"; asset: number }
	| { op: "blocks"; story: number; uid: string; field?: string }
	| { op: "move"; story: number; uid: string; by?: number; to?: number }
	| { op: "remove"; story: number; uid: string }
	| { op: "duplicate"; story: number; uid: string }
	| { op: "insert"; story: number; uid: string; component: string; field?: string }
	| { op: "schema" }
	| { op: "blok"; story: number; uid: string }
	| { op: "fields"; story: number; uid: string; values: Record<string, unknown> }
	| { op: "name"; story: number; value: string }
	| { op: "restore"; story: number; parent: string; field: string; index: number; blok: Node }
	| { op: "choices"; component: string; field: string }
	| { op: "forms"; component: string; field: string }
	| {
			op: "stories"
			search?: string
			/** an option field's own folder and content types, and the page of them */
			component?: string
			field?: string
			page?: number
			/** these stories, in this order, for the ones a field already holds */
			uuids?: Array<string>
	  }
	| { op: "linked"; path: string }
	| { op: "story"; story: number }
	| { op: "changes"; stories: Array<number> }
	| { op: "live" }
	| { op: "versions"; story: number }
	| { op: "version"; story: number; archived: string }
	| { op: "revert"; story: number; version: number; archived?: string }
	| ({ op: "comments"; do: string } & Record<string, unknown>)
	| ({ op: "ai"; do: string } & Record<string, unknown>)
	| ({ op: "share"; do: string } & Record<string, unknown>)
	| { op: "new_page" }
	| { op: "create_page"; name: string; slug: string; parent: number; component: string }
	| { op: "content"; story: number }
	| { op: "mux_upload"; component: string; field: string; title?: string }
	| { op: "mux_status"; component: string; field: string; upload: string }
	| { op: "mux_assets"; component: string; field: string }
	| { op: "mux_set"; story: number; uid: string; field: string; asset: string }
	| {
			op: "r2_assets"
			component: string
			field: string
			search?: string
			page?: number
			folder?: string
	  }
	| { op: "r2_folders"; component: string; field: string }
	| { op: "r2_upload"; component: string; field: string }

/** An asset as the page sees it, from the Management API's own shape */
export interface Asset {
	id: number
	filename: string
	alt: string
	title: string
	copyright: string
	focus: string
	content_type: string | null
}

type ManagedAsset = {
	id: number
	filename: string
	alt?: string | null
	title?: string | null
	copyright?: string | null
	focus?: string | null
	content_type?: string | null
	meta_data?: { alt?: string; title?: string; copyright?: string } | null
}

const asset_of = (a: ManagedAsset): Asset => ({
	id: a.id,
	// the Management API names the bucket; the content delivery URL is what fields hold
	filename: a.filename.replace(/^https:\/\/s3\.amazonaws\.com\//, "https://"),
	alt: a.meta_data?.alt ?? a.alt ?? "",
	title: a.meta_data?.title ?? a.title ?? "",
	copyright: a.meta_data?.copyright ?? a.copyright ?? "",
	focus: a.focus ?? "",
	content_type: a.content_type ?? null,
})

const text = (value: unknown, max: number): value is string =>
	typeof value === "string" && value.length <= max
const field_name = (value: unknown): value is string =>
	typeof value === "string" && /^[a-z0-9_]+$/.test(value)
export const id = (value: unknown): value is number =>
	Number.isInteger(value) && (value as number) > 0
/** Where in a plugin's value: a short list of keys and indexes */
const is_path = (value: unknown): value is Path =>
	Array.isArray(value) &&
	value.length <= 20 &&
	value.every((key) => typeof key === "string" || Number.isInteger(key))
const same_path = (a: Path, b: Path) => JSON.stringify(a) === JSON.stringify(b)

// --- block schemas, for what a list may hold

type Field = {
	type: string
	display_name?: string | null
	description?: string | null
	pos?: number
	field_type?: string
	options?: Array<{ name: string; value: string }> | null
	source?: string | null
	datasource_slug?: string | null
	folder_slug?: string | null
	filter_content_type?: Array<string> | null
	filetypes?: Array<string> | null
	max_length?: number | string | null
	required?: boolean
	keys?: Array<string> | null
	restrict_components?: boolean
	restrict_type?: string | null
	component_whitelist?: Array<string> | null
	component_group_whitelist?: Array<string> | null
	component_tag_whitelist?: Array<string | number> | null
	maximum?: number | string | null
	default_value?: unknown
}

type Component = {
	name: string
	display_name: string | null
	is_nestable: boolean
	is_root?: boolean
	component_group_uuid: string | null
	internal_tag_ids?: Array<string | number> | null
	preview_field?: string | null
	schema: Record<string, Field>
}

const schemas = new Map<string, { at: number; components: Promise<Array<Component>> }>()

/** The space's components, kept for a few minutes since they change far less often than content */
function components_of(editor: Editor) {
	const hit = schemas.get(editor.space)
	if (hit && Date.now() - hit.at < 300_000) return hit.components
	const components = editor
		.mapi<{ components: Array<Component> }>("/components/")
		.then(({ components }) => components)
	components.catch(() => schemas.delete(editor.space))
	schemas.set(editor.space, { at: Date.now(), components })
	return components
}

const settings = new Map<string, { at: number; entries: Promise<Map<string, string>> }>()

/**
 * Moxy's keys as the space keeps them in a datasource (one named like Moxy or Integrations first,
 * then any), for fields whose plugin options were left empty, like older plugins' fields
 */
function moxy_settings(editor: Editor) {
	const hit = settings.get(editor.space)
	if (hit && Date.now() - hit.at < 300_000) return hit.entries
	const entries = (async () => {
		const { datasources } = await editor.mapi<{
			datasources: Array<{ id: number; name: string; slug: string }>
		}>("/datasources/?per_page=100")
		const likely = (d: { name: string; slug: string }) =>
			/moxy|integration/i.test(`${d.name} ${d.slug}`) ? 0 : 1
		const found = new Map<string, string>()
		for (const datasource of datasources.toSorted((a, b) => likely(a) - likely(b))) {
			const { datasource_entries } = await editor.mapi<{
				datasource_entries: Array<{ name: string; value: string }>
			}>(`/datasource_entries/?datasource_id=${datasource.id}&per_page=1000`)
			for (const { name, value } of datasource_entries)
				if (/^(MOXY_\w+|R2_BUCKET)$/.test(name) && value && !found.has(name)) found.set(name, value)
			if (likely(datasource) === 0 && found.size) break
		}
		return found
	})()
	entries.catch(() => settings.delete(editor.space))
	settings.set(editor.space, { at: Date.now(), entries })
	return entries
}

/** A moxy key for a plugin's field: its own option, else the space's datasource of them */
export async function moxy_setting(editor: Editor, field: Field, name: string) {
	const own = field.options?.find((option) => option.name === name)?.value
	return own || (await moxy_settings(editor).catch(() => new Map<string, string>())).get(name)
}

/** The list's field schema, and how many bloks it may hold */
async function rules(editor: Editor, place: Place) {
	const components = await components_of(editor)
	const parent = components.find((c) => c.name === place.parent.component)
	const field = parent?.schema[place.field]
	const maximum = Number(field?.maximum) || Infinity
	return { components, choices: allowed(components, field), full: place.list.length >= maximum }
}

/** Where the blok is in the story, or why it can't be changed there */
function place_of(content: Node, uid: string) {
	const place = locate(content, uid)
	if (!place) throw new EditorError(404, "That block isn’t in the story any more")
	return place
}

/**
 * With a `field`, the end of that bloks field on the blok with `uid`, so an empty list can be
 * added to; otherwise where the blok with `uid` itself sits
 */
function place_for(content: Node, uid: string, field?: unknown): Place {
	if (field === undefined) return place_of(content, uid)
	const parent = find_blok(content, uid)
	if (!parent || !field_name(field))
		throw new EditorError(404, "That block isn’t in the story any more")
	if (parent[field] === undefined || parent[field] === "") parent[field] = []
	const list = parent[field]
	if (!Array.isArray(list)) throw new EditorError(400, `${field} isn’t a list of blocks`)
	return { parent, field, list: list as Array<Node>, index: list.length - 1 }
}

type StoryVersion = {
	id: number
	created_at: string
	status: string
	/** who saved it, by name */
	user?: string | null
	content?: Node
}

/** A version moxy has kept from before Storyblok's own history begins, without its content */
type Kept = {
	id: number
	created_at: string
	status: string
	by: string | null
	/** what moxy knows it by, to ask for its content */
	archived: string
}

/** Where moxy answers for the versions it has kept */
const HISTORY = "/apps/editor/history"

/** A kept version's content, from moxy */
async function kept_content(editor: Editor, story: number, archived: unknown) {
	if (typeof archived !== "string" || archived.length > 64)
		throw new EditorError(400, "Unknown change")
	const { content } = await editor.broker<{ content: Node }>(HISTORY, {
		op: "get",
		story,
		archived,
	})
	return content
}

/** One saved version's content, from the story's versions a page at a time */
async function version_content(editor: Editor, story: number, version: number) {
	for (let page = 1; page <= 20; page++) {
		const { story_versions } = await editor.mapi<{ story_versions: Array<StoryVersion> }>(
			`/story_versions?${new URLSearchParams({
				by_story_id: String(story),
				show_content: "true",
				per_page: "25",
				page: String(page),
			})}`
		)
		const found = story_versions.find((v) => v.id === version)
		if (found?.content) return found.content
		if (story_versions.length < 25) break
	}
	throw new EditorError(404, "That version isn’t there any more")
}

/** The page's own story content, read fresh, for questions rather than changes */
async function content_of(editor: Editor, story: number) {
	const { story: current } = await editor.mapi<{ story: { content: Node } }>(`/stories/${story}`)
	return current.content
}

// --- fields, as the inspector edits them

/** A theme's names and colours, and a currency's codes: the only plugin options that aren't secrets */
const open_options = (field: Field) =>
	plugin_of(field) === "theme"
		? field.options
		: plugin_of(field) === "currency"
			? field.options?.filter(({ name }) => ["currencies", "default_currency"].includes(name))
			: plugin_of(field) === "r2"
				? field.options?.filter(({ name }) => ["link", "multiple"].includes(name))
				: plugin_of(field) === "link"
					? [
							...(field.options?.filter(({ name }) => name === "link_types") ?? []),
							// whether it can open HubSpot forms, rather than the secret that lets it
							{
								name: "forms",
								value: field.options?.some((o) => o.name === "MOXY_HUBSPOT_SECRET_ID" && o.value)
									? "true"
									: "",
							},
						]
					: undefined

/** What the page may see of the schema: plugin options hold moxy secrets, so they stay here */
function public_schema(components: Array<Component>) {
	return components.map(
		({
			name,
			display_name,
			is_nestable,
			component_group_uuid,
			internal_tag_ids,
			preview_field,
			schema,
		}) => ({
			name,
			display_name: display_name || null,
			// the field a list of these shows each by
			preview_field: preview_field || null,
			is_nestable,
			// what a field's restrictions go by, so the page can offer only the bloks it allows
			component_group_uuid,
			internal_tag_ids,
			schema: Object.fromEntries(
				Object.entries(schema).map(([key, field]) => [
					key,
					field.type === "custom" ? { ...field, options: open_options(field) } : field,
				])
			),
		})
	)
}

/** Plugin fields the inspector understands; others stay as Storyblok's own editor left them */
const PLUGINS = (field: { field_type?: string | null }) =>
	is_heading(field) || field.field_type === "uiloco-seo"

const LINKS = new Set(["url", "story", "email", "asset"])

type Resolve = (id: number) => Promise<Asset>
/** A file in an R2 Assets field's bucket, by its id, from moxy */
type ResolveR2 = (field: Field, id: string) => Promise<R2Asset>
const no_r2: ResolveR2 = () => Promise.reject(new EditorError(400, "Unknown change"))
type FindStory = (id: number) => Promise<Summary>
/** A HubSpot form a link field may open, by its id, from the portal the field's connected to */
type FindForm = (field: Field, id: string) => Promise<{ id: string; name: string; portal?: string }>
const no_form: FindForm = () => Promise.reject(new EditorError(400, "Unknown change"))

const TARGETS = new Set(["_self", "_blank", "_parent", "_top", "_new"])
/** What a link plugin value holds only while it links to a story */
const STORY_LINK = new Set(["story", "fieldtype", "linktype", "id", "cached_url"])
/** What a link's rel may say: any of these, written in this order whichever were ticked */

/**
 * A storyloco plugin's value, as its own plugin would have written it: only the shape it stores,
 * what it works out for itself (a price's display, a date's UTC) worked out here, and whatever
 * else the stored value held kept. An image or a page in it comes from Storyblok, not the page.
 */
async function plugin_value(
	field: Field,
	value: unknown,
	existing: unknown,
	resolve: Resolve,
	find_story: FindStory,
	bad: (why?: string) => never,
	resolve_r2: ResolveR2,
	find_form: FindForm
): Promise<unknown> {
	const object = (v: unknown): v is Node => !!v && typeof v === "object" && !Array.isArray(v)
	const was = object(existing) ? existing : { plugin: field.field_type }
	const str = (v: unknown, max = 200) =>
		v === undefined || v === null ? "" : typeof v === "string" && v.length <= max ? v : bad()
	const list = (v: unknown, max = 100) =>
		v === undefined ? [] : Array.isArray(v) && v.length <= max ? (v as Array<unknown>) : bad()
	const key = (v: unknown) =>
		typeof v === "string" && /^[\w-]{1,64}$/.test(v) ? v : (crypto.randomUUID() as string)

	switch (plugin_of(field)) {
		case "r2": {
			if (r2_option(field, "link") === "true") bad("is edited in Storyblok")
			if (value === null) return null
			const kept = new Map(
				(Array.isArray(existing) ? existing : [existing])
					.filter(object)
					.map((item) => [item.id, item])
			)
			// the page says which file and its alt text and focus; the file itself comes from the
			// bucket, or is what the field already held, never what the page sends
			const one = async (v: unknown) => {
				if (!object(v) || typeof v.id !== "string" || !/^[\w-]{1,64}$/.test(v.id)) bad()
				const { id, alt, focus } = v as { id: string; alt?: unknown; focus?: unknown }
				const said = { alt: str(alt, 1000), focus: str(focus, 40) }
				if (said.focus && !/^\d+x\d+:\d+x\d+$/.test(said.focus)) bad()
				const was = kept.get(id)
				const asset =
					was && object(was._data) ? (was._data as R2Asset) : await resolve_r2(field, id)
				return { ...was, ...r2_value(asset, said.alt, said.focus) }
			}
			return Array.isArray(value) ? Promise.all(list(value).map(one)) : one(value)
		}
		case "theme": {
			if (value === null || value === "") return null
			const choices = theme_choices(field.options as Array<{ name: string; value: string }>)
			if (!choices.some((choice) => choice.value === value)) bad("needs one of its themes")
			return value
		}
		case "time":
			if (value === null || value === "") return ""
			if (typeof value !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) bad("needs a time")
			return value
		case "currency": {
			if (!object(value)) bad()
			const { currency, amount } = value as Node
			if (typeof currency !== "string" || !/^[A-Z]{3}$/.test(currency)) bad("needs a currency")
			if (
				amount !== null &&
				!(typeof amount === "number" && Number.isFinite(amount) && amount >= 0)
			)
				bad("needs an amount")
			const number = amount as number | null
			return {
				...was,
				currency,
				amount: number,
				formatted: number === null ? null : format_currency(number, currency as string),
			}
		}
		case "blok_select": {
			if (!object(value) || typeof value.id !== "string" || !/^[\w-]{0,64}$/.test(value.id)) bad()
			return { ...was, id: (value as Node).id }
		}
		case "dates": {
			if (!object(value)) bad()
			const zone = str(value.timezone, 100)
			try {
				new Intl.DateTimeFormat("en", { timeZone: zone })
			} catch {
				bad("needs a timezone")
			}
			const day = /^\d{4}-\d{2}-\d{2}$/
			const time = /^([01]\d|2[0-3]):[0-5]\d$/
			const dates = list(value.dates, 500).map((row) => {
				if (!object(row) || typeof row.start_date !== "string" || !day.test(row.start_date))
					bad("needs a start date on each")
				const { start_time, end_date, end_time } = row as Node
				if (start_time && !time.test(String(start_time))) bad("needs times as HH:MM")
				if (end_time && !time.test(String(end_time))) bad("needs times as HH:MM")
				if (end_date && !day.test(String(end_date))) bad("needs dates as YYYY-MM-DD")
				return date_entry(row as Parameters<typeof date_entry>[0], zone)
			})
			return { ...was, timezone: zone, dates }
		}
		case "link": {
			if (!object(value)) bad()
			// a field switched from Storyblok's own link still holds its old links in that shape
			const stored = plugin_link(was)
			const type = value.type
			const target =
				value.target === undefined || TARGETS.has(String(value.target)) ? value.target : bad()
			// a story it no longer links to goes, native fields too, or `resolve_links` would still send it there
			// a kind of link the field's `link_types` option leaves out, unless it was that already
			const allowed = link_types_of(r2_option(field, "link_types"))
			if (allowed && type !== stored.type && !allowed.some((kind) => kind === type))
				bad("doesn’t take that kind of link")
			const kept = Object.fromEntries(Object.entries(stored).filter(([k]) => !STORY_LINK.has(k)))
			const base = { ...kept, type, text: str(value.text, 500), target }
			if (type === "external") {
				const url = str(value.url, 2000)
				// a link a page renders as its href: never one that runs script
				if (/^\s*(javascript|data|vbscript):/i.test(url)) bad("needs a web address")
				const said = typeof value.rel === "string" ? value.rel.split(/\s+/).filter(Boolean) : []
				if (
					value.rel !== undefined &&
					(typeof value.rel !== "string" || said.some((r) => !RELS.includes(r)))
				)
					bad()
				const rel = RELS.filter((r) => said.includes(r)).join(" ") || undefined
				return { ...base, url, rel }
			}
			if (type === "email") {
				const email = str(value.email, 320)
				const parts = {
					subject: str(value.subject, 500),
					body: str(value.body, 5000),
					cc: str(value.cc, 1000),
					bcc: str(value.bcc, 1000),
				}
				// the link itself, as the plugin writes it: a page renders it as the href
				return { ...base, email, ...parts, url: email.trim() ? mailto(email, parts) : undefined }
			}
			if (type === "internal") {
				const chosen = object(value.story) && id(value.story.id) ? value.story.id : undefined
				const same = chosen !== undefined && object(stored.story) && stored.story.id === chosen
				// the page it was already, or else one Storyblok has
				const found = chosen === undefined || same ? undefined : await find_story(chosen)
				const story = found
					? { id: found.id, uuid: found.uuid, name: found.name, published_at: found.published_at }
					: same
						? (stored.story as Node)
						: undefined
				// a native link's fields, so `resolve_links` keeps its path current after the story moves
				const native = story && {
					fieldtype: "multilink",
					linktype: "story",
					id: story.uuid,
					cached_url: found ? found.full_slug : stored.cached_url,
				}
				return { ...base, suffix: str(value.suffix, 500), story, ...native }
			}
			// an asset link's file is chosen in Storyblok; its words and target are editable here
			if (type === "asset" && stored.type === "asset") return { ...base, asset: stored.asset }
			if (type === "form") {
				// a form it opens already, or else one the field's HubSpot portal has
				const chosen =
					object(value.form) && typeof value.form.id === "string" ? value.form.id : undefined
				// it goes nowhere but the form: a URL from what it was before would only mislead
				const bare = { ...base, url: undefined }
				if (chosen && !(object(stored.form) && stored.form.id === chosen))
					return { ...bare, form: await find_form(field, chosen) }
				return stored.type === "form" && stored.form ? { ...bare, form: stored.form } : bare
			}
			return bad()
		}
		case "plans": {
			if (!object(value)) bad()
			// an image the field had already, by its id, without asking Storyblok for each
			const known = new Map(assets_in(existing).map(({ asset }) => [asset.id, asset]))
			const plan = async (v: unknown) => {
				if (v === undefined) return undefined
				if (!object(v) || !id(v.id))
					return { fieldtype: "asset", id: null, filename: "", alt: "", focus: "" }
				const kept = known.get(v.id)
				const alt = typeof v.alt === "string" ? v.alt.slice(0, 1000) : undefined
				const focus =
					typeof v.focus === "string" && /^(\d+x\d+:\d+x\d+)?$/.test(v.focus) ? v.focus : undefined
				if (kept)
					return {
						...kept,
						...(alt === undefined ? {} : { alt }),
						...(focus === undefined ? {} : { focus }),
					}
				return normalise({ type: "asset" }, { id: v.id, alt, focus }, undefined, resolve)
			}
			const types = await Promise.all(
				list(value.types, 50).map(async (type) => {
					if (!object(type)) bad()
					return {
						id: key(type.id),
						name: str(type.name),
						floors: await Promise.all(
							list(type.floors, 50).map(async (floor) => {
								if (!object(floor)) bad()
								return {
									id: key(floor.id),
									name: str(floor.name),
									plan: await plan(floor.plan),
									dimensions: list(floor.dimensions, 50).map((dimension) => {
										if (!object(dimension)) bad()
										return {
											id: key(dimension.id),
											name: str(dimension.name),
											rooms: list(dimension.rooms, 100).map((room) => {
												if (!object(room)) bad()
												return {
													id: key(room.id),
													name: str(room.name),
													area_m: str(room.area_m, 40),
													area_ft: str(room.area_ft, 40),
												}
											}),
										}
									}),
								}
							})
						),
					}
				})
			)
			return { ...was, types }
		}
	}
	return bad("is edited in Storyblok")
}

/**
 * A value as the field's type stores it, checked and tidied, or an `EditorError` saying why
 * not. Assets come from Storyblok by id, never from the page, like `image`.
 */
export async function normalise(
	field: Field,
	value: unknown,
	existing: unknown,
	resolve: Resolve,
	find_story: FindStory = () => Promise.reject(new EditorError(400, "Unknown change")),
	resolve_r2: ResolveR2 = no_r2,
	find_form: FindForm = no_form
): Promise<unknown> {
	const bad = (why = "isn’t a value this field can hold") => {
		throw new EditorError(400, `${field.display_name || "That field"} ${why}`)
	}
	const longest = Number(field.max_length) || 20_000
	const object = (v: unknown): v is Node => !!v && typeof v === "object" && !Array.isArray(v)

	switch (field.type) {
		case "text":
		case "textarea":
		case "markdown":
			if (typeof value !== "string") bad()
			if ((value as string).length > longest) bad(`is limited to ${longest} characters`)
			return value
		case "number":
			if (value === "" || value === null) return ""
			if (
				(typeof value !== "string" && typeof value !== "number") ||
				!Number.isFinite(Number(value))
			)
				bad("needs a number")
			return typeof existing === "number" ? Number(value) : String(value)
		case "boolean":
			if (typeof value !== "boolean") bad()
			return value
		case "datetime":
			if (value === "" || value === null) return ""
			if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}( \d{2}:\d{2})?$/.test(value))
				bad("needs a date")
			return value
		case "option":
			if (value !== "" && (typeof value !== "string" || value.length > 500)) bad()
			return value
		case "options":
			if (!Array.isArray(value) || value.length > 200 || value.some((v) => typeof v !== "string"))
				bad()
			return value
		case "asset": {
			if (value === null)
				return {
					...(object(existing) ? existing : {}),
					id: null,
					filename: "",
					alt: "",
					focus: "",
					fieldtype: "asset",
				}
			if (!object(value) || !Number.isInteger(value.id)) bad()
			const { id, alt, focus } = value as { id: number; alt?: unknown; focus?: unknown }
			const chosen = await resolve(id)
			return {
				...(object(existing) ? existing : {}),
				fieldtype: "asset",
				id: chosen.id,
				filename: chosen.filename,
				alt: typeof alt === "string" ? alt.slice(0, 1000) : chosen.alt,
				focus: typeof focus === "string" && /^(\d+x\d+:\d+x\d+)?$/.test(focus) ? focus : "",
				title: chosen.title,
				copyright: chosen.copyright,
				name: "",
			}
		}
		case "multiasset": {
			if (!Array.isArray(value) || value.length > 100) bad()
			const before = Array.isArray(existing) ? (existing as Array<Node>) : []
			return Promise.all(
				(value as Array<unknown>).map((item) =>
					normalise(
						{ ...field, type: "asset" },
						item,
						before.find((b) => object(item) && b.id === item.id),
						resolve
					)
				)
			)
		}
		case "multilink": {
			if (!object(value) || !LINKS.has(String(value.linktype))) bad()
			const text = (v: unknown) => (typeof v === "string" ? v.slice(0, 2000) : "")
			const link = value as Node
			return {
				...(object(existing) ? existing : {}),
				fieldtype: "multilink",
				linktype: link.linktype,
				id: text(link.id),
				url: text(link.url),
				cached_url: text(link.cached_url) || text(link.url),
				email: link.linktype === "email" ? text(link.email) : undefined,
				anchor: text(link.anchor) || undefined,
				target: link.target === "_blank" ? "_blank" : undefined,
			}
		}
		case "richtext":
			if (!object(value) || value.type !== "doc" || JSON.stringify(value).length > 500_000) bad()
			return value
		case "table": {
			const { thead, tbody } = (object(value) ? value : {}) as { thead?: unknown; tbody?: unknown }
			if (
				!Array.isArray(thead) ||
				!Array.isArray(tbody) ||
				thead.length > 50 ||
				tbody.length > 1000
			)
				bad()
			const uid = (v: unknown) =>
				object(v) && typeof v._uid === "string" && v._uid.length <= 64
					? v._uid
					: crypto.randomUUID()
			const cell = (v: unknown, component: string) => {
				const text = object(v) ? v.value : undefined
				if (text !== undefined && (typeof text !== "string" || text.length > longest)) bad()
				return { _uid: uid(v), value: text ?? "", component }
			}
			const columns = (thead as Array<unknown>).length
			return {
				fieldtype: "table",
				thead: (thead as Array<unknown>).map((c) => cell(c, "_table_head")),
				tbody: (tbody as Array<unknown>).map((row) => {
					const body = object(row) && Array.isArray(row.body) ? (row.body as Array<unknown>) : []
					if (body.length !== columns) bad("needs every row to have a cell for each column")
					return {
						_uid: uid(row),
						component: "_table_row",
						body: body.map((c) => cell(c, "_table_col")),
					}
				}),
			}
		}
		case "custom":
			if (is_video(field)) {
				if (value === null) return null
				if (!object(value) || !object(existing)) bad()
				// a video's own settings; which video it is changes through `mux_set`
				const settings = Object.fromEntries(
					Object.entries(value as Node).filter(
						([key, v]) =>
							["autoplay", "muted", "loop", "controls", "playsinline"].includes(key) &&
							typeof v === "boolean"
					)
				)
				return { ...(existing as Node), ...settings }
			}
			if (plugin_of(field))
				return plugin_value(field, value, existing, resolve, find_story, bad, resolve_r2, find_form)
			if (!PLUGINS(field) || !object(value)) bad("is edited in Storyblok")
			for (const v of Object.values(value as Node))
				if (v !== null && typeof v !== "string" && typeof v !== "number") bad()
			return { ...(object(existing) ? existing : {}), ...(value as Node) }
	}
	bad("is edited in Storyblok")
}

/**
 * A field's stored value in the shape `fields` takes, so undoing puts it back through the same
 * checks as any other change rather than writing whatever the page sends
 */
export function input_of(field: Field | undefined, stored: unknown): unknown {
	const object = (v: unknown): v is Node => !!v && typeof v === "object" && !Array.isArray(v)
	const asset = (v: unknown) =>
		object(v) && Number.isInteger(v.id)
			? { id: v.id, alt: v.alt ?? "", focus: v.focus ?? "" }
			: null
	switch (field?.type) {
		case "asset":
			return asset(stored)
		case "multiasset":
			return Array.isArray(stored) ? stored.map(asset).filter(Boolean) : []
		case "boolean":
			return stored === true
		case "options":
			return Array.isArray(stored) ? stored : []
		case "multilink":
			return object(stored) ? stored : { linktype: "url", url: "" }
		case "richtext":
			return object(stored) ? stored : { type: "doc", content: [] }
		case "table":
			return object(stored) ? stored : { fieldtype: "table", thead: [], tbody: [] }
		case "custom":
			// a theme's or a time's is a string, as its plugin stores it
			if (typeof stored === "string" && plugin_of(field)) return stored
			// an R2 Assets field's file, or its list of them
			if (plugin_of(field) === "r2") return Array.isArray(stored) || object(stored) ? stored : null
			return object(stored) ? stored : is_video(field) ? null : {}
		default:
			return stored ?? ""
	}
}

/** The stories a field picks from: its folder, and its content types */
function story_filter(field: Field) {
	const query = new URLSearchParams({ story_only: "1" })
	if (field.folder_slug) query.set("starts_with", field.folder_slug)
	if (field.filter_content_type?.length)
		query.set("filter_query[component][in]", field.filter_content_type.join(","))
	return query
}

/** An option field, by its block and name; only these, since a plugin's options are its secrets */
async function option_field(editor: Editor, component: unknown, field: unknown) {
	const schema = (await components_of(editor)).find((c) => c.name === component)?.schema
	const found = typeof field === "string" ? schema?.[field] : undefined
	if (!found || (found.type !== "option" && found.type !== "options"))
		throw new EditorError(404, "That field isn’t an option field")
	return found
}

/** A datasource's or folder's entries, for option fields that take theirs */
async function choices_for(editor: Editor, field: Field) {
	if (field.source === "internal" && field.datasource_slug) {
		const { datasource_entries } = await editor.mapi<{
			datasource_entries: Array<{ name: string; value: string }>
		}>(
			`/datasource_entries/?datasource_slug=${encodeURIComponent(field.datasource_slug)}&per_page=1000`
		)
		return datasource_entries.map(({ name, value }) => ({ name, value }))
	}
	if (field.source === "internal_stories") {
		const query = story_filter(field)
		query.set("per_page", "100")
		query.set("sort_by", "name:asc")
		const { stories } = await editor.mapi<{ stories: Array<{ uuid: string; name: string }> }>(
			`/stories/?${query}`
		)
		return stories.map(({ uuid, name }) => ({ name, value: uuid }))
	}
	return (field.options ?? []).map(({ name, value }) => ({ name, value }))
}

const STORY_PAGE = 25

type Summary = {
	id: number
	uuid: string
	name: string
	full_slug: string
	published_at: string | null
}
const summary = ({ id, uuid, name, full_slug, published_at }: Summary): Summary => ({
	id,
	uuid,
	name,
	full_slug,
	published_at,
})

// --- Mux video, through moxy

/**
 * The moxy secret a Mux field was set up with. Moxy writes it into the field's options when a
 * space connects Mux, so its presence is what says video can be uploaded here; it never leaves
 * the server.
 */
/** The forms a link field can open: its HubSpot portal's, listed through moxy with the field's secret */
async function hubspot_forms(editor: Editor, site: Site, field: Field) {
	const secret = await moxy_setting(editor, field, "MOXY_HUBSPOT_SECRET_ID")
	if (!secret)
		throw new EditorError(
			409,
			"HubSpot isn’t connected to this field yet. Connect it from the HubSpot app in Storyblok."
		)
	// through moxy as the Mux and R2 calls go: run there, its own fetch reaches it without the network
	const response = await (site.fetch ?? fetch)(`${site.moxy}/api/hubspot/forms`, {
		headers: { Authorization: `Bearer ${secret}` },
	})
	if (!response.ok) throw new EditorError(502, "Couldn’t load forms from HubSpot")
	const { portal, results } = (await response.json()) as {
		portal?: string
		results: Array<{ id: string; name: string }>
	}
	return { portal, forms: results.map(({ id, name }) => ({ id, name })) }
}

async function mux_secret(editor: Editor, component: unknown, field: unknown) {
	if (typeof component !== "string" || typeof field !== "string")
		throw new EditorError(400, "Unknown change")
	const schema = (await components_of(editor)).find((c) => c.name === component)?.schema[field]
	if (schema?.type !== "custom" || !is_video(schema))
		throw new EditorError(400, "That isn’t a video field")
	const secret = await moxy_setting(editor, schema, "MOXY_MUX_SECRET_ID")
	if (!secret)
		throw new EditorError(
			409,
			"Mux isn’t connected for this space yet. Connect it from the Mux app in Storyblok."
		)
	return secret
}

type MuxAsset = {
	id: string
	status?: string
	duration?: number
	aspect_ratio?: string
	created_at?: string
	playback_ids?: Array<{ id: string; policy: string }>
	meta?: { title?: string }
}

async function mux(
	site: Site,
	secret: string,
	path: string,
	init: { method?: string; body?: unknown } = {}
) {
	const res = await (site.fetch ?? fetch)(`${site.moxy}/api/mux/${path}`, {
		method: init.method,
		headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
		body: init.body === undefined ? undefined : JSON.stringify(init.body),
	})
	if (!res.ok) {
		const reason = (
			(await res.json().catch(() => null)) as { error?: { messages?: Array<string> } } | null
		)?.error?.messages?.[0]
		throw new EditorError(502, reason ? `Mux: ${reason}` : `Mux didn’t take that (${res.status})`)
	}
	return ((await res.json()) as { data: unknown }).data
}

// --- R2 Assets files, through moxy

const r2_option = (field: Field, name: string) =>
	field.options?.find((option) => option.name === name)?.value

const r2_id = (value: unknown): value is string =>
	typeof value === "string" && /^[\w-]{1,64}$/.test(value)

/** An R2 Assets field, by its block and name, checked to be one that holds files */
async function r2_field(editor: Editor, component: unknown, field: unknown) {
	if (typeof component !== "string" || typeof field !== "string")
		throw new EditorError(400, "Unknown change")
	const schema = (await components_of(editor)).find((c) => c.name === component)?.schema[field]
	if (
		schema?.type !== "custom" ||
		plugin_of(schema) !== "r2" ||
		r2_option(schema, "link") === "true"
	)
		throw new EditorError(400, "That isn’t an R2 Assets field")
	return schema
}

/**
 * A call to the bucket an R2 Assets field was set up with. Moxy writes the bucket and its secret
 * into the field's options when a space connects R2 Assets; the secret never leaves the server.
 */
async function r2(
	site: Site,
	editor: Editor,
	field: Field,
	path: string,
	init: { method?: string; body?: unknown } = {}
) {
	const secret = await moxy_setting(editor, field, "MOXY_R2_SECRET_ID")
	const bucket = await moxy_setting(editor, field, "R2_BUCKET")
	if (!secret || !bucket)
		throw new EditorError(
			409,
			"R2 Assets isn’t connected for this space yet. Connect it from the R2 Assets app in Storyblok."
		)
	const res = await (site.fetch ?? fetch)(`${site.moxy}/api/r2/${bucket}/${path}`, {
		method: init.method,
		headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
		body: init.body === undefined ? undefined : JSON.stringify(init.body),
	})
	if (!res.ok) {
		const reason = ((await res.json().catch(() => null)) as { error?: string } | null)?.error
		throw new EditorError(502, reason ? `R2: ${reason}` : `R2 didn’t take that (${res.status})`)
	}
	return ((await res.json()) as { data: unknown }).data
}

/** The field's value for a file in the bucket, as the R2 Assets plugin writes it, with this field's alt and focus */
export function r2_value(asset: R2Asset, alt: string, focus: string) {
	const { title, source, copyright, name, width, height, format, content_type, size_bytes } =
		asset.attributes
	return {
		id: asset.id,
		alt,
		filename: asset.links?.self ?? "",
		focus,
		title,
		source,
		copyright,
		is_external_url: false,
		meta_data: { alt, title, source, copyright },
		name,
		width,
		height,
		format,
		content_type,
		size_bytes,
		_data: asset,
	}
}

const mux_id = (value: unknown): value is string =>
	typeof value === "string" && /^\w{1,100}$/.test(value)

const playback_of = (asset: MuxAsset) =>
	(asset.playback_ids?.find((p) => p.policy === "public") ?? asset.playback_ids?.[0])?.id

/** The field's value for a Mux asset, as the Mux field plugin writes it, keeping its own settings */
export function video_of(asset: MuxAsset, existing: unknown) {
	const before =
		existing && typeof existing === "object" ? (existing as Record<string, unknown>) : {}
	const playback = playback_of(asset)
	const poster =
		typeof before.poster === "string" && !before.poster.includes("image.mux.com")
			? before.poster
			: undefined
	return {
		...before,
		playback_id: playback,
		title: asset.meta?.title ?? before.title ?? "",
		m3u8_url: playback ? `https://stream.mux.com/${playback}.m3u8` : undefined,
		poster: poster ?? (playback ? `https://image.mux.com/${playback}/thumbnail.jpg` : undefined),
		mux_video: asset,
	}
}

const summary_of = (asset: MuxAsset) => ({
	id: asset.id,
	status: asset.status,
	duration: asset.duration,
	title: asset.meta?.title ?? "",
	playback_id: playback_of(asset),
	created_at: asset.created_at,
})

/** The changes the page can make; story changes read the story fresh and save a draft */
export async function operate(
	editor: Editor,
	body: Partial<Operation> & { story?: unknown },
	site: Site
) {
	if (body.op === "assets") {
		const query = new URLSearchParams({
			per_page: "48",
			page: String(id(body.page) ? body.page : 1),
			sort_by: "created_at:desc",
		})
		if (text(body.search, 200) && body.search) query.set("search", body.search)
		if (id(body.folder)) query.set("in_folder", String(body.folder))
		const { assets } = await editor.mapi<{ assets: Array<ManagedAsset> }>(`/assets/?${query}`)
		return { assets: assets.map(asset_of) }
	}

	if (body.op === "folders") {
		const { asset_folders } = await editor.mapi<{
			asset_folders: Array<{ id: number; name: string; parent_id: number | null }>
		}>("/asset_folders/")
		return {
			folders: asset_folders.map(({ id, name, parent_id }) => ({
				id,
				name,
				parent: parent_id || null,
			})),
		}
	}

	if (body.op === "upload") {
		if (!text(body.filename, 200) || !body.filename || (body.size && !/^\d+x\d+$/.test(body.size)))
			throw new EditorError(400, "Unknown change")
		const signed = await editor.mapi<{
			id: number
			post_url: string
			fields: Record<string, string>
		}>("/assets/", {
			method: "POST",
			body: {
				filename: body.filename,
				size: body.size,
				validate_upload: 1,
				...(id(body.folder) && { asset_folder_id: body.folder }),
			},
		})
		return { asset: signed.id, post_url: signed.post_url, fields: signed.fields }
	}

	if (body.op === "uploaded") {
		if (!id(body.asset)) throw new EditorError(400, "Unknown change")
		await editor.mapi(`/assets/${body.asset}/finish_upload`)
		const asset = await editor.mapi<ManagedAsset>(`/assets/${body.asset}`)
		return { asset: asset_of(asset) }
	}

	if (body.op === "schema") return { components: public_schema(await components_of(editor)) }

	if (body.op === "choices")
		return {
			choices: await choices_for(editor, await option_field(editor, body.component, body.field)),
		}

	if (body.op === "stories") {
		if (Array.isArray(body.uuids)) {
			const uuids = body.uuids.filter((u) => typeof u === "string" && /^[\w-]{1,64}$/.test(u))
			if (!uuids.length) return { stories: [] }
			const query = new URLSearchParams({
				by_uuids_ordered: uuids.slice(0, 100).join(","),
				per_page: "100",
			})
			const { stories } = await editor.mapi<{ stories: Array<Summary> }>(`/stories/?${query}`)
			return { stories: stories.map(summary) }
		}
		const field =
			body.component || body.field ? await option_field(editor, body.component, body.field) : null
		const query = field ? story_filter(field) : new URLSearchParams({ story_only: "1" })
		query.set("per_page", String(STORY_PAGE))
		query.set("sort_by", field ? "name:asc" : "updated_at:desc")
		const page = Number(body.page)
		if (Number.isInteger(page) && page > 1 && page < 1000) query.set("page", String(page))
		// by name and slug, as a picker's looked through: a full-text search turns up every page mentioning it
		if (text(body.search, 200) && body.search.trim()) query.set("search", body.search.trim())
		const { stories } = await editor.mapi<{ stories: Array<Summary> }>(`/stories/?${query}`)
		// a full page says there may be more, without asking Storyblok to count them
		return { stories: stories.map(summary), more: stories.length === STORY_PAGE }
	}

	if (body.op === "forms") {
		if (typeof body.component !== "string" || typeof body.field !== "string")
			throw new EditorError(400, "Unknown change")
		const field = (await components_of(editor)).find((c) => c.name === body.component)?.schema[
			body.field
		]
		if (field?.type !== "custom" || plugin_of(field) !== "link")
			throw new EditorError(400, "That isn’t a link field")
		return await hubspot_forms(editor, site, field)
	}

	if (body.op === "linked") {
		// a page links to other stories, like cards listing the latest articles; these are theirs
		const path = typeof body.path === "string" ? body.path.replace(/^\/+|\/+$/g, "") : ""
		if (!path || path.length > 500) throw new EditorError(400, "Unknown change")
		const at = async (slug: string) =>
			(
				await editor.mapi<{ stories: Array<Summary> }>(
					`/stories/?${new URLSearchParams({ with_slug: slug, story_only: "1" })}`
				)
			).stories[0]
		// a folder's start page is at the folder's own address, with a slash after it
		const found = (await at(path)) ?? (await at(`${path}/`))
		if (!found) return { story: null }
		const { story } = await editor.mapi<{ story: Summary & { content: Node } }>(
			`/stories/${found.id}`
		)
		return { story: { ...summary(story), content: story.content } }
	}

	if (body.op === "mux_upload") {
		const secret = await mux_secret(editor, body.component, body.field)
		const title = text(body.title, 200) ? body.title : ""
		const upload = (await mux(site, secret, "video/v1/uploads", {
			method: "POST",
			body: {
				cors_origin: site.origin,
				new_asset_settings: {
					playback_policy: ["public"],
					encoding_tier: "baseline",
					meta: { title },
				},
			},
		})) as { id: string; url: string }
		return { upload: upload.id, url: upload.url }
	}

	if (body.op === "mux_status") {
		const secret = await mux_secret(editor, body.component, body.field)
		if (!mux_id(body.upload)) throw new EditorError(400, "Unknown change")
		const upload = (await mux(site, secret, `video/v1/uploads/${body.upload}`)) as {
			status: string
			asset_id?: string
		}
		if (!upload.asset_id) return { status: upload.status }
		const asset = (await mux(site, secret, `video/v1/assets/${upload.asset_id}`)) as MuxAsset
		return { status: upload.status, asset: summary_of(asset) }
	}

	if (body.op === "mux_assets") {
		const secret = await mux_secret(editor, body.component, body.field)
		const assets = (await mux(site, secret, "video/v1/assets?limit=50")) as Array<MuxAsset>
		return { assets: assets.map(summary_of) }
	}

	if (body.op === "r2_assets") {
		const field = await r2_field(editor, body.component, body.field)
		const query = new URLSearchParams({
			limit: "48",
			page: String(id(body.page) ? body.page : 1),
			sort: "-created_at",
		})
		if (text(body.search, 200) && body.search) query.set("filter[q]", body.search)
		if (r2_id(body.folder)) query.set("folder_id", body.folder)
		const assets = (await r2(site, editor, field, `assets?${query}`)) as Array<R2Asset>
		return { assets: assets.map(r2_summary) }
	}

	if (body.op === "r2_folders") {
		const field = await r2_field(editor, body.component, body.field)
		type Tree = { id: string; name: string; children?: Array<Tree> }
		const { structured = [] } = (await r2(site, editor, field, "folders")) as {
			structured?: Array<Tree>
		}
		const flat = (list: Array<Tree>, parent: string | null): Array<unknown> =>
			list.flatMap(({ id, name, children = [] }) => [{ id, name, parent }, ...flat(children, id)])
		return { folders: flat(structured, null) }
	}

	if (body.op === "r2_upload") {
		// a URL the page uploads straight to, so neither the secret nor the file passes through here
		const field = await r2_field(editor, body.component, body.field)
		const { url } = (await r2(site, editor, field, "assets/upload-url", { method: "POST" })) as {
			url: string
		}
		return { url }
	}

	if (body.op === "comments") {
		// comments live in moxy, for the whole space; this passes them on as this person
		const { op: _, do: action, ...rest } = body as Record<string, unknown>
		if (typeof action !== "string" || JSON.stringify(rest).length > 20_000)
			throw new EditorError(400, "Unknown change")
		return editor.broker("/apps/editor/comments", { ...rest, op: action, site: site.origin })
	}

	if (body.op === "ai") {
		// alt text and rewrites, on moxy's Workers AI
		const { op: _, do: action, ...rest } = body as Record<string, unknown>
		if ((action !== "alt" && action !== "rewrite") || JSON.stringify(rest).length > 10_000)
			throw new EditorError(400, "Unknown change")
		return editor.broker("/apps/editor/ai", { ...rest, op: action, site: site.origin })
	}

	if (body.op === "new_page") {
		// where a new page can go, and what it can be
		type Folder = { id: number; name: string; full_slug: string }
		const all_folders = async () => {
			const folders: Array<Folder> = []
			for (let page = 1; page <= 10; page++) {
				const { stories } = await editor.mapi<{ stories: Array<Folder> }>(
					`/stories/?folder_only=1&per_page=100&page=${page}`
				)
				folders.push(...stories)
				if (stories.length < 100) break
			}
			return folders
		}
		const [folders, components] = await Promise.all([all_folders(), components_of(editor)])
		return {
			// Storyblok won't sort folders by slug itself
			folders: folders
				.map(({ id, name, full_slug }) => ({ id, name, full_slug }))
				.sort((a, b) => a.full_slug.localeCompare(b.full_slug)),
			components: components
				.filter((c) => c.is_root)
				.map(({ name, display_name }) => ({ name, display_name: display_name || name })),
		}
	}

	if (body.op === "create_page") {
		const { name, slug, parent, component } = body
		if (!text(name, 200) || !name.trim() || !text(slug, 200) || !/^[a-z0-9][a-z0-9-]*$/.test(slug))
			throw new EditorError(
				400,
				"A page needs a name, and a slug of lowercase letters, numbers and dashes"
			)
		if (parent !== 0 && !id(parent)) throw new EditorError(400, "Unknown change")
		const chosen = (await components_of(editor)).find((c) => c.is_root && c.name === component)
		if (!chosen) throw new EditorError(400, "That isn’t a kind of page")
		const { story } = await editor
			.mapi<{ story: Summary }>("/stories/", {
				method: "POST",
				body: {
					story: { name: name.trim(), slug, parent_id: parent, content: fresh_blok(chosen) },
				},
			})
			.catch((e) => {
				// Storyblok's answer when the folder already has a page at that slug
				if (e instanceof EditorError && e.status === 422)
					throw new EditorError(409, "There’s already a page at that address: try another slug")
				throw e
			})
		return { story: summary(story) }
	}

	if (body.op === "share") {
		// who the site's draft is shared with, through moxy; the site is this one, whatever the page says
		const { op: _, do: action, ...rest } = body as Record<string, unknown>
		if (typeof action !== "string" || JSON.stringify(rest).length > 20_000)
			throw new EditorError(400, "Unknown change")
		return editor.broker("/apps/editor/share", { ...rest, op: action, site: site.origin })
	}

	if (body.op === "live") {
		// a minute's ticket for the page's multiplayer socket, so the handle itself never reaches the page
		// tied to where this page is served, which one sign-in may not be: localhost's ports share cookies
		return editor.broker<{ ticket: string; url: string }>("/apps/editor/live", {
			origin: site.origin,
		})
	}

	if (body.op === "changes") {
		// what Publish would send live, for each story the page shows
		const ids = body.stories
		if (!Array.isArray(ids) || ids.length > 20 || !ids.every(id))
			throw new EditorError(400, "Unknown change")
		const token = site.token
		const stories = await Promise.all(
			ids.map(async (story) => {
				const { story: draft } = await editor.mapi<{
					story: Summary & { content: Node; unpublished_changes?: boolean; updated_at?: string }
				}>(`/stories/${story}`)
				if (draft.published_at && !draft.unpublished_changes) return null
				let live: { content: Node; name?: string } | undefined
				if (draft.published_at && token) {
					const query = new URLSearchParams({ version: "published", token, cv: String(Date.now()) })
					const res = await fetch(`${editor.cdn}/v2/cdn/stories/${story}?${query}`).catch(
						() => null
					)
					if (res?.ok) live = ((await res.json()) as { story: typeof live }).story
				}
				// its name goes live with it too, which isn't in its content
				const renamed =
					live?.name && live.name !== draft.name
						? [{ uid: "name", component: "story_name", kind: "renamed", hint: draft.name }]
						: []
				return {
					...summary(draft),
					// without the live copy there's nothing to compare, so it says its changes in general
					changes: live ? [...renamed, ...differences(live.content, draft.content)] : null,
				}
			})
		)
		return { stories: stories.filter(Boolean) }
	}

	if (!id(body.story)) throw new EditorError(400, "Unknown change")

	if (body.op === "mux_set") {
		const { uid, field, asset } = body
		if (typeof uid !== "string" || !field_name(field) || !mux_id(asset))
			throw new EditorError(400, "Unknown change")
		const { story: current } = await editor.mapi<{ story: { content: Node } }>(
			`/stories/${body.story}`
		)
		const blok = find_blok(current.content, uid)
		if (!blok) throw new EditorError(404, "That block isn’t in the story any more")
		const secret = await mux_secret(editor, blok.component, field)
		// the asset comes from Mux, never the page
		const found = (await mux(site, secret, `video/v1/assets/${asset}`)) as MuxAsset
		const before = (blok[field] as { mux_video?: { id?: unknown } } | undefined)?.mux_video?.id
		blok[field] = video_of(found, blok[field])
		await editor.mapi(`/stories/${body.story}`, { method: "PUT", body: { story: current } })
		const undo = mux_id(before)
			? { op: "mux_set", story: body.story, uid, field, asset: before }
			: { op: "fields", story: body.story, uid, values: { [field]: null } }
		return { ok: true, undo }
	}

	if (body.op === "restore") {
		// puts a deleted blok back where it was, leaving everything changed since alone
		const { parent, field, index, blok } = body
		if (
			typeof parent !== "string" ||
			!field_name(field) ||
			!Number.isInteger(index) ||
			!blok ||
			typeof blok !== "object" ||
			typeof blok.component !== "string" ||
			typeof blok._uid !== "string"
		)
			throw new EditorError(400, "Unknown change")
		const kept = blok as Node & { _uid: string }
		const changed = await editor.patch(body.story, (content) => {
			if (find_blok(content, kept._uid)) return
			const place = place_for(content, parent, field)
			place.list.splice(Math.min(index as number, place.list.length), 0, kept)
		})
		return {
			ok: true,
			uid: kept._uid,
			// already there, so nothing for Undo to take away
			undo: changed ? { op: "remove", story: body.story, uid: kept._uid } : undefined,
		}
	}

	if (body.op === "content") {
		// a story's draft content in one go, for pages whose blocks the overlay can't read itself
		return { content: await content_of(editor, body.story) }
	}

	if (body.op === "story") {
		// for pages that don't `connect()`: the story's name and publish state, for the edit bar
		const { story } = await editor.mapi<{
			story: Summary & {
				updated_at: string
				content: Node
				last_author?: { id: number; friendly_name?: string } | null
			}
		}>(`/stories/${body.story}`)
		return {
			story: {
				...summary(story),
				updated_at: story.updated_at,
				content: { _uid: story.content._uid },
			},
			// whoever saved it last, so the page can tell someone else's change from its own
			by: story.last_author
				? { id: story.last_author.id, name: story.last_author.friendly_name ?? null }
				: null,
		}
	}

	if (body.op === "name") {
		if (!text(body.value, 255) || !body.value.trim())
			throw new EditorError(400, "A story needs a name")
		const { story } = await editor.mapi<{ story: Node }>(`/stories/${body.story}`)
		const before = story.name
		story.name = body.value.trim()
		// a story's name goes live with Publish, as Storyblok's own rename marks it; sent back as it was
		// read, the flag would say there's nothing to publish
		story.unpublished_changes = true
		await editor.mapi(`/stories/${body.story}`, { method: "PUT", body: { story } })
		return { ok: true, undo: { op: "name", story: body.story, value: before } }
	}

	if (body.op === "blok") {
		const uid = body.uid
		if (typeof uid !== "string") throw new EditorError(400, "Unknown change")
		const { story } = await editor.mapi<{ story: Summary & { content: Node } }>(
			`/stories/${body.story}`
		)
		const path = trail(story.content, uid)
		if (!path) throw new EditorError(404, "That block isn’t in the story any more")
		return {
			story: summary(story),
			blok: path[path.length - 1],
			trail: path.map(({ _uid, component }) => ({ uid: _uid, component })),
		}
	}

	if (body.op === "fields") {
		const { uid, values } = body
		if (typeof uid !== "string" || !values || typeof values !== "object" || Array.isArray(values))
			throw new EditorError(400, "Unknown change")
		const components = await components_of(editor)
		const resolve = async (asset: number) =>
			asset_of(await editor.mapi<ManagedAsset>(`/assets/${asset}`))
		const { story: current } = await editor.mapi<{ story: { content: Node } }>(
			`/stories/${body.story}`
		)
		const was = JSON.stringify(current.content)
		const blok = find_blok(current.content, uid)
		if (!blok) throw new EditorError(404, "That block isn’t in the story any more")
		const schema = components.find((c) => c.name === blok.component)?.schema ?? {}
		const before = Object.fromEntries(
			Object.keys(values).map((key) => [key, input_of(schema[key], blok[key])])
		)
		for (const [key, value] of Object.entries(values)) {
			const field = schema[key]
			if (!field || !field_name(key) || ["bloks", "tab", "section"].includes(field.type))
				throw new EditorError(400, `${key} can’t be changed here`)
			blok[key] = await normalise(
				field,
				value,
				blok[key],
				resolve,
				async (id) => summary((await editor.mapi<{ story: Summary }>(`/stories/${id}`)).story),
				async (field, id) => (await r2(site, editor, field, `assets/${id}`)) as R2Asset,
				async (field, id) => {
					const { forms, portal } = await hubspot_forms(editor, site, field)
					const form = forms.find((form) => form.id === id)
					if (!form) throw new EditorError(400, "That form isn’t in HubSpot any more")
					return { id: form.id, name: form.name, ...(portal && { portal }) }
				}
			)
		}
		if (JSON.stringify(current.content) === was) return { ok: true, blok }
		await editor.mapi(`/stories/${body.story}`, { method: "PUT", body: { story: current } })
		return { ok: true, blok, undo: { op: "fields", story: body.story, uid, values: before } }
	}

	if (body.op === "publish") {
		await editor.mapi(`/stories/${body.story}/publish`)
		return { ok: true }
	}

	if (body.op === "versions") {
		// the story's latest saves and publishes, newest first, with their content to look back through
		const { story_versions } = await editor.mapi<{ story_versions: Array<StoryVersion> }>(
			`/story_versions?${new URLSearchParams({ by_story_id: String(body.story), per_page: "25", show_content: "true" })}`
		)
		// Storyblok drops versions after a while, a day on some plans; moxy keeps them, and those go
		// after Storyblok's own, without their content, which is asked for as each is looked at.
		// Without a moxy that has them, the history is Storyblok's alone
		const { versions: kept } = await editor
			.broker<{ versions: Array<Kept> }>(HISTORY, { op: "list", story: body.story })
			.catch(() => ({ versions: [] as Array<Kept> }))
		const own = new Set(story_versions.map((version) => version.id))
		const oldest = story_versions.at(-1)?.created_at ?? ""
		return {
			versions: [
				...story_versions.map(({ id, created_at, status, user, content }) => ({
					id,
					created_at,
					status,
					by: typeof user === "string" ? user : null,
					content: content ?? null,
				})),
				...kept
					.filter((version) => !own.has(version.id) && (!oldest || version.created_at < oldest))
					.map((version) => ({ ...version, content: null })),
			],
		}
	}

	if (body.op === "version") {
		// one kept version's content, as Page history comes to it
		if (!id(body.story)) throw new EditorError(400, "Unknown change")
		return { content: await kept_content(editor, body.story, body.archived) }
	}

	if (body.op === "revert") {
		// back to an earlier version, as a draft; undone by going back to the version it replaced
		// a kept version is known by its name with moxy; one recovered from a backup has no Storyblok id
		const { version, archived } = body
		if (archived === undefined && !id(version)) throw new EditorError(400, "Unknown change")
		const [content, latest] = await Promise.all([
			archived === undefined && id(version)
				? version_content(editor, body.story, version)
				: kept_content(editor, body.story, archived),
			editor
				.mapi<{ story_versions: Array<StoryVersion> }>(
					`/story_versions?${new URLSearchParams({ by_story_id: String(body.story), per_page: "1" })}`
				)
				.then(({ story_versions }) => story_versions[0]?.id),
		])
		const { story: current } = await editor.mapi<{ story: { content: Node } }>(
			`/stories/${body.story}`
		)
		current.content = content
		await editor.mapi(`/stories/${body.story}`, { method: "PUT", body: { story: current } })
		return {
			ok: true,
			undo:
				latest && latest !== body.version
					? { op: "revert", story: body.story, version: latest }
					: undefined,
		}
	}

	if (
		body.op === "blocks" ||
		body.op === "move" ||
		body.op === "remove" ||
		body.op === "duplicate" ||
		body.op === "insert"
	) {
		const { uid } = body
		if (typeof uid !== "string" || !uid) throw new EditorError(400, "Unknown change")
		const story = body.story

		if (body.op === "blocks") {
			const place = place_for(await content_of(editor, story), uid, body.field)
			const { choices, full } = await rules(editor, place)
			return {
				full,
				components: choices.map(({ name, display_name }) => ({
					name,
					display_name: display_name || name,
				})),
			}
		}

		if (body.op === "move") {
			// a step up or down, or, dragged, to a place among its siblings
			const { by, to: place } = body
			if (by !== undefined ? by !== 1 && by !== -1 : !Number.isInteger(place))
				throw new EditorError(400, "Unknown change")
			let from: number | undefined
			await editor.patch(story, (content) => {
				const { list, index } = place_of(content, uid)
				const to = by !== undefined ? index + by : place!
				if (to < 0 || to >= list.length || to === index) return
				list.splice(to, 0, ...list.splice(index, 1))
				from = index
			})
			return {
				ok: true,
				uid,
				undo: from !== undefined ? { op: "move", story, uid, to: from } : undefined,
			}
		}

		if (body.op === "remove") {
			let undo: Record<string, unknown> | undefined
			await editor.patch(story, (content) => {
				const { parent, field, list, index } = place_of(content, uid)
				const [blok] = list.splice(index, 1)
				// where it was, for the page's Undo; a richtext embed has no blok to find it by
				if (typeof parent._uid === "string")
					undo = { op: "restore", story, parent: parent._uid, field, index, blok }
			})
			return { ok: true, undo }
		}

		const component = body.op === "insert" ? body.component : undefined
		if (body.op === "insert" && !field_name(component)) throw new EditorError(400, "Unknown change")
		// the schema check needs the story as it is now, so it runs inside the save
		const { story: current } = await editor.mapi<{ story: { content: Node } }>(`/stories/${story}`)
		const place =
			body.op === "insert"
				? place_for(current.content, uid, body.field)
				: place_of(current.content, uid)
		const { choices, full } = await rules(editor, place)
		if (full) throw new EditorError(400, "This list already has as many blocks as it can hold")

		let added: Node
		if (body.op === "duplicate") added = copy_blok(place.list[place.index])
		else {
			const chosen = choices.find((c) => c.name === component)
			if (!chosen) throw new EditorError(400, "That block can’t go here")
			added = fresh_blok(chosen)
		}
		place.list.splice(place.index + 1, 0, added)
		await editor.mapi(`/stories/${story}`, { method: "PUT", body: { story: current } })
		return { ok: true, uid: added._uid, undo: { op: "remove", story, uid: added._uid } }
	}

	if (body.op === "image") {
		const { uid, field, index, asset, alt, focus, path } = body
		if (
			typeof uid !== "string" ||
			!field_name(field) ||
			(index !== undefined && !Number.isInteger(index)) ||
			(path !== undefined && !is_path(path)) ||
			!id(asset) ||
			!text(alt, 1000) ||
			!text(focus, 40) ||
			(focus && !/^\d+x\d+:\d+x\d+$/.test(focus))
		)
			throw new EditorError(400, "Unknown change")

		// the asset's address comes from Storyblok, not the page, so a field can only point into the space
		const chosen = asset_of(await editor.mapi<ManagedAsset>(`/assets/${asset}`))
		let before: unknown
		let was: Node | undefined
		const changed = await editor.patch(body.story, (content) => {
			const blok = find_blok(content, uid)
			if (!blok) throw new EditorError(404, "That block isn’t in the story any more")
			const type = Array.isArray(blok[field]) ? "multiasset" : "asset"
			before = input_of({ type }, structuredClone(blok[field]))
			if (path) was = assets_in(blok[field]).find((found) => same_path(found.path, path))?.asset
			const value = {
				id: chosen.id,
				filename: chosen.filename,
				alt,
				title: chosen.title,
				copyright: chosen.copyright,
				focus,
				name: "",
			}
			if (!set_asset(blok, field, index, value, path))
				throw new EditorError(400, `${field} isn’t an image field`)
		})
		// one inside a plugin's value goes back the same way, as the rest of the value may have changed since
		const back =
			path && was && id(was.id)
				? {
						op: "image",
						story: body.story,
						uid,
						field,
						path,
						asset: was.id,
						alt: String(was.alt ?? ""),
						focus: String(was.focus ?? ""),
					}
				: path
					? undefined
					: { op: "fields", story: body.story, uid, values: { [field]: before } }
		return { ok: true, undo: changed ? back : undefined }
	}

	if (
		body.op !== "set" ||
		typeof body.uid !== "string" ||
		!field_name(body.field) ||
		!text(body.value, 20_000) ||
		(body.path !== undefined && !is_path(body.path))
	)
		throw new EditorError(400, "Unknown change")

	const { uid, field, value, path } = body
	const components = await components_of(editor)
	let before: unknown
	const changed = await editor.patch(body.story, (content) => {
		const blok = find_blok(content, uid)
		if (!blok) throw new EditorError(404, "That block isn’t in the story any more")
		// only what the schema says is text, so a typo'd or crafted field can't clobber anything else
		const schema = components.find((c) => c.name === blok.component)?.schema[field]
		before = input_of(schema, structuredClone(blok[field]))
		// a string in a plugin's value, into the value as it's saved now: only one that's already there
		if (path) {
			const next = schema?.type === "custom" && with_string(blok[field], path, value)
			if (!next) throw new EditorError(400, `${field} has no text there`)
			before = string_at(blok[field], path)
			blok[field] = next
		} else if (!schema || !is_text(schema) || !set_text(blok, field, value))
			throw new EditorError(400, `${field} isn’t a text field`)
		const longest = Number(schema.max_length)
		if (longest && value.length > longest)
			throw new EditorError(
				400,
				`${schema.display_name || field} takes up to ${longest} characters`
			)
	})
	return {
		ok: true,
		// a string in a plugin's value goes back the same way, as the rest of it may have changed since
		undo: !changed
			? undefined
			: path
				? { op: "set", story: body.story, uid, field, path, value: before }
				: { op: "fields", story: body.story, uid, values: { [field]: before } },
	}
}
