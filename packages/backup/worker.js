// Storyblok space backups in R2. An hourly cron queues every space our token can see whose schedule is due
// (nightly at 03:00 UK time unless the plugin changed it), and the queue backs each one up. The space plugin
// (public/index.html) lists backups, sets the schedule, queues one on demand, and restores a story.
// Plugin requests carry Storyblok's App Bridge JWT, which pins them to the space it was issued for.
// The same cron queues a sweep of each space's story versions, every save and publish, into the bucket too:
// Storyblok drops them after as little as a day, depending on the plan, and moxy reads them back for Site Editor.
// ponytail: EU region only (mapi.storyblok.com). Spaces in other regions need their own API host.
import { due, next_at, parse_schedule } from './schedule.js'

const MAPI = 'https://mapi.storyblok.com/v1'
const PER_PAGE = 100

class ApiError extends Error {
	constructor(status, message) {
		super(message)
		this.status = status
	}
}

async function mapi(env, path, init = {}, tries = 6) {
	const res = await fetch(MAPI + path, {
		...init,
		headers: { authorization: env.STORYBLOK_TOKEN, 'content-type': 'application/json' }
	})
	if (res.status === 429 && tries > 1) {
		await new Promise(r => setTimeout(r, 1000 * (7 - tries)))
		return mapi(env, path, init, tries - 1)
	}
	if (!res.ok)
		throw new ApiError(res.status, `Storyblok ${res.status} on ${path}: ${(await res.text()).slice(0, 200)}`)
	return res.json()
}

async function paged(env, path, key) {
	const out = []
	for (let page = 1; ; page++) {
		const items = (await mapi(env, `${path}${path.includes('?') ? '&' : '?'}per_page=${PER_PAGE}&page=${page}`))[
			key
		]
		out.push(...items)
		if (items.length < PER_PAGE) return out
	}
}

// ponytail: 4 at a time keeps under the Management API rate limit; 429s back off in mapi().
async function each(items, fn, n = 4) {
	let i = 0
	await Promise.all(
		Array.from({ length: n }, async () => {
			while (i < items.length) await fn(items[i++])
		})
	)
}

const gzip = data =>
	new Response(new Blob([JSON.stringify(data)]).stream().pipeThrough(new CompressionStream('gzip'))).arrayBuffer()

// The stories list omits `content`, and the CDN drops field-level translations, so each story is read on its own.
// ponytail: one request per story. A space with tens of thousands of stories will outrun the queue's 15 minutes.
// ponytail: asset binaries aren't copied, only their metadata and CDN urls (same as the old GitHub Action).
async function backup(env, id, trigger) {
	const s = `/spaces/${id}`
	const { space } = await mapi(env, s)
	const stories = await paged(env, `${s}/stories`, 'stories')
	await each(stories, async story => {
		if (!story.is_folder) story.content = (await mapi(env, `${s}/stories/${story.id}`)).story.content
	})
	const datasources = await paged(env, `${s}/datasources`, 'datasources')
	// ponytail: default dimension only. Add a pass per dimension if a space uses them.
	await each(datasources, async d => {
		d.entries = await paged(env, `${s}/datasource_entries?datasource_id=${d.id}`, 'datasource_entries')
	})
	const data = {
		created_at: new Date().toISOString(),
		space,
		stories,
		components: (await mapi(env, `${s}/components`)).components,
		component_groups: (await mapi(env, `${s}/component_groups`)).component_groups,
		datasources,
		assets: await paged(env, `${s}/assets`, 'assets'),
		asset_folders: (await mapi(env, `${s}/asset_folders`)).asset_folders
	}
	const gz = await gzip(data)
	const key = `${id}/${data.created_at.slice(0, 19).replace(/:/g, '-')}.json.gz`
	await env.BACKUPS.put(key, gz, {
		httpMetadata: { contentType: 'application/gzip' },
		customMetadata: { stories: String(stories.length), trigger }
	})
	console.log(
		`Backed up space ${id} (${space.name}): ${stories.length} stories, ${gz.byteLength} bytes to ${key}`
	)
}

