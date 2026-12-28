/*
 * Storyblok's answers, kept past a publish.
 *
 * Storyblok counts a read that reaches its backend. Its own CDN keeps answers by the space's
 * cache version, and every publish changes the version, so after one every read a site makes is
 * counted once more, whatever changed. This sits in front of Storyblok's Content Delivery API,
 * keeps each published answer as Storyblok sent it, and says which stories each is made of, by
 * the tags storyloco gives pages. A publish makes stale only the answers that story reaches; the
 * rest go on being served, and cost Storyblok nothing.
 *
 * It never works an answer out for itself, but for one: a story the space's link tree has no
 * published story at is not found, as storyloco's own client answers. Everything else it serves
 * is something Storyblok said, to the same question.
 *
 * A stale answer is kept, not thrown away: when Storyblok can't be asked, or refuses, as it does
 * once a space is past its allowance, the last answer is served. The site stays up as it was.
 *
 * A site reads through it with `new StoryblokClient({ api: { endpoint: "https://<here>/v2" } })`.
 * Drafts, releases, searches and anything that isn't a read pass straight through.
 */
import { type Known, asked, languages_of, nowhere, slugs_from } from '../vite/src/lib/absent'
import { ANY, published, tags_of } from '../vite/src/lib/reads'
import { type Seen, type Tally, page } from './stats'

type Statement = {
	bind(...values: Array<unknown>): Statement
	first<T = Record<string, unknown>>(): Promise<T | null>
	all<T = Record<string, unknown>>(): Promise<{ results: Array<T> }>
	run(): Promise<unknown>
}
type Database = {
	prepare(sql: string): Statement
	batch(statements: Array<Statement>): Promise<unknown>
}
export type Env = {
	DB: Database
	/** What the webhook sends as `?key=` */
	PURGE_KEY?: string
	/** What `/stats` is asked with: a key that only reads, so its address can be shared */
	STATS_KEY?: string
	/** The ids of the spaces served, comma-separated */
	SPACES?: string
	/** Where Storyblok is, for a test */
	ORIGIN?: string
}

/** How an answer came about, said in a header */
export const SAID = 'x-storyloco-reads'
/** The version of the space's content an answer is right for, said in a header; 0 when it's not known */
export const AT = 'x-storyloco-version'

/**
 * How long after a publish its version goes unsaid, in milliseconds. A second publish can be in
 * the version learned after a first, with its webhook still on its way: what's kept is from before
 * it, and a server that kept that for the version would go on giving it once the webhook had come
 */
const SETTLING = 60_000

/** Whether every webhook of a version, which is the time of its publish in seconds, has had time to come */
const settled = (cv: string) => Date.now() - Number(cv) * 1000 > SETTLING

/**
 * What Storyblok's SDK goes by for how many reads to send a second. Untold, it holds itself to
 * Storyblok's own limits, six long lists a second among them, and pages wait their turn
 */
const POLICY = '"concurrent-requests";q=1000'

/** The largest answer kept, in bytes: a row holds two million, its headers and key among them */
const LARGEST = 1_900_000

/** What a read is told apart by is everything it asks but these */
const UNKEYED = new Set(['token', 'cv', 'at'])

/** The most tags one statement names: a query binds a hundred values */
const NAMED = 80

/** The most pages of links read to know which slugs have a story, a thousand to a page */
const PAGES = 5

/** How long a version that moved is looked into, in milliseconds, before everything's refreshed instead */
const LOOKING = 10_000

/** How long a "not found" Storyblok gave is kept, in milliseconds, before it's cleared out */
const MISSING_FOR = 7 * 24 * 60 * 60 * 1000

const NOT_FOUND = JSON.stringify(['This record could not be found'])

const CORS = {
	'access-control-allow-origin': '*',
	'access-control-expose-headers': 'total, per-page, x-ratelimit-policy, x-storyloco-reads, x-storyloco-version'
}

/** `cv` is the version of its space as it was when the answer was looked up */
type Entry = {
	status: number
	headers: string
	body: string
	stale: number
	stored: number
	cv: string | null
}
type Space = { id: string; token: string; cv: string | null; epoch: number }

const origin = (env: Env) => env.ORIGIN ?? 'https://api.storyblok.com'

