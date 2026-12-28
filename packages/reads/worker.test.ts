// The Worker through its real handlers, against a stubbed Storyblok and SQLite standing in for D1.
import { Database as Sqlite } from 'bun:sqlite'
import { expect, test } from 'bun:test'
import { readFileSync } from 'node:fs'
import { remembering } from '../vite/src/lib/memory'
import { AT, type Env, SAID, serving } from './worker'

const SPACE = 77
const TOKEN = 'public-token'
const KEY = 'purge-key'
const STATS_KEY = 'stats-key'

/** D1, as far as the Worker uses it */
function d1() {
	const db = new Sqlite(':memory:')
	db.exec(readFileSync(new URL('./schema.sql', import.meta.url), 'utf8'))
	let queue: Promise<unknown> = Promise.resolve()
	const statement = (sql: string, values: Array<unknown> = []) => ({
		bind: (...given: Array<unknown>) => statement(sql, given),
		first: async () => db.query(sql).get(...(values as [])) ?? null,
		all: async () => ({ results: db.query(sql).all(...(values as [])) }),
		run: async () => void db.query(sql).run(...(values as []))
	})
	return {
		db,
		prepare: (sql: string) => statement(sql),
		// one at a time, as D1 takes them
		batch: (statements: Array<{ run: () => Promise<unknown> }>) =>
			(queue = queue.then(async () => {
				db.exec('BEGIN')
				for (const each of statements) await each.run()
				db.exec('COMMIT')
			}))
	}
}

type Story = {
	id: number
	uuid: string
	full_slug: string
	content: Record<string, unknown>
	published_at?: string
}

/** Storyblok: a space of stories at a cache version, counting what reaches it */
function storyblok() {
	const state = {
		cv: 1000,
		stories: [
			{ id: 1, uuid: 'u-1', full_slug: 'home', content: { component: 'page', title: 'Home' } },
			{ id: 2, uuid: 'u-2', full_slug: 'about', content: { component: 'page', title: 'About' } },
			{ id: 3, uuid: 'u-3', full_slug: 'news/one', content: { component: 'post', title: 'One' } }
		] as Array<Story>,
		asked: [] as Array<string>,
		/** What every read is answered with instead, once the space is past its allowance */
		refusing: undefined as number | undefined,
		down: false
	}
	const ask = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input))
		const path = url.pathname.replace(/^\/v2\/cdn\//, '')
		state.asked.push(`${path}${url.searchParams.get('cv') ? '' : ' (no version)'}`)
		if (state.down) throw new Error('unreachable')
		if (state.refusing) return new Response('Over the limit', { status: state.refusing })
		if (url.searchParams.get('token') !== TOKEN) return new Response('Unauthorized', { status: 401 })
		const at = (body: unknown, headers: Record<string, string> = {}) => {
			const answer = Response.json(body, { headers })
			// where it was answered from, as after Storyblok sends a read on to the newest version
			const said = new URL(url)
			said.searchParams.set('cv', String(state.cv))
			Object.defineProperty(answer, 'url', { value: String(said) })
			return answer
		}
		if (init?.redirect === 'manual') {
			const to = new URL(url)
			to.searchParams.set('cv', String(state.cv))
			return new Response(null, { status: 301, headers: { location: String(to) } })
		}
		if (path === 'spaces/me') return at({ space: { id: SPACE, name: 'Test space', language_codes: [] } })
		if (path === 'links')
			return at(
				{
					links: Object.fromEntries(
						state.stories.map(story => [
							story.uuid,
							{ id: story.id, uuid: story.uuid, slug: story.full_slug, is_folder: false }
						])
					)
				},
				{ total: String(state.stories.length) }
			)
		if (path === 'stories') {
			const under = url.searchParams.get('starts_with') ?? ''
			const since = url.searchParams.get('published_at_gt')
			const stories = state.stories.filter(
				story =>
					story.full_slug.startsWith(under) &&
					(!since || Date.parse(story.published_at ?? '1970-01-01') > Date.parse(since))
			)
			return at({ stories, cv: state.cv, rels: [], links: [] }, { total: String(stories.length) })
		}
		const story = state.stories.find(each => `stories/${each.full_slug}` === path)
		if (!story) return new Response('["This record could not be found"]', { status: 404 })
		return at({ story, cv: state.cv, rels: [], links: [] })
	}) as typeof fetch
	return { state, ask }
}

