import { mount, unmount } from "svelte"
import BlockBar from "./block_bar.svelte"
import History from "./history.svelte"
import {
	bloks,
	call,
	check_live,
	connected_story,
	detected_story,
	on_navigate,
	page_blok,
	editor,
	kit,
	last_problem,
	block_place,
	preview_change,
	on_editing,
	on_saved,
	redo,
	refresh,
	send,
	set_editing,
	steps_saved,
	undo,
} from "./client.js"
import {
	allowed,
	assets_in,
	fields_at,
	find_blok,
	fresh_blok,
	is_plans,
	is_text,
	is_rich,
	rich_compact,
	is_r2_file,
	r2_summary,
	rich_images,
	type R2Asset,
	rich_supported,
	paragraphs,
	shows_rich,
	string_at,
	strings_of,
	text_of,
	with_paragraph,
	type Path,
	at_reading_line,
} from "./content.js"
import {
	enter,
	here,
	leave as leave_room,
	on_people,
	others,
	select as live_select,
	start as go_live,
} from "./live.js"
import { anchor_at } from "./anchor.js"
import { next_frame, page_origin } from "./page.js"
import type { Asset as Stored } from "./server.js"
import type { Inserts, RichField } from "./richtext.js"
import { show as show_presence } from "./presence.js"
import { share_text, type Surface } from "./together.js"

/*
 * The page side of editing, for someone signed in: one set of listeners for the whole document
 * rather than one per blok, so edit mode turns everything on and off in one place. A blok is
 * found from the element `attrs` marked, and its content from `bloks`; text and images match
 * their fields by what they show, so a site marks nothing up.
 *
 * Hovering a block outlines it; clicking selects it, which gives it the toolbar and opens its
 * settings. Until then the toolbar, one bar in one place, is for the block being read as the
 * page scrolls. Text and images inside edit where they are.
 */

type Blok = Record<string, unknown> & { _uid?: string; component?: string }
type Field = {
	type: string
	field_type?: string
	display_name?: string | null
	max_length?: number | string | null
	pos?: number
}
type Component = {
	name: string
	display_name: string | null
	is_nestable?: boolean
	component_group_uuid?: string | null
	internal_tag_ids?: Array<string | number> | null
	schema: Record<string, Field>
}

export type Target = { node: HTMLElement; story: number; uid: string; name: string }
export type Selection = { story: number; uid: string }

/** Where a piece of text comes from: a blok's field, or a story's own name */
type Source = (
	| {
			story: number
			uid: string
			field: string
			/** one paragraph of the field, as `paragraphs` counts them, shown on its own */
			paragraph?: number
			/** one string in a plugin's value, like a floor's name in a floor plans field */
			path?: Path
	  }
	| { story: number; name: true }
) & {
	multiline?: boolean
	max?: number
}

type Meta = { id?: string | number; uid?: string; name?: string }
/** Parsed once each: it's read for every block, over and over, as the page is looked through */
const metas = new Map<string, Meta>()
const meta = (node: Element): Meta => {
	const raw = (node as HTMLElement).dataset.blokC ?? "{}"
	let found = metas.get(raw)
	if (!found) {
		try {
			found = JSON.parse(raw) as Meta
		} catch {
			found = {}
		}
		metas.set(raw, found)
	}
	return found
}

const block_of = (el: Element | null) => el?.closest<HTMLElement>("[data-blok-c]") ?? null

/** Our own toolbars and panels, which edit mode leaves alone */
const ours = (el: Element | null) => !!el?.closest("[data-storyloco]")

/**
 * A blok the bar can act on; not a story's own root, which has nowhere to move. Sites that
 * don't mark their page's root still list its bloks, so those count by the page's story
 */
export function target_of(node: HTMLElement): Target | undefined {
	const { id, uid, name } = meta(node)
	if (!uid || !name) return
	const story = Number(id)
	const above = node.parentElement?.closest("[data-blok-c]")
	const nested = above && Number(meta(above).id) === story
	const page = editor.story
	const listed = !above && page?.id === story && page.uid !== uid
	if (!nested && !listed) return
	return { node, story, uid, name }
}

/** The block a block sits in, when that's a block of the same story too */
function parent_of(target: Target) {
	const above = target.node.parentElement?.closest<HTMLElement>("[data-blok-c]")
	return above ? target_of(above) : undefined
}

/** Each block's element by its `_uid`, gathered once a frame rather than on every look-up */
let by_uid: Map<string, HTMLElement> | null = null
/** The element showing the blok with this `_uid`, once the page has caught up with a change */
export function element_of(uid: string) {
	let node = by_uid?.get(uid)
	if (node?.isConnected) return node
	if (!by_uid || node) {
		by_uid = new Map()
		for (const el of document.querySelectorAll<HTMLElement>("[data-blok-c]")) {
			const at = meta(el).uid
			if (at && !by_uid.has(at)) by_uid.set(at, el)
		}
		requestAnimationFrame(() => (by_uid = null))
		node = by_uid.get(uid)
	}
	return node
}

export const find = (uid: string) => {
	const node = element_of(uid)
	return node && target_of(node)
}

// --- each block's content

/*
 * Background lookups, two at a time: hovering a menu full of links would otherwise ask the
 * Management API about every one at once, past its rate limit
 */
let running = 0
const waiting: Array<() => void> = []
async function queued<T>(task: () => Promise<T>): Promise<T> {
	if (running >= 2) await new Promise<void>((go) => waiting.push(go))
	running++
	try {
		return await task()
	} finally {
		running--
		waiting.shift()?.()
	}
}

let fetched = new Map<number, Promise<Blok | undefined>>()

/** A story's draft content, asked of the server once for all its blocks; a failure is asked again next time */
/** Story content already here, by story id, for drawing the settings without waiting */
const known = new Map<number, Blok>()

function content_for(story: number) {
	let found = fetched.get(story)
	if (!found) {
		found = queued(() => call<{ content: Blok }>({ op: "content", story }))
			.then(({ content }) => (known.set(story, content), content))
			.catch(() => {
				fetched.delete(story)
				return undefined
			})
		fetched.set(story, found)
	}
	return found
}

/**
 * A block's content: what `attrs` noted against its element, or else the page's own story
 * (so blocks marked with Storyblok's `storyblokEditable` work too), or else its story's
 * content from the server, for stories the page didn't connect, like a layout's header
 */
async function blok_for(node: HTMLElement | null): Promise<Blok | undefined> {
	if (!node) return
	// a stand-in's blok is read from its block's content as it is now, so a save can't leave it behind;
	// the page's own, with no block around it, is the page's story, as below
	const holder = inferred.has(node) ? block_of(node.parentElement) : null
	if (holder) {
		const around = await blok_for(holder)
		const { uid } = meta(node)
		return around && uid ? (find_blok(around, uid) as Blok | undefined) : undefined
	}
	const own = bloks.get(node) as Blok | undefined
	if (own) return own
	const { id, uid } = meta(node)
	if (!uid) return
	const local = page_blok(uid) as Blok | undefined
	if (local) return local
	const content = await content_for(Number(id))
	return content ? (find_blok(content, uid) as Blok | undefined) : undefined
}

// --- the schema, so only text fields are offered as text

let schema: Promise<Map<string, Component>> | undefined
let components = new Map<string, Component>()

export function load_schema() {
	return (schema ??= call<{ components: Array<Component> }>({ op: "schema" })
		.then(({ components: list }) => (components = new Map(list.map((c) => [c.name, c]))))
		.catch((e) => {
			schema = undefined
			throw e
		}))
}

export const label_of = (name: string) => {
	const given = components.get(name)?.display_name
	if (given) return given
	const words = name.replace(/[_-]+/g, " ").trim()
	return words.charAt(0).toUpperCase() + words.slice(1)
}

/** The field, when it shows as plain text on the page, by the blok's schema */
function text_field(blok: Blok, key: string) {
	const field = components.get(blok.component ?? "")?.schema[key]
	return is_text(field) ? field : undefined
}

// --- stories the page links to, like cards listing the latest articles

type Linked = { id: number; uuid: string; name: string; full_slug: string; content: Blok }
const linked = new Map<string, Promise<Linked | null>>()

/** The story a same-site link goes to, fetched once and kept until it's changed */
function story_at(link: Element | null): Promise<Linked | null> | undefined {
	if (!(link instanceof HTMLAnchorElement)) return
	const url = new URL(link.href, location.href)
	if (url.origin !== location.origin) return
	const path = url.pathname.replace(/^\/+|\/+$/g, "")
	if (!path || path.startsWith("__storyloco")) return
	let story = linked.get(path)
	if (!story) {
		story = queued(() => call<{ story: Linked | null }>({ op: "linked", path }))
			.then(({ story }) => (story && known.set(story.id, story.content), story))
			.catch(() => null)
		linked.set(path, story)
	}
	return story
}

/**
 * The link of the item this text is in, when the text isn't in it, like a card whose only link is
 * its button: the one link to another page in the nearest element around the text that has any,
 * and none once that element holds links to several, as a list of cards does
 */
function item_link(node: Element, block: Element | null | undefined) {
	for (let at = node.parentElement; at && at !== block; at = at.parentElement) {
		const paths = new Set<string>()
		let link: HTMLAnchorElement | undefined
		for (const a of at.querySelectorAll<HTMLAnchorElement>("a[href]")) {
			const url = new URL(a.href, location.href)
			if (url.origin !== location.origin || url.pathname === location.pathname) continue
			paths.add(url.pathname)
			link = a
		}
		if (paths.size > 1) return null
		if (link) return link
	}
	return null
}

/** A story changed through this page; its linked copy is stale */
function forget(story: number) {
	for (const [path, promise] of linked)
		promise.then((found) => found?.id === story && linked.delete(path))
}

/** Every blok in some content, the root included */
function* each_blok(value: unknown): Generator<Blok> {
	if (!value || typeof value !== "object") return
	const node = value as Blok
	if (typeof node._uid === "string" && typeof node.component === "string") yield node
	for (const child of Object.values(value)) yield* each_blok(child)
}

/**
 * The bloks nested in a block with no element of their own, like a list's items when only the
 * list is marked: their text is the block's to edit
 */
const inner_bloks = (blok: Blok) =>
	[...own_bloks(blok)].filter((inner) => inner !== blok && !marked(inner._uid!))

/** A blok the site marked with `attrs`, rather than one only found from the text it shows */
function marked(uid: string) {
	const node = element_of(uid)
	return !!node && !inferred.has(node)
}

/** Elements standing in for nested bloks the site didn't mark, found from the text they show */
const inferred = new Set<HTMLElement>()

/** Every piece of text a blok and the bloks inside it hold */
const texts_of = (blok: Blok) =>
	new Set(
		[...own_bloks(blok)].flatMap((inner) =>
			Object.entries(inner)
				.filter(([key]) => !key.startsWith("_"))
				.map(([, value]) => loose(text_of(value) ?? ""))
				.filter(Boolean)
		)
	)

/** Whether every piece of text inside shows one of these */
function shows_only(el: Element, texts: Set<string>) {
	const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT)
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		const text = loose((node as Text).data)
		if (text && !texts.has(text)) return false
	}
	return true
}

/**
 * Text a nested blok holds, shown inside a block the site marked but not inside one of its own,
 * like a menu item's label in a marked header: the outermost element around it showing nothing
 * but that blok's text stands in for the blok, so it's selected, moved and named as one
 */
async function stand_in(node: HTMLElement, source: { story: number; uid: string }) {
	const block = block_of(node)
	if (!block || meta(block).uid === source.uid) return
	const around = await blok_for(block)
	const blok = around && (find_blok(around, source.uid) as Blok | undefined)
	if (!blok || blok === around || !node.isConnected || block_of(node) !== block) return
	const texts = texts_of(blok)
	let el = node
	for (
		let up = node.parentElement;
		up && up !== block && shows_only(up, texts);
		up = up.parentElement
	)
		el = up
	mark(el, source.story, blok)
}

/** Every stand-in unmarked, as the page changes under them */
function forget_stand_ins() {
	for (const node of inferred) {
		delete node.dataset.blokC
		if (node.hasAttribute("data-storyloco-tab")) {
			node.removeAttribute("tabindex")
			delete node.dataset.storylocoTab
		}
		if (node.hasAttribute("data-storyloco-label")) {
			node.removeAttribute("aria-label")
			delete node.dataset.storylocoLabel
		}
	}
	inferred.clear()
	by_uid = null
	swept = new WeakSet()
	regions = new WeakMap()
}

/** An element standing in for a blok the site didn't mark */
function mark(el: HTMLElement, story: number, blok: Blok) {
	el.dataset.blokC = JSON.stringify({ id: story, uid: blok._uid, name: blok.component })
	inferred.add(el)
	if (by_uid && !by_uid.has(blok._uid!)) by_uid.set(blok._uid!, el)
	if (active) prepare(true)
}

/**
 * Which of a blok's fields a region showing it shows, learned from the text only one field holds,
 * like a header showing the layout's header menu and a footer its footer menus
 */
let regions = new WeakMap<HTMLElement, Set<string>>()
function region_fields(region: HTMLElement, blok: Blok, story: number) {
	let fields = regions.get(region)
	if (fields) return fields
	fields = new Set()
	const candidates = [...own_bloks(blok)]
	const walker = document.createTreeWalker(region, NodeFilter.SHOW_TEXT)
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		const text = loose((node as Text).data)
		if (!text || ours(node.parentElement)) continue
		const only = matches(text, candidates, story)
		if (only.length === 1 && "uid" in only[0]) fields.add(top_field(blok, only[0]))
	}
	regions.set(region, fields)
	return fields
}

/** The field of `root` a source sits in: one of its own, or the one holding the blok it's in */
function top_field(root: Blok, source: { uid: string; field: string }) {
	if (source.uid === root._uid) return source.field
	for (const [key, value] of Object.entries(root))
		if (!key.startsWith("_") && [...own_bloks(value)].some((inner) => inner._uid === source.uid))
			return key
	return source.field
}

/** Like `each_blok`, but not into the stories a field links to, which are theirs to edit */
function* own_bloks(value: unknown): Generator<Blok> {
	if (!value || typeof value !== "object") return
	if ("uuid" in value && "content" in value) return
	const node = value as Blok
	if (typeof node._uid === "string" && typeof node.component === "string") yield node
	for (const child of Object.values(value)) yield* own_bloks(child)
}

/** Marks a site puts on the one item of several that's showing, like the open tab */
const ACTIVE =
	'[aria-selected="true"], [aria-current]:not([aria-current="false"]), [aria-pressed="true"], [aria-expanded="true"], .active, .selected, .current, .is-active'

/**
 * Of several bloks whose rich text is the same, with one of them showing, the one that is: the
 * only one whose other text, like its title in a row of tabs, shows marked as the active one
 */