// Kept versions live at versions/:space/:story/:when-:name.json.gz, the content alone, gzipped, with who and when
// in the object's metadata. `when` counts down as time goes on, so R2, which lists keys in order, gives a story's
// newest first. `name` is Storyblok's version id, or `b` for one recovered from a nightly backup.
// moxy reads these keys (src/routes/apps/editor/history): change the two together.
const version_key = (id, story, at, name) =>
	`versions/${id}/${story}/${String(1e13 - Date.parse(at)).padStart(13, '0')}-${name}.json.gz`

async function keep(env, id, story, name, { created_at, status, user, release }, content) {
	await env.BACKUPS.put(version_key(id, story, created_at, name), await gzip(content), {
		httpMetadata: { contentType: 'application/gzip' },
		customMetadata: {
			created_at,
			status: status === 'published' ? 'published' : 'draft',
			...(user ? { user: String(user).slice(0, 200) } : {}),
			...(release ? { release: String(release) } : {})
		}
	})
}

const swept_key = id => `versions/${id}/swept.json`

// Storyblok lists a space's versions newest first, so a sweep reads back to where the last one got to. The first
// takes everything Storyblok still has. A version written twice lands on the same key, so overlap costs nothing.
async function sweep(env, id) {
	const saved = await env.BACKUPS.get(swept_key(id))
	let swept = saved ? await saved.json() : {}
	const save = patch => env.BACKUPS.put(swept_key(id), JSON.stringify((swept = { ...swept, ...patch })))
	// each story's oldest version Storyblok still had at the first sweep, which is where its backups take over
	const oldest = {}
	let newest
	let kept = 0
	reading: for (let page = 1; ; page++) {
		const { story_versions } = await mapi(
			env,
			`/spaces/${id}/story_versions?show_content=true&per_page=${PER_PAGE}&page=${page}`
		)
		const fresh = []
		for (const v of story_versions) {
			if (swept.at && v.created_at < swept.at) {
				await keep_all(env, id, fresh)
				kept += fresh.length
				break reading
			}
			newest ??= v
			oldest[v.story_id] = v.created_at
			// the one the last sweep ended on is listed again, and is already kept
			if (v.content && v.id !== swept.id) fresh.push(v)
		}
		await keep_all(env, id, fresh)
		kept += fresh.length
		if (story_versions.length < PER_PAGE) break
	}
	if (kept) console.log(`Kept ${kept} versions from space ${id}`)
	if (newest && newest.id !== swept.id) await save({ at: newest.created_at, id: newest.id })
	// the nightly backups hold what stories were before the first sweep
	if (swept.recovered !== true) {
		if (!swept.recovered) await save({ recovered: { before: oldest, done: null } })
		await recover(env, id, swept.recovered, save)
	}
}

const keep_all = (env, id, versions) =>
	each(versions, v => keep(env, id, v.story_id, v.id, { ...v, release: v.release_id }, v.content))

// One entry for each time a story had changed between backups, read oldest first, a backup at a time. It stops
// when its time is up and carries on from there at the next sweep, so a space with years of backups gets through
// them over a few hours. Starting again repeats at most one write a story, onto the keys it wrote before.
const RECOVER_FOR = 5 * 60e3
async function recover(env, id, { before, done }, save) {
	const until = Date.now() + RECOVER_FOR
	// ponytail: the first 1000 backups, which is a list() page; nightly, that's nearly three years
	const { objects } = await env.BACKUPS.list({ prefix: `${id}/` })
	const seen = new Map()
	let kept = 0
	for (const { key } of objects) {
		if (done && key <= done) continue
		if (Date.now() > until) {
			console.log(
				`Recovered ${kept} earlier versions of space ${id}'s stories, as far as ${done}; more next sweep`
			)
			return
		}
		const { stories } = await read(env, key)
		const changed = stories.filter(story => {
			if (story.is_folder || !story.content || !story.updated_at) return false
			// from a story's oldest version on, Storyblok's own are kept
			if (before[story.id] && story.updated_at >= before[story.id]) return false
			if (seen.get(story.id) === story.updated_at) return false
			seen.set(story.id, story.updated_at)
			return true
		})
		await each(changed, story =>
			keep(
				env,
				id,
				story.id,
				'b',
				{
					created_at: story.updated_at,
					status: story.published && !story.unpublished_changes ? 'published' : 'draft',
					user: story.last_author?.friendly_name
				},
				story.content
			)
		)
		kept += changed.length
		done = key
		await save({ recovered: { before, done } })
	}
	await save({ recovered: true })
	console.log(`Recovered ${kept} earlier versions of space ${id}'s stories from its backups`)
}