function worker() {
	const sb = storyblok()
	const db = d1()
	const env = { DB: db, PURGE_KEY: KEY, STATS_KEY, SPACES: String(SPACE) } as unknown as Env
	const handlers = serving(sb.ask)
	const get = async (path: string, token = TOKEN) => {
		const answer = await handlers.fetch(
			new Request(`https://reads.test/v2/cdn/${path}${path.includes('?') ? '&' : '?'}token=${token}`),
			env
		)
		const text = await answer.text()
		let body: any = text
		try {
			body = JSON.parse(text)
		} catch {}
		return { status: answer.status, how: answer.headers.get(SAID), body, headers: answer.headers }
	}
	const purge = (event: Record<string, unknown>, key = KEY) =>
		handlers.fetch(
			new Request(`https://reads.test/purge?key=${key}`, {
				method: 'POST',
				body: JSON.stringify({ space_id: SPACE, ...event })
			}),
			env
		)
	/** A publish in Storyblok, and its webhook */
	const publish = async (id: number, title: string, told = true) => {
		const story = sb.state.stories.find(each => each.id === id)!
		story.content = { ...story.content, title }
		sb.state.cv++
		story.published_at = new Date(sb.state.cv * 1000 + 100).toISOString()
		if (told)
			await purge({
				action: 'published',
				story_id: id,
				story_uuid: story.uuid,
				full_slug: story.full_slug
			})
	}
	const asked = (from = 0) => sb.state.asked.slice(from).filter(path => !/^(spaces\/me|links)/.test(path))
	return { ...sb, db, env, handlers, get, purge, publish, asked }
}

test('an answer is asked of Storyblok once, then served as it was sent', async () => {
	const { get, asked } = worker()
	const first = await get('stories/about?version=published')
	expect([first.status, first.how, first.body.story.content.title]).toEqual([200, 'miss', 'About'])
	const again = await get('stories/about?version=published&cv=5&at=123')
	expect([again.status, again.how, again.body.story.content.title]).toEqual([200, 'hit', 'About'])
	expect(again.headers.get('access-control-allow-origin')).toBe('*')
	const list = await get('stories?starts_with=news/')
	expect([list.how, list.headers.get('total')]).toEqual(['miss', '1'])
	expect((await get('stories?starts_with=news/')).headers.get('total')).toBe('1')
	// the link tree, read first to know which slugs there are, says the version too
	expect(asked()).toEqual(['stories/about', 'stories'])
})

test('a publish makes stale what that story reaches, and leaves the rest', async () => {
	const { get, publish, asked, state } = worker()
	for (const path of ['stories/about', 'stories/home', 'stories?starts_with=news/', 'stories']) await get(path)
	const before = state.asked.length
	await publish(2, 'About us')

	const about = await get('stories/about')
	expect([about.how, about.body.story.content.title]).toEqual(['miss', 'About us'])
	expect((await get('stories/home')).how).toBe('hit')
	// a list under another folder is untouched; one no folder bounds is any publish's
	expect((await get('stories?starts_with=news/')).how).toBe('hit')
	expect((await get('stories')).how).toBe('miss')
	expect(asked(before)).toEqual(['stories/about', 'stories'])
})

test("anything but a story's publish makes everything stale", async () => {
	const { get, purge } = worker()
	await get('stories/about')
	await get('stories/home')
	const answer = await purge({ action: 'moved', story_id: 2 })
	expect(await answer.json()).toEqual({ stale: 'all' })
	expect((await get('stories/about')).how).toBe('miss')
	expect((await get('stories/home')).how).toBe('miss')
})

test("only the webhook's key makes anything stale, and only for a space served here", async () => {
	const { get, purge } = worker()
	await get('stories/about')
	expect((await purge({ action: 'moved' }, 'wrong')).status).toBe(403)
	expect(await (await purge({ action: 'moved', space_id: 5 })).json()).toEqual({ stale: 'nothing' })
	expect((await get('stories/about')).how).toBe('hit')
})

test('a publish no webhook told of is seen by the version having moved', async () => {
	const { get, publish, handlers, env } = worker()
	await get('stories/about')
	await get('stories/home')
	await publish(2, 'About us', false)
	// nothing asks Storyblok meanwhile, so nothing's noticed until the hourly look
	expect((await get('stories/about')).body.story.content.title).toBe('About')
	await handlers.scheduled(null, env)
	expect((await get('stories/about')).body.story.content.title).toBe('About us')
	expect((await get('stories/home')).how).toBe('hit')

	// and by a read that Storyblok answers at a newer version than was kept
	await publish(1, 'Welcome', false)
	expect((await get('stories/news/one')).how).toBe('miss')
	expect((await get('stories/home')).body.story.content.title).toBe('Welcome')
})