function active_of(owners: Array<Rich>, block: HTMLElement) {
	if (owners.every(({ blok }) => blok === owners[0].blok)) return by_tab(owners, block)
	const texts_of = (blok: Blok) =>
		Object.entries(blok)
			.filter(([key, value]) => !key.startsWith("_") && typeof value === "string")
			.map(([, value]) => loose(value as string))
			.filter((text) => text.length > 1)
	// the element itself, or what it's in, a level or two up
	const lit = (el: HTMLElement) => {
		for (let at: HTMLElement | null = el, i = 0; at && i < 3; i++, at = at.parentElement)
			if (at.matches(ACTIVE)) return true
		return false
	}
	// each text's places, looked up once however many owners share it
	const places = new Map<string, Array<HTMLElement>>()
	const showing = (text: string) => {
		let found = places.get(text)
		if (!found)
			places.set(
				text,
				(found = [...block.querySelectorAll<HTMLElement>("*")].filter(
					(el) => loose(el.textContent ?? "") === text && !ours(el)
				))
			)
		return found
	}
	const active = owners.filter(({ blok }) =>
		texts_of(blok).some((text) => {
			const twins = owners.filter((owner) => texts_of(owner.blok).includes(text))
			if (twins.length === 1) return showing(text).some(lit)
			// the same text in several, like placeholder questions: each is where it shows, in order
			const outermost = showing(text).filter(
				(el, i, all) => !all.some((o) => o !== el && o.contains(el))
			)
			const el = outermost[twins.findIndex((owner) => owner.blok === blok)]
			return !!el && (lit(el) || !!el.querySelector(ACTIVE))
		})
	)
	return active.length === 1 ? active[0] : undefined
}

/**
 * Of one blok's fields with the same text, the one showing: where each of its fields with any text
 * has a tab, in the schema's order, like a page's sections under a row of them, the one whose tab
 * is active. A tab named for another of the fields, and they aren't in that order, so none
 */
function by_tab(owners: Array<Rich>, block: HTMLElement) {
	const blok = owners[0].blok
	const schema = components.get(String(blok.component))?.schema
	if (!schema) return
	const fields = rich_fields(blok)
		.filter((rich) => rich.blok === blok && rich_compact(rich.value))
		.sort((a, b) => (schema[a.field]?.pos ?? 0) - (schema[b.field]?.pos ?? 0))
	const named = fields.map(({ field }) => loose(schema[field]?.display_name || field).toLowerCase())
	for (const lit of block.querySelectorAll<HTMLElement>(ACTIVE)) {
		// a tab, not a link marked current, like a breadcrumb's last
		if (ours(lit) || block_of(lit) !== block || !lit.matches("button, [role=tab]")) continue
		const tabs = [...(lit.parentElement?.children ?? [])]
		if (tabs.length !== fields.length) continue
		const labels = tabs.map((tab) => loose(tab.textContent ?? "").toLowerCase())
		const misplaced = labels.some((label, i) =>
			named.some((name, j) => j !== i && name.length > 3 && label.includes(name))
		)
		if (misplaced) return
		const field = fields[tabs.indexOf(lit)].field
		return owners.find((owner) => owner.field === field)
	}
}

/** Which rich field an element shows, as the page is now: the only one, or the active of several the same */
async function rich_now(node: HTMLElement, block: HTMLElement, text = compact_text(node)) {
	const blok = await blok_for(block)
	if (!blok) return
	const found = rich_fields(blok).filter(({ value }) => shows_rich(text, rich_compact(value)))
	return found.length === 1 ? found[0] : found.length > 1 ? active_of(found, block) : undefined
}

/** A rich text field, and the blok it's in: the block's own, or one nested in it */
type Rich = { blok: Blok; field: string }

/** The rich text a block shows: its own fields, then its unmarked nested bloks' */
const rich_fields = (blok: Blok) =>
	[blok, ...inner_bloks(blok)].flatMap((owner) =>
		Object.entries(owner)
			.filter(([key, value]) => !key.startsWith("_") && is_rich(value) && rich_supported(value))
			.map(([field, value]) => ({ blok: owner, field, value }))
	)

/** The bloks embedded in these richtext values, which show inside the text they're in */
function embedded_in(values: Array<unknown>) {
	type Node = { type?: string; attrs?: { body?: Array<{ _uid?: string }> }; content?: Array<Node> }
	const uids = new Set<string>()
	const walk = (node: Node | null) => {
		if (!node || typeof node !== "object") return
		if (node.type === "blok")
			for (const { _uid } of node.attrs?.body ?? []) if (_uid) uids.add(_uid)
		node.content?.forEach(walk)
	}
	values.forEach((value) => walk(value as Node))
	return uids
}

/** Whether an element holds a blok that's not in the text, like the aside beside it */
const holds_blok = (node: Element, embedded: Set<string>) =>
	[...node.querySelectorAll("[data-blok-c]")].some((el) => !embedded.has(meta(el).uid ?? ""))

/** Spaces aside, as text shows on the page however the site wraps it */
const loose = (text: string) => text.replace(/\s+/g, " ").trim()

/** The one field among these bloks showing exactly this text, if only one does */
/**
 * Every field among these bloks showing exactly this text, or else every longer field one of whose
 * paragraphs it is, as a site shows a body a paragraph at a time
 */
function matches(text: string, candidates: Iterable<Blok>, story: number) {
	const found: Array<Source> = []
	const in_parts: Array<Source> = []
	for (const blok of candidates)
		for (const [key, value] of Object.entries(blok)) {
			// a floor plans field shows its names and sizes one at a time, each in a place of its own
			if (!key.startsWith("_") && is_plans(components.get(blok.component ?? "")?.schema[key]))
				for (const { path, text: shown } of strings_of(value))
					if (loose(shown) === text) found.push({ story, uid: blok._uid!, field: key, path })
			const field = !key.startsWith("_") && text_field(blok, key)
			const shown = field && text_of(value)
			if (!field || !shown) continue
			const source = {
				story,
				uid: blok._uid!,
				field: key,
				multiline: field.type !== "text" && field.type !== "custom",
				max: Number(field.max_length) || undefined,
			}
			if (loose(shown) === text) found.push(source)
			else if (source.multiline) {
				const parts = paragraphs(shown)
				const paragraph = parts.findIndex((part) => loose(part) === text)
				// it alone of them, so which paragraph is never a guess
				if (
					parts.length > 1 &&
					paragraph >= 0 &&
					parts.findLastIndex((part) => loose(part) === text) === paragraph
				)
					in_parts.push({ ...source, paragraph, max: undefined })
			}
		}
	return found.length ? found : in_parts
}

/**
 * Where on the page this text shows, in the order it does: each innermost element showing just
 * it, and text set straight into an element beside others
 */
function showing(scope: Element, text: string) {
	const out: Array<Node> = []
	const own = text.replace(/\s+/g, "")
	const walker = document.createTreeWalker(scope, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT)
	for (let node = walker.nextNode(); node; node = walker.nextNode()) {
		if (node instanceof Element) {
			// spaces aside first: it's kept for the frame, and most elements stop here
			if (compact_text(node) !== own || ours(node) || loose(node.textContent ?? "") !== text)
				continue
			if (![...node.children].some((child) => loose(child.textContent ?? "") === text))
				out.push(node)
		} else if (node instanceof Text && loose(node.data) === text) {
			if (loose(node.parentElement?.textContent ?? "") !== text) out.push(node)
		}
	}
	return out
}

/** The text a field's namesakes show, which a template sets near it: `hero_body` for `hero_action` */
function neighbours(blok: Blok, field: string, own: string) {
	const group = `${field.split("_")[0]}_`
	return Object.entries(blok).flatMap(([key, value]) => {
		if (key === field || !key.startsWith(group)) return []
		const shown = is_rich(value)
			? rich_compact(value)
			: text_field(blok, key) && text_of(value)?.replace(/\s+/g, "")
		return shown && shown.length > 3 && shown !== own && !shown.includes("\0") ? [shown] : []
	})
}

/**
 * Of the fields holding this text, those `shown` is, when the page shows it in several places: a
 * place's part of the page runs up to, and not including, what holds another place too
 */
function placed<T extends { uid: string; field: string } | { name: true }>(
	found: Array<T>,
	candidates: Array<Blok>,
	text: string,
	shown?: Node
) {
	if (!found.length || !shown) return found
	const scope = block_of(shown instanceof Element ? shown : shown.parentElement) ?? document.body
	const own = text.replace(/\s+/g, "")
	const all = compact_text(scope)
	if (all.indexOf(own) === all.lastIndexOf(own)) return found
	const places = showing(scope, text)
	const at = places.findIndex((place) => place.contains(shown) || shown.contains(place))
	if (places.length < 2 || at < 0) return found
	const sections = places.map((place) => {
		let section = place
		for (
			let up = section.parentNode;
			up && up !== scope && !places.some((other) => other !== place && up!.contains(other));
			up = up.parentNode
		)
			section = up
		return compact_text(section)
	})
	const beside = found.map((source) => {
		const blok = "uid" in source && candidates.find((one) => one._uid === source.uid)
		return blok && "field" in source ? neighbours(blok, source.field, own) : []
	})
	return fields_at(beside, sections, at).map((index) => found[index])
}

/**
 * The one field showing this text, or, when several hold the same and the page shows each once,
 * the one at the same place among them as `shown` is among the page's: fields in the content's
 * order, as a template mostly shows them
 */
function match(
	text: string,
	candidates: Array<Blok>,
	story: number,
	shown?: Node,
	near?: (source: Source) => boolean
) {
	let found = placed(matches(text, candidates, story), candidates, text, shown)
	// several fields hold it: the ones this part of the page shows, like the header's menu over the footer's
	if (found.length > 1 && near) {
		const here = found.filter(near)
		if (here.length) found = here
	}
	if (found.length === 1) return found[0]
	if (found.length < 2 || !shown) return
	const scope = block_of(shown instanceof Element ? shown : shown.parentElement) ?? document.body
	const places = showing(scope, text)
	return places.length === found.length ? found[places.indexOf(shown)] : undefined
}

/**
 * The stories a blok's fields hold, as the site resolved them: the page a link goes to, or the
 * stories a field relates it to, like a team's members. Not into them, which hold their own
 */
function* held_stories(value: unknown): Generator<Linked> {
	if (!value || typeof value !== "object") return
	const story = value as Partial<Linked>
	if (
		typeof story.id === "number" &&
		typeof story.uuid === "string" &&
		typeof story.name === "string"
	)
		return void (yield story as Linked)
	for (const child of Object.values(value)) yield* held_stories(child)
}

/**
 * Where text a block shows from a story it holds comes from, like a menu item named after its page
 * or a member's role in a list of them: found from what the site resolved, so it needs no link
 * around it, as a button that opens a menu has none. Several holding the same words, like two
 * members with one role, are each where they show, in order
 */
function held_source(text: string, blok: Blok, shown: Node): Source | undefined {
	const all = [...held_stories(blok)].flatMap((story) => linked_source(text, story) ?? [])
	const found = all.filter((a, i) => all.findIndex((b) => room_key(a) === room_key(b)) === i)
	if (found.length < 2) return found[0]
	const scope = block_of(shown instanceof Element ? shown : shown.parentElement) ?? document.body
	const places = showing(scope, text)
	return places.length === found.length ? found[places.indexOf(shown)] : undefined
}

/** Where text inside a link to another story comes from: its name, or one of its fields */
function linked_source(text: string, story: Linked): Source | undefined {
	if (loose(story.name) === text) return { story: story.id, name: true, max: 255 }
	const found = matches(text, each_blok(story.content), story.id)
	if (found.length < 2) return found[0]
	// a link shows a story's summary, as a card does: its own field over one a section of its page
	// shows, prefixed like `showcase_suptitle`, when both hold the same words
	const own = found.filter((source) => "field" in source && !source.field.includes("_"))
	return own.length === 1 ? own[0] : undefined
}

/** Where this text comes from: its blok's field first, then a story the link around it goes to, then the page's own story */
/**
 * Whether this is one line of rich text the page shows, from one of these bloks: a plain field
 * whose words happen to match it, like a suptitle matching a heading in a body, isn't where it's
 * from, even when which of several identical bodies it is can't be told
 */
function in_rich(shown: Node, owners: Array<Blok | undefined>) {
	const compacts = owners.flatMap((owner) => (owner ? riches_of(owner) : []))
	if (!compacts.length) return false
	const own = compact_text(shown)
	for (let at = shown.parentElement; at && !at.hasAttribute("data-blok-c"); at = at.parentElement) {
		const text = compact_text(at)
		if (text !== own && compacts.some((compact) => shows_rich(text, compact))) return true
	}
	return false
}

/*
 * A whole page's text is looked through for every piece of it as a block is first hovered, so
 * what that asks again and again is kept: a blok's rich text for a moment, as its content only
 * changes with a save, and each element's text, spaces aside, for the frame
 */
const rich_cache = new WeakMap<object, { at: number; compacts: Array<string> }>()
function riches_of(blok: Blok) {
	const kept = rich_cache.get(blok)
	if (kept && performance.now() - kept.at < 1000) return kept.compacts
	const compacts = rich_fields(blok)
		.map(({ value }) => rich_compact(value))
		.filter(Boolean)
	rich_cache.set(blok, { at: performance.now(), compacts })
	return compacts
}

let texts = new WeakMap<Node, string>()
let texts_frame = 0
function compact_text(node: Node) {
	if (!texts_frame)
		texts_frame = requestAnimationFrame(() => ((texts = new WeakMap()), (texts_frame = 0)))
	let text = texts.get(node)
	if (text === undefined) texts.set(node, (text = (node.textContent ?? "").replace(/\s+/g, "")))
	return text
}

async function source_of(
	node: HTMLElement,
	text: string,
	/** what shows the text, when it's not `node` itself, like loose text in it */
	shown: Node = node
): Promise<Source | undefined> {
	await load_schema()
	const block = block_of(node)
	const blok = await blok_for(block)
	const page = editor.story
	if (in_rich(shown, [blok, page?.uid ? page_blok(page.uid) : undefined])) return
	const id = block ? Number(meta(block).id) : 0
	const near = (source: Source) =>
		!!blok &&
		!!block &&
		"uid" in source &&
		region_fields(block, blok, id).has(top_field(blok, source))
	// the one field among the block's and its nested bloks' that this part of the page shows, before
	// the block's own fields win over its nested bloks', like a menu item over a footer heading
	const regional = () => {
		const inside = [blok!, ...inner_bloks(blok!)]
		const here = placed(matches(text, inside, id), inside, text, shown).filter(near)
		return here.length === 1 ? here[0] : undefined
	}
	const own =
		blok &&
		block &&
		(regional() ??
			match(text, [blok], id, shown, near) ??
			match(text, inner_bloks(blok), id, shown, near))
	if (own) return own
	const held = blok && held_source(text, blok, shown)
	if (held) return held
	const around = node.closest("a[href]")
	const story = await story_at(around ?? item_link(node, block))
	// text in a link is that story's; the one link near it may only be beside it, like a link in the
	// side of the page it titles
	const linked = story && linked_source(text, story)
	if (linked || (story && around)) return linked || undefined
	// outside every block, or in the page's own: a template showing the page's fields under names
	// of its own, or the page's name, like its title
	const at_root = !block || (page?.uid !== undefined && meta(block).uid === page.uid)
	if (!page || !at_root) return
	// a story the page didn't connect, and the overlay worked out, has its name but no content here
	if (loose(page.name) === text) return { story: page.id, name: true, max: 255 }
	const root = page.uid ? page_blok(page.uid) : undefined
	if (!root) return
	return match(text, [root], page.id, shown) ?? match(text, inner_bloks(root), page.id, shown)
}

// --- how it all looks on the page

