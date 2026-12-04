// Backup, list and restore through the real handlers, against a stubbed Storyblok and an in-memory R2.
import { expect, test } from 'bun:test'
import worker from './worker.js'
import { due, next_at } from './schedule.js'

const secret = 'test-secret'
const stories = {
	1: {
		id: 1,
		name: 'Home',
		slug: 'home',
		full_slug: 'home',
		is_folder: false,
		parent_id: 0,
		content: { component: 'page', title: 'Old' }
	},
	2: { id: 2, name: 'Blog', slug: 'blog', full_slug: 'blog', is_folder: true, parent_id: 0 },
	3: {
		id: 3,
		name: 'Post',
		slug: 'post',
		full_slug: 'blog/post',
		is_folder: false,
		parent_id: 2,
		content: { component: 'post', body: 'Hi' }
	}
}
const writes = []
// newest first, as Storyblok lists them
let versions = []
globalThis.fetch = async (url, init = {}) => {
	const path = new URL(url).pathname.replace('/v1/spaces/42', '')
	if (init.method) {
		writes.push({ method: init.method, path, body: JSON.parse(init.body) })
		return Response.json({ story: { id: 99 } })
	}
	const story = path.match(/^\/stories\/(\d+)$/)
	if (story)
		return stories[story[1]]
			? Response.json({ story: stories[story[1]] })
			: new Response('gone', { status: 404 })
	if (path === '/story_versions') {
		const page = +new URL(url).searchParams.get('page')
		return Response.json({ story_versions: page === 1 ? versions : [] })
	}
	if (path === '/stories') return Response.json({ stories: Object.values(stories).map(({ content, ...s }) => s) })
	if (path === '') return Response.json({ space: { id: 42, name: 'Test' } })
	if (path === '/datasources') return Response.json({ datasources: [{ id: 7 }] })
	if (path === '/datasource_entries') return Response.json({ datasource_entries: [{ name: 'a', value: 'b' }] })
	const key = path.slice(1)
	return Response.json({ [key]: [{ id: 1 }] })
}

const r2 = new Map()
const env = {
	STORYBLOK_TOKEN: 'pat',
	STORYBLOK_CLIENT_SECRET: secret,
	QUEUE: { send: async () => {} },
	BACKUPS: {
		put: async (key, body, opts) => r2.set(key, { body, ...opts }),
		get: async key =>
			r2.has(key) && {
				body: new Response(r2.get(key).body).body,
				json: () => new Response(r2.get(key).body).json()
			},
		list: async ({ prefix }) => ({
			objects: [...r2]
				.filter(([k]) => k.startsWith(prefix))
				.map(([key, v]) => ({
					key,
					size: v.body.byteLength,
					uploaded: new Date(),
					customMetadata: v.customMetadata
				}))
		})
	}
}

const b64url = b => Buffer.from(b).toString('base64url')
async function jwt(claims) {
	const data = `${b64url(JSON.stringify({ alg: 'HS256' }))}.${b64url(JSON.stringify(claims))}`
	const key = await crypto.subtle.importKey(
		'raw',
		new TextEncoder().encode(secret),
		{ name: 'HMAC', hash: 'SHA-256' },
		false,
		['sign']
	)
	return `${data}.${b64url(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(data)))}`
}
const call = async (path, token, method = 'GET') =>
	worker.fetch(new Request(`https://x${path}`, { method, headers: { authorization: `Bearer ${token}` } }), env)

test('backup, list, restore', async () => {
	await worker.queue({ messages: [{ body: { space_id: 42, trigger: 'manual' } }] }, env)
	const token = await jwt({ space_id: 42, user_id: 1, exp: Date.now() / 1000 + 60 })

	expect((await call('/api/backups', 'nope')).status).toBe(401)
	expect((await call('/api/backups', await jwt({ space_id: 42, exp: 1 }))).status).toBe(401)
	// Another space's token can't see this space's backups.
	expect(
		(await (await call('/api/backups', await jwt({ space_id: 43, exp: Date.now() / 1000 + 60 }))).json()).backups
	).toEqual([])

	const listing = await (await call('/api/backups', token)).json()
	const [backup] = listing.backups
	expect(backup).toMatchObject({ stories: 3, trigger: 'manual' })
	expect(listing).toMatchObject({ schedule: { frequency: 'daily', hour: 3 }, running: false, last_error: null })
	expect((await call(`/api/backups/..%2F43%2Fx.json.gz/stories`, token)).status).toBe(400)
	expect(await (await call(`/api/backups/${backup.name}/stories`, token)).json()).toEqual([
		{ id: 1, name: 'Home', full_slug: 'home' },
		{ id: 3, name: 'Post', full_slug: 'blog/post' }
	])

	// Existing story: overwrite its draft.
	expect(await (await call(`/api/backups/${backup.name}/stories/1`, token, 'POST')).json()).toEqual({
		recreated: false,
		id: 1
	})
	expect(writes.pop()).toEqual({
		method: 'PUT',
		path: '/stories/1',
		body: {
			story: { name: 'Home', slug: 'home', content: { component: 'page', title: 'Old' } },
			force_update: '1'
		}
	})

	// Deleted story whose folder is gone too: recreated at the root.
	delete stories[3]
	delete stories[2]
	expect(await (await call(`/api/backups/${backup.name}/stories/3`, token, 'POST')).json()).toEqual({
		recreated: true,
		id: 99
	})
	expect(writes.pop()).toMatchObject({
		method: 'POST',
		path: '/stories',
		body: { story: { slug: 'post', parent_id: 0, content: { body: 'Hi' } } }
	})
})