test("when Storyblok refuses or can't be reached, what was kept is served", async () => {
	for (const failing of [{ refusing: 403 }, { refusing: 429 }, { refusing: 404 }, { down: true }]) {
		const { get, publish, state } = worker()
		await get('stories/about')
		await get('stories/home')
		await publish(2, 'About us')
		Object.assign(state, failing)

		const stale = await get('stories/about')
		expect([stale.status, stale.how, stale.body.story.content.title]).toEqual([200, 'stale', 'About'])
		expect((await get('stories/home')).how).toBe('hit')
		// nothing was kept of this one: Storyblok's refusal is all there is to give
		expect((await get('stories?starts_with=zz/')).how).toBe('refused')

		Object.assign(state, { refusing: undefined, down: false })
		expect((await get('stories/about')).body.story.content.title).toBe('About us')
	}
})

test('a story unpublished is gone here too, once Storyblok says so while still answering', async () => {
	const { get, purge, state } = worker()
	await get('stories/about')
	state.stories = state.stories.filter(story => story.id !== 2)
	state.cv++
	await purge({ action: 'unpublished', story_id: 2 })
	expect((await get('stories/about')).status).toBe(404)
})

test('a slug with no published story is answered here, without asking Storyblok', async () => {
	const { get, asked, state, publish } = worker()
	const missing = await get('stories/wp-login.php')
	expect([missing.status, missing.how, missing.body]).toEqual([404, 'absent', ['This record could not be found']])
	await get('stories/also-nothing')
	expect(asked()).toEqual([])
	// a draft there is Storyblok's to answer
	expect((await get('stories/wp-login.php?version=draft')).how).toBe('pass')

	// one published there since is found: the tree went stale with the publish
	state.stories.push({ id: 9, uuid: 'u-9', full_slug: 'new', content: { title: 'New' } })
	await publish(9, 'New')
	expect((await get('stories/new')).body.story.content.title).toBe('New')
})

test("drafts and releases pass through, and nothing's kept of them", async () => {
	const { get, state } = worker()
	for (const path of ['stories/about?version=draft', 'stories/about?from_release=4']) {
		expect((await get(path)).how).toBe('pass')
		expect((await get(path)).how).toBe('pass')
	}
	expect(state.asked.filter(path => path.startsWith('stories/about')).length).toBe(4)
})

test("a token of a space not served here is refused, and one Storyblok doesn't know is its to answer", async () => {
	const { get, env } = worker()
	expect((await get('stories/about', 'other')).status).toBe(401)
	;(env as { SPACES: string }).SPACES = '5'
	expect((await get('stories/about')).status).toBe(403)
})

test('an answer read while something went stale is kept as stale', async () => {
	const { get, purge, state, handlers, env } = worker()
	await get('stories/home')
	const real = state.stories[1]!
	// the publish and its webhook land while the read of the old answer is on its way back
	const slow = serving((async (input: RequestInfo | URL, init?: RequestInit) => {
		const url = new URL(String(input))
		if (url.pathname.endsWith('stories/about')) {
			const answer = Response.json({
				story: { ...real, content: { title: 'Before' } },
				cv: state.cv
			})
			Object.defineProperty(answer, 'url', { value: `${url}&cv=${state.cv}` })
			state.cv++
			await purge({ action: 'published', story_id: 2, story_uuid: 'u-2', full_slug: 'about' })
			return answer
		}
		return storyblok().ask(input, init)
	}) as typeof fetch)
	const answer = await slow.fetch(new Request(`https://reads.test/v2/cdn/stories/about?token=${TOKEN}`), env)
	expect(((await answer.json()) as Story & { story: Story }).story.content.title).toBe('Before')
	void handlers
	real.content = { title: 'After' }
	expect((await get('stories/about')).body.story.content.title).toBe('After')
})