/*
 * In a layer, so a site restyles any of it without fighting specificity: `[data-field]` and
 * `[data-rich]` for editable text, `[data-storyloco-hover]`, `-aimed` and `-selected` for blocks
 */
const STYLE = `[data-field],[data-rich]{cursor:text;pointer-events:auto;border-radius:2px;transition:opacity .2s;caret-color:var(--editor-accent,#05807f)}
[data-field]:focus,[data-storyloco=rich],[data-storyloco-field]{outline:1.5px solid color-mix(in srgb,var(--editor-accent,#05807f) 70%,transparent);outline-offset:4px}
[data-edit=saving]{opacity:.55}
[data-edit=error]{box-shadow:0 0 0 2px var(--editor-danger,#e5484d)}
[data-image]{outline:2px solid color-mix(in srgb,var(--editor-accent,#05807f) 60%,transparent);outline-offset:-2px}
[data-storyloco-hover],[data-storyloco-aimed]{outline:1px solid color-mix(in srgb,var(--editor-accent,#05807f) 70%,transparent);outline-offset:-1px}
[data-storyloco-selected]{outline:2px solid var(--editor-accent,#05807f)!important;outline-offset:-2px}
[data-blok-c][data-storyloco-empty]{min-block-size:3.5rem;background:repeating-linear-gradient(-45deg,transparent 0 8px,color-mix(in srgb,var(--editor-accent,#05807f) 6%,transparent) 8px 16px)}
[data-blok-c]:focus-visible{outline:2px solid var(--editor-accent,#05807f);outline-offset:-2px}
[data-storyloco-follow] a[href],[data-storyloco-follow] a[href] *{cursor:pointer}`

/* Outside the layer, so a site's reset can't unpin our own bits */
const OURS = `[data-storyloco=image]{position:absolute;transform:translateX(-100%);z-index:2147483000;animation:storyloco-in .16s ease-out}
[data-storyloco=image][hidden],[data-storyloco=image] [hidden]{display:none!important}
button.storyloco-image{display:grid;place-items:center;inline-size:2rem;block-size:2rem;padding:0;border:0;border-radius:.5rem;background:var(--editor-accent,#05807f);color:var(--editor-accent-ink,#fff);cursor:pointer;box-shadow:0 2px 8px rgb(0 0 0/.2)}
button.storyloco-image:focus-visible{outline:2px solid #fff;outline-offset:-4px}
button.storyloco-image svg{grid-area:1/1;transition:opacity .2s ease,rotate .2s ease,scale .2s ease}
button.storyloco-image .x,button.storyloco-image[aria-expanded=true] svg:not(.x){opacity:0;rotate:-90deg;scale:.5}
button.storyloco-image[aria-expanded=true] svg:not(.x){rotate:90deg}
button.storyloco-image[aria-expanded=true] .x{opacity:1;rotate:0deg;scale:1}
[data-storyloco=image] [role=menu]{position:absolute;inset:calc(100% + .375rem) 0 auto auto;display:grid;min-inline-size:9rem;padding:.25rem;border-radius:.625rem;background:var(--editor-bg,#fff);color:var(--editor-ink,#1b243f);box-shadow:0 0 0 1px var(--editor-line,rgb(27 36 63/.12)),0 8px 24px rgb(0 0 0/.18);animation:storyloco-in .12s ease-out}
[data-storyloco=image] [role=menuitem]{all:unset;cursor:pointer;padding:.4375rem .625rem;border-radius:.375rem;font:500 .8125rem/1.25 system-ui,sans-serif;white-space:nowrap}
[data-storyloco=image] [role=menuitem]:is(:hover,:focus-visible){background:color-mix(in srgb,currentColor 8%,transparent)}
[data-storyloco=image] [data-do=remove]{color:var(--editor-danger,#e5484d)}
[data-storyloco=drop]{position:fixed;z-index:2147482995;pointer-events:none;display:grid;place-items:center;box-sizing:border-box;padding:.75rem;border-radius:6px;background:color-mix(in srgb,var(--editor-accent,#05807f) 35%,rgb(0 0 0/.3));backdrop-filter:blur(2px);animation:storyloco-in .12s ease-out}
[data-storyloco=drop] .edge{position:absolute;inset:8px;inline-size:calc(100% - 16px);block-size:calc(100% - 16px);overflow:visible;fill:none;stroke:var(--editor-accent-ink,#fff);stroke-width:1.5;stroke-dasharray:6 7;stroke-linecap:round;opacity:.85;animation:storyloco-march .9s linear infinite}
@keyframes storyloco-march{to{stroke-dashoffset:-13}}
[data-storyloco=drop][hidden]{display:none}
[data-storyloco=drop] em{font-style:normal}
[data-storyloco=drop] span{display:flex;align-items:center;gap:.5rem;padding:.5rem .875rem;border-radius:999px;background:var(--editor-accent,#05807f);color:var(--editor-accent-ink,#fff);font:500 .8125rem/1.25 system-ui,sans-serif;letter-spacing:normal;box-shadow:0 4px 16px rgb(0 0 0/.25)}
[data-storyloco=drop][data-uploading] span{animation:storyloco-pulse .8s ease-in-out infinite alternate}
@keyframes storyloco-pulse{to{opacity:.55}}
[data-storyloco=field-ring]{position:absolute;z-index:2147482990;pointer-events:none;border-radius:4px;outline:1.5px solid color-mix(in srgb,var(--editor-accent,#05807f) 70%,transparent)}
@keyframes storyloco-in{from{opacity:0;translate:0 -2px}}
[data-storyloco-picked]{outline:2px solid var(--editor-accent,#05807f)!important;outline-offset:2px}
[data-storyloco=confirm]{position:fixed;z-index:2147483002;translate:-50% -50%;display:grid;gap:.75rem;box-sizing:border-box;inline-size:max-content;max-inline-size:calc(100vw - 2rem);padding:.875rem;border-radius:.875rem;color-scheme:light dark;backdrop-filter:blur(20px) saturate(1.8);background:linear-gradient(color-mix(in srgb,var(--editor-accent,#05807f) 9%,transparent),transparent 12rem),color-mix(in srgb,var(--editor-bg,#fff) 80%,transparent);box-shadow:0 0 0 1px var(--editor-line,rgb(27 36 63/.12)),0 12px 32px rgb(0 0 0/.22);color:var(--editor-ink,#1b243f);font:500 .8125rem/1.35 system-ui,sans-serif;animation:storyloco-confirm .22s cubic-bezier(.2,.8,.2,1)}
[data-storyloco=confirm] p{all:unset;display:block}
[data-storyloco=confirm] small{display:block;margin-block-start:.125rem;font-size:.75rem;font-weight:400;color:var(--editor-muted,#6b7280)}
[data-storyloco=confirm] div{display:flex;gap:.375rem;justify-content:flex-end}
[data-storyloco=confirm] button{all:unset;cursor:pointer;padding:.375rem .75rem;border-radius:.5rem;box-shadow:inset 0 0 0 1px var(--editor-line,rgb(27 36 63/.12))}
[data-storyloco=confirm] button:hover{background:color-mix(in srgb,var(--editor-ink,#1b243f) 7%,transparent)}
[data-storyloco=confirm] button[data-do=remove]{background:var(--editor-danger,#e5484d);box-shadow:none;color:#fff}
[data-storyloco=confirm] button[data-do=remove]:hover{background:color-mix(in srgb,var(--editor-danger,#e5484d) 88%,#000)}
[data-storyloco=confirm] button:focus-visible{outline:2px solid var(--editor-accent,#05807f);outline-offset:2px}
@keyframes storyloco-confirm{from{opacity:0;scale:.94}}
@media (prefers-reduced-motion:reduce){[data-storyloco],[data-storyloco] *{animation:none!important;transition-property:opacity!important}}`

function style() {
	if (document.getElementById("storyloco-editor-style")) return
	const tag = document.createElement("style")
	tag.id = "storyloco-editor-style"
	// first in <head>, so a site's own rules win without needing more specificity
	tag.textContent = `@layer storyloco{${STYLE}}${OURS}`
	document.head.prepend(tag)
}

// --- hovering: an outline

let hovered: HTMLElement | null = null

function hover(node: HTMLElement | null) {
	if (node === hovered) return
	hovered?.removeAttribute("data-storyloco-hover")
	hovered = node
	if (!node) return
	node.setAttribute("data-storyloco-hover", "")
	wire_all(node)
}

// --- text, edited where it is

/** An element's one child that matters, ignoring the comments and empty text a framework anchors its updates with */
function only_child(el: Node) {
	const nodes = [...el.childNodes].filter(
		// like the space a component leaves between its text and an icon it isn't showing
		(node) => node.nodeType !== Node.COMMENT_NODE && !(node instanceof Text && !node.data.trim())
	)
	return nodes.length === 1 ? nodes[0] : undefined
}

/** An element's text when that's all it holds */
const text_child = (el: Node) => {
	const child = only_child(el)
	return child instanceof Text ? child : undefined
}

/* The element holding just the text, reaching through wrappers like a heading around a span */
function holder(target: Element) {
	let node: Node | undefined = target
	for (let depth = 0; depth < 3 && node instanceof HTMLElement; depth++) {
		if (text_child(node)) return node
		node = only_child(node)
	}
}

/** Tags that only style a stretch of text, like an accent on a title's last words */
const INLINE = /^(SPAN|EM|STRONG|B|I|U|SMALL|MARK|SUB|SUP|BR|WBR)$/

/** An element showing one piece of text in inline parts, like `Title <span class="accent">words</span>` */
function inline_run(el: Element) {
	const parts = [...el.childNodes].filter(
		(node) => node.nodeType !== Node.COMMENT_NODE && !(node instanceof Text && !node.data.trim())
	)
	return (
		parts.length > 1 &&
		parts.every(
			(node) => node instanceof Text || (node instanceof Element && INLINE.test(node.tagName))
		) &&
		[...el.querySelectorAll("*")].every((inner) => INLINE.test(inner.tagName))
	)
}

/** The outermost run of inline text around, or just inside, what the pointer's on */
function run_at(el: Element) {
	let found: HTMLElement | null = null
	for (let at: Element | null = el, i = 0; at && i < 4 && !at.hasAttribute("data-blok-c"); i++) {
		if (inline_run(at)) found = at as HTMLElement
		at = at.parentElement
	}
	if (found) return found
	for (let at: Node | undefined = el, i = 0; at instanceof HTMLElement && i < 3; i++) {
		if (inline_run(at)) return at
		at = only_child(at)
	}
	return null
}

const wired = new Map<HTMLElement, () => void>()

/** Text on the page that others may type in too: joining it to watch, and leaving when they've gone */
const shareable = new Map<HTMLElement, { key: string; watch(): void; done(): void }>()

/** The room a field's text is typed in together in */
const room_key = (source: Source) => {
	if ("name" in source) return `${source.story}:name`
	const part = source.paragraph ?? source.path?.join(".")
	return `${source.story}:${source.uid}:${source.field}${part === undefined ? "" : `#${part}`}`
}

/**
 * The fields someone else is typing in right now, by what they've said they're in: everyone
 * watching a field is in its room too, so the room alone would keep watchers watching each other
 */
const typed_in = () =>
	others()
		.filter((p) => p.select?.field)
		.flatMap((p) => p.rooms.filter((key) => key.endsWith(`:${p.select!.uid}:${p.select!.field}`)))

/** Join the text others are typing in on this page, so it changes here as they type; leave once they stop */
function follow() {
	const busy = new Set(typed_in())
	for (const { key, watch, done } of shareable.values()) {
		if (busy.has(key)) watch()
		else done()
	}
	// text nobody here has hovered isn't ready to share yet: ready it, and it joins once it is
	for (const key of busy) {
		const uid = key.split(":")[1]
		const block = uid && uid !== "name" ? element_of(uid) : null
		if (block && ![...shareable.values()].some((s) => s.key === key)) wire_all(block)
	}
}

/** The field being typed in on the page, so selecting its block still says so to the others */
let typing_in: { uid: string; field: string } | null = null

/** The text in a text node, at a character `index` of all the text in `node` */
function text_at(node: Node, index: number) {
	const walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT)
	for (let at = walker.nextNode() as Text | null; at; at = walker.nextNode() as Text | null) {
		if (index <= at.length) return { node: at, offset: index }
		index -= at.length
	}
}

/**
 * What a field's text shows in: its one text node, or for a run in parts, something like one whose
 * text is all of theirs and which leaves them for the page to update, as it will once it reloads
 */
type Shows = { data: string }