test('schedules', () => {
	const london = { frequency: 'daily', hour: 3, weekday: 1, day: 1, timezone: 'Europe/London' }
	// 03:00 in London is 02:00 UTC in summer.
	expect(due(london, new Date('2026-09-28T02:00:00Z'))).toBe(true)
	expect(due(london, new Date('2026-09-28T03:00:00Z'))).toBe(false)
	expect(due({ ...london, frequency: 'weekly', weekday: 1 }, new Date('2026-09-28T02:00:00Z'))).toBe(true) // a Monday
	expect(due({ ...london, frequency: 'weekly', weekday: 2 }, new Date('2026-09-28T02:00:00Z'))).toBe(false)
	expect(due({ ...london, frequency: 'monthly', day: 28 }, new Date('2026-09-28T02:00:00Z'))).toBe(true)
	expect(due({ ...london, frequency: 'off' }, new Date('2026-09-28T02:00:00Z'))).toBe(false)
	expect(next_at(london, new Date('2026-09-28T21:14:00Z'))).toBe('2026-09-29T02:00:00.000Z')
	// In winter London is on UTC.
	expect(next_at({ ...london, frequency: 'monthly', day: 1 }, new Date('2026-12-15T12:00:00Z'))).toBe(
		'2027-01-01T03:00:00.000Z'
	)
})

test('schedule endpoint and failures', async () => {
	const token = await jwt({ space_id: 42, user_id: 1, exp: Date.now() / 1000 + 60 })
	const put = body =>
		worker.fetch(
			new Request('https://x/api/schedule', {
				method: 'PUT',
				headers: { authorization: `Bearer ${token}` },
				body: JSON.stringify(body)
			}),
			env
		)
	expect((await put({ frequency: 'hourly' })).status).toBe(400)
	expect((await put({ frequency: 'weekly', hour: 22, weekday: 5, day: 1, timezone: 'Not/AZone' })).status).toBe(
		400
	)
	const saved = await (
		await put({ frequency: 'weekly', hour: 22, weekday: 5, day: 1, timezone: 'Europe/London' })
	).json()
	expect(saved.schedule.frequency).toBe('weekly')
	expect((await (await call('/api/backups', token)).json()).schedule.weekday).toBe(5)

	// A failed backup is recorded for the plugin, and rethrown so the queue retries it.
	const real = globalThis.fetch
	globalThis.fetch = async () => new Response('down', { status: 500 })
	await expect(worker.queue({ messages: [{ body: { space_id: 42 } }] }, env)).rejects.toThrow('Storyblok 500')
	globalThis.fetch = real
	expect((await (await call('/api/backups', token)).json()).last_error.message).toContain('Storyblok 500')
})