test('what happened is counted by the hour, and shown to whoever has the key', async () => {
	const { get, publish, purge, state, handlers, env } = worker()
	await get('stories/about')
	await get('stories/about')
	await get('stories/wp-login.php')
	await get('stories/about?version=draft')
	await publish(2, 'About us')
	state.refusing = 403
	await get('stories/about')
	await get('stories?starts_with=zz/')
	state.refusing = undefined

	const stats = (query: string) => handlers.fetch(new Request(`https://reads.test/stats?${query}`), env)
	expect((await stats('key=wrong')).status).toBe(403)
	// the webhook's key isn't this page's, nor this page's the webhook's
	expect((await stats(`key=${KEY}`)).status).toBe(403)
	expect((await purge({ action: 'moved' }, STATS_KEY)).status).toBe(403)
	const { spaces } = (await (await stats(`key=${STATS_KEY}&json`)).json()) as any
	expect(spaces[SPACE].last_day).toEqual({
		miss: 1,
		hit: 1,
		absent: 1,
		pass: 1,
		'purge some': 1,
		stale: 1,
		refused: 1
	})
	expect(spaces[SPACE].last_hour).toEqual(spaces[SPACE].last_week)
	expect(spaces[SPACE].hours.length).toBe(1)

	const html = await (await stats(`key=${STATS_KEY}`)).text()
	expect(html).toContain('<h2>Test space</h2>')
	expect(html).toContain('Storyblok is refusing this space')
	expect(html).toContain('<p class="big">40%</p>')
	expect(html).toContain('of 5 reads were answered without asking Storyblok')

	// a token of a space not served here is counted nowhere
	await get('stories/about', 'other')
	const after = (await (await stats(`key=${STATS_KEY}&json`)).json()) as any
	expect(Object.keys(after.spaces)).toEqual([String(SPACE)])
})

const told = async ({ handlers, env }: Pick<ReturnType<typeof worker>, 'handlers' | 'env'>, query = '&json') => {
	const answer = await handlers.fetch(new Request(`https://reads.test/stats?key=${STATS_KEY}${query}`), env)
	return query === '&json' ? ((await answer.json()) as any).spaces[SPACE] : answer.text()
}

test('a publish no webhook told of is counted, whether a read or the hourly look finds it', async () => {
	const it = worker()
	await it.get('stories/about')
	await it.publish(1, 'Welcome', false)
	await it.get('stories/news/one')
	expect((await told(it)).last_day['moved some']).toBe(1)
	await it.publish(1, 'Hello', false)
	await it.handlers.scheduled(null, it.env)
	expect((await told(it)).last_day['moved some']).toBe(2)
})

test("a read Storyblok can't make sense of isn't taken for it refusing the space", async () => {
	const it = worker()
	await it.get('stories/about')
	it.state.refusing = 422
	expect((await it.get('stories?per_page=1000')).status).toBe(422)
	expect((await told(it)).last_day).toEqual({ miss: 1, invalid: 1 })
	expect(await told(it, '')).toContain('Working normally')
})

test("a refusal that's over is said to be, not that Storyblok is still refusing", async () => {
	const it = worker()
	await it.get('stories/about')
	const hour = Math.floor(Date.now() / 3_600_000)
	const refused = (ago: number) =>
		it.db.db.query('INSERT INTO counts VALUES (?, ?, ?, ?)').run(String(SPACE), hour - ago, 'stale', 1)
	refused(5)
	expect(await told(it, '')).toContain('Storyblok refused this space earlier')
	refused(1)
	expect(await told(it, '')).toContain('Storyblok is refusing this space')
})

test("a page's reads are counted together, in one write for each kind of answer", async () => {
	const { ask, env, db } = worker()
	let writes = 0
	const counting = {
		...env,
		DB: { ...db, prepare: (sql: string) => (sql.includes('INTO counts') && writes++, db.prepare(sql)) }
	} as unknown as Env
	const handlers = serving(ask, 20)
	const work: Array<Promise<unknown>> = []
	for (let at = 0; at < 6; at++)
		await handlers.fetch(new Request(`https://reads.test/v2/cdn/stories/about?token=${TOKEN}`), counting, {
			waitUntil: each => void work.push(each)
		})
	await Promise.all(work)
	expect([work.length, writes]).toEqual([1, 2])
	expect((await told({ handlers, env })).last_day).toEqual({ miss: 1, hit: 5 })
	expect((await told({ handlers, env })).name).toBe('Test space')
})