// Per-space state, kept next to the backups: the schedule, whether a backup is running, and the last failure.
const DEFAULT_SCHEDULE = { frequency: 'daily', hour: 3, weekday: 1, day: 1, timezone: 'Europe/London' }
const RUNNING_FOR = 20 * 60e3 // longer than any backup takes; after this a run that never reported back is over

async function state(env, id) {
	const obj = await env.BACKUPS.get(`spaces/${id}.json`)
	const saved = obj ? await obj.json() : {}
	return { ...saved, schedule: { ...DEFAULT_SCHEDULE, ...saved.schedule } }
}

async function update(env, id, patch) {
	await env.BACKUPS.put(`spaces/${id}.json`, JSON.stringify({ ...(await state(env, id)), ...patch }))
}

async function read(env, key) {
	const obj = await env.BACKUPS.get(key)
	if (!obj) throw new ApiError(404, 'Backup not found')
	return new Response(obj.body.pipeThrough(new DecompressionStream('gzip'))).json()
}

// Writes the backed-up content back as a draft. Storyblok keeps the overwritten version in the story's history.
// A story deleted since is recreated, under its old folder if that still exists, and gets a new id.
async function restore(env, id, key, story_id) {
	const story = (await read(env, key)).stories.find(s => s.id === story_id && !s.is_folder)
	if (!story) throw new ApiError(404, 'Story not in this backup')
	const s = `/spaces/${id}/stories`
	const fields = { name: story.name, slug: story.slug, content: story.content }
	const exists = await mapi(env, `${s}/${story_id}`).then(
		() => true,
		e => (e.status === 404 ? false : Promise.reject(e))
	)
	if (exists) {
		await mapi(env, `${s}/${story_id}`, {
			method: 'PUT',
			body: JSON.stringify({ story: fields, force_update: '1' })
		})
		return { recreated: false, id: story_id }
	}
	const parent =
		story.parent_id &&
		(await mapi(env, `${s}/${story.parent_id}`).then(
			() => story.parent_id,
			() => 0
		))
	const created = await mapi(env, s, {
		method: 'POST',
		body: JSON.stringify({
			story: { ...fields, parent_id: parent || 0, is_startpage: story.is_startpage, tag_list: story.tag_list }
		})
	})
	return { recreated: true, id: created.story.id }
}

const b64 = s => Uint8Array.from(atob(s.replace(/-/g, '+').replace(/_/g, '/')), c => c.charCodeAt(0))

// App Bridge JWT: HS256, signed with the plugin's client secret, carrying space_id, user_id and exp.
async function verify(request, env) {
	try {
		const [header, payload, sig] = (request.headers.get('authorization') ?? '')
			.replace(/^Bearer /, '')
			.split('.')
		const key = await crypto.subtle.importKey(
			'raw',
			new TextEncoder().encode(env.STORYBLOK_CLIENT_SECRET),
			{ name: 'HMAC', hash: 'SHA-256' },
			false,
			['verify']
		)
		if (!(await crypto.subtle.verify('HMAC', key, b64(sig), new TextEncoder().encode(`${header}.${payload}`))))
			return null
		const claims = JSON.parse(new TextDecoder().decode(b64(payload)))
		return claims.exp * 1000 > Date.now() && claims.space_id ? claims : null
	} catch {
		return null
	}
}

const json = (data, status = 200) => Response.json(data, { status })