test('versions are swept into the bucket, and earlier ones recovered from backups', async () => {
	const unzip = async key =>
		new Response(new Response(r2.get(key).body).body.pipeThrough(new DecompressionStream('gzip'))).json()
	const kept = () => [...r2.keys()].filter(k => k.startsWith('versions/42/') && !k.endsWith('swept.json')).sort()

	// a backup from before Storyblok's versions begin, holding a story as it was then
	stories[1] = {
		...stories[1],
		updated_at: '2026-11-01T10:00:00.000Z',
		published: true,
		last_author: { friendly_name: 'Dan' }
	}
	await worker.queue({ messages: [{ body: { space_id: 42, trigger: 'manual' } }] }, env)

	versions = [
		{
			id: 12,
			story_id: 1,
			created_at: '2026-12-04T13:45:00.000Z',
			status: 'published',
			user: 'Dan',
			content: { title: 'B' }
		},
		{
			id: 11,
			story_id: 1,
			created_at: '2026-12-04T13:31:00.000Z',
			status: 'draft',
			user: 'Dan',
			content: { title: 'A' }
		}
	]
	await worker.queue({ messages: [{ body: { space_id: 42, versions: true } }] }, env)
	// newest first in key order, the recovered one last
	const first = kept()
	expect(first.map(k => k.split('-').pop())).toEqual(['12.json.gz', '11.json.gz', 'b.json.gz'])
	expect(first.every(k => k.startsWith('versions/42/1/'))).toBe(true)
	expect(await unzip(first[0])).toEqual({ title: 'B' })
	expect(r2.get(first[0]).customMetadata).toEqual({
		created_at: '2026-12-04T13:45:00.000Z',
		status: 'published',
		user: 'Dan'
	})
	expect(await unzip(first[2])).toEqual({ component: 'page', title: 'Old' })
	expect(r2.get(first[2]).customMetadata).toMatchObject({ created_at: '2026-11-01T10:00:00.000Z', user: 'Dan' })

	// the next sweep takes what's new, reads no further back than it got to, and recovers nothing twice
	versions = [
		{
			id: 13,
			story_id: 3,
			created_at: '2026-12-04T15:00:00.000Z',
			status: 'draft',
			user: 'Dan',
			content: { body: 'C' }
		},
		...versions
	]
	const puts = r2.size
	await worker.queue({ messages: [{ body: { space_id: 42, versions: true } }] }, env)
	expect(kept().length).toBe(4)
	expect(r2.size).toBe(puts + 1)
	expect(kept().some(k => k.startsWith('versions/42/3/') && k.endsWith('-13.json.gz'))).toBe(true)

	// the plugin's list of backups doesn't take versions for backups
	const token = await jwt({ space_id: 42, user_id: 1, exp: Date.now() / 1000 + 60 })
	const { backups } = await (await call('/api/backups', token)).json()
	expect(backups.every(b => /^[\w-]+\.json\.gz$/.test(b.name))).toBe(true)
})

test('recovery carries on from the backup it got to', async () => {
	const at = n => `2026-0${n}-01T03-00-00`
	const backup = async (n, title) =>
		r2.set(`44/${at(n)}.json.gz`, {
			body: await new Response(
				new Blob([
					JSON.stringify({
						stories: [{ id: 5, updated_at: `2026-0${n}-01T02:00:00.000Z`, content: { title } }]
					})
				])
					.stream()
					.pipeThrough(new CompressionStream('gzip'))
			).arrayBuffer()
		})
	await backup(1, 'January')
	await backup(2, 'February')
	await backup(3, 'March')
	// an earlier sweep got through January's before its time was up
	r2.set('versions/44/swept.json', {
		body: JSON.stringify({
			recovered: { before: { 5: '2026-03-01T00:00:00.000Z' }, done: `44/${at(1)}.json.gz` }
		})
	})
	// a space with no versions left in Storyblok
	const real = globalThis.fetch
	globalThis.fetch = async () => Response.json({ story_versions: [] })
	await worker.queue({ messages: [{ body: { space_id: 44, versions: true } }] }, env)
	globalThis.fetch = real
	// February's alone: January's was done, and by March Storyblok's own versions of the story had begun
	const kept = [...r2.keys()].filter(k => k.startsWith('versions/44/5/'))
	expect(kept.length).toBe(1)
	expect(r2.get(kept[0]).customMetadata.created_at).toBe('2026-02-01T02:00:00.000Z')
	expect(JSON.parse(r2.get('versions/44/swept.json').body)).toEqual({ recovered: true })
})

test('the hourly cron queues a sweep for each space with backups on', async () => {
	const sent = []
	const realm = { ...env, QUEUE: { sendBatch: async batch => sent.push(...batch.map(m => m.body)) } }
	const real = globalThis.fetch
	globalThis.fetch = async url =>
		new URL(url).pathname === '/v1/spaces' ? Response.json({ spaces: [{ id: 42 }, { id: 43 }] }) : real(url)
	r2.set('spaces/43.json', { body: JSON.stringify({ schedule: { frequency: 'off' } }) })
	// noon: nobody's backup hour
	await worker.scheduled({ scheduledTime: Date.parse('2026-12-04T12:00:00Z') }, realm)
	globalThis.fetch = real
	expect(sent).toEqual([{ space_id: 42, versions: true }])
})