test("a search passes through, and nothing's kept of it", async () => {
	const { get, env, state } = worker()
	for (let time = 0; time < 2; time++)
		expect((await get('stories?version=published&search_term=cable')).how).toBe('pass')
	expect(state.asked.filter(each => each.startsWith('stories'))).toHaveLength(2)
	expect(await env.DB.prepare('SELECT count(*) AS n FROM entries').bind().first()).toEqual({ n: 0 })
})

test('a list of whole stories is kept up to what a row holds, and no larger', async () => {
	const { get, state } = worker()
	state.stories[2].content.body = 'é'.repeat(700_000)
	await get('stories/news/one?version=published')
	expect((await get('stories/news/one?version=published')).how).toBe('hit')
	// under the limit in characters, over it in bytes
	state.stories[1].content.body = 'é'.repeat(1_000_000)
	await get('stories/about?version=published')
	expect((await get('stories/about?version=published')).how).toBe('miss')
})

test('a long list of picked stories is reached by each of them', async () => {
	const { get, publish, state, db } = worker()
	for (let id = 10; id < 260; id++)
		state.stories.push({ id, uuid: `u-${id}`, full_slug: `many/${id}`, content: { component: 'page' } })
	const picked = `stories?version=published&by_uuids=${state.stories.map(({ uuid }) => uuid).join(',')}`
	await get(picked)
	const { n } = db.db.query('SELECT count(*) AS n FROM tags').get() as { n: number }
	expect(n).toBeGreaterThanOrEqual(250)
	expect((await get(picked)).how).toBe('hit')
	await publish(259, 'New')
	expect((await get(picked)).how).toBe('miss')
})

test('a story kept is answered in one trip to the database, once its token is known', async () => {
	const { get, env } = worker()
	await get('stories/about?version=published')
	const trips: Array<string> = []
	const prepare = env.DB.prepare.bind(env.DB)
	env.DB.prepare = sql => (trips.push(sql), prepare(sql))
	expect((await get('stories/about?version=published')).how).toBe('hit')
	expect(trips.filter(sql => !sql.includes('counts'))).toHaveLength(1)
})

const LEARN = 'datasource_entries?version=published&per_page=1&at='

test('asked what the version is, it says the one everything kept is right for', async () => {
	const { get, publish, state } = worker()
	await get('stories/about?version=published')
	expect((await get(`${LEARN}1`)).body.cv).toBe(1000)
	const before = state.asked.length
	expect((await get(`${LEARN}2`)).how).toBe('hit')
	expect(state.asked).toHaveLength(before)
	// a publish of something else: the answer kept still names the version it was read at
	await publish(1, 'New home')
	expect((await get(`${LEARN}3`)).body.cv).toBe(1001)
	const about = await get('stories/about?version=published')
	expect([about.how, about.body.cv, about.headers.get(AT)]).toEqual(['hit', 1000, '1001'])
})

test("after a publish, no version's said until one's been learned", async () => {
	const { get, publish, state } = worker()
	await get('stories/about?version=published')
	await publish(1, 'New home')
	expect((await get('stories/about?version=published')).headers.get(AT)).toBe('0')
	state.refusing = 429
	const asked = await get(`${LEARN}1`)
	expect([asked.status, asked.body.cv]).toEqual([200, undefined])
	expect((await get('stories/about?version=published')).headers.get(AT)).toBe('0')
})

test('an answer read while something was published names no version', async () => {
	const { env, purge, state, ask } = worker()
	await serving(ask).fetch(new Request(`https://reads.test/v2/cdn/spaces/me?token=${TOKEN}`), env)
	const slow = (async (input: RequestInfo | URL, init?: RequestInit) => {
		const answer = await ask(input, init)
		if (String(input).includes('stories/about')) {
			state.cv++
			await purge({ action: 'published', story_id: 2, full_slug: 'about' })
		}
		return answer
	}) as typeof fetch
	const answer = await serving(slow).fetch(
		new Request(`https://reads.test/v2/cdn/stories/about?version=published&token=${TOKEN}`),
		env
	)
	expect([answer.status, answer.headers.get(AT)]).toEqual([200, '0'])
})