function wire(node: HTMLElement, text: Shows, source: Source) {
	const key = room_key(source)
	let sharing: ReturnType<typeof share_text> | null = null

	/* Typing can replace the text node; put Svelte's own back so later updates still land */
	// the framework's comment anchors go back exactly where they were, or its later updates go astray
	const original = [...node.childNodes]
	function settle(value: string) {
		text.data = value
		node.replaceChildren(...original)
	}

	const tidy = (raw: string) =>
		source.multiline
			? raw
					.replace(/[^\S\n]+/g, " ")
					.replace(/ *\n */g, "\n")
					.trim()
			: raw.replace(/\s+/g, " ").trim()

	const typing = () => document.activeElement === node

	/** Where the text shows: a copy while it's typed in, so Svelte's own node isn't changed under it */
	const surface: Surface = {
		typing,
		show(value, at) {
			if (!typing()) return void (text.data = value)
			node.textContent = value
			const spot = at === null ? null : text_at(node, Math.min(at, value.length))
			if (spot) getSelection()?.collapse(spot.node, spot.offset)
		},
		at() {
			const selection = getSelection()
			if (!typing() || !selection?.anchorNode || !node.contains(selection.anchorNode)) return null
			const range = document.createRange()
			range.selectNodeContents(node)
			range.setEnd(selection.anchorNode, selection.anchorOffset)
			return range.toString().length
		},
		spot(index) {
			const spot = text_at(node, index)
			if (!spot) return null
			const range = document.createRange()
			range.setStart(spot.node, spot.offset)
			const box = range.getClientRects()[0]
			if (box?.height) return box
			// a caret on its own has no box at the end of a line: take the edge of the character before it
			if (!spot.offset) return null
			range.setStart(spot.node, spot.offset - 1)
			range.setEnd(spot.node, spot.offset)
			const before = range.getClientRects()[0]
			return before ? new DOMRect(before.right, before.top, 0, before.height) : null
		},
	}

	/** The field as saved now, for a paragraph of it to go back into, or the string at its path */
	const saved = () =>
		"name" in source
			? Promise.resolve(undefined)
			: call<{ blok: Blok }>({ op: "blok", story: source.story, uid: source.uid }).then(
					({ blok }) =>
						source.path ? string_at(blok[source.field], source.path) : text_of(blok[source.field])
				)

	/** Saved while being typed in, so the page's data catches up once it's left */
	let behind = false
	async function persist(value: string, together = false) {
		node.dataset.edit = "saving"
		const part = "paragraph" in source ? source.paragraph : undefined
		// a paragraph goes back into the field as it is now, so one typed in elsewhere meanwhile stays
		// and isn't saved at all if that can't be read, or it would take the field's other paragraphs with it
		const now = part === undefined ? value : await saved().catch(() => undefined)
		const whole = part === undefined || now === undefined ? now : with_paragraph(now, part, value)
		const change =
			"name" in source
				? { op: "name", story: source.story, value }
				: {
						op: "set",
						story: source.story,
						uid: source.uid,
						field: source.field,
						// a string in a plugin's value goes into it as it's saved then, on the server
						path: source.path,
						value: whole,
					}
		const typing = document.activeElement === node
		if (
			whole !== undefined &&
			(await send(change, together ? "shared" : "change", { again: !typing }))
		) {
			if (typing) behind = true
			delete node.dataset.edit
			forget(source.story)
			return true
		}
		/* The text stays as typed, to try again */
		node.dataset.edit = "error"
		toast(last_problem() ?? "Couldn’t save that", {
			label: "Retry",
			run: () => persist(value, together),
		})
		return false
	}

	function share() {
		sharing ??= share_text(key, surface, {
			initial: text.data,
			tidy,
			save: persist,
			fresh:
				"name" in source
					? undefined
					: () =>
							saved().then((value) =>
								source.paragraph === undefined ? value : paragraphs(value ?? "")[source.paragraph]
							),
		})
	}

	async function unshare() {
		const was = sharing
		sharing = null
		await was?.stop()
	}

	function keydown(event: KeyboardEvent) {
		// Enter finishes a line of text; in a longer field it's a new line, and ⌘/Ctrl+Enter finishes
		const finish = event.key === "Enter" && (!source.multiline || event.metaKey || event.ctrlKey)
		if (finish || event.key === "Escape") {
			event.preventDefault()
			node.blur()
			return
		}
		// in a button, a space presses it rather than typing: typed here instead
		if (event.key === " " && node.closest("button")) {
			event.preventDefault()
			document.execCommand("insertText", false, " ")
		}
	}

	/* and the press a space makes as it's let go, in a button */
	const keyup = (event: KeyboardEvent) =>
		event.key === " " && node.closest("button") && event.preventDefault()

	function before(event: InputEvent) {
		const length = (node.textContent ?? "").length
		const adding = event.data?.length ?? (event.inputType.startsWith("insert") ? 1 : 0)
		if (source.max && adding && length + adding > source.max) {
			event.preventDefault()
			toast(`That field takes up to ${source.max} characters`)
		}
	}

	/* What the page showed, which can differ from the field, like a `{{phone}}` the site fills in */
	let shown: string | null = null
	const input = () => {
		shown = null
		sharing?.typed(node.textContent ?? "")
	}
	const moved = () => typing() && sharing?.moved()

	const focus = () => {
		shown = text.data
		node.replaceChildren(document.createTextNode(sharing?.value() ?? text.data))
		share()
		if ("uid" in source) {
			typing_in = { uid: source.uid, field: source.field }
			tell(typing_in)
		}
	}

	async function blur() {
		const value = tidy(source.multiline ? node.innerText : (node.textContent ?? ""))
		// left as it was: the page's own rendering of it, since nothing reloads to put that back
		settle(shown ?? value)
		aim()
		typing_in = null
		tell(selected ? { uid: selected.uid } : null)
		// with someone else still typing in it, it stays joined to watch; otherwise leaving saves what changed
		if (sharing && !typed_in().includes(key)) await unshare()
		if (behind) {
			behind = false
			await refresh()
		}
	}

	node.contentEditable = "plaintext-only"
	node.dataset.field = "name" in source ? "name" : source.field
	node.addEventListener("keydown", keydown)
	node.addEventListener("keyup", keyup)
	node.addEventListener("beforeinput", before)
	node.addEventListener("input", input)
	node.addEventListener("focus", focus)
	node.addEventListener("blur", blur)
	document.addEventListener("selectionchange", moved)
	shareable.set(node, {
		key,
		watch: share,
		done: () => !typing() && sharing && unshare(),
	})
	follow()

	wired.set(node, () => {
		node.removeEventListener("keydown", keydown)
		node.removeEventListener("keyup", keyup)
		node.removeEventListener("beforeinput", before)
		node.removeEventListener("input", input)
		node.removeEventListener("focus", focus)
		node.removeEventListener("blur", blur)
		document.removeEventListener("selectionchange", moved)
		node.removeAttribute("contenteditable")
		delete node.dataset.field
		shareable.delete(node)
		unshare()
		wired.delete(node)
	})
}

/** The text node, and the place in it, under a point */
function caret_at(x: number, y: number) {
	type Caret = { offsetNode: Node; offset: number }
	const doc = document as Document & { caretPositionFromPoint?(x: number, y: number): Caret | null }
	const caret = doc.caretPositionFromPoint?.(x, y)
	if (caret) return { node: caret.offsetNode, offset: caret.offset }
	const range = document.caretRangeFromPoint?.(x, y)
	return range ? { node: range.startContainer, offset: range.startOffset } : null
}

/**
 * Text set straight into an element beside others, like a subtitle beside a "Show more" button,
 * has no element of its own to type in. Pressed, a stand-in of ours takes its place while it's
 * typed in, with Svelte's own node emptied meanwhile and filled again after, still Svelte's
 */
async function edit_loose(event: PointerEvent) {
	// the press's own mousedown moves the focus, to the block, so typing starts once it's let go
	const released = new Promise<boolean>((done) => {
		addEventListener("pointerup", () => done(true), { once: true, capture: true })
		// a press that became a drag or a scroll, as one on a link can, isn't one to type in
		for (const type of ["dragstart", "pointercancel"])
			addEventListener(type, () => done(false), { once: true, capture: true })
		setTimeout(() => done(true), 1000)
	})
	const caret = caret_at(event.clientX, event.clientY)
	const text = caret?.node
	if (!(text instanceof Text) || !text.parentElement) return
	const parent = text.parentElement
	// its own text, or a run of parts that is a field, is typed in where it is
	if (text_child(parent) || wired.has(parent) || ours(parent)) return
	if (parent.closest("[data-field], [data-rich]")) return
	const kept = text.data
	const value = loose(kept)
	const source = value ? await source_of(parent, value, text) : undefined
	// found before the press is let go, so its click edits rather than presses a button round it
	const button = parent.closest("button")
	if (source && button) claimed.add(button)
	if (source && "uid" in source) stand_in(parent, source)
	if (!(await released) || !source || !active || !text.isConnected || text.data !== kept) return
	const stand = document.createElement("span")
	stand.textContent = kept
	text.before(stand)
	text.data = ""
	wire(
		stand,
		{
			get data() {
				return loose(stand.textContent ?? "")
			},
			set data(next) {
				text.data = next
			},
		},
		source
	)
	// after the field's own blur has put its text back on Svelte's node
	stand.addEventListener(
		"blur",
		() => {
			if (!text.data) text.data = kept
			stand.remove()
			setTimeout(() => wired.get(stand)?.(), 2000)
		},
		{ once: true }
	)
	stand.focus()
	const spot = text_at(stand, Math.min(caret?.offset ?? 0, stand.textContent?.length ?? 0))
	if (spot) getSelection()?.collapse(spot.node, spot.offset)
}

/** Buttons whose text a press is about to edit, so their click doesn't press them too */
const claimed = new WeakSet<Element>()

/** The text being typed in, in place */
const typing = () =>
	document.activeElement?.closest<HTMLElement>(
		"[data-field][contenteditable], [data-storyloco=rich]"
	) ?? null

/** The pointer wandering off doesn't close what holds the text being typed in, like a hover menu */
function stay(event: Event) {
	const field = active && typing()
	if (field && event.target instanceof Node && event.target.contains(field)) event.stopPropagation()
}

/** A press's look for loose text to type in, which its click waits for before selecting */
let loosening: Promise<void> | null = null

/** Make this element's text editable, if it shows a field */
function try_wire(node: HTMLElement) {
	const first = text_child(node)
	const run = !first && inline_run(node)
	if (wired.has(node) || (!first && !run) || ours(node)) return
	// a run whose parts are already someone's text is theirs
	if (run && [...wired.keys()].some((other) => node.contains(other))) return
	const text = loose(first ? first.data : (node.textContent ?? ""))
	if (!text) return
	const parts: Shows = {
		get data() {
			return loose(node.textContent ?? "")
		},
		set data(_) {},
	}
	source_of(node, text).then((source) => {
		if (!active || !source || wired.has(node)) return
		if (first ? text_child(node) === first : inline_run(node)) wire(node, first ?? parts, source)
		if ("uid" in source) stand_in(node, source)
	})
}

/**
 * Every piece of editable text in a block, found when it's first hovered, so the whole block
 * shows what can be changed rather than one piece at a time. Nested blocks look after their own.
 */
let swept = new WeakSet<HTMLElement>()
function wire_all(block: HTMLElement) {
	if (swept.has(block)) return
	swept.add(block)
	for (const el of block.querySelectorAll<HTMLElement>("*")) {
		if (block_of(el) !== block) continue
		if (text_child(el)) try_wire(el)
		else if (inline_run(el) && !(el.parentElement && inline_run(el.parentElement))) try_wire(el)
	}
	mark_riches(block)
}

const MEDIA = "img, picture, video, iframe, canvas, svg"

/**
 * Whether an element shows nothing, like an empty wrapper, so taking it in with some text hides
 * nothing. An image is never nothing, even at no size yet: one that's lazy has none until it loads,
 * and the block may be swept for its text before then.
 */
function blank(el: Element) {
	if (el.matches(MEDIA) || el.querySelector(MEDIA)) return false
	const box = el.getBoundingClientRect()
	return !box.width || !box.height
}

/**
 * Where richtext is edited from this element showing it: the outermost wrapper round it that shows
 * nothing more, so the editor takes the site's richtext container, but never an image beside the
 * text that has no words of its own to tell it apart. One of the field's own images is the field,
 * though, like a logo after "Welcome to": left out, it would show again beside the editor's copy
 */
function rich_wrapper(node: Element, block: Element, images: ReadonlyArray<string> = []) {
	const text = compact_text(node)
	let outer = node
	while (
		outer.parentElement &&
		outer.parentElement !== block &&
		compact_text(outer.parentElement) === text &&
		[...outer.parentElement.children].every(
			(child) => child === outer || blank(child) || shows_own(child, images)
		)
	)
		outer = outer.parentElement
	return outer as HTMLElement
}

/** Whether an element is just one of a richtext field's own images, at whatever size the site asks */
function shows_own(el: Element, images: ReadonlyArray<string>) {
	const img = el.matches("img")
		? el
		: el.children.length === 1
			? el.querySelector(":scope > img")
			: null
	const src = img?.getAttribute("src")
	return !!src && images.some((own) => src.startsWith(own))
}

/** The innermost element showing all of this one's text */
function innermost(el: HTMLElement) {
	const text = compact_text(el)
	for (;;) {
		const holding = [...el.children].filter((child) => compact_text(child) === text)
		if (holding.length !== 1) return el
		el = holding[0] as HTMLElement
	}
}

/** Each element of a run that shows a richtext field together, with the rest of the run */
const runs = new WeakMap<Element, Array<HTMLElement>>()

/**
 * The run of an element's children showing just this richtext, when no one element does, like a
 * body rendered straight into the container its title is in
 */
function run_showing(parent: Element, want: string) {
	const children = [...parent.children] as Array<HTMLElement>
	const texts = children.map(compact_text)
	for (let i = 0; i < children.length; i++) {
		if (!texts[i] || !want.startsWith(texts[i])) continue
		let joined = ""
		for (let j = i; j < children.length; j++) {
			joined += texts[j]
			if (joined === want) return j > i ? children.slice(i, j + 1) : undefined
			if (!want.startsWith(joined)) break
		}
	}
}

/**
 * The block's richtext, found from the outside in: the first element whose text, spaces aside,
 * is a richtext field's is the outermost wrapper showing it, and nothing inside needs a look
 */
async function mark_riches(block: HTMLElement) {
	const blok = await blok_for(block)
	const fields = blok ? rich_fields(blok) : []
	if (!fields.length) return
	const wanted = fields.map(({ value, ...rich }) => [rich_compact(value), rich] as const)
	const embedded = embedded_in(fields.map(({ value }) => value))
	const images = fields.flatMap(({ value }) => rich_images(value))
	// the outermost element showing each text, in order, so the same text in several fields pairs
	// up with where it shows, as `match` does
	const shown = new Map<string, Array<HTMLElement>>()
	let inside: Element | null = null
	for (const el of block.querySelectorAll<HTMLElement>("*")) {
		if (inside?.contains(el) || block_of(el) !== block) continue
		const text = (el.textContent ?? "").replace(/\s+/g, "")
		if (!text || holds_blok(el, embedded)) continue
		const compact = wanted.find(([want]) => shows_rich(text, want))?.[0]
		if (compact === undefined) continue
		shown.set(compact, [...(shown.get(compact) ?? []), rich_wrapper(innermost(el), block, images)])
		inside = el
	}
	// shown by no one element: a run of them, like a body beside its title, when only one field holds it
	for (const [want, rich] of wanted) {
		if (!want || want.includes("\0") || shown.has(want)) continue
		if (wanted.filter(([other]) => other === want).length > 1) continue
		for (const el of block.querySelectorAll<HTMLElement>("*")) {
			if (block_of(el) !== block) continue
			const run = run_showing(el, want)
			// a blok beside the run, like the title of the blok it's from, isn't in the way; one in it is
			if (!run || run.some((part) => holds_blok(part, embedded))) continue
			for (const part of run) {
				riches.set(part, rich)
				runs.set(part, run)
				part.dataset.rich = rich.field
			}
			break
		}
	}
	for (const [compact, els] of shown) {
		const owners = wanted.filter(([want]) => want === compact).map(([, rich]) => rich)
		// one shown of several the same, like a tab's body: the one whose tab is the active one
		const one = els.length === 1 && owners.length > 1 ? active_of(owners, block) : undefined
		if (one) {
			riches.set(els[0], one)
			els[0].dataset.rich = one.field
			continue
		}
		if (owners.length !== els.length) continue
		els.forEach((el, i) => {
			riches.set(el, owners[i])
			el.dataset.rich = owners[i].field
		})
	}
}

// --- images, replaced from the library or an upload

type Asset = {
	fieldtype?: string
	filename?: string | null
	alt?: string | null
	focus?: string | null
	id?: number | string | null
}
type Spot = {
	story: number
	uid: string
	field: string
	index?: number
	/** an image inside a plugin's value, like a floor's plan, which can be replaced but not taken out */
	path?: Path
	asset: Asset
	/** a multiasset field's images, for taking this one out */
	list?: Array<Asset>
	/** an R2 Assets field's: the block it's in, whose field says which bucket */
	r2?: string
}

/** An image URL's path without the image service's resizing, so a rendition matches its field */
const asset_path = (src: string) => {
	try {
		return new URL(src, location.href).pathname.split("/m/")[0]
	} catch {
		return ""
	}
}