const serves = (env: Env, space: string) =>
	(env.SPACES ?? '')
		.split(',')
		.map(id => id.trim())
		.includes(space)

async function hashed(text: string) {
	const bytes = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text))
	return [...new Uint8Array(bytes)].map(byte => byte.toString(16).padStart(2, '0')).join('')
}

const same = (a: string, b: string) => {
	let differ = a.length ^ b.length
	for (let at = 0; at < a.length; at++) differ |= a.charCodeAt(at) ^ b.charCodeAt(at % (b.length || 1))
	return differ === 0
}

const answered = (entry: Pick<Entry, 'status' | 'headers' | 'body'>, how: string, cv?: string | null) =>
	new Response(entry.body, {
		status: entry.status,
		headers: {
			...(JSON.parse(entry.headers) as Record<string, string>),
			...CORS,
			'x-ratelimit-policy': POLICY,
			[SAID]: how,
			// what the body says is the version it was read at, which a publish of something else leaves
			[AT]: cv && settled(cv) ? cv : '0'
		}
	})

/** A request sent on to Storyblok as it came, and its answer back as it is */
async function passed(request: Request, env: Env, ask: typeof fetch) {
	const url = new URL(request.url)
	const answer = await ask(origin(env) + url.pathname + url.search, {
		method: request.method,
		headers: request.headers,
		body: request.method === 'GET' || request.method === 'HEAD' ? undefined : request.body
	})
	const headers = new Headers(answer.headers)
	headers.set(SAID, 'pass')
	return new Response(answer.body, { status: answer.status, headers })
}

/** The space a token reads, asked of Storyblok the first time a token's seen */
async function space_of(env: Env, token: string, ask: typeof fetch) {
	const known = await env.DB.prepare('SELECT space FROM tokens WHERE token = ?')
		.bind(token)
		.first<{ space: string }>()
	if (known) return known.space
	const answer = await ask(`${origin(env)}/v2/cdn/spaces/me?token=${encodeURIComponent(token)}`)
	if (!answer.ok) return
	const said = ((await answer.json()) as { space?: { id?: unknown; name?: unknown } }).space
	const id = said?.id
	if (typeof id !== 'number' && typeof id !== 'string') return
	const space = String(id)
	// only a token of a space served here is remembered
	if (!serves(env, space)) return space
	await env.DB.batch([
		env.DB.prepare('INSERT OR IGNORE INTO tokens (token, space) VALUES (?, ?)').bind(token, space),
		env.DB.prepare('INSERT OR IGNORE INTO spaces (id, token) VALUES (?, ?)').bind(space, token)
	])
	await named(env, space, said?.name)
	return space
}

/** What Storyblok calls a space, kept for the stats page. Never throws: it's only a name */
async function named(env: Env, space: string, name: unknown) {
	if (typeof name !== 'string' || !name) return
	try {
		await env.DB.prepare('INSERT OR REPLACE INTO names (space, name) VALUES (?, ?)').bind(space, name).run()
	} catch (e) {
		console.error('storyloco-reads: not named', e)
	}
}

/** Makes stale every answer of a space the tags reach, or all of them, and counts that it did */
async function staled(env: Env, space: string, tags?: Array<string>) {
	const statements: Array<Statement> = []
	if (!tags) statements.push(env.DB.prepare('UPDATE entries SET stale = 1 WHERE space = ?').bind(space))
	else
		for (let at = 0; at < tags.length; at += NAMED) {
			const some = tags.slice(at, at + NAMED)
			statements.push(
				env.DB.prepare(
					`UPDATE entries SET stale = 1 WHERE space = ?1 AND key IN (SELECT key FROM tags WHERE space = ?1 AND tag IN (${some.map((_, i) => `?${i + 2}`).join(', ')}))`
				).bind(space, ...some)
			)
		}
	// the version's forgotten with it: the next read asks without one, and is told the newest
	statements.push(env.DB.prepare('UPDATE spaces SET epoch = epoch + 1, cv = NULL WHERE id = ?').bind(space))
	await env.DB.batch(statements)
}