test("a server's memory in front of it shows a publish once the version's been asked for", async () => {
	const { handlers, env, publish } = worker()
	let out = 0
	const read = remembering((input, init) => (out++, handlers.fetch(new Request(input, init), env)))
	const learn = async () =>
		(await (await read(`https://reads.test/v2/cdn/${LEARN}${out}&token=${TOKEN}`)).json()).cv as number
	const title = async (slug: string, cv: number) =>
		(
			await (
				await read(`https://reads.test/v2/cdn/stories/${slug}?version=published&cv=${cv}&token=${TOKEN}`)
			).json()
		).story.content.title
	await title('home', await learn())
	let cv = await learn()
	for (let time = 0; time < 3; time++) {
		await publish(1, `Home ${time}`)
		cv = await learn()
		expect([await title('home', cv), await title('about', cv)]).toEqual([`Home ${time}`, 'About'])
		const before = out
		expect([await title('home', cv), await title('about', cv)]).toEqual([`Home ${time}`, 'About'])
		expect(out).toBe(before)
	}
})

test("a publish whose webhook is late isn't hidden by one learned of before it", async () => {
	const { handlers, env, state, get, publish, purge } = worker()
	state.cv = Math.floor(Date.now() / 1000) - 2
	const read = remembering((input, init) => handlers.fetch(new Request(input, init), env))
	const title = async (cv: number) =>
		(
			await (
				await read(`https://reads.test/v2/cdn/stories/about?version=published&cv=${cv}&token=${TOKEN}`)
			).json()
		).story.content.title
	await get('stories/about?version=published')
	await publish(1, 'New home')
	await publish(2, 'New about', false)
	const cv = (await get(`${LEARN}1`)).body.cv
	expect(await title(cv)).toBe('About')
	await purge({ action: 'published', story_id: 2, story_uuid: 'u-2', full_slug: 'about' })
	expect((await get(`${LEARN}2`)).body.cv).toBe(cv)
	expect(await title(cv)).toBe('New about')
})

test("it tells Storyblok's SDK it needn't hold itself to Storyblok's limits", async () => {
	const { get } = worker()
	const { headers } = await get('stories/about?version=published')
	expect(headers.get('x-ratelimit-policy')).toContain('q=1000')
})

/** Reads a page of each kind, so there's something kept that a change could reach */
const filled = async ({ get }: Pick<ReturnType<typeof worker>, 'get'>) => {
	for (const path of [
		'stories/about',
		'stories/home',
		'stories?starts_with=news/',
		'datasource_entries?datasource=x'
	])
		await get(path)
}
const hows = async ({ get }: Pick<ReturnType<typeof worker>, 'get'>) => [
	(await get('stories/about')).how,
	(await get('stories/home')).how,
	(await get('stories?starts_with=news/')).how
]

test('a draft that was saved leaves what was published as it is', async () => {
	const it = worker()
	await filled(it)
	it.state.cv++
	await it.handlers.scheduled(null, it.env)
	expect(await hows(it)).toEqual(['hit', 'hit', 'hit'])
	expect((await it.get('stories/about')).headers.get(AT)).toBe(String(it.state.cv))
	expect((await told(it)).last_day).toMatchObject({ 'moved some': 1 })

	// noticed by a read as well
	it.state.cv++
	await it.get('stories?starts_with=zz/')
	expect(await hows(it)).toEqual(['hit', 'hit', 'hit'])
	expect((await told(it)).last_day.moved).toBeUndefined()
})

test("a publish seen ahead of its webhook refreshes what it changed, and the webhook's still heard", async () => {
	const it = worker()
	await filled(it)
	await it.publish(2, 'About us', false)
	await it.get('stories?starts_with=zz/')
	expect(await hows(it)).toEqual(['miss', 'hit', 'hit'])
	expect((await it.get('stories/about')).body.story.content.title).toBe('About us')
	await it.purge({ action: 'published', story_id: 2, story_uuid: 'u-2', full_slug: 'about' })
	expect(await hows(it)).toEqual(['miss', 'hit', 'hit'])
})

test('a page of reads that all notice a move look into it once', async () => {
	const it = worker()
	await filled(it)
	it.state.cv++
	const before = it.state.asked.length
	await Promise.all(['aa/', 'bb/', 'cc/', 'dd/'].map(each => it.get(`stories?starts_with=${each}`)))
	expect(it.state.asked.slice(before).filter(each => each === 'links')).toHaveLength(1)
	expect(await hows(it)).toEqual(['hit', 'hit', 'hit'])
	expect((await told(it)).last_day['moved some']).toBe(1)
})