async function api(request, env, url) {
	const claims = await verify(request, env)
	if (!claims) return json({ message: 'Invalid or expired Storyblok token' }, 401)
	const id = claims.space_id
	const [, , resource, name, action, story_id] = url.pathname.split('/') // /api/backups/:name/(download|stories)/:story_id?

	if (resource === 'schedule' && request.method === 'PUT') {
		const schedule = parse_schedule(await request.json().catch(() => null))
		if (!schedule) return json({ message: 'Invalid schedule' }, 400)
		await update(env, id, { schedule })
		console.log(`User ${claims.user_id} set space ${id} to ${JSON.stringify(schedule)}`)
		return json({ schedule, next_at: schedule.frequency === 'off' ? null : next_at(schedule) })
	}
	if (resource !== 'backups') return json({ message: 'Not found' }, 404)

	if (!name) {
		if (request.method === 'POST') {
			const { running_since } = await state(env, id)
			if (Date.now() - Date.parse(running_since ?? 0) > RUNNING_FOR) {
				await update(env, id, { running_since: new Date().toISOString() })
				await env.QUEUE.send({ space_id: id, trigger: 'manual' })
			}
			return json({ queued: true }, 202)
		}
		const [{ objects }, { schedule, running_since, last_error }] = await Promise.all([
			env.BACKUPS.list({ prefix: `${id}/`, include: ['customMetadata'] }),
			state(env, id)
		])
		// ponytail: newest 1000 is a list() page; R2 lists keys in order, and ISO names sort by date.
		return json({
			backups: objects.reverse().map(o => ({
				name: o.key.slice(`${id}/`.length),
				uploaded: o.uploaded,
				size: o.size,
				stories: +(o.customMetadata?.stories ?? 0),
				trigger: o.customMetadata?.trigger ?? 'scheduled'
			})),
			schedule,
			next_at: schedule.frequency === 'off' ? null : next_at(schedule),
			running: Date.now() - Date.parse(running_since ?? 0) < RUNNING_FOR,
			last_error: last_error ?? null
		})
	}

	if (!/^[\w-]+\.json\.gz$/.test(name)) return json({ message: 'Bad backup name' }, 400)
	const key = `${id}/${name}`

	if (action === 'download') {
		const obj = await env.BACKUPS.get(key)
		if (!obj) return json({ message: 'Backup not found' }, 404)
		return new Response(obj.body, { headers: { 'content-type': 'application/gzip' } })
	}
	if (action === 'stories' && !story_id) {
		const { stories } = await read(env, key)
		return json(stories.filter(s => !s.is_folder).map(s => ({ id: s.id, name: s.name, full_slug: s.full_slug })))
	}
	if (action === 'stories' && request.method === 'POST') {
		console.log(`User ${claims.user_id} restoring story ${story_id} in space ${id} from ${name}`)
		return json(await restore(env, id, key, Number(story_id)))
	}
	return json({ message: 'Not found' }, 404)
}

export default {
	async fetch(request, env) {
		const url = new URL(request.url)
		if (!url.pathname.startsWith('/api/')) return env.ASSETS.fetch(request)
		try {
			return await api(request, env, url)
		} catch (e) {
			console.error(e)
			return json({ message: e.message }, e.status ?? 500)
		}
	},

	// Hourly: queue each space whose schedule is due, and a sweep of each one's versions, one message each, so a
	// slow space can't starve the rest.
	async scheduled(controller, env) {
		const now = new Date(controller.scheduledTime)
		const { spaces } = await mapi(env, '/spaces')
		const schedules = await Promise.all(spaces.map(s => state(env, s.id).then(st => st.schedule)))
		const ids = spaces.filter((_, i) => due(schedules[i], now)).map(s => s.id)
		// versions are swept every hour, whenever backups are on: Storyblok may only keep them a day
		const sweeps = spaces.filter((_, i) => schedules[i].frequency !== 'off').map(s => s.id)
		const messages = [
			...ids.map(id => ({ body: { space_id: id, trigger: 'scheduled' } })),
			...sweeps.map(id => ({ body: { space_id: id, versions: true } }))
		]
		for (let i = 0; i < messages.length; i += 100) await env.QUEUE.sendBatch(messages.slice(i, i + 100))
		console.log(
			`Queued ${ids.length} of ${spaces.length} spaces to back up, ${sweeps.length} to sweep for versions`
		)
	},

	// A failure is kept for the plugin to show, then rethrown so the queue retries.
	async queue(batch, env) {
		for (const { body } of batch.messages) {
			// thrown as it is for the queue to retry; the next hour's sweep reads back over whatever this one missed
			if (body.versions) {
				await sweep(env, body.space_id)
				continue
			}
			try {
				await backup(env, body.space_id, body.trigger ?? 'scheduled')
				await update(env, body.space_id, { running_since: null, last_error: null })
			} catch (e) {
				await update(env, body.space_id, {
					running_since: null,
					last_error: { message: e.message, at: new Date().toISOString() }
				})
				throw e
			}
		}
	}
}