type Read = {
	space: string
	token: string
	path: string
	params: URLSearchParams
	/** Has the host finish work other reads may be waiting on, though this one's asker has gone */
	lasting?: (work: Promise<unknown>) => void
}

const key_of = (read: Read) => {
	const kept = [...read.params].filter(([name]) => !UNKEYED.has(name))
	kept.sort(([a, x], [b, y]) => (a < b ? -1 : a > b ? 1 : x < y ? -1 : x > y ? 1 : 0))
	return hashed(`${read.space}\n${read.path}\n${new URLSearchParams(kept)}`)
}

const kept_at = (env: Env, key: string) =>
	// with the version, in one look: apart, a publish between the two could give an answer from
	// before it the version after
	env.DB.prepare(
		'SELECT e.status, e.headers, e.body, e.stale, e.stored, s.cv FROM entries e LEFT JOIN spaces s ON s.id = e.space WHERE e.key = ?'
	)
		.bind(key)
		.first<Entry>()

/**
 * One read, answered from what's kept or asked of Storyblok and kept. `how` says which; a
 * refusal of Storyblok's is answered with what was kept, however stale, when anything was.
 * `found` is what's kept, or `null` for nothing, when that's been looked up already.
 */
async function read(
	env: Env,
	asking: Read,
	ask: typeof fetch,
	found?: Entry | null
): Promise<{ entry: Pick<Entry, 'status' | 'headers' | 'body'>; how: string; cv?: string | null }> {
	const key = await key_of(asking)
	const kept = found === undefined ? await kept_at(env, key) : found
	if (kept && !kept.stale) return { entry: kept, how: 'hit', cv: kept.cv }

	const space = await env.DB.prepare('SELECT id, token, cv, epoch FROM spaces WHERE id = ?')
		.bind(asking.space)
		.first<Space>()
	const params = new URLSearchParams([...asking.params].filter(([name]) => !UNKEYED.has(name)))
	params.set('token', asking.token)
	if (space?.cv) params.set('cv', space.cv)

	let answer: Response | undefined
	try {
		answer = await ask(`${origin(env)}${asking.path}?${params}`)
	} catch {
		// not reached: as good as refused
	}
	let refused = !answer || (!answer.ok && answer.status !== 404)
	// "not found" is only believed of a space that still answers: one past its allowance mustn't
	// have what's kept of it replaced by that, or have it kept as the answer to anything new
	if (answer?.status === 404) {
		const check = await ask(`${origin(env)}/v2/cdn/spaces/me?token=${encodeURIComponent(asking.token)}`).catch(
			() => undefined
		)
		if (!check?.ok) refused = true
	}
	if (refused || !answer) {
		if (kept) return { entry: kept, how: 'stale' }
		return {
			entry: {
				status: answer?.status ?? 502,
				headers: JSON.stringify({
					'content-type': answer?.headers.get('content-type') ?? 'application/json'
				}),
				body: answer ? await answer.text() : JSON.stringify({ error: "Storyblok wasn't reached" })
			},
			how: 'refused'
		}
	}

	const body = await answer.text()
	const headers: Record<string, string> = {}
	for (const name of ['content-type', 'total', 'per-page']) {
		const value = answer.headers.get(name)
		if (value !== null) headers[name] = value
	}
	const entry = { status: answer.status, headers: JSON.stringify(headers), body }

	let data: unknown
	try {
		data = JSON.parse(body)
	} catch {
		// not what Storyblok answers a read with: handed back, and not kept
		return { entry, how: 'miss' }
	}
	const about = asking.path.replace(/^\/v\d+\//, '')
	const given = Object.fromEntries(asking.params)
	// a space known from before names were kept is named the next time it's asked what it is
	if (about === 'cdn/spaces/me' && answer.status === 200)
		await named(env, asking.space, (data as { space?: { name?: unknown } } | null)?.space?.name)
	const tags =
		answer.status === 404 ? tags_of(about, given, undefined, { status: 404 }) : tags_of(about, given, { data })

	// the version Storyblok answered at: the one asked with, or the one it sent the read on to
	const seen =
		(answer.url ? new URL(answer.url).searchParams.get('cv') : null) ??
		(typeof (data as { cv?: unknown })?.cv === 'number' ? String((data as { cv: number }).cv) : null)
	let epoch = space?.epoch ?? 0
	// one from before the version kept, from a part of Storyblok that hadn't heard: not to be gone by
	const behind = !!space?.cv && !!seen && Number(seen) < Number(space.cv)
	if (space && seen && seen !== space.cv && !behind) {
		if (space.cv) {
			// a newer one than was kept, and no webhook has said so
			const looked = moved(env, space, space.cv, seen, ask)
			asking.lasting?.(looked.catch(() => {}))
			await looked
			epoch++
		}
		// only while nothing's gone stale meanwhile, when the one seen may already be an old one
		await env.DB.prepare('UPDATE spaces SET cv = ? WHERE id = ? AND epoch = ?')
			.bind(seen, asking.space, epoch)
			.run()
	}

	if (new TextEncoder().encode(body).length > LARGEST) return { entry, how: 'miss' }
	await env.DB.batch([
		// stale already when something went stale while it was being read: it may be from before
		env.DB.prepare(
			'INSERT OR REPLACE INTO entries (key, space, status, headers, body, stale, stored) VALUES (?1, ?2, ?3, ?4, ?5, (SELECT epoch != ?6 FROM spaces WHERE id = ?2), ?7)'
		).bind(key, asking.space, entry.status, entry.headers, body, behind ? -1 : epoch, Date.now()),
		env.DB.prepare('DELETE FROM tags WHERE key = ?').bind(key),
		// one statement however many there are: a list of whole stories has hundreds, and what one
		// request may ask of the database is limited
		env.DB.prepare('INSERT OR IGNORE INTO tags (space, tag, key) SELECT ?1, value, ?2 FROM json_each(?3)').bind(
			asking.space,
			key,
			JSON.stringify(tags)
		)
	])
	// said only when nothing went stale while it was read: it may be from before
	const now = await env.DB.prepare('SELECT cv, epoch FROM spaces WHERE id = ?')
		.bind(asking.space)
		.first<Pick<Space, 'cv' | 'epoch'>>()
	return { entry, how: 'miss', cv: now?.epoch === epoch && !behind ? now.cv : null }
}

/** The link tree as it's asked for here, a page at a time */
const tree_page = (page: number) => ({ version: 'published', per_page: '1000', page: String(page) })

/**
 * The tags of what changed between two versions of a space, or nothing when that can't be told
 * and anything may have. A version moves for more than a publish: for a draft that's saved too,
 * which no webhook tells of and which changes nothing kept here.
 *
 * Storyblok says which stories were published since. That leaves what was unpublished, deleted,
 * moved or renamed, which the link tree shows beside the one kept; and datasources, which say
 * nothing of when they changed: the few answers made of them are always among the tags.
 *
 * The tree kept has to be the one from before the move: one gone stale may lack a story that was
 * published after it and is gone again now. So the tree read here is given too, to keep in its place.
 */
async function changed(env: Env, space: Space, from: string, to: string, ask: typeof fetch) {
	// other reads wait on this: it mustn't outlast what a host allows a request once it's answered
	const signal = AbortSignal.timeout(LOOKING)
	const get = async (path: string, params: Record<string, string>) => {
		const answer = await ask(
			`${origin(env)}/v2/cdn/${path}?${new URLSearchParams({ ...params, cv: to, token: space.token })}`,
			{ signal }
		)
		if (!answer.ok) throw new Error(`${path} answered ${answer.status}`)
		const total = answer.headers.get('total')
		if (total === null) throw new Error(`${path} didn't say how many there are`)
		const body = await answer.text()
		return { body, data: JSON.parse(body) as Record<string, unknown>, total: Number(total) }
	}
	// from a little before: one published just ahead of the version kept may only be in the next
	const since = new Date(Number(from) * 1000 - SETTLING)
	if (Number.isNaN(since.getTime())) return
	const { data, total } = await get('stories', {
		version: 'published',
		published_at_gt: since.toISOString(),
		excluding_fields: 'body,content',
		per_page: '100'
	})
	const stories = data.stories as Array<{ id: number; uuid: string; full_slug: string }> | undefined
	if (!Array.isArray(stories) || !(total <= stories.length)) return
	const said = new Set(stories.map(({ uuid }) => uuid))

	type Links = Record<string, { slug?: unknown }>
	const before: Links = {}
	const now: Links = {}
	const tree: Array<{ key: string; total: string; body: string }> = []
	for (let page = 1, pages = 1; page <= pages; page++) {
		if (page > PAGES) return
		const params = tree_page(page)
		const key = await key_of({
			space: space.id,
			token: space.token,
			path: '/v2/cdn/links',
			params: new URLSearchParams(params)
		})
		const [kept, fresh] = await Promise.all([kept_at(env, key), get('links', params)])
		if (kept?.status !== 200 || kept.stale || !(fresh.total >= 0)) return
		const had = Number((JSON.parse(kept.headers) as Record<string, string>).total)
		if (!(had >= 0)) return
		tree.push({ key, total: String(fresh.total), body: fresh.body })
		pages = Math.max(1, Math.ceil(fresh.total / 1000), Math.ceil(had / 1000))
		Object.assign(before, (JSON.parse(kept.body) as { links?: Links }).links)
		Object.assign(now, fresh.data.links as Links | undefined)
	}
	for (const uuid of new Set([...Object.keys(before), ...Object.keys(now)])) {
		const [was, is] = [before[uuid], now[uuid]]
		if (JSON.stringify(was) === JSON.stringify(is)) continue
		// one that was published accounts for its own link, as long as it's still where it was
		if (!said.has(uuid) || !is || (was && was.slug !== is.slug)) return
	}
	const tags = [
		...new Set([ANY, ...stories.flatMap(({ id, uuid, full_slug }) => published(id, uuid, full_slug))])
	]
	return { tags, tree }
}

/** Moves being looked into, by space and version: a page's reads all notice one together */
const moving = new Map<string, Promise<void>>()

/**
 * A space is at a newer version than what's kept, and no webhook has said why: what changed goes
 * stale, or everything when that can't be told. The webhook may only be on its way.
 */
function moved(env: Env, space: Space, from: string, to: string, ask: typeof fetch) {
	const name = `${space.id} ${space.epoch} ${to}`
	const work =
		moving.get(name) ??
		(async () => {
			const found = await changed(env, space, from, to, ask).catch(() => undefined)
			await staled(env, space.id, found?.tags)
			// the tree as it is now, for the next move to be told by, unless more went stale meanwhile
			const fits = found?.tree.filter(({ body }) => new TextEncoder().encode(body).length <= LARGEST)
			if (fits?.length)
				await env.DB.batch(
					fits.map(({ key, total, body }) =>
						env.DB.prepare(
							"UPDATE entries SET headers = json_set(headers, '$.total', ?1), body = ?2, stale = 0, stored = ?3 WHERE key = ?4 AND (SELECT epoch FROM spaces WHERE id = ?5) = ?6"
						).bind(total, body, Date.now(), key, space.id, space.epoch + 1)
					)
				)
			await counted(env, space.id, found ? 'moved some' : 'moved')
		})().finally(() => moving.delete(name))
	moving.set(name, work)
	return work
}

/** What's known of which slugs have a published story, from the space's own kept answers */
async function known(env: Env, from: Read, ask: typeof fetch): Promise<Known | undefined> {
	const one = (path: string, params: Record<string, string>) =>
		read(env, { ...from, path, params: new URLSearchParams(params) }, ask)
	const space = await one('/v2/cdn/spaces/me', {})
	if (space.entry.status !== 200) return
	const slugs = new Set<string>()
	for (let page = 1; page <= PAGES; page++) {
		const { entry } = await one('/v2/cdn/links', tree_page(page))
		if (entry.status !== 200 || !slugs_from(JSON.parse(entry.body), slugs)) return
		const total = Number((JSON.parse(entry.headers) as Record<string, string>).total)
		if (!(total >= 0)) return
		if (total <= page * 1000) return { slugs, languages: languages_of(JSON.parse(space.entry.body)) }
	}
}

/** How long the hourly counts are kept, in milliseconds */
const COUNTED_FOR = 35 * 24 * 60 * 60 * 1000

const HOUR = 60 * 60 * 1000

/** How long counts are gathered before they're written, in milliseconds: a page's reads come together */
const GATHERED_FOR = 10_000

/** More of something that happened for a space in an hour. Never throws: it's only a count */
async function counted(env: Env, space: string, what: string, n = 1, hour = Math.floor(Date.now() / HOUR)) {
	try {
		await env.DB.prepare(
			'INSERT INTO counts (space, hour, what, n) VALUES (?, ?, ?, ?) ON CONFLICT (space, hour, what) DO UPDATE SET n = n + excluded.n'
		)
			.bind(space, hour, what, n)
			.run()
	} catch (e) {
		console.error('storyloco-reads: not counted', e)
	}
}

/**
 * What's happened, an hour at a time: how each read was answered, the webhooks taken and the
 * publishes found by the hourly look, for each space, and what's kept of it now.
 */
async function stats(request: Request, env: Env) {
	const url = new URL(request.url)
	if (!env.STATS_KEY || !same(url.searchParams.get('key') ?? '', env.STATS_KEY))
		return new Response('Forbidden', { status: 403 })
	const now = Math.floor(Date.now() / HOUR)
	const [{ results: rows }, { results: held }] = await Promise.all([
		env.DB.prepare('SELECT space, hour, what, n FROM counts WHERE hour > ? ORDER BY hour DESC')
			.bind(now - 24 * 7)
			.all<{ space: string; hour: number; what: string; n: number }>(),
		env.DB.prepare(
			'SELECT s.id AS space, (SELECT n.name FROM names n WHERE n.space = s.id) AS name, s.cv AS cv, (SELECT count(*) FROM entries e WHERE e.space = s.id) AS kept, (SELECT count(*) FROM entries e WHERE e.space = s.id AND e.stale = 1) AS stale, (SELECT max(stored) FROM entries e WHERE e.space = s.id) AS last FROM spaces s'
		).all<{
			space: string
			name: string | null
			cv: string | null
			kept: number
			stale: number
			last: number | null
		}>()
	])
	const spaces: Record<string, Seen> = {}
	for (const each of held)
		spaces[each.space] = {
			name: each.name,
			version: each.cv,
			kept: each.kept,
			stale: each.stale,
			last_asked_storyblok: each.last ? new Date(each.last).toISOString() : null,
			last_hour: {},
			last_day: {},
			last_week: {},
			hours: []
		}
	for (const { space, hour, what, n } of rows) {
		const of = spaces[space]
		if (!of) continue
		const add = (into: Tally) => (into[what] = (into[what] ?? 0) + n)
		add(of.last_week)
		if (hour > now - 24) add(of.last_day)
		if (hour === now) add(of.last_hour)
		if (hour > now - 48) {
			const at = new Date(hour * HOUR).toISOString().slice(0, 13) + ':00Z'
			let row = of.hours.find(each => each.hour === at)
			if (!row) of.hours.push((row = { hour: at, counts: {} }))
			row.counts[what] = n
		}
	}
	if (url.searchParams.has('json')) return Response.json({ spaces }, { headers: { 'cache-control': 'no-store' } })

	return new Response(page(spaces), {
		headers: { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' }
	})
}

/** A webhook of Storyblok's: what it says changed goes stale */
async function purged(request: Request, env: Env) {
	const key = new URL(request.url).searchParams.get('key') ?? ''
	if (!env.PURGE_KEY || !same(key, env.PURGE_KEY)) return new Response('Forbidden', { status: 403 })
	let event: Record<string, unknown>
	try {
		event = (await request.json()) as Record<string, unknown>
	} catch {
		return new Response('Bad Request', { status: 400 })
	}
	const space = String(event?.space_id ?? '')
	if (!space || !serves(env, space)) return Response.json({ stale: 'nothing' })
	const id = Number(event.story_id)
	const { story_uuid: uuid, full_slug } = event
	// a publish that says which story and where it lives: what that story reaches. Anything
	// else, a story moved or unpublished, a datasource, a release, can change any answer
	const some =
		event.action === 'published' &&
		Number.isSafeInteger(id) &&
		id > 0 &&
		typeof uuid === 'string' &&
		uuid &&
		typeof full_slug === 'string' &&
		full_slug
			? published(id, uuid, full_slug)
			: undefined
	await staled(env, space, some)
	await counted(env, space, some ? 'purge some' : 'purge all')
	return Response.json({ stale: some ? 'some' : 'all' })
}

/** The version Storyblok is at: sent without one, it sends a read on to the newest. It counts the read */
async function newest(env: Env, token: string, ask: typeof fetch) {
	const answer = await ask(
		`${origin(env)}/v2/cdn/links?version=published&per_page=1&token=${encodeURIComponent(token)}`,
		{ redirect: 'manual' }
	)
	const to = answer.headers.get('location')
	return to ? new URL(to, origin(env)).searchParams.get('cv') : null
}

/**
 * What the version is, which storyloco's servers ask with a read of one datasource entry and a
 * parameter no cache has seen. A kept answer would name the version it was read at, so it's
 * answered with the one everything kept here is right for, and asked of Storyblok after a publish.
 */
async function version(env: Env, asking: Read, ask: typeof fetch) {
	const space = await env.DB.prepare('SELECT id, token, cv, epoch FROM spaces WHERE id = ?')
		.bind(asking.space)
		.first<Space>()
	let cv = space?.cv ?? null
	if (space && !cv) {
		const found = await newest(env, asking.token, ask).catch(() => null)
		if (found) {
			await env.DB.prepare('UPDATE spaces SET cv = ? WHERE id = ? AND epoch = ?')
				.bind(found, space.id, space.epoch)
				.run()
			// what the space is at now: not the one found, had something gone stale meanwhile
			const now = await env.DB.prepare('SELECT cv FROM spaces WHERE id = ?')
				.bind(space.id)
				.first<Pick<Space, 'cv'>>()
			cv = now?.cv ?? null
		}
	}
	return answered(
		{
			status: 200,
			headers: JSON.stringify({ 'content-type': 'application/json; charset=utf-8' }),
			body: JSON.stringify({ datasource_entries: [], ...(cv && { cv: Number(cv) }) })
		},
		space?.cv ? 'hit' : 'miss',
		cv
	)
}

/**
 * Hourly: a publish no webhook told of is found by the version having moved, and what it changed
 * goes stale. One read of Storyblok a space, which it counts, and a few more when it has moved.
 */
async function reconciled(env: Env, ask: typeof fetch) {
	const { results } = await env.DB.prepare('SELECT id, token, cv, epoch FROM spaces').all<Space>()
	for (const space of results) {
		if (!serves(env, space.id)) continue
		try {
			const cv = await newest(env, space.token, ask)
			if (!cv || (space.cv && Number(cv) <= Number(space.cv))) continue
			if (space.cv) await moved(env, space, space.cv, cv, ask)
			await env.DB.prepare('UPDATE spaces SET cv = ? WHERE id = ? AND epoch = ?')
				.bind(cv, space.id, space.epoch + (space.cv ? 1 : 0))
				.run()
		} catch {
			// not reached, or refusing: what's kept stays as it is
		}
	}
	await env.DB.batch([
		env.DB.prepare(
			'DELETE FROM tags WHERE key IN (SELECT key FROM entries WHERE status = 404 AND stored < ?)'
		).bind(Date.now() - MISSING_FOR),
		env.DB.prepare('DELETE FROM entries WHERE status = 404 AND stored < ?').bind(Date.now() - MISSING_FOR),
		env.DB.prepare('DELETE FROM counts WHERE hour < ?').bind(Math.floor((Date.now() - COUNTED_FOR) / HOUR))
	])
}

/** The Worker, asking Storyblok with `ask` */
export function serving(ask: typeof fetch = (input, init) => fetch(input, init), gather = GATHERED_FOR) {
	// reads counted and not yet written: a write for each read could spend a day's writes on counts,
	// and leave none for keeping answers or making them stale
	const waiting = new Map<string, { space: string; what: string; hour: number; n: number }>()
	let writing = false
	// which space a token reads never changes, so it's looked up once and not for every read
	const spaces = new Map<string, string>()

	/** Writes what's been gathered, once more has had time to join it */
	async function gathered(env: Env) {
		await new Promise(done => setTimeout(done, gather))
		const all = [...waiting.values()]
		waiting.clear()
		writing = false
		for (const { space, what, hour, n } of all) await counted(env, space, what, n, hour)
	}

	return {
		async fetch(
			request: Request,
			env: Env,
			context?: { waitUntil?: (work: Promise<unknown>) => void }
		): Promise<Response> {
			const url = new URL(request.url)
			/** Counts how a read was answered, without keeping its answer waiting where a host allows */
			const noted = async (space: string | undefined, answer: Response) => {
				const said = answer.headers.get(SAID)
				if (space === undefined || !said) return answer
				// a read Storyblok couldn't make sense of is the asker's mistake, not a refusal of the space
				const what = said === 'refused' && (answer.status === 400 || answer.status === 422) ? 'invalid' : said
				if (!context?.waitUntil) {
					await counted(env, space, what)
					return answer
				}
				const hour = Math.floor(Date.now() / HOUR)
				const key = `${space} ${hour} ${what}`
				const so_far = waiting.get(key)
				if (so_far) so_far.n++
				else waiting.set(key, { space, what, hour, n: 1 })
				if (!writing) {
					writing = true
					context.waitUntil(gathered(env))
				}
				return answer
			}
			if (request.method === 'OPTIONS')
				return new Response(null, {
					status: 204,
					headers: {
						...CORS,
						'access-control-allow-methods': 'GET, HEAD, OPTIONS',
						'access-control-allow-headers': request.headers.get('access-control-request-headers') ?? '*',
						'access-control-max-age': '86400'
					}
				})
			if (url.pathname === '/purge')
				return request.method === 'POST'
					? purged(request, env)
					: new Response('Method Not Allowed', { status: 405 })
			if (url.pathname === '/stats' && request.method === 'GET') return stats(request, env)

			const token = url.searchParams.get('token')
			// only reads of Storyblok's Content Delivery API, by a token, are anything to this
			if (request.method !== 'GET' || !/^\/v\d+\/cdn\//.test(url.pathname) || !token)
				return new Response('Not Found', { status: 404 })

			let space: string | undefined
			try {
				space = spaces.get(token) ?? (await space_of(env, token, ask))
				if (space !== undefined && !serves(env, space))
					return new Response("This space isn't served here", { status: 403 })
				// only a token of a space served here: there's no end of the others
				if (space !== undefined) spaces.set(token, space)
				// a draft, a release, or a token Storyblok doesn't know: not kept, and its to answer.
				// Nor is a search, which is whatever a visitor typed: there's no end of them to keep
				const kept =
					space !== undefined &&
					(url.searchParams.get('version') ?? 'published') === 'published' &&
					!url.searchParams.get('from_release') &&
					!url.searchParams.get('search_term')
				if (!kept || space === undefined) return await noted(space, await passed(request, env, ask))

				const asking: Read = {
					space,
					token,
					path: url.pathname,
					params: url.searchParams,
					lasting: work => context?.waitUntil?.(work)
				}
				const about = url.pathname.replace(/^\/v\d+\//, '')
				if (
					about === 'cdn/datasource_entries' &&
					url.searchParams.has('at') &&
					!url.searchParams.get('datasource')
				)
					return noted(space, await version(env, asking, ask))
				const wanted = asked(about, Object.fromEntries(url.searchParams))
				// looked for before the link tree is: a story kept and not stale is still published, as one
				// that stops being makes everything stale, and it's one trip to the database, not four
				const found = await kept_at(env, await key_of(asking))
				if (wanted && !(found?.status === 200 && !found.stale)) {
					// a slug with no published story is answered here, as Storyblok would
					const tree = await known(env, asking, ask).catch(() => undefined)
					if (tree && nowhere(tree, wanted))
						return noted(
							space,
							answered(
								{
									status: 404,
									headers: JSON.stringify({ 'content-type': 'application/json; charset=utf-8' }),
									body: NOT_FOUND
								},
								'absent'
							)
						)
				}
				const { entry, how, cv } = await read(env, asking, ask, found)
				return noted(space, answered(entry, how, cv))
			} catch (e) {
				// whatever went wrong here, Storyblok can still be asked
				console.error('storyloco-reads', e)
				return passed(request, env, ask)
			}
		},
		async scheduled(_: unknown, env: Env) {
			await reconciled(env, ask)
		}
	}
}

export default serving()