test("what can't be told apart refreshes everything", async () => {
	const changes: Record<string, (it: ReturnType<typeof worker>) => unknown> = {
		'an unpublish': ({ state }) => state.stories.splice(2, 1),
		'a story moved': ({ state }) => (state.stories[2].full_slug = 'old/one'),
		'a story published where it was moved to': ({ state }) =>
			Object.assign(state.stories[2], {
				full_slug: 'old/one',
				published_at: new Date((state.cv + 1) * 1000).toISOString()
			}),
		'one that appeared and was published before': ({ state }) =>
			state.stories.push({ id: 9, uuid: 'u-9', full_slug: 'nine', content: {} }),
		'no link tree kept': ({ env }) =>
			env.DB.prepare('DELETE FROM entries WHERE body LIKE \'{"links"%\'').bind().run()
	}
	for (const [name, change] of Object.entries(changes)) {
		const it = worker()
		await filled(it)
		await change(it)
		it.state.cv++
		await it.handlers.scheduled(null, it.env)
		expect([name, (await it.get('stories/about')).how]).toEqual([name, 'miss'])
		expect([name, (await told(it)).last_day.moved]).toEqual([name, 1])
	}
})

test('a new story that was published reaches the lists it joins, and no other page', async () => {
	const it = worker()
	await filled(it)
	it.state.cv++
	it.state.stories.push({
		id: 9,
		uuid: 'u-9',
		full_slug: 'news/nine',
		content: {},
		published_at: new Date(it.state.cv * 1000 + 100).toISOString()
	})
	await it.handlers.scheduled(null, it.env)
	expect(await hows(it)).toEqual(['hit', 'hit', 'miss'])
	expect((await it.get('stories/news/nine')).status).toBe(200)
})

test("an answer from before the version that's kept isn't taken for a newer one", async () => {
	const it = worker()
	await filled(it)
	it.state.cv--
	expect((await it.get('stories/news/one')).headers.get(AT)).toBe('0')
	expect(await hows(it)).toEqual(['hit', 'hit', 'hit'])
	it.state.cv++
	expect((await it.get('stories/news/one')).how).toBe('miss')
	expect((await it.get('stories/about')).headers.get(AT)).toBe(String(it.state.cv))
})

test("a list isn't left with a story that came and went since the link tree was read", async () => {
	const it = worker()
	await filled(it)
	it.state.cv++
	it.state.stories.push({
		id: 9,
		uuid: 'u-9',
		full_slug: 'news/nine',
		content: {},
		published_at: new Date(it.state.cv * 1000).toISOString()
	})
	await it.purge({ action: 'published', story_id: 9, story_uuid: 'u-9', full_slug: 'news/nine' })
	expect((await it.get('stories?starts_with=news/')).body.stories).toHaveLength(2)
	// unpublished well after, with no webhook, and the tree kept is still the one from before it
	it.state.stories.pop()
	it.state.cv += 1000
	await it.handlers.scheduled(null, it.env)
	expect((await it.get('stories?starts_with=news/')).body.stories).toHaveLength(1)
})

test('a story published just before the version kept, and in the next one, is refreshed', async () => {
	const it = worker()
	await filled(it)
	const about = it.state.stories[1]
	about.content = { ...about.content, title: 'About us' }
	about.published_at = new Date(it.state.cv * 1000 - 500).toISOString()
	it.state.cv++
	await it.handlers.scheduled(null, it.env)
	expect((await it.get('stories/about')).body.story.content.title).toBe('About us')
})

test("an answer that doesn't say how many there are isn't taken for all of them", async () => {
	for (const path of ['stories', 'links']) {
		const sb = storyblok()
		const it = worker()
		await filled(it)
		it.state.cv++
		sb.state.cv = it.state.cv
		const untold = serving((async (input: RequestInfo | URL, init?: RequestInit) => {
			const answer = await sb.ask(input, init)
			if (new URL(String(input)).pathname.endsWith(`/cdn/${path}`)) answer.headers.delete('total')
			return answer
		}) as typeof fetch)
		await untold.scheduled(null, it.env)
		expect([path, (await told(it)).last_day.moved]).toEqual([path, 1])
	}
})

test('looking into a move outlasts the read that noticed it', async () => {
	const it = worker()
	await filled(it)
	it.state.cv++
	const held: Array<Promise<unknown>> = []
	await it.handlers.fetch(
		new Request(`https://reads.test/v2/cdn/stories?starts_with=zz/&token=${TOKEN}`),
		it.env,
		{ waitUntil: work => void held.push(work) }
	)
	// the look into it, beside the counts
	expect(held).toHaveLength(2)
})