/** The one asset field, or multiasset entry, among these bloks that this image shows */
function image_field(img: HTMLImageElement, candidates: Iterable<Blok>, story: number) {
	const path = asset_path(img.currentSrc || img.src)
	if (!path) return
	const found: Array<Spot> = []
	for (const blok of candidates)
		for (const [field, value] of Object.entries(blok)) {
			if (field.startsWith("_")) continue
			// a plugin's value, holding images of its own
			if (value && typeof value === "object" && !Array.isArray(value) && !("fieldtype" in value))
				for (const { path: at, asset } of assets_in(value))
					if (asset.filename && asset_path(String(asset.filename)) === path)
						found.push({ story, uid: blok._uid!, field, path: at, asset: asset as Asset })
			const list: Array<unknown> = Array.isArray(value) ? value : [value]
			list.forEach((item, i) => {
				const asset = item as Asset | null
				const r2 = is_r2_file(item)
				if (
					(asset?.fieldtype === "asset" || r2) &&
					asset?.filename &&
					asset_path(asset.filename) === path
				)
					found.push({
						story,
						uid: blok._uid!,
						field,
						index: Array.isArray(value) ? i : undefined,
						asset,
						list: Array.isArray(value) ? (value as Array<Asset>) : undefined,
						r2: r2 ? String(blok.component) : undefined,
					})
			})
		}
	return found.length === 1 ? found[0] : undefined
}

async function spot_of(img: HTMLImageElement): Promise<Spot | undefined> {
	const block = block_of(img)
	const blok = await blok_for(block)
	const id = block ? Number(meta(block).id) : 0
	const own = blok && block && image_field(img, [blok], id)
	if (own) return own
	// a nested blok's image, like a logo in a marked footer's list of them: the image stands in for it
	const nested = blok && block && image_field(img, inner_bloks(blok), id)
	if (nested) {
		const inner = find_blok(blok!, nested.uid) as Blok | undefined
		if (inner && img.isConnected && block_of(img) === block) mark(img, id, inner)
		return nested
	}
	// a story the block holds, like a member's photo in a list of them
	for (const story of blok ? held_stories(blok) : []) {
		const held = image_field(img, each_blok(story.content), story.id)
		if (held) return held
	}
	const story = await story_at(img.closest("a[href]"))
	return story ? image_field(img, each_blok(story.content), story.id) : undefined
}

let image_tools: HTMLDivElement | undefined
let offered: HTMLImageElement | undefined
/** The field the offered image is, so scrolling can keep its menu with it */
let offered_spot: Spot | undefined

function show_menu(open: boolean) {
	image_tools!.querySelector("[role=menu]")!.toggleAttribute("hidden", !open)
	image_tools!.querySelector("button")!.ariaExpanded = String(open)
}

function withdraw() {
	if (image_tools) {
		image_tools.hidden = true
		show_menu(false)
	}
	if (offered) delete offered.dataset.image
	offered = undefined
}

/** A file added to the library, from the picker or dropped on an image */
async function put(file: File, folder?: number) {
	const bitmap = file.type.startsWith("image/")
		? await createImageBitmap(file).catch(() => null)
		: null
	const signed = await call<{ asset: number; post_url: string; fields: Record<string, string> }>({
		op: "upload",
		filename: file.name,
		size: bitmap ? `${bitmap.width}x${bitmap.height}` : undefined,
		folder,
	})
	const form = new FormData()
	for (const [key, value] of Object.entries(signed.fields)) form.append(key, value)
	form.append("file", file)
	// Storyblok's bucket doesn't answer other sites, so the reply is opaque; finishing checks it landed
	await fetch(signed.post_url, { method: "POST", body: form, mode: "no-cors" })
	return (await call<{ asset: Stored }>({ op: "uploaded", asset: signed.asset })).asset
}

async function set_image(spot: Spot, choice: Omit<Choice, "filename">) {
	const { story, uid, field, index, path, list } = spot
	// an R2 Assets field takes which file and its alt and focus; the server finds the file in the bucket
	const chosen = { id: choice.asset, alt: choice.alt, focus: choice.focus }
	const sent = spot.r2
		? send({
				op: "fields",
				story,
				uid,
				values: {
					[field]: list
						? list.map((asset, i) =>
								i === index
									? chosen
									: { id: asset.id, alt: asset.alt ?? "", focus: asset.focus ?? "" }
							)
						: chosen,
				},
			})
		: send({ op: "image", story, uid, field, index, path, ...choice })
	if (!(await sent)) return last_problem()
	forget(story)
	return null
}

/** Where an R2 Assets field's files come from: its own bucket, through moxy */
type R2 = { component: string; field: string }
const r2_of = (spot: Spot): R2 | undefined =>
	spot.r2 ? { component: spot.r2, field: spot.field } : undefined

/** A file added to an R2 Assets field's bucket, sent straight to moxy by a URL the server asks for */
async function put_r2(r2: R2, file: File, folder?: number | string) {
	const { url } = await call<{ url: string }>({ op: "r2_upload", ...r2 })
	const form = new FormData()
	form.append("file", file)
	if (folder) form.append("folder_id", String(folder))
	const res = await fetch(url, { method: "POST", body: form })
	const body = (await res.json().catch(() => null)) as {
		data?: Array<R2Asset>
		error?: string
	} | null
	const added = body?.data?.[0]
	if (!res.ok || !added) throw new Error(body?.error ?? `Upload failed (${res.status})`)
	return r2_summary(added)
}

/** An image field emptied, or the one image taken out of a list of them */
async function remove_image({ story, uid, field, index, list }: Spot) {
	const value = list
		? list
				.filter((asset, i) => i !== index && asset.id)
				.map(({ id, alt, focus }) => ({ id, alt: alt ?? "", focus: focus ?? "" }))
		: null
	if (await send({ op: "fields", story, uid, values: { [field]: value } })) forget(story)
	else toast(last_problem() ?? "Couldn’t remove that image")
}

/** The image's menu over its corner, which stays while the pointer moves between the two */
function offer(img: HTMLImageElement, spot: Spot) {
	if (!image_tools) {
		image_tools = document.createElement("div")
		image_tools.dataset.storyloco = "image"
		image_tools.innerHTML = `<button type="button" class="storyloco-image" aria-label="Image" aria-haspopup="menu" aria-expanded="false"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="18" height="18" rx="2"/><circle cx="9" cy="9" r="2"/><path d="m21 15-3.1-3.1a2 2 0 0 0-2.8 0L6 21"/></svg><svg class="x" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.25" stroke-linecap="round" aria-hidden="true"><path d="M18 6 6 18M6 6l12 12"/></svg></button><div role="menu" hidden><button type="button" role="menuitem" data-do="replace">Replace image</button><button type="button" role="menuitem" data-do="remove">Remove image</button></div>`
		const [trigger, menu] = [
			image_tools.firstElementChild as HTMLButtonElement,
			image_tools.lastElementChild!,
		]
		trigger.addEventListener("click", (e) => {
			e.preventDefault()
			e.stopPropagation()
			const open = menu.hasAttribute("hidden")
			show_menu(open)
			if (open) (menu.firstElementChild as HTMLElement).focus()
		})
		// a click anywhere else closes the menu, leaving the button
		document.addEventListener(
			"pointerdown",
			(e) => !image_tools!.contains(e.target as Node) && show_menu(false),
			true
		)
		image_tools.addEventListener("keydown", (e) => e.key === "Escape" && withdraw())
		image_tools.addEventListener("pointerleave", (e) => e.relatedTarget !== offered && withdraw())
		// scrolling, it keeps to its image, which leaving the pointer takes it away as before; a
		// pointer still over the image moves without entering it again, so nothing else would bring it back
		addEventListener(
			"scroll",
			next_frame(() => {
				if (!offered || !offered_spot) return
				const box = offered.getBoundingClientRect()
				if (box.bottom < 0 || box.top > innerHeight) withdraw()
				else offer(offered, offered_spot)
			}),
			{ passive: true }
		)
		document.body.append(image_tools)
	}
	if (offered !== img) {
		withdraw()
		offered = img
		img.dataset.image = ""
		img.addEventListener(
			"pointerleave",
			(e) => !image_tools!.contains(e.relatedTarget as Node) && offered === img && withdraw(),
			{ once: true }
		)
	}
	offered_spot = spot
	const box = img.getBoundingClientRect()
	// its right edge, as it's shifted back by its own width
	const origin = page_origin()
	image_tools.style.top = `${Math.max(box.top, 0) + 8 - origin.top}px`
	image_tools.style.left = `${Math.min(box.right, innerWidth) - 8 - origin.left}px`
	const menu = image_tools.lastElementChild as HTMLElement
	menu.querySelector<HTMLButtonElement>("[data-do=remove]")!.hidden = !spot.asset.id || !!spot.path
	menu.onclick = (e) => {
		const chosen = (e.target as HTMLElement).closest<HTMLElement>("[data-do]")?.dataset.do
		if (!chosen) return
		e.preventDefault()
		e.stopPropagation()
		withdraw()
		if (chosen === "remove") remove_image(spot)
		else
			open_picker({
				current: spot.asset,
				r2: r2_of(spot),
				save: ({ asset, alt, focus }) => set_image(spot, { asset, alt, focus }),
			})
	}
	image_tools.hidden = false
}

/* An image clicked is picked, as text clicked has the caret: Backspace or Delete then takes it out, once that's confirmed */

let picked: { img: HTMLImageElement; spot: Spot } | undefined
let confirming: HTMLElement | undefined

function unpick() {
	picked?.img.removeAttribute("data-storyloco-picked")
	picked = undefined
	confirming?.remove()
	confirming = undefined
}

/** Pick the image clicked, if it's a field's and can be taken out; anything else clicked lets go of the last */
async function pick(el: Element) {
	unpick()
	if (!(el instanceof HTMLImageElement)) return
	const spot = await spot_of(el)
	if (!active || !el.isConnected || !spot?.asset.id || spot.path) return
	unpick()
	picked = { img: el, spot }
	el.setAttribute("data-storyloco-picked", "")
}

/** Ask before taking the picked image out, over the image itself: a key pressed by accident mustn't lose it */
function confirm_remove() {
	if (!picked || confirming) return
	const { img, spot } = picked
	const was = document.activeElement as HTMLElement | null
	const box = img.getBoundingClientRect()
	const ask = document.createElement("div")
	ask.dataset.storyloco = "confirm"
	ask.setAttribute("role", "alertdialog")
	ask.setAttribute("aria-label", "Remove this image?")
	ask.innerHTML = `<p>Remove this image?<small>Undo brings it back.</small></p><div><button type="button" data-do="cancel">Cancel</button><button type="button" data-do="remove">Remove</button></div>`
	// over the middle of as much of the image as shows, and within the window
	const middle = (from: number, to: number, size: number) =>
		Math.min(Math.max((Math.max(from, 0) + Math.min(to, size)) / 2, 80), size - 80)
	ask.style.left = `${middle(box.left, box.right, innerWidth)}px`
	ask.style.top = `${middle(box.top, box.bottom, innerHeight)}px`
	const close = () => {
		removeEventListener("pointerdown", outside, true)
		removeEventListener("scroll", close)
		ask.remove()
		if (confirming === ask) confirming = undefined
	}
	const outside = (e: Event) => !ask.contains(e.target as Node) && close()
	ask.addEventListener("click", (e) => {
		const chosen = (e.target as HTMLElement).closest<HTMLElement>("[data-do]")?.dataset.do
		if (!chosen) return
		close()
		if (chosen === "remove") {
			unpick()
			remove_image(spot)
		} else was?.focus?.()
	})
	ask.addEventListener("keydown", (e) => {
		e.stopPropagation()
		if (e.key === "Escape") {
			close()
			was?.focus?.()
		}
		// between the two, with nowhere else to go
		if (e.key === "Tab" || e.key.startsWith("Arrow")) {
			e.preventDefault()
			const other =
				document.activeElement === ask.querySelector("[data-do=remove]") ? "cancel" : "remove"
			ask.querySelector<HTMLElement>(`[data-do=${other}]`)!.focus()
		}
	})
	addEventListener("pointerdown", outside, true)
	addEventListener("scroll", close, { passive: true, once: true })
	document.body.append(ask)
	confirming = ask
	ask.querySelector<HTMLElement>("[data-do=remove]")!.focus()
}

/* A file dragged over an image while editing: the image takes it, uploaded to the library */

let target: HTMLImageElement | undefined
let lit: HTMLImageElement | undefined
let hint: HTMLDivElement | undefined
// looked up once per drag, as dragover fires many times a second
const drop_spots = new Map<HTMLImageElement, Promise<Spot | undefined>>()
const drop_spot = (img: HTMLImageElement) => {
	let spot = drop_spots.get(img)
	if (!spot) drop_spots.set(img, (spot = spot_of(img)))
	return spot
}

function image_under(event: DragEvent) {
	if (!active || !event.dataTransfer?.types.includes("Files")) return
	return document
		.elementsFromPoint(event.clientX, event.clientY)
		.find((el): el is HTMLImageElement => el instanceof HTMLImageElement && !ours(el))
}

/** Over the image a file would replace, saying so, and while it uploads */
function show_hint(img: HTMLImageElement, uploading = false) {
	if (!hint) {
		hint = document.createElement("div")
		hint.dataset.storyloco = "drop"
		hint.innerHTML = `<svg class="edge" aria-hidden="true"><rect width="100%" height="100%" rx="6"/></svg><span><svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 4v12m-5-5 5 5 5-5M4 20h16"/></svg><em></em></span>`
		document.body.append(hint)
	}
	const box = img.getBoundingClientRect()
	Object.assign(hint.style, {
		top: `${box.top}px`,
		left: `${box.left}px`,
		width: `${box.width}px`,
		height: `${box.height}px`,
	})
	hint.querySelector("em")!.textContent = uploading ? "Uploading…" : "Drop to replace"
	hint.toggleAttribute("data-uploading", uploading)
	hint.hidden = false
}

function drag_over(event: DragEvent) {
	const img = image_under(event)
	if (img !== target) {
		lit = undefined
		if (hint) hint.hidden = true
		target = img
		// only an image that's a field lights up to take it
		if (img)
			drop_spot(img).then((spot) => {
				if (!spot || target !== img) return
				lit = img
				show_hint(img)
			})
	}
	if (!img) return
	event.preventDefault()
	event.dataTransfer!.dropEffect = "copy"
	if (img === lit) show_hint(img)
}

function drag_end() {
	if (hint) hint.hidden = true
	target = lit = undefined
	drop_spots.clear()
}

async function dropped(event: DragEvent) {
	const img = image_under(event)
	const found = img && drop_spot(img)
	drag_end()
	if (!img) return
	event.preventDefault()
	const file = [...(event.dataTransfer?.files ?? [])].find((f) => f.type.startsWith("image/"))
	const spot = file && (await found)
	if (!spot) return
	show_hint(img, true)
	try {
		const r2 = r2_of(spot)
		const asset = r2 ? await put_r2(r2, file) : await put(file)
		const failed = await set_image(spot, { asset: asset.id, alt: asset.alt, focus: "" })
		if (failed) toast(failed)
	} catch (e) {
		toast(`${file.name} didn’t upload: ${(e as Error).message}`)
	} finally {
		hint!.hidden = true
	}
}

type Choice = { asset: number | string; alt: string; focus: string; filename: string }

/** The image picker, loaded only when someone opens it */
export async function open_picker({
	current,
	save,
	images = true,
	closed,
	r2,
}: {
	current: Asset
	save: (choice: Choice) => Promise<string | null>
	images?: boolean
	/** Hears it close, chosen or not */
	closed?: () => void
	/** An R2 Assets field's, whose files are in its own bucket rather than Storyblok's library */
	r2?: R2
}) {
	const { default: Picker } = await import("./image_picker.svelte")
	const picker = mount(Picker, {
		target: document.body,
		props: {
			current,
			images,
			list: (search: string, page: number, folder?: number | string) =>
				call({ op: r2 ? "r2_assets" : "assets", ...r2, search, page, folder }),
			folders: () => call({ op: r2 ? "r2_folders" : "folders", ...r2 }),
			// Storyblok's folders go by number, as its picker gives them
			put: (file: File, folder?: number | string) =>
				r2 ? put_r2(r2, file, folder) : put(file, folder as number | undefined),
			suggest: (url: string) =>
				call<{ alt: string }>({ op: "ai", do: "alt", url }).then(({ alt }) => alt),
			save,
			close: () => {
				unmount(picker)
				closed?.()
			},
		},
	})
}

/** What a richtext field can have put into it: an image from the library, and the bloks it allows */
export async function rich_inserts(field: Field | undefined): Promise<Inserts> {
	const components = [...(await load_schema()).values()]
	return {
		image: () =>
			new Promise((resolve) => {
				void open_picker({
					current: {},
					closed: () => resolve(null),
					save: async ({ asset, alt, filename }) => {
						// from Storyblok's library, so a number
						resolve({ src: filename, alt, id: asset as number })
						return null
					},
				})
			}),
		bloks: allowed(components, field).map((component) => ({
			label: component.display_name || component.name.replace(/_/g, " "),
			make: () => fresh_blok(component),
		})),
	}
}

// --- richtext, edited where it shows

/** The richtext field each element shows; its content is read fresh when editing starts */
const riches = new WeakMap<Element, Rich>()

/**
 * The element showing one of its blok's richtext fields: the nearest one around `el` whose
 * text, spaces aside, is the field's. Bloks of its own in the way, not ones embedded in the text,
 * or anything else, and it doesn't match, so only what can be edited whole is offered.
 */
async function rich_at(el: Element): Promise<HTMLElement | undefined> {
	const block = block_of(el)
	const blok = await blok_for(block)
	if (!block || !blok) return
	const fields = rich_fields(blok)
	if (!fields.length) return
	const embedded = embedded_in(fields.map(({ value }) => value))
	const images = fields.flatMap(({ value }) => rich_images(value))
	for (let node: Element | null = el; node && node !== block; node = node.parentElement) {
		if (riches.has(node)) return node as HTMLElement
		if (holds_blok(node, embedded)) return
		const text = (node.textContent ?? "").replace(/\s+/g, "")
		if (!text) continue
		const found = fields.filter(({ value }) => shows_rich(text, rich_compact(value)))
		// one of several the same, like a tab's body: the one whose tab is active
		const pick =
			found.length === 1 ? found[0] : found.length > 1 ? active_of(found, block) : undefined
		if (pick) {
			// from the text itself out, as it's marked on hover: an element holding it beside an image
			// that has no words, like a row with a picture, shows the same text but isn't it
			const outer = rich_wrapper(innermost(node as HTMLElement), block, images)
			// pressed beside the text rather than on it, it's the block that's meant
			if (!outer.contains(el)) return
			const { blok: owner, field } = pick
			riches.set(outer, { blok: owner, field })
			;(outer as HTMLElement).dataset.rich = field
			return outer as HTMLElement
		}
	}
	// shown by no one element but a run of them, like a body beside its title, as `mark_riches` finds
	// on hover: pressed after its marks have gone (a save clears them), the run it's pressed in
	for (let node = el.parentElement; node && block.contains(node); node = node.parentElement)
		for (const { value, ...rich } of fields) {
			const run = run_showing(node, rich_compact(value))
			const part = run?.find((each) => each.contains(el))
			if (!run || !part || run.some((each) => holds_blok(each, embedded))) continue
			for (const each of run) {
				riches.set(each, rich)
				runs.set(each, run)
				each.dataset.rich = rich.field
			}
			return part
		}
}

let editing_rich: (() => void) | null = null
/** The richtext the last press is in, as it's found */
let finding_rich: Promise<HTMLElement | undefined> | undefined

/**
 * A blok as it's saved, kept for a moment: rich text starts from what's saved rather than what
 * the page last showed, and waiting on that from the press is most of what makes it slow to open.
 * Asked for as the text is pointed at, it's mostly here by the time it's pressed
 */
const saved_bloks = new Map<string, { at: number; blok: Promise<Blok | undefined> }>()
function saved_blok(story: number, uid: string) {
	const key = `${story}:${uid}`
	const kept = saved_bloks.get(key)
	// ponytail: only this tab's saves clear it, so it's kept no longer than pointing at text and
	// pressing it takes; anyone else's save in that time is missed, as one a moment after would be
	if (kept && performance.now() - kept.at < 3000) return kept.blok
	const blok = call<{ blok: Blok }>({ op: "blok", story, uid })
		.then((found) => found.blok)
		.catch(() => undefined)
	saved_bloks.set(key, { at: performance.now(), blok })
	return blok
}

/** Rich text pointed at: its editor's code and its blok as saved, on their way before it's pressed */
function warm(node: HTMLElement) {
	const block = block_of(node)
	const uid = riches.get(node)?.blok._uid
	if (!block || !uid) return
	void import("./richtext.js").catch(() => null)
	void saved_blok(Number(meta(block).id), uid)
}

let warming: HTMLElement | undefined
let warm_soon: ReturnType<typeof setTimeout> | undefined

async function edit_rich(node: HTMLElement, at: { x: number; y: number }) {
	// taken before anything is awaited: one click arrives twice (pointer and click), and both would
	// otherwise get past this to open two editors on the one field
	if (editing_rich) return
	editing_rich = () => {}
	const block = block_of(node)
	// which of several identical bodies, like tabs', is the one showing can change as they switch,
	// and one element can show each in turn: what it was found showing, only while it still does
	const was = riches.get(node)
	// a run shows the field between them, so it's their text together that's the field's
	const run = runs.get(node)
	const text = run ? run.map(compact_text).join("") : compact_text(node)
	const still = was && shows_rich(text, rich_compact(was.blok[was.field]))
	const { blok, field } = (block && (await rich_now(node, block, text))) ?? (still ? was : {})
	if (!field || !block || !blok?._uid) return void (editing_rich = null)
	const source = { story: Number(meta(block).id), uid: blok._uid, field }
	const room = enter(room_key(source))
	// everything it waits on, at once rather than one after another
	const fetching = saved_blok(source.story, source.uid)
	const schemas = load_schema().catch(() => null)
	const [loaded, first] = await Promise.all([import("./richtext.js").catch(() => null), room.ready])
	// edit mode went off meanwhile, or the editor didn't load (say after a deploy): let go
	if (!loaded || !active) {
		editing_rich = null
		leave_room(room)
		if (!loaded) toast("Couldn’t open the text editor; try again")
		return
	}
	const { edit_in_place, holds, shared_doc } = loaded
	const schema = (await schemas)?.get(blok.component ?? "")?.schema[field]
	const inserting = rich_inserts(schema).catch(() => undefined)
	// the first one in starts it from what's saved, not what the page last showed
	const saved = first
		? ((await fetching)?.[field] as Record<string, unknown> | undefined)
		: undefined
	const inserts = await inserting
	if (!active) {
		editing_rich = null
		leave_room(room)
		return
	}
	const doc = saved ?? (blok[field] as Record<string, unknown>)
	// what's in the room already, or else what's saved, only if the editor can hold all of it
	const held = room.doc.getXmlFragment("rich").length ? shared_doc(room) : doc
	if (!holds(held)) {
		editing_rich = null
		leave_room(room)
		return void toast("This text has something in it the editor can’t take, so it’s left as it is")
	}

	// saves while it's open leave the page's data be; it catches up once, when the editing's done
	let open = true
	let behind = false
	async function save(value: unknown, together = false) {
		node.dataset.edit = "saving"
		const values = { [source.field]: value }
		const change = { op: "fields", story: source.story, uid: source.uid, values }
		const ok = await send(change, together ? "shared" : "change", { again: !open })
		// what was kept of it as saved is from before this
		saved_bloks.delete(`${source.story}:${source.uid}`)
		if (ok && open) behind = true
		delete node.dataset.edit
		if (ok)
			for (const el of run ?? [node]) {
				riches.delete(el)
				delete el.dataset.rich
			}
		else
			toast(last_problem() ?? "Couldn’t save that", {
				label: "Retry",
				run: () => send(change, together ? "shared" : "change"),
			})
		return Boolean(ok)
	}
	room.value = () => shared_doc(room)
	room.save = save

	tell({ uid: source.uid, field })
	editing_rich = edit_in_place(run ? run[0].parentElement! : node, doc, {
		run,
		at,
		field: schema as RichField | undefined,
		inserts,
		together: { room, seed: first && !room.doc.getXmlFragment("rich").length },
		end: () => {
			editing_rich = null
			aim()
			tell(selected ? { uid: selected.uid } : null)
			open = false
			// leaving saves what's unsaved when it's this browser's to save
			void leave_room(room).then(() => {
				if (behind) return refresh()
			})
		},
		save,
	})
	// what's saved: the stored text, or as the editor holds it once it has started the field, so an
	// untouched field isn't saved again just for how the editor writes it
	room.saved ??= first ? room.value() : doc
}

// --- the selected block: its toolbar, and its settings

let bar: {
	show(target: Target | null, chosen?: boolean): void
	aim_at(target: Target | null, chosen?: boolean, selecting?: boolean): void
	hide(): void
	/** Where every block is, and then each gliding from there to where a change left it */
	snapshot(): Map<string, DOMRect | null>
	glide(before: Map<string, DOMRect | null>): void
}

type Inspector = {
	open(selection: Selection, keyboard?: boolean): void
	typing(at: { uid: string; field: string } | null): void
	refresh(): void
	/** A block moved among its siblings: any list of them the settings show follows at once */
	moved(uid: string, by?: number, to?: number): void
	close(): void
	showing(): boolean
	toggle(keyboard?: boolean): void
}
let inspector: Promise<Inspector> | undefined

/** Where this person is, for the others, and for the settings, which mark the field typed in on the page */
function tell(at: { uid: string; field?: string } | null) {
	live_select(at)
	const field = at?.field
	inspector?.then((panel) => panel.typing(field ? { uid: at.uid, field } : null))
}

/**
 * What the settings can show straight away, from content the page already has: the blok, the
 * bloks it's inside as far as the page shows them, and the schema. The server's copy follows.
 */
function peek({ story, uid }: Selection) {
	if (!components.size) return
	const node = element_of(uid)
	const content = known.get(story)
	// an element can stand for two bloks, a block that shows another story and that story's own
	// root: only the one asked for will do, or the panel opens on the other's fields for a moment
	const marked = node && (bloks.get(node) as Blok | undefined)
	const blok =
		(marked?._uid === uid ? marked : undefined) ??
		(page_blok(uid) as Blok | undefined) ??
		(content && (find_blok(content, uid) as Blok | undefined))
	if (!blok?.component) return
	const trail: Array<{ uid: string; component: string }> = []
	for (let at = node?.parentElement?.closest<HTMLElement>("[data-blok-c]"); at;) {
		const { id, uid: above, name } = meta(at)
		if (Number(id) === story && above && name) trail.unshift({ uid: above, component: name })
		at = at.parentElement?.closest<HTMLElement>("[data-blok-c]")
	}
	// the story itself above a block at the top of it, as the server's copy will have it, so the
	// panel's header is its full height from the start rather than growing when that arrives
	if (!trail.length) {
		const root =
			(content?._uid ? content : undefined) ??
			(editor.story?.id === story && editor.story.uid
				? (page_blok(editor.story.uid) as Blok | undefined)
				: undefined)
		if (root?._uid && root.component && root._uid !== uid)
			trail.push({ uid: root._uid, component: root.component })
	}
	trail.push({ uid, component: blok.component })
	return { blok, trail, components }
}

/** Where the edit bar keeps the settings, handed over each time the bar draws it */
let slot: HTMLElement | undefined

export function dock(el: HTMLElement) {
	if (slot === el) return
	slot = el
	// drawn into the bar it replaced: drawn again here
	inspector?.then((panel) => unmount(panel as unknown as Record<string, unknown>)).catch(() => {})
	inspector = undefined
	if (active) inspect().catch(() => {})
}

/** The settings, opened or folded, from the edit bar's badge */
export function toggle_settings() {
	inspect()
		.then((panel) => panel.toggle())
		.catch(() => {})
}

function inspect() {
	const target = slot
	if (!target) return Promise.reject(new Error("storyloco/editor: no edit bar to show settings in"))
	return (inspector ??= import("./inspector.svelte")
		.then(
			({ default: Panel }) =>
				mount(Panel, {
					target,
					props: {
						select,
						highlight,
						picker: open_picker,
						inserts: rich_inserts,
						schema: load_schema,
						deleted,
						peek,
						gliding,
					},
				}) as unknown as Inspector
		)
		// a chunk that didn't load, say after a deploy, is tried again next time
		.catch((e) => {
			inspector = undefined
			throw e
		}))
}

/**
 * Where every block is now, for a change about to show at once; the function back is called once
 * it has, and each block glides from where it was to where the change left it
 */
function gliding() {
	const before = bar.snapshot()
	return async () => {
		// the site has redrawn within a frame or two
		for (let i = 0; i < 2; i++) await new Promise(requestAnimationFrame)
		bar.glide(before)
	}
}

let selected: Selection | null = null

/** Outline the blok with this `_uid` as the selected one, or none */
let told = ""

function highlight(uid: string | null) {
	for (const node of document.querySelectorAll("[data-storyloco-selected]"))
		node.removeAttribute("data-storyloco-selected")
	if (uid) element_of(uid)?.setAttribute("data-storyloco-selected", "")
	// the others outline it in this person's colour, and the field in it being typed in
	const field = typing_in?.uid === uid ? typing_in.field : undefined
	const telling = `${uid}:${field ?? ""}`
	if (telling !== told) tell(uid ? { uid, field } : null)
	told = telling
}

/** The page's own top-level block that the window is reading, which the toolbar offers until one is clicked */
function in_view() {
	const page = editor.story?.id
	return at_reading_line(
		[...document.querySelectorAll<HTMLElement>("[data-blok-c]")].flatMap((node) => {
			const target = target_of(node)
			if (!target || parent_of(target) || (page && target.story !== page)) return []
			const { top, bottom } = node.getBoundingClientRect()
			return bottom > top ? [{ target, top, bottom }] : []
		}),
		scrollY,
		document.documentElement.scrollHeight - innerHeight,
		innerHeight
	)?.target
}

/** Whether the schema's been asked for, so the toolbar first shows with a block's proper name */
let schema_asked = false

/** Point the toolbar: at the selected block while it's in the window, otherwise at the one being read */
function aim() {
	if (!schema_asked || !active || !editor.user) return
	const node = selected && element_of(selected.uid)
	const box = node?.getBoundingClientRect()
	const target = node && box && box.bottom > 0 && box.top < innerHeight && target_of(node)
	bar.aim_at((target || in_view()) ?? null, !!target, !!selected)
}

/**
 * Select a blok, or a story's root: outline it, pin its toolbar and open its settings.
 * From the keyboard, focus moves into the settings and comes back to the block after.
 */
export async function select(selection: Selection | null, keyboard = false) {
	const before = selected
	selected = selection
	highlight(selection?.uid ?? null)
	const node = selection && element_of(selection.uid)
	const target = node && target_of(node)
	if (target) bar.show(target, true)
	else aim()
	if (node) {
		// keep it clear of the settings, which take the lower part of a small screen
		// only when none of it would show: a tall block clicked partway down stays where it is
		const box = node.getBoundingClientRect()
		const room = innerWidth < 640 ? innerHeight * 0.35 : innerHeight
		if (box.bottom < 48 || box.top > room - 48)
			scrollTo({ top: scrollY + box.top - 96, behavior: keyboard ? "auto" : "smooth" })
	}
	const panel = await inspect().catch(() => null)
	if (!panel) return toast("Couldn’t open the block’s settings; try again")
	if (selection) panel.open(selection, keyboard)
	else {
		panel.close()
		if (keyboard && before) element_of(before.uid)?.focus()
	}
}

/** What a click picks: a card linking to another story picks that story, else the blok it's in */
async function selection_at(el: Element): Promise<Selection | undefined> {
	const block = block_of(el)
	const link = el.closest("a[href]")
	if (link && (!block || block.contains(link))) {
		const story = await story_at(link)
		// a link showing the story's name is a card for it, rather than a blok's own link
		if (story && link.textContent?.includes(story.name.trim()) && story.content._uid)
			return { story: story.id, uid: story.content._uid }
	}
	if (!block) return
	const { id, uid } = meta(block)
	return uid ? { story: Number(id), uid } : undefined
}

// --- a word after a change, with a way back

const TOAST = `[data-storyloco=toast]{position:fixed;left:50%;bottom:1.25rem;translate:-50% 0;z-index:2147483003;display:flex;align-items:center;gap:.75rem;max-inline-size:calc(100vw - 2rem);padding:.5rem .5rem .5rem .875rem;border-radius:999px;backdrop-filter:blur(20px) saturate(1.8);background:color-mix(in srgb,var(--editor-pill,var(--editor-ink,#1b243f)) 82%,transparent);color:#fff;font:500 .8125rem/1.25 system-ui,sans-serif;box-shadow:0 8px 24px rgb(0 0 0/.25);transition:opacity .2s,translate .2s}
[data-storyloco=toast][hidden]{display:flex;opacity:0;translate:-50% .75rem;pointer-events:none}
[data-storyloco=toast]:not(:has(button)){padding-inline-end:.875rem}
[data-storyloco=toast] button{all:unset;cursor:pointer;padding:.3rem .75rem;border-radius:999px;background:rgb(255 255 255/.14);white-space:nowrap}
[data-storyloco=toast] button:hover{background:rgb(255 255 255/.24)}
[data-storyloco=toast] button:focus-visible{outline:2px solid #fff;outline-offset:1px}`

let toast_el: HTMLElement | undefined
let toast_timer: ReturnType<typeof setTimeout> | undefined

const DOING: Record<string, string> = { Undo: "Undoing…", Redo: "Redoing…", Refresh: "Refreshing…" }

/** A short note at the foot of the page, with a way back or a retry when there is one */
export function toast(
	message: string,
	action?: { label: string; run: () => Promise<unknown> },
	lasts = action ? 7000 : 3000
) {
	if (!toast_el) {
		const tag = document.createElement("style")
		tag.textContent = TOAST
		document.head.append(tag)
		toast_el = document.createElement("div")
		toast_el.dataset.storyloco = "toast"
		toast_el.setAttribute("role", "status")
		toast_el.hidden = true
		document.body.append(toast_el)
	}
	const el = toast_el
	// they share a place at the foot of the page
	timeline?.hide()
	clearTimeout(toast_timer)
	const text = document.createElement("span")
	text.textContent = message
	el.replaceChildren(text)
	if (action) {
		const button = document.createElement("button")
		button.type = "button"
		button.textContent = action.label
		button.onclick = async () => {
			button.disabled = true
			text.textContent = DOING[action.label] ?? "Trying again…"
			await action.run()
			el.hidden = true
		}
		el.append(button)
	}
	requestAnimationFrame(() => (el.hidden = false))
	toast_timer = setTimeout(() => (el.hidden = true), lasts)
}

let timeline: { say(message: string, back: boolean): void; hide(): void } | undefined

/** Undo or redo the last change, showing where that leaves things among the changes made */
export async function step(back: boolean) {
	timeline ??= mount(History, {
		target: document.body,
		props: {
			go: async (back: boolean, times: number) => {
				for (let i = 0; i < times; i++) await step(back)
			},
		},
	}) as unknown as typeof timeline
	// the toolbar's only there once a block's been marked: without it, nothing to glide
	const before = bar?.snapshot()
	const label = await (back ? undo() : redo())
	if (toast_el) toast_el.hidden = true
	timeline!.say(
		label
			? `${back ? "Undid" : "Redid"} ${label}`
			: (last_problem() ?? (back ? "Nothing to undo" : "Nothing to redo")),
		back
	)
	if (!label) return
	// shown at once, and saved behind: said only if that goes wrong
	steps_saved().then(() => {
		const problem = last_problem()
		if (problem) toast(problem)
	})
	// the site has redrawn by the next frame: what moved glides to where it is now
	await new Promise(requestAnimationFrame)
	if (before) bar.glide(before)
}

/** Deleted, with a way back, from the toolbar or the settings alike */
export function deleted(name: string, _story: unknown, undoable: unknown, after?: () => void) {
	if (!undoable) return toast(`Deleted ${label_of(name)}`)
	toast(`Deleted ${label_of(name)}`, {
		label: "Undo",
		// the delete is the newest change, so it's the one an undo takes back
		run: async () => {
			await undo()
			// shown at once, and saved behind: what follows reads the story, so it waits for the save
			await steps_saved()
			after?.()
		},
	})
}

// --- the listeners

let active = false

function over(event: PointerEvent) {
	if (!active) return
	const el = event.target as Element
	if (ours(el)) return
	const block = block_of(el)
	// touch has no hover: a tap selects, and the settings carry what hovering would show
	const mouse = event.pointerType === "mouse"
	if (mouse) hover(block)

	if (el instanceof HTMLImageElement) {
		if (mouse) spot_of(el).then((spot) => active && spot && offer(el, spot))
		return
	}

	if (!editing_rich) {
		finding_rich = rich_at(el)
		// once the pointer's stayed on it a moment: one swept over on the way elsewhere isn't read
		void finding_rich.then((found) => {
			if (found === warming) return
			clearTimeout(warm_soon)
			warming = found
			if (found) warm_soon = setTimeout(() => active && warm(found), 120)
		})
	}

	// a held key means press what's there, as it follows a link
	const held = event.metaKey || event.ctrlKey || event.shiftKey || event.altKey
	// only the main button: another opens a link's menu, or the link in a new tab
	if (event.type === "pointerdown" && !event.button && !held && !wired.has(el as HTMLElement))
		loosening = edit_loose(event)
	const node = holder(el)
	const run = run_at(el)
	if (run && run !== node) try_wire(run)
	if (!node) return
	try_wire(node)
	// pressing a wrapper's padding edits the text inside it
	if (event.type === "pointerdown" && event.target !== node && wired.has(node))
		requestAnimationFrame(() => node.focus())
}

/** Go where a link goes, in this tab unless it opens another: through SvelteKit when it's this site */
function follow_link(link: HTMLAnchorElement) {
	const url = new URL(link.href, location.href)
	if (link.target === "_blank") return void open(url, "_blank", "noopener")
	if (url.origin !== location.origin || link.hasAttribute("download")) return location.assign(url)
	// SvelteKit 3's goto refuses a path that's no page of the site's, like a file it serves: a visitor's click loads it
	void kit()
		.goto(url.pathname + url.search + url.hash)
		.catch((error) => {
			if (!/navigation_route_missing/.test(`${error?.name} ${error?.message}`)) throw error
			location.assign(url)
		})
}

/** ⌥ or Alt held, which a click on a link follows: the pointer says so */
function held(event: KeyboardEvent | FocusEvent) {
	const on =
		"altKey" in event && event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey
	document.documentElement.toggleAttribute("data-storyloco-follow", active && on)
}

function click(event: MouseEvent) {
	if (!active) return
	// a slider that captured the pointer to drag gets the click itself, not what was under it
	const under = document.elementFromPoint(event.clientX, event.clientY)
	const target = event.target as Element
	const el = under && under !== target && target.contains(under) ? under : target
	if (ours(el)) return
	const block = block_of(el)
	const link = el.closest("a[href]")
	pick(el)
	if (!block) return
	// its text, or text its padding put in place to type in, rather than the control itself
	const typing_in = (control: Element) => {
		const field = typing()
		return (
			!!el.closest("[data-field], [data-rich]") ||
			claimed.has(control) ||
			(!!field && control.contains(field))
		)
	}
	// in edit mode a link inside content picks what it shows; ⌥ or Alt follows it, here, as a
	// visitor's click would, and with ⌘, Ctrl or ⇧ the browser does as it always does, like a new tab
	if (link && block.contains(link)) {
		if (event.altKey && !event.metaKey && !event.ctrlKey && !event.shiftKey) {
			event.preventDefault()
			event.stopPropagation()
			return follow_link(link as HTMLAnchorElement)
		}
		if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
		event.preventDefault()
		// nor does the site's own click run on text being typed in, like closing the menu it's in
		if (typing_in(link)) event.stopPropagation()
	}
	// so does a button's text, which is edited rather than pressed, like a tab's label
	const button = el.closest("button")
	if (button && block.contains(button) && typing_in(button)) {
		claimed.delete(button)
		if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return
		// a closed disclosure, like a question over its answer, opens too, so what it hides can be edited
		if (button.getAttribute("aria-expanded") !== "false") {
			event.preventDefault()
			event.stopPropagation()
		}
	}
	const rich = el.closest<HTMLElement>("[data-rich]")
	if (rich && riches.has(rich)) {
		event.preventDefault()
		edit_rich(rich, { x: event.clientX, y: event.clientY })
	} else {
		// the press is still finding what's there, as it can when the text has to be looked for: once it has
		const at = { x: event.clientX, y: event.clientY }
		finding_rich?.then((found) => found?.contains(el) && riches.has(found) && edit_rich(found, at))
	}
	const pending = loosening
	selection_at(el).then(async (s) => {
		await pending
		if (!s) return
		// typing in place leaves the focus in the text, so the block's selected without its settings
		// taking it; they follow along if open, and the toolbar is the block's as for any click. The
		// press may have just given text a stand-in to type in, which has the focus by now
		const typing =
			el.closest("[contenteditable]") || wired.has(document.activeElement as HTMLElement)
		if (rich || typing) {
			selected = s
			highlight(s.uid)
			aim()
			inspector?.then((panel) => panel.showing() && panel.open(s))
		} else select(s)
	})
}

function keydown(event: KeyboardEvent) {
	if (!active && event.key !== "e") return
	const el = event.target as HTMLElement | null
	const typing = el?.closest("input, textarea, select, [contenteditable]")
	const plain = !event.metaKey && !event.ctrlKey && !event.altKey
	if (event.defaultPrevented || typing) return
	// a dialog over the page, like the image picker, has the keys to itself: nothing behind it
	// starts a comment or folds the settings while it's open
	if (el?.closest?.("dialog:modal")) return

	if (event.key === "e" && plain && editor.user) {
		set_editing(!editor.editing)
		return
	}
	if (event.key === "c" && plain) {
		event.preventDefault()
		comment()
		return
	}
	// S opens the settings, or folds them back to a name
	if (event.key === "s" && plain) {
		event.preventDefault()
		inspector?.then((panel) => panel.toggle(true))
		return
	}
	// a picked image goes with Backspace or Delete, as selected text would, once that's confirmed
	if ((event.key === "Backspace" || event.key === "Delete") && plain && picked?.img.isConnected) {
		event.preventDefault()
		confirm_remove()
		return
	}
	// ⌘Z and ⇧⌘Z, or Ctrl+Z and Ctrl+Y, outside a field, where typing has its own undo
	const command = (event.metaKey || event.ctrlKey) && !event.altKey
	if (command && (event.key.toLowerCase() === "z" || event.key === "y")) {
		event.preventDefault()
		step(event.key.toLowerCase() === "z" && !event.shiftKey)
		return
	}
	// a focused block opens with Enter, like any other control
	const block = el?.matches?.("[data-blok-c]") ? el : null
	if (block && event.key === "Enter") {
		event.preventDefault()
		const { id, uid } = meta(block)
		if (uid) select({ story: Number(id), uid }, true)
		return
	}
	// Escape climbs out: to the block around the selected one, then to nothing
	if (event.key === "Escape") unpick()
	if (event.key === "Escape" && selected) {
		event.preventDefault()
		const node = element_of(selected.uid)
		const up = node && target_of(node) && parent_of(target_of(node)!)
		const keyboard = !!el?.closest("[data-storyloco], [data-blok-c]")
		select(up ? { story: up.story, uid: up.uid } : null, keyboard)
	}
}

/** Blocks take focus in edit mode, so the keyboard reaches each one; empty ones get room to be clicked */
function prepare(on: boolean) {
	for (const node of document.querySelectorAll<HTMLElement>("[data-blok-c]")) {
		if (on && !node.hasAttribute("tabindex")) {
			node.tabIndex = 0
			node.dataset.storylocoTab = ""
			// a site's own label stays; only an unlabelled block is named after its component
			if (!node.hasAttribute("aria-label")) {
				node.setAttribute("aria-label", `${label_of(meta(node).name ?? "")} block`)
				node.dataset.storylocoLabel = ""
			}
		}
		if (!on && node.hasAttribute("data-storyloco-tab")) {
			node.removeAttribute("tabindex")
			delete node.dataset.storylocoTab
			if (node.hasAttribute("data-storyloco-label")) {
				node.removeAttribute("aria-label")
				delete node.dataset.storylocoLabel
			}
		}
		if (on && node.offsetHeight < 8 && target_of(node)) node.dataset.storylocoEmpty = ""
		if (!on) delete node.dataset.storylocoEmpty
	}
}

let hide_presence: (() => void) | null = null

type Comments = { place(on?: boolean): void }
let comments: Promise<Comments> | undefined

/** Comments on the page, with their pins, while edit mode is on */
function show_comments() {
	return (comments ??= import("./comments.svelte").then(
		({ default: Panel }) =>
			mount(Panel, {
				target: document.body,
				props: {
					element_of,
					spot_at: (x: number, y: number) => {
						// what's under the point on the page itself, not a pin being dragged over it
						const under = document
							.elementsFromPoint(x, y)
							.find((el) => !el.closest("[data-storyloco]"))
						const block = block_of(under ?? null)
						const { id, uid } = block ? meta(block) : {}
						if (!block || !uid) return null
						const box = block.getBoundingClientRect()
						return {
							story: Number(id),
							uid,
							rx: (x - box.left) / box.width,
							ry: (y - box.top) / box.height,
							anchor: under ? anchor_at(block, under, x, y) : null,
						}
					},
					color_of: (user: string) =>
						String(editor.user?.id) === user
							? editor.here.color
							: (others().find((p) => String(p.user.id) === user)?.color ?? null),
				},
			}) as unknown as Comments
	))
}

type Tools = { open(view: string): Promise<void> }
let tools: Promise<Tools> | undefined

/** One of the editor's sheets: ⌘K, the page's history, a new page, a review, or a device preview */
export async function tool(
	view:
		| "palette"
		| "history"
		| "compare"
		| "new_page"
		| "review"
		| "share"
		| "verify"
		| "phone"
		| "tablet"
) {
	tools ??= import("./tools.svelte").then(
		({ default: Sheet }) =>
			mount(Sheet, {
				target: document.body,
				props: {
					blocks: () =>
						[...document.querySelectorAll<HTMLElement>("[data-blok-c]")]
							.map(target_of)
							.filter((target) => !!target)
							.map(({ story, uid, name }) => ({ story, uid, name })),
					pick: ({ story, uid }: { story: number; uid: string }) => {
						select({ story, uid })
						element_of(uid)?.scrollIntoView({ block: "center", behavior: "smooth" })
					},
					label: label_of,
					comment,
					accessibility,
				},
			}) as unknown as Tools
	)
	await load_schema().catch(() => {})
	await (await tools).open(view)
}

let checking_a11y: { close: () => void } | undefined

/** The accessibility check beside the page, or away again */
export async function accessibility() {
	if (checking_a11y) return checking_a11y.close()
	const { default: Panel } = await import("./a11y.svelte")
	await load_schema().catch(() => {})
	// after the waiting, so a second click while it was loading doesn't open a second one
	if (checking_a11y) return
	const close = () => {
		unmount(panel)
		checking_a11y = undefined
	}
	const panel = mount(Panel, {
		target: document.body,
		props: {
			is_field: async (img: HTMLImageElement) => !!(await spot_of(img)),
			block_at: (el: Element) => {
				const block = block_of(el)
				const target = block && target_of(block)
				return target ? { story: target.story, uid: target.uid, name: label_of(target.name) } : null
			},
			open_block: ({ story, uid }: { story: number; uid: string }) => {
				if (!editor.editing) set_editing(true)
				select({ story, uid })
			},
			edit_image: async (img: HTMLImageElement) => {
				const spot = await spot_of(img)
				if (!spot) return toast("Couldn’t find that image’s field")
				open_picker({
					current: spot.asset,
					r2: r2_of(spot),
					save: ({ asset, alt, focus }) => set_image(spot, { asset, alt, focus }),
				})
			},
			close,
		},
	})
	checking_a11y = { close }
}

/** Place a new comment: the next click on the page says where. A guest from the link says who they are first */
export async function comment() {
	const guest = editor.guest
	if (!active && guest?.role !== "comment") return
	if (guest && !guest.named) return tool("verify")
	;(await show_comments()).place()
}

/** Everyone else's pointers and selections on the page, and this person's to them */
// --- the field being changed in the settings, marked where the page shows it

/** Where the page shows a field: text typed in place, or rich text */
function shown_at(uid: string, field: string, part?: string) {
	const found: Array<HTMLElement> = []
	// the field whole, or the parts of it shown in places of their own: a paragraph, a plan's names and
	// sizes; given one part, that one, or those within it
	const at = `:${uid}:${field}`
	const shows = (key: string) =>
		part === undefined
			? key.endsWith(at) || key.includes(`${at}#`)
			: key.endsWith(`${at}#${part}`) || key.includes(`${at}#${part}.`)
	for (const [node, { key }] of shareable) if (node.isConnected && shows(key)) found.push(node)
	if (part !== undefined) return found
	for (const node of document.querySelectorAll<HTMLElement>("[data-rich]")) {
		const rich = riches.get(node)
		if (rich?.blok._uid === uid && rich.field === field) found.push(node)
	}
	return found
}

/** Text set straight into an element beside others, showing a field: no element of its own to mark */
function loose_text(uid: string, field: string) {
	const blok = page_blok(uid) as Blok | undefined
	const value = loose(text_of(blok?.[field]) ?? "")
	if (!blok || !value) return null
	const walker = document.createTreeWalker(element_of(uid) ?? document.body, NodeFilter.SHOW_TEXT)
	for (let node = walker.nextNode() as Text | null; node; node = walker.nextNode() as Text | null)
		if (
			loose(node.data) === value &&
			node.parentElement &&
			!ours(node.parentElement) &&
			placed([{ uid, field }], [blok], value, node).length
		)
			return node
	return null
}

/** An outline drawn round loose text, kept on it as the page scrolls */
let ring: { el: HTMLElement; place(): void } | null = null
function ring_round(text: Text) {
	const el = document.createElement("div")
	el.dataset.storyloco = "field-ring"
	const range = document.createRange()
	range.selectNodeContents(text)
	const place = () => {
		const box = range.getBoundingClientRect()
		const origin = page_origin()
		Object.assign(el.style, {
			top: `${box.top - 4 - origin.top}px`,
			left: `${box.left - 4 - origin.left}px`,
			width: `${box.width + 8}px`,
			height: `${box.height + 8}px`,
		})
	}
	place()
	document.body.append(el)
	const follow = next_frame(place)
	addEventListener("scroll", follow, { passive: true })
	ring = { el, place: follow }
}

function unring() {
	if (!ring) return
	removeEventListener("scroll", ring.place)
	ring.el.remove()
	ring = null
}

/** Into view: to the middle of the window from off it, or just enough when it's partly there */
function reveal(el: Element) {
	const box = el.getBoundingClientRect()
	const away = box.bottom < 0 || box.top > innerHeight
	el.scrollIntoView({ block: away ? "center" : "nearest", behavior: "smooth" })
}

let marking = 0
function mark_field(event: Event) {
	const at = (event as CustomEvent<{ uid: string; field: string; part?: string } | null>).detail
	const mark = ++marking
	for (const node of document.querySelectorAll("[data-storyloco-field]"))
		node.removeAttribute("data-storyloco-field")
	unring()
	if (!at || !active) return
	// its block's text is found as it's first hovered; for this, find it now
	const block = element_of(at.uid)
	if (block) wire_all(block)
	setTimeout(() => {
		if (mark !== marking) return
		const found = shown_at(at.uid, at.field, at.part)
		for (const node of found) node.setAttribute("data-storyloco-field", "")
		// the first that shows: a plan's other house types are on the page, hidden
		const shows = found.find((node) => node.getClientRects().length) ?? found[0]
		if (shows) return reveal(shows)
		const text = loose_text(at.uid, at.field)
		if (!text) return
		reveal(text.parentElement!)
		ring_round(text)
	}, 150)
}

function present() {
	go_live()
	hide_presence ??= show_presence({
		element_of,
		block_of,
		uid_of: (node) => meta(node).uid,
		field_of: (uid, field) => {
			for (const [node, { key }] of shareable)
				if (node.isConnected && key.endsWith(`:${uid}:${field}`)) return node
			return element_of(uid)?.querySelector<HTMLElement>(`[data-field="${CSS.escape(field)}"]`)
		},
	})
}

let welcomed = false

/** A guest's page, the draft shared with them: who else is here, and the comments if they may comment */
export function welcome() {
	if (welcomed || installed) return
	welcomed = true
	present()
	if (editor.guest?.role === "comment") show_comments()
}

function arm(on: boolean) {
	active = on
	if (!on) unpick()
	if (on) {
		present()
		show_comments()
		load_schema()
			.then(() => active && prepare(true))
			.catch(() => {})
			.then(() => {
				schema_asked = true
				aim()
			})
		// the settings and the richtext editor, ready before the first click rather than after it
		;(window.requestIdleCallback ?? ((run: () => void) => setTimeout(run, 300)))(() => {
			if (!active) return
			inspect().catch(() => {})
			import("./richtext.js").catch(() => {})
		})
		return
	}
	// who else is here stays, as a guest's does: the edit bar shows them, to follow, editing or not
	comments?.then((panel) => unmount(panel as unknown as Record<string, unknown>))
	comments = undefined
	bar?.hide()
	hover(null)
	withdraw()
	editing_rich?.()
	for (const unwire of [...wired.values()]) unwire()
	for (const node of document.querySelectorAll<HTMLElement>("[data-rich]")) delete node.dataset.rich
	prepare(false)
	if (selected) select(null)
}

/**
 * Without `connect()`, the page's story is the one most of its blocks come from, which
 * outnumbers a layout's header and footer; fetched for its status, and again after each save
 */
/**
 * The page's own story, when the site didn't mark its root with `attrs`: the page's `<main>` stands
 * in for it, so its own fields, rich text included, edit in place as a marked root's do
 */
function stand_in_page() {
	const page = editor.story
	if (!page?.uid || element_of(page.uid)) return
	const main = [...document.querySelectorAll<HTMLElement>("main")]
		.filter((el) => !block_of(el))
		.at(-1)
	const root = (page_blok(page.uid) as Blok | undefined) ?? { _uid: page.uid }
	if (main) mark(main, page.id, root)
}

async function detect() {
	if (connected_story()) {
		detected_story(null)
		stand_in_page()
		return aim()
	}
	const counts = new Map<number, number>()
	// the page's own blocks are in its <main>, when it has one: a header and footer from a story of
	// the whole site's settings can be as many, and would win a tie with the page's
	const main = document.querySelector("main")
	for (const node of (main ?? document).querySelectorAll("[data-blok-c]")) {
		const id = Number(meta(node).id)
		if (id) counts.set(id, (counts.get(id) ?? 0) + 1)
	}
	const [story] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? []
	if (!story) {
		detected_story(null)
		return aim()
	}
	const found = await call<{ story: Parameters<typeof detected_story>[0] }>({
		op: "story",
		story,
	}).catch(() => null)
	detected_story(found?.story ?? null)
	stand_in_page()
	// the others' lists of who's on this page say which story it is
	here()
	aim()
}

/** The save someone else made that the page last said so about, so it says so once */
let noticed = ""

/** Someone else saving the page's story while it's open: say so, before edits pile up on an older copy */
async function check() {
	const story = editor.story
	if (!active || !story?.updated_at || editor.saving || document.hidden) return
	const found = await call<{
		story: { updated_at: string }
		by: { id: number; name: string | null } | null
	}>({ op: "story", story: story.id }).catch(() => null)
	if (!found || found.story.updated_at === noticed || editor.saving) return
	const newer = Date.parse(found.story.updated_at) - Date.parse(story.updated_at) > 1000
	if (!newer || found.by?.id === editor.user?.id) return
	noticed = found.story.updated_at
	const who = found.by?.name?.split(" ")[0] ?? "Someone"
	toast(`${who} changed this page`, { label: "Refresh", run: refresh }, 30_000)
}

let installed = false

/**
 * What may go beside each block, for the bar's add menu: kept until the page changes, which is
 * all that changes it, short of the schema
 */
type Menu = { full: boolean; components: Array<{ name: string; display_name: string }> }
const menus = new Map<string, Promise<Menu>>()
function menu_for(story: number, uid: string) {
	const key = `${story}:${uid}`
	let menu = menus.get(key)
	if (!menu) {
		menu = call<Menu>({ op: "blocks", story, uid })
		menu.catch(() => menus.delete(key))
		menus.set(key, menu)
	}
	return menu
}

/** Set the page up for editing, once, the first time a blok is marked */
export function install() {
	if (installed) return
	installed = true
	style()
	bar = mount(BlockBar, {
		target: document.body,
		props: {
			act: async (change: Record<string, unknown>) => {
				// a move shows at once, where the page can show it, and saves behind
				// and so does a block added, copied or deleted
				const saved = preview_change(
					change.op === "move"
						? {
								...change,
								by: typeof change.by === "number" ? change.by : undefined,
								to: Number(change.to),
							}
						: change
				)
				// and in the settings' list of blocks, if that's showing
				if (change.op === "move")
					inspector?.then((panel) =>
						panel.moved(
							String(change.uid),
							typeof change.by === "number" ? change.by : undefined,
							Number(change.to)
						)
					)
				const reply = (await send(change)) as { uid?: string; undo?: unknown } | null
				if (saved) saved()
				// a list's length is what says it's full
				menus.clear()
				if (!reply) return last_problem() ?? "Couldn’t save"
				if (change.op === "remove") deleted(String(change.name ?? ""), change.story, reply.undo)
				return reply
			},
			choices: menu_for,
			aim,
			where: block_place,
			open: async (target: Target) => {
				await select({ story: target.story, uid: target.uid })
				// select says so when the settings can't load
				if (!editor.settings_open) (await inspector?.catch(() => null))?.toggle()
			},
			find,
			select: (target: Target | null) =>
				select(target ? { story: target.story, uid: target.uid } : null),
			parent: parent_of,
			label: (name: string) => components.get(name)?.display_name || undefined,
		},
	}) as unknown as typeof bar
	document.addEventListener("pointerover", over)
	document.addEventListener("pointerdown", over)
	document.addEventListener("dragover", drag_over)
	document.addEventListener("dragleave", (e) => !e.relatedTarget && drag_end())
	document.addEventListener("drop", dropped)
	document.addEventListener("click", click, true)
	document.addEventListener("keydown", keydown)
	addEventListener("keydown", held, true)
	addEventListener("keyup", held, true)
	addEventListener("blur", held)
	addEventListener("pointerleave", stay, true)
	addEventListener("mouseleave", stay, true)
	// a blok embedded in richtext, clicked in the text: its own fields, as the block it belongs to's story
	document.addEventListener("storyloco:embed", (event) => {
		const { uid } = (event as CustomEvent<{ uid: string }>).detail
		const story = selected?.story ?? editor.story?.id
		if (uid && story) select({ story, uid }, true)
	})
	// as the page scrolls, a frame at a time, so the toolbar names each block as it's reached; and
	// once more when it's come to rest, for whatever the last frame left a moment out of date
	let settling: ReturnType<typeof setTimeout> | undefined
	const settled = () => {
		clearTimeout(settling)
		settling = setTimeout(aim, 120)
	}
	const scrolling = next_frame(aim)
	addEventListener(
		"scroll",
		() => {
			scrolling()
			settled()
		},
		{ passive: true }
	)
	addEventListener("resize", settled)
	addEventListener("storyloco:panel-field", mark_field)
	// a save re-renders the page, and the selected blok's element with it
	on_saved(() => {
		// what it knew of its field, like the other images in its list, is from before the save
		unpick()
		saved_bloks.clear()
		swept = new WeakSet()
		regions = new WeakMap()
		fetched = new Map()
		known.clear()
		if (selected) highlight(selected.uid)
		aim()
		if (active) prepare(true)
		inspector?.then((panel) => panel.refresh())
	})
	on_editing(arm)
	arm(editor.editing)
	present()
	detect()
	on_saved(detect)
	// whether there's anything to publish, by content rather than by when it was last saved
	let checking: ReturnType<typeof setTimeout> | undefined
	const live_check = () => {
		clearTimeout(checking)
		checking = setTimeout(() => editor.story && check_live(editor.story.id), 800)
	}
	// straight away on arrival, so the edit bar doesn't show a guess first
	if (editor.story) check_live(editor.story.id)
	else live_check()
	on_saved(live_check)
	on_navigate(live_check)
	on_navigate(() => {
		unpick()
		// what stood in for the last page's bloks, like a layout's <main> for its story, is found again for this one's
		forget_stand_ins()
		detect()
		if (active) prepare(true)
		// a block selected on the last page isn't on this one
		if (selected && !element_of(selected.uid)) select(null)
		// nor is text from it that was ready to edit, which lets go of its field
		for (const [node, unwire] of wired) if (!node.isConnected) unwire()
	})
	on_people(follow)
	setInterval(check, 30_000)
	document.addEventListener("visibilitychange", check)
}
