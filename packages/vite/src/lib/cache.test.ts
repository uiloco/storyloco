import { describe, expect, test } from "bun:test"
import { createHmac } from "node:crypto"
import {
	EXPLAIN,
	MISSING,
	PURGE_PATH,
	SHARED,
	TAG,
	TAGS,
	cache,
	choice,
	content_read,
	purge,
	purged,
	purged_after,
	remote_name,
	shareable,
	signed_by_storyblok,
	take,
	uncached,
	verdict,
} from "./cache.js"
import { version_shared } from "./purge.js"
import { StoryblokClient } from "./storyblok.svelte"

const SITE = "https://example.com"

type Extra = {
	locals?: Record<string, unknown>
	init?: RequestInit
	isDataRequest?: boolean
	isRemoteRequest?: boolean
	/** The page a remote function was asked from, which SvelteKit makes `event.url` */
	page?: string
}

const shown = (path = "/about", { locals = {}, init, page, ...rest }: Extra = {}) =>
	({
		request: new Request(SITE + path, init),
		url: new URL(SITE + (page ?? path)),
		locals,
		isDataRequest: false,
		isRemoteRequest: false,
		...rest,
	}) as unknown as Parameters<typeof shareable>[0]

const html = (init: ResponseInit = {}) =>
	new Response("<html></html>", {
		...init,
		headers: { "content-type": "text/html", ...init.headers },
	})

describe("shareable: a page", () => {
	test("a published page is", async () => {
		expect(await shareable(shown(), html())).toBe(true)
		expect(await shareable(shown("/about", { init: { method: "HEAD" } }), html())).toBe(true)
	})

	test("an editor's, a guest's or a draft isn't", async () => {
		expect(await shareable(shown("/about", { locals: { editor: {} } }), html())).toBe(false)
		expect(await shareable(shown("/about", { locals: { guest: {} } }), html())).toBe(false)
		expect(await shareable(shown("/about", { locals: { version: "draft" } }), html())).toBe(false)
		// a site that picks its own version, as the hook would
		expect(await shareable(shown("/about?_storyblok=1"), html())).toBe(false)
		// the key previews are moved onto, and the one that ends a preview, are never kept: a
		// visitor's published copy there would be what the CDN hands the next preview
		expect(
			await shareable(shown("/about?_storyblok=1", { locals: { version: "published" } }), html())
		).toBe(false)
		expect(
			await shareable(shown("/about?_storyblok=off", { locals: { version: "published" } }), html())
		).toBe(false)
		expect(await shareable(shown("/about?_storyloco=1"), html())).toBe(false)
	})

	test("one visitor's isn't: a cookie set, a password given, or marked", async () => {
		expect(await shareable(shown(), html({ headers: { "set-cookie": "a=b" } }))).toBe(false)
		expect(
			await shareable(shown("/about", { init: { headers: { authorization: "Basic x" } } }), html())
		).toBe(false)
		const event = shown()
		uncached(event)
		expect(await shareable(event, html())).toBe(false)
		expect(await shareable(shown(), html())).toBe(true)
	})

	test("nor is a post, a failure, or an endpoint", async () => {
		expect(await shareable(shown("/about", { init: { method: "POST" } }), html())).toBe(false)
		expect(await shareable(shown(), html({ status: 500 }))).toBe(false)
		expect(await shareable(shown("/robots.txt"), new Response("User-agent: *"))).toBe(false)
	})

	test("a 404 is, briefly, unless the site can't tell one from a failure", async () => {
		expect(await verdict(shown(), html({ status: 404 }))).toEqual({ share: true, missing: true })
		expect(await shareable(shown(), html({ status: 404 }), { not_found: false })).toBe(false)
	})

	test("says why not", async () => {
		expect(await verdict(shown("/about", { locals: { editor: {} } }), html())).toEqual({
			share: false,
			why: "an editor's",
		})
		expect(await verdict(shown(), html({ status: 500 }))).toEqual({ share: false, why: "a 500" })
	})
})

describe("shareable: navigation data", () => {
	const data = (body: unknown, options = {}, init?: ResponseInit) =>
		shareable(
			shown("/about/__data.json", { isDataRequest: true }),
			Response.json(body, init),
			options
		)

	test("is, with every load answered or skipped", async () => {
		expect(
			await data({ type: "data", nodes: [{ type: "skip" }, { type: "data", data: [] }] })
		).toBe(true)
		expect(await data({ type: "data", nodes: [null, { type: "data", data: [] }] })).toBe(true)
	})

	test("isn't with a load that failed inside its 200, or a redirect", async () => {
		expect(
			await data({ type: "data", nodes: [{ type: "skip" }, { type: "error", error: {} }] })
		).toBe(false)
		expect(await data({ type: "data", nodes: [{ type: "error", error: {}, status: 500 }] })).toBe(
			false
		)
		expect(await data({ type: "redirect", location: "/" })).toBe(false)
		expect(await data({ type: "data" })).toBe(false)
		expect(await data({ type: "data", nodes: [] }, {}, { status: 500 })).toBe(false)
	})

	test("a 404 inside it is, but only when it says it's a 404", async () => {
		const missing = {
			type: "data",
			nodes: [{ type: "skip" }, { type: "error", error: {}, status: 404 }],
		}
		expect(await data(missing)).toBe(true)
		expect(await data(missing, { not_found: false })).toBe(false)
		// as SvelteKit 3 says it
		const three = { type: "data", nodes: [null, { type: "error", error: { status: 404 } }] }
		expect(
			await verdict(shown("/x/__data.json", { isDataRequest: true }), Response.json(three))
		).toEqual({
			share: true,
			missing: true,
		})
		expect(await data({ type: "data", nodes: [{ type: "error", error: { status: 500 } }] })).toBe(
			false
		)
		const unsaid = { type: "data", nodes: [{ type: "error", error: { message: "Not found" } }] }
		expect(await data(unsaid)).toBe(false)
	})

	test("streamed data isn't read, so isn't shared", async () => {
		const streamed = new Response('{"type":"data","nodes":[]}', {
			headers: { "content-type": "text/sveltekit-data" },
		})
		expect(await shareable(shown("/about/__data.json", { isDataRequest: true }), streamed)).toBe(
			false
		)
	})
})

describe("shareable: a remote function", () => {
	const QUERY = "/_app/remote/1x2y3z/get_products?payload=abc"
	const asked = (extra: Extra = {}) =>
		shown(QUERY, { isRemoteRequest: true, page: "/shop", ...extra })
	const result = () => Response.json({ type: "result", data: "[]" })
	const queries = ["get_products"]

	test("its name", () => {
		expect(remote_name(new Request(SITE + QUERY))).toBe("get_products")
		expect(remote_name(new Request(`${SITE}/base/_app/remote/1x2y3z/get_products`))).toBe(
			"get_products"
		)
		expect(remote_name(new Request(`${SITE}/about`))).toBeUndefined()
	})

	test("is when it's named and it answered", async () => {
		expect(await shareable(asked(), result(), { queries })).toBe(true)
		expect(await shareable(asked(), result(), { queries: new Set(queries) })).toBe(true)
	})

	test("is, unasked, when it read content through storyloco and nothing of the visitor's", async () => {
		const event = asked()
		content_read(event)
		expect(await shareable(event, result())).toBe(true)
		expect(await shareable(event, result(), { queries: false })).toBe(false)
	})

	test("isn't when it read no content and isn't named: a country, a session", async () => {
		expect(await verdict(asked(), result())).toEqual({
			share: false,
			why: "a remote function that read no content, and isn't named",
		})
		expect(await shareable(asked(), result(), { queries: ["get_country"] })).toBe(false)
		expect(await shareable(asked(), result(), { queries: false })).toBe(false)
	})

	test("isn't when it threw, which is still a 200", async () => {
		const threw = Response.json({ type: "error", error: { message: "Internal server error" } })
		expect(await shareable(asked(), threw, { queries })).toBe(false)
		expect(await shareable(asked(), new Response("<html>"), { queries })).toBe(false)
	})

	test("isn't a draft's, asked from a preview's page or moved off the cache", async () => {
		expect(await shareable(asked({ page: "/shop?_storyblok=1" }), result(), { queries })).toBe(
			false
		)
		expect(await shareable(asked({ locals: { version: "draft" } }), result(), { queries })).toBe(
			false
		)
		expect(
			await shareable(
				shown(`${QUERY}&_storyloco=1`, { isRemoteRequest: true, page: "/shop" }),
				result(),
				{
					queries,
				}
			)
		).toBe(false)
	})

	test("isn't once the query has said its answer hid a failure", async () => {
		const event = asked()
		uncached(event)
		expect(await shareable(event, result(), { queries })).toBe(false)
	})
})

/** An event real enough for the hook to watch: cookies, headers and an address to be read */
function visit(path = "/about", extra: Extra & { cookies?: Record<string, string> } = {}) {
	const { cookies = {}, ...rest } = extra
	const event = shown(path, rest) as unknown as Record<string, unknown>
	event.cookies = {
		get: (name: string) => cookies[name],
		getAll: () => Object.entries(cookies).map(([name, value]) => ({ name, value })),
		set: () => {},
	}
	event.getClientAddress = () => "203.0.113.1"
	return event as unknown as Parameters<ReturnType<typeof cache>>[0]["event"]
}

describe("cache", () => {
	type Input = Parameters<ReturnType<typeof cache>>[0]
	type Event = Input["event"]
	const run = async (
		handle: ReturnType<typeof cache>,
		event: Event = visit(),
		respond: (event: Event) => Response | Promise<Response> = () => html()
	) => (await handle({ event, resolve: () => respond(event) } as unknown as Input)).headers

	test("shares a published page, tagged for a purge, and says so", async () => {
		const headers = await run(cache())
		expect(headers.get("cache-control")).toBe(SHARED)
		// its own tag, for a purge of everything, and one for what it read: nothing here, so any publish
		expect(headers.get("vercel-cache-tag")).toBe(`${TAG},${TAG}-any`)
		expect(headers.get(EXPLAIN)).toBe("shared")
		expect((await run(cache({ stories: false }))).get("vercel-cache-tag")).toBe(TAG)
	})

	test("as a hook itself, without being set up", async () => {
		const event = visit()
		const response = await cache({ event, resolve: () => html() } as unknown as Input)
		expect(response.headers.get("cache-control")).toBe(SHARED)
	})

	test("a page that isn't there is shared for a minute", async () => {
		const headers = await run(cache(), visit(), () => html({ status: 404 }))
		expect(headers.get("cache-control")).toBe(MISSING)
		expect(headers.get(EXPLAIN)).toBe("shared; not found")
		const off = await run(cache({ not_found: false }), visit(), () => html({ status: 404 }))
		expect(off.get("cache-control")).toBeNull()
	})

	test("leaves anything else as it came, and says why", async () => {
		const headers = await run(cache(), visit("/about", { locals: { editor: {} } }))
		expect(headers.get("cache-control")).toBeNull()
		expect(headers.get("vercel-cache-tag")).toBeNull()
		expect(headers.get(EXPLAIN)).toBe("private; an editor's")
		const data = await run(cache(), visit("/about/__data.json", { isDataRequest: true }), () =>
			Response.json(
				{ type: "data", nodes: [{ type: "error", error: {} }] },
				{ headers: { "cache-control": "private, no-store" } }
			)
		)
		expect(data.get("cache-control")).toBe("private, no-store")
		expect(data.get(EXPLAIN)).toBe("private; a load that failed")
	})

	test("a page that read a cookie, the visitor's country or their address is theirs", async () => {
		const read = async (look: (event: Event) => unknown, extra: Parameters<typeof visit>[1] = {}) =>
			(await run(cache(), visit("/about", extra), (event) => (look(event), html()))).get(EXPLAIN)

		expect(await read((event) => event.cookies.get("session"))).toBe("private; read cookie session")
		// found or not: the next visitor might have one
		expect(await read((event) => event.cookies.get("theme"), { cookies: { theme: "dark" } })).toBe(
			"private; read cookie theme"
		)
		expect(await read((event) => event.cookies.getAll())).toBe("private; read cookies")
		expect(await read((event) => event.request.headers.get("X-Vercel-IP-Country"))).toBe(
			"private; read header x-vercel-ip-country"
		)
		expect(await read((event) => event.request.headers.get("user-agent"))).toBe(
			"private; read header user-agent"
		)
		expect(await read((event) => event.request.headers.has("cookie"))).toBe(
			"private; read header cookie"
		)
		expect(await read((event) => event.getClientAddress())).toBe(
			"private; read the visitor's address"
		)
		// what SvelteKit reads for itself says nothing of the visitor
		expect(await read((event) => event.request.headers.get("accept"))).toBe("shared")
	})

	test("going through every header, or copying the request, counts as reading them", async () => {
		const read = async (look: (event: Event) => unknown) =>
			(await run(cache(), visit(), (event) => (look(event), html()))).get(EXPLAIN)

		expect(await read((event) => Object.fromEntries(event.request.headers))).toBe(
			"private; read every header"
		)
		expect(await read((event) => event.request.headers.forEach(() => {}))).toBe(
			"private; read every header"
		)
		expect(await read((event) => event.request.clone())).toBe("private; read a copy of the request")
		expect(await read((event) => event.request.headers.get("referer"))).toBe(
			"private; read header referer"
		)
		// a request that carries a password is never shared, so reading it adds nothing
		expect(await read((event) => event.request.headers.get("authorization"))).toBe("shared")
	})

	test("a request that can't be watched is never shared", async () => {
		const event = visit()
		Object.freeze(event.cookies)
		expect((await run(cache(), event)).get(EXPLAIN)).toBe("private; couldn't watch the request")
	})

	test("the site's own fetch: SvelteKit passing the language on isn't the page reading it", async () => {
		const page = async (
			path: string,
			after?: (event: Event) => unknown,
			answer = new Response("{}")
		) => {
			const event = visit()
			;(event as { fetch: unknown }).fetch = async () => {
				// as SvelteKit's fetch does, for an address of the site's own
				if (path.startsWith("/")) event.request.headers.get("accept-language")
				return answer
			}
			return (
				await run(cache(), event, async (event) => {
					await event.fetch(path)
					after?.(event)
					return html()
				})
			).get(EXPLAIN)
		}
		// resolve is async here, which the hook awaits
		expect(await page("/api/nav")).toBe("shared")
		expect(await page("/api/nav", (event) => event.request.headers.get("accept-language"))).toBe(
			"private; read header accept-language"
		)
		// another site's doesn't excuse a read
		expect(
			await page("https://elsewhere.test/x", (event) =>
				event.request.headers.get("accept-language")
			)
		).toBe("private; read header accept-language")
		// an endpoint that read the visitor's cookie says so, and the page is theirs too
		const personal = new Response("{}", {
			headers: { "x-storyloco-personal": "read cookie session" },
		})
		expect(await page("/api/me", undefined, personal)).toBe(
			"private; fetched something that read cookie session"
		)
	})

	test("an endpoint asked by the site's own fetch says what it read, for the page that asked", async () => {
		const sub = visit("/api/me")
		;(sub as { isSubRequest: boolean }).isSubRequest = true
		const headers = await run(cache(), sub, (event) => {
			event.cookies.get("session")
			return Response.json({})
		})
		expect(headers.get("x-storyloco-personal")).toBe("read cookie session")
		expect(
			(await run(cache(), visit("/api/me"), () => Response.json({}))).get("x-storyloco-personal")
		).toBeNull()
	})

	test("what hooks before it read isn't counted, and the reads still work", async () => {
		const event = visit("/about", { cookies: { sl_editor: "x", theme: "dark" } })
		expect(event.cookies.get("sl_editor")).toBe("x")
		let theme: string | undefined
		const headers = await run(cache({ when: () => true }), event, (event) => {
			theme = event.cookies.get("theme")
			return html()
		})
		expect(theme).toBe("dark")
		expect(headers.get(EXPLAIN)).toBe("private; read cookie theme")
		expect(
			(await run(cache(), visit("/about", { cookies: { sl_editor: "x" } }))).get(EXPLAIN)
		).toBe("shared")
	})

	test("a cookie read through `choice` stays shared on its own copy", async () => {
		const LOCATION = { cookie: "location", values: ["all", "woking"], shared: "all" } as const
		const page = (path: string, cookies: Record<string, string>) => {
			let location: string | undefined
			return run(cache(), visit(path, { cookies }), (event) => {
				location = choice(event, LOCATION)
				return html({ headers: { "x-location": location } })
			})
		}
		const keyed = await page("/about?_location=woking", { location: "woking" })
		expect(keyed.get("x-location")).toBe("woking")
		expect(keyed.get(EXPLAIN)).toBe("shared")
		expect((await page("/about", {})).get(EXPLAIN)).toBe("shared")
		const round = await page("/about", { location: "woking" })
		expect(round.get("x-location")).toBe("woking")
		expect(round.get(EXPLAIN)).toBe(
			"private; cookie location without its key: is the middleware running?"
		)
	})

	test("replaces SvelteKit's no-store on data and remote functions, but not a page's own policy", async () => {
		const data = await run(cache(), visit("/about/__data.json", { isDataRequest: true }), () =>
			Response.json(
				{ type: "data", nodes: [] },
				{ headers: { "cache-control": "private, no-store" } }
			)
		)
		expect(data.get("cache-control")).toBe(SHARED)

		const own = await run(cache(), visit(), () =>
			html({ headers: { "cache-control": "max-age=60" } })
		)
		expect(own.get("cache-control")).toBe("max-age=60")
		expect(own.get("vercel-cache-tag")).toBeNull()
		expect(own.get(EXPLAIN)).toBe("own policy")
	})

	test("a remote function that read content is shared; one that read the visitor isn't", async () => {
		const QUERY = "/_app/remote/1x2y3z/get_products?payload=abc"
		const result = () =>
			Response.json(
				{ type: "result", data: "[]" },
				{ headers: { "cache-control": "private, no-store" } }
			)
		const asked = () => visit(QUERY, { isRemoteRequest: true, page: "/shop" })

		const content = await run(cache(), asked(), (event) => (content_read(event), result()))
		expect(content.get("cache-control")).toBe(SHARED)

		const country = await run(cache(), asked(), (event) => {
			content_read(event)
			event.request.headers.get("x-vercel-ip-country")
			return result()
		})
		expect(country.get("cache-control")).toBe("private, no-store")

		expect((await run(cache(), asked(), result)).get("cache-control")).toBe("private, no-store")
		expect(
			(await run(cache({ queries: ["get_products"] }), asked(), result)).get("cache-control")
		).toBe(SHARED)
	})

	test("the site says how long a shared response is kept, and a whole policy of its own wins", async () => {
		const kept = async (options: Parameters<typeof cache>[0]) =>
			(await run(cache(options))).get("cache-control")
		expect(await kept({ keep: "1 day" })).toBe(
			"max-age=0, s-maxage=86400, stale-while-revalidate=86400"
		)
		expect(await kept({ keep: "weekly" })).toBe(
			"max-age=0, s-maxage=604800, stale-while-revalidate=86400"
		)
		expect(await kept({ keep: 90_000 })).toBe(
			"max-age=0, s-maxage=90, stale-while-revalidate=86400"
		)
		expect(await kept({ keep: "1 day", policy: "s-maxage=60" })).toBe("s-maxage=60")
		// a page that isn't there is still gone in a minute
		const missing = await run(cache({ keep: "1 day" }), visit(), () => html({ status: 404 }))
		expect(missing.get("cache-control")).toBe(MISSING)
	})

	test("the site's own policy, tag, and say", async () => {
		const headers = await run(cache({ policy: "s-maxage=60", tag: "site" }))
		expect(headers.get("cache-control")).toBe("s-maxage=60")
		expect(headers.get("vercel-cache-tag")).toBe("site,site-any")
		expect((await run(cache({ tag: false }))).get("vercel-cache-tag")).toBeNull()
		const refused = await run(cache({ when: () => false }))
		expect(refused.get("cache-control")).toBeNull()
		expect(refused.get(EXPLAIN)).toBe("private; the site said no")
		expect((await run(cache({ when: async () => true }))).get("cache-control")).toBe(SHARED)
	})

	test("a response whose headers can't be changed passes through", async () => {
		const fixed = Response.redirect(`${SITE}/x`, 302)
		const event = visit()
		const response = await cache()({ event, resolve: () => fixed } as unknown as Input)
		expect(response).toBe(fixed)
	})

	test("answers Storyblok's webhook itself, with the site's way of purging", async () => {
		const calls: Array<Array<string>> = []
		const handle = cache({
			tag: "site",
			purge: { invalidate: (tags) => void calls.push(tags), settle: 0 },
		})
		const event = visit(PURGE_PATH, {
			init: { method: "POST", body: JSON.stringify({ action: "published" }) },
		})
		const response = await handle({ event, resolve: () => html() } as unknown as Input)
		expect(await response.json()).toEqual({ purged: true, action: "published" })
		expect(calls).toEqual([["site"]])
		// and what the editor does after a publish goes the same way
		expect(await purged()).toBe(true)
		expect(calls).toEqual([["site"], ["site"]])

		const off = cache({ purge: false })
		const refused = await off({
			event: visit(PURGE_PATH, { init: { method: "POST", body: "{}" } }),
			resolve: () => html({ status: 404 }),
		} as unknown as Input)
		expect(refused.status).toBe(404)
		expect(await purged({ invalidate: () => {}, settle: 0 })).toBe(false)
		// back to a site that hasn't said, for the tests below
		cache({})
	})
})

function jar(initial: Record<string, string> = {}) {
	const store = { ...initial }
	const set: Array<[string, string, Record<string, unknown>]> = []
	return {
		store,
		set_calls: set,
		get: (name: string) => store[name],
		set: (name: string, value: string, options: Record<string, unknown>) => {
			store[name] = value
			set.push([name, value, options])
		},
	}
}

describe("choice", () => {
	const LOCATIONS = ["all", "woking", "guildford"] as const
	const at = (path: string, cookies: Record<string, string> = {}, asked?: string | null) => {
		const event = { url: new URL(SITE + path), cookies: jar(cookies), locals: {} }
		const value = choice(event as never, {
			cookie: "location",
			values: LOCATIONS,
			shared: "all",
			asked,
		})
		const page = shown("/about", { locals: event.locals })
		return { value, set: event.cookies.set_calls, url: event.url.search, page }
	}
	const shared = async ({ page }: ReturnType<typeof at>) => shareable(page, html())

	test("a visitor who hasn't chosen shares the default, and is given no cookie", async () => {
		const got = at("/about")
		expect(got).toMatchObject({ value: "all", set: [] })
		expect(await shared(got)).toBe(true)
		expect(at("/about", { location: "all" }, "all").set).toEqual([])
	})

	test("choosing sets the cookie, once", () => {
		expect(at("/about", {}, "woking")).toMatchObject({
			value: "woking",
			set: [["location", "woking", { path: "/" }]],
		})
		expect(at("/about?_location=woking", { location: "woking" }, "woking").set).toEqual([])
		expect(at("/about?_location=woking", { location: "woking" }, "all")).toMatchObject({
			value: "all",
			set: [["location", "all", { path: "/" }]],
		})
	})

	test("a chosen value is shared on the copy the middleware moved it onto, the key taken off", async () => {
		const got = at("/about?a=1&_location=woking", { location: "woking" })
		expect(got).toMatchObject({ value: "woking", set: [], url: "?a=1" })
		expect(await shared(got)).toBe(true)
	})

	test("one that came round the middleware still gets its choice, on a response of its own", async () => {
		const got = at("/about", { location: "woking" })
		expect(got.value).toBe("woking")
		expect(await shared(got)).toBe(false)
	})

	test("a key with no cookie behind it shows that copy, which is all it could be", async () => {
		const got = at("/about?_location=woking")
		expect(got.value).toBe("woking")
		expect(await shared(got)).toBe(false)
	})

	test("values it doesn't know are ignored", () => {
		expect(at("/about?_location=mars", { location: "venus" }, "pluto")).toMatchObject({
			value: "all",
			set: [],
		})
	})

	test("take reads a parameter and removes it", () => {
		const url = new URL(`${SITE}/about?a=1&_k=x`)
		expect(take(url, "_k")).toBe("x")
		expect(url.search).toBe("?a=1")
		expect(take(url, "_k")).toBeNull()
	})
})

describe("purge", () => {
	const SECRET = "shh"
	const sign = (body: string) => createHmac("sha1", SECRET).update(body).digest("hex")
	const post = (body: string, signature?: string) =>
		({
			request: new Request(`${SITE}/webhooks/purge`, {
				method: "POST",
				body,
				headers: signature ? { "webhook-signature": signature } : {},
			}),
		}) as never
	const published = JSON.stringify({ action: "published", story_id: 1, full_slug: "about" })

	test("the secret comes from the environment when it isn't given", async () => {
		process.env.STORYBLOK_WEBHOOK_SECRET = SECRET
		try {
			const calls: Array<unknown> = []
			const handle = purge({ invalidate: (tags) => void calls.push(tags), settle: 0 })
			expect((await handle(post(published))).status).toBe(401)
			expect((await handle(post(published, sign(published)))).status).toBe(200)
			expect(calls.length).toBe(1)
		} finally {
			delete process.env.STORYBLOK_WEBHOOK_SECRET
		}
	})

	test("a signature is Storyblok's or it isn't", async () => {
		expect(await signed_by_storyblok(published, sign(published), SECRET)).toBe(true)
		expect(await signed_by_storyblok(published, sign(published).toUpperCase(), SECRET)).toBe(true)
		expect(await signed_by_storyblok(`${published} `, sign(published), SECRET)).toBe(false)
		expect(await signed_by_storyblok(published, sign(published), "other")).toBe(false)
		expect(await signed_by_storyblok(published, null, SECRET)).toBe(false)
		expect(await signed_by_storyblok(published, "abc", SECRET)).toBe(false)
	})

	test("a publish invalidates the hook's tag, and says so in JSON", async () => {
		const calls: Array<Array<string>> = []
		const handle = purge({ invalidate: (tags) => void calls.push(tags), secret: SECRET, settle: 0 })
		const response = await handle(post(published, sign(published)))
		expect(response.status).toBe(200)
		expect(response.headers.get("content-type")).toBe("application/json")
		expect(await response.json()).toEqual({ purged: true, action: "published" })
		expect(calls).toEqual([[TAG]])
	})

	test("a wrong or missing signature purges nothing", async () => {
		const calls: Array<unknown> = []
		const handle = purge({ invalidate: (tags) => void calls.push(tags), secret: SECRET, settle: 0 })
		expect((await handle(post(published, "0".repeat(40)))).status).toBe(401)
		expect((await handle(post(published))).status).toBe(401)
		expect(calls).toEqual([])
	})

	test("the secret in the address stands in for a signature", async () => {
		const calls: Array<unknown> = []
		const handle = purge({ invalidate: (tags) => void calls.push(tags), secret: SECRET, settle: 0 })
		const keyed = (key: string) =>
			({
				request: new Request(`${SITE}/__storyloco/purge?key=${key}`, {
					method: "POST",
					body: published,
				}),
			}) as never
		expect((await handle(keyed("wrong"))).status).toBe(401)
		expect((await handle(keyed(""))).status).toBe(401)
		expect(calls).toEqual([])
		expect((await handle(keyed(SECRET))).status).toBe(200)
		expect(calls.length).toBe(1)
	})

	test("with moxy's key in the address, a publish and an upload are passed on to moxy as they came", async () => {
		const asked: Array<{ url: string; body: unknown }> = []
		const real = globalThis.fetch
		globalThis.fetch = (async (url: string, init?: RequestInit) => {
			asked.push({ url, body: JSON.parse(String(init?.body)) })
			return new Response("{}")
		}) as never
		try {
			const handle = purge({ invalidate: () => {}, secret: SECRET, settle: 0 })
			const to = (body: string, query: string) =>
				({
					request: new Request(`${SITE}/__storyloco/purge?key=${SECRET}${query}`, {
						method: "POST",
						body,
					}),
				}) as never
			const uploaded = JSON.stringify({ action: "created", asset_id: 7, space_id: 1 })

			expect((await handle(to(published, ""))).status).toBe(200)
			expect(asked).toEqual([])

			expect((await handle(to(published, "&moxy=m%20k"))).status).toBe(200)
			expect(await (await handle(to(uploaded, "&moxy=m%20k"))).json()).toEqual({
				purged: false,
				action: "created",
			})
			expect(asked.map(({ url }) => url)).toEqual([
				"https://moxy.uilo.co/apps/redirects/webhook?key=m%20k",
				"https://moxy.uilo.co/apps/redirects/asset?key=m%20k",
			])
			expect(asked[1].body).toEqual(JSON.parse(uploaded))
			expect(asked[0].body).toEqual(JSON.parse(published))

			// a wrong site key passes nothing on
			const before = asked.length
			const wrong = new Request(`${SITE}/__storyloco/purge?key=no&moxy=mk`, {
				method: "POST",
				body: published,
			})
			expect((await handle({ request: wrong } as never)).status).toBe(401)
			expect(asked.length).toBe(before)
		} finally {
			globalThis.fetch = real
		}
	})

	test("a read cache the site reads through is told of a change before anything is purged", async () => {
		const order: Array<string> = []
		const real = globalThis.fetch
		let failing = false
		globalThis.fetch = (async (url: string, init?: RequestInit) => {
			order.push(`told ${url} ${JSON.parse(String(init?.body)).action}`)
			if (failing) throw new Error("unreachable")
			return new Response("{}")
		}) as never
		try {
			const handle = purge({
				invalidate: () => void order.push("purged"),
				secret: SECRET,
				settle: 0,
				reads: "https://reads.test/purge?key=k",
			})
			const to = (body: string, key = SECRET) =>
				({
					request: new Request(`${SITE}/__storyloco/purge?key=${key}`, { method: "POST", body }),
				}) as never
			expect((await handle(to(published))).status).toBe(200)
			expect(order).toEqual(["told https://reads.test/purge?key=k published", "purged"])

			// what doesn't change the site isn't passed on, nor is anything from a wrong key
			order.length = 0
			await handle(to(JSON.stringify({ action: "created", asset_id: 7, space_id: 1 })))
			expect((await handle(to(published, "no"))).status).toBe(401)
			expect(order).toEqual([])

			// a cache that can't be told doesn't cost the purge
			failing = true
			expect((await handle(to(published))).status).toBe(200)
			expect(order.at(-1)).toBe("purged")
		} finally {
			globalThis.fetch = real
		}
	})

	test("what doesn't change the site doesn't purge, nor does anything that isn't a webhook", async () => {
		const calls: Array<unknown> = []
		const handle = purge({ invalidate: (tags) => void calls.push(tags), settle: 0 })
		const comment = JSON.stringify({ action: "comment_created" })
		expect(await (await handle(post(comment))).json()).toEqual({
			purged: false,
			action: "comment_created",
		})
		expect((await handle(post("not json"))).status).toBe(400)
		expect(await (await handle(post("{}"))).json()).toEqual({ purged: false, action: null })
		expect(calls).toEqual([])
		const redirects = JSON.stringify({ action: "entries_updated", datasource_slug: "redirects" })
		expect((await (await handle(post(redirects))).json()).purged).toBe(true)
	})

	test("waits for warm servers to see the publish before purging", async () => {
		let at = 0
		const started = Date.now()
		const handle = purge({ invalidate: () => void (at = Date.now() - started), settle: 40 })
		await handle(post(published))
		expect(at).toBeGreaterThanOrEqual(35)
	})

	test("with no way to purge, says so", async () => {
		const response = await purge({ settle: 0 })(post(published))
		expect(response.status).toBe(501)
		expect(await purged()).toBe(false)
	})

	test("a host that left its own way to purge is purged with it, with nothing set up", async () => {
		const at = Symbol.for("storyloco/purge")
		const tags: Array<Array<string>> = []
		;(globalThis as Record<symbol, unknown>)[at] = (given: Array<string>) => tags.push(given)
		try {
			const response = await purge({ settle: 0 })(post(published))
			expect(response.status).toBe(200)
			expect(tags).toEqual([["storyloco"]])
		} finally {
			delete (globalThis as Record<symbol, unknown>)[at]
		}
	})

	test("on Vercel it purges and defers by itself, with nothing installed", async () => {
		const context = Symbol.for("@vercel/request-context")
		const calls: Array<unknown> = []
		let work: Promise<unknown> | undefined
		const api = {
			purge: { invalidateByTag: async (tags: unknown) => void calls.push(tags) },
			waitUntil: (promise: Promise<unknown>) => void (work = promise),
		}
		const global = globalThis as unknown as Record<symbol, unknown>
		global[context] = { get: () => api }
		try {
			const response = await purge({ settle: 10 })(post(published))
			expect(response.status).toBe(202)
			expect(calls).toEqual([])
			await work
			expect(calls).toEqual([[TAG]])
		} finally {
			delete global[context]
		}
	})

	test("a live site on Vercel shares the cache version, and a webhook has it forgotten", async () => {
		const context = Symbol.for("@vercel/request-context")
		const kept = new Map<string, unknown>()
		const did: Array<string> = []
		const pending: Array<Promise<unknown>> = []
		const api = {
			purge: { invalidateByTag: async () => {} },
			cache: {
				get: async (key: string) => kept.get(key),
				set: async (key: string, value: unknown, how?: { ttl?: number }) =>
					void (did.push(`set ${value} for ${how?.ttl}`), kept.set(key, value)),
				delete: async (key: string) => void (did.push("delete"), kept.delete(key)),
				expireTag: async (tag: unknown) => void did.push(`expire ${tag}`),
			},
			waitUntil: (promise: Promise<unknown>) => void pending.push(promise),
		}
		const global = globalThis as unknown as Record<symbol, unknown>
		const was = process.env.VERCEL_ENV
		global[context] = { get: () => api }
		try {
			// a preview is reached by no webhook: nothing's shared there
			process.env.VERCEL_ENV = "preview"
			expect(version_shared()).toBeUndefined()

			process.env.VERCEL_ENV = "production"
			const where = version_shared()!
			expect(await where.get()).toBeUndefined()
			await where.set(100)
			expect(await where.get()).toBe(100)
			// an older one never replaces it, and the same one is left to run out
			await where.set(90)
			await where.set(100)
			expect(did).toEqual(["set 100 for 900"])

			const response = await purge({ settle: 0, remember: false })(post(published))
			expect(response.status).toBe(202)
			await Promise.all(pending)
			// forgotten everywhere, twice, for a read that came back late with the old one
			expect(did.filter((it) => it.endsWith("/cv"))).toEqual([
				"expire storyloco/cv",
				"expire storyloco/cv",
			])
			expect(await version_shared()!.get()).toBeUndefined()
		} finally {
			delete global[context]
			if (was === undefined) delete process.env.VERCEL_ENV
			else process.env.VERCEL_ENV = was
		}
	})

	test("purges that land together wait as one, from the last of them", async () => {
		const calls: Array<Array<string>> = []
		const invalidate = (tags: Array<string>) => void calls.push(tags)
		const started = Date.now()
		const first = purged({ invalidate, settle: 30, tags: ["a"] })
		await new Promise((done) => setTimeout(done, 15))
		const second = purged({ invalidate, settle: 30, tags: ["b"] })
		await Promise.all([first, second])
		expect(calls).toEqual([["a", "b"]])
		expect(Date.now() - started).toBeGreaterThanOrEqual(40)
	})

	test("a long run of publishes isn't one purge pushed back for ever", async () => {
		const calls: Array<number> = []
		const started = Date.now()
		const invalidate = () => void calls.push(Date.now() - started)
		const all: Array<Promise<boolean>> = []
		// one every 15ms for 150ms, each asking for 20ms of settling
		for (let i = 0; i < 10; i++) {
			all.push(purged({ invalidate, settle: 20 }))
			await new Promise((done) => setTimeout(done, 15))
		}
		await Promise.all(all)
		expect(calls.length).toBeGreaterThan(1)
		// the first is out within its cap, not after the last publish
		expect(calls[0]).toBeLessThan(120)
		// and the last publish still has a purge after it has settled
		expect(calls.at(-1)!).toBeGreaterThanOrEqual(150)
	})

	test("deferred, it answers at once and purges after", async () => {
		const calls: Array<unknown> = []
		let work: Promise<unknown> | undefined
		const handle = purge({
			invalidate: (tags) => void calls.push(tags),
			settle: 20,
			defer: (promise) => void (work = promise),
			tags: ["a", "b"],
		})
		const response = await handle(post(published))
		expect(response.status).toBe(202)
		expect(calls).toEqual([])
		await work
		expect(calls).toEqual([["a", "b"]])
	})

	test("a purge that fails says so, since Storyblok won't try again", async () => {
		const error = console.error
		console.error = () => {}
		try {
			const handle = purge({
				invalidate: () => Promise.reject(new Error("429")),
				settle: 0,
			})
			const response = await handle(post(published))
			expect(response.status).toBe(500)
			expect((await response.json()).purged).toBe(false)
		} finally {
			console.error = error
		}
	})
})

describe("stories: a publish purges the pages that show the story", () => {
	type Input = Parameters<ReturnType<typeof cache>>[0]
	const whole = (body = "<html></html>") =>
		new Response(body, {
			headers: { "content-type": "text/html", "content-length": String(body.length) },
		})
	/** A client whose Storyblok answers every story with itself, numbered by the last of its slug */
	const client = (token: string) =>
		new StoryblokClient({
			token,
			api: {
				fetch: (async (url: string) => {
					const slug = new URL(url).pathname.replace("/v2/cdn/stories/", "")
					await new Promise((done) => setTimeout(done, 3))
					if (slug.endsWith("missing")) return Response.json({}, { status: 404 })
					const id = Number(slug.split("-").pop())
					return Response.json({
						story: { id, uuid: `u${id}`, full_slug: slug, content: {} },
						cv: 1,
					})
				}) as unknown as typeof fetch,
			},
		})

	test("a response is tagged with what it read, each request with its own", async () => {
		const db = client("stories-own")
		const handle = cache()
		const render = (slugs: Array<string>) => async () => {
			for (const slug of slugs) await db.get(`cdn/stories/${slug}`, { version: "published" })
			return whole()
		}
		const [first, second] = await Promise.all([
			handle({ event: visit("/a"), resolve: render(["layout-1", "a-2"]) } as unknown as Input),
			handle({ event: visit("/b"), resolve: render(["layout-1", "b-3"]) } as unknown as Input),
		])
		expect(first.headers.get("vercel-cache-tag")).toBe(`${TAG},${TAG}-s1,${TAG}-s2`)
		expect(first.headers.get(TAGS)).toBe("s1 s2")
		expect(second.headers.get("vercel-cache-tag")).toBe(`${TAG},${TAG}-s1,${TAG}-s3`)
		cache({})
	})

	test("one that streams, or read nothing, is purged by any publish", async () => {
		const db = client("stories-any")
		const handle = cache()
		const streamed = await handle({
			event: visit("/a"),
			resolve: async () => (await db.get("cdn/stories/a-2", { version: "published" }), html()),
		} as unknown as Input)
		expect(streamed.headers.get("vercel-cache-tag")).toBe(`${TAG},${TAG}-any`)
		expect(streamed.headers.get(TAGS)).toBe("any; still streaming")
		const nothing = await handle({ event: visit("/a"), resolve: () => whole() } as unknown as Input)
		expect(nothing.headers.get(TAGS)).toBe("any; nothing read from Storyblok")
		cache({})
	})

	test("a page that isn't there is tagged with where it would be", async () => {
		const db = client("stories-missing")
		const handle = cache()
		const response = await handle({
			event: visit("/news/missing"),
			resolve: async () => {
				await db.get("cdn/stories/news/missing", { version: "published" }).catch(() => {})
				return new Response("no", {
					status: 404,
					headers: { "content-type": "text/html", "content-length": "2" },
				})
			},
		} as unknown as Input)
		expect(response.headers.get("cache-control")).toBe(MISSING)
		expect(response.headers.get("vercel-cache-tag")).toContain(`${TAG}-f`)
		cache({})
	})

	test("off, it's as it was: one tag, and a publish purges it", async () => {
		const db = client("stories-off")
		const calls: Array<Array<string>> = []
		const handle = cache({
			stories: false,
			purge: { invalidate: (tags) => void calls.push(tags), settle: 0 },
		})
		const response = await handle({
			event: visit("/a"),
			resolve: async () => (await db.get("cdn/stories/a-2", { version: "published" }), whole()),
		} as unknown as Input)
		expect(response.headers.get("vercel-cache-tag")).toBe(TAG)
		expect(response.headers.get(TAGS)).toBeNull()
		await handle({
			event: visit(PURGE_PATH, {
				init: {
					method: "POST",
					body: JSON.stringify({
						action: "published",
						story_id: 2,
						story_uuid: "u2",
						full_slug: "a-2",
					}),
				},
			}),
			resolve: () => html(),
		} as unknown as Input)
		expect(calls).toEqual([[TAG]])
		cache({})
	})

	test("the webhook purges what the story reaches for a publish, and everything for the rest", async () => {
		const calls: Array<Array<string>> = []
		const handle = cache({
			tag: "site",
			stories: true,
			purge: { invalidate: (tags) => void calls.push(tags), settle: 0 },
		})
		const told = (body: Record<string, unknown>) =>
			handle({
				event: visit(PURGE_PATH, { init: { method: "POST", body: JSON.stringify(body) } }),
				resolve: () => html(),
			} as unknown as Input)

		await told({ action: "published", story_id: 7, story_uuid: "u7", full_slug: "events/summer" })
		expect(calls).toHaveLength(1)
		expect(calls[0]).toContain("site-s7")
		expect(calls[0]).toContain("site-any")
		expect(calls[0]).toContain("site-lists")
		expect(calls[0]).not.toContain("site")

		for (const event of [
			{ action: "unpublished", story_id: 7, full_slug: "events/summer" },
			{ action: "moved", story_id: 7, full_slug: "events/summer" },
			{ action: "entries_updated" },
			// a publish that doesn't say which story, or not by uuid
			{ action: "published" },
			{ action: "published", story_id: 7, full_slug: "events/summer" },
		]) {
			calls.length = 0
			await told(event)
			expect(calls).toEqual([["site"]])
		}
		// a publish from storyloco's own editor reaches the same, when it knows the story in full
		calls.length = 0
		expect(await purged_after({ id: 7, uuid: "u7", full_slug: "events/summer" })).toBe(true)
		expect(calls[0]).toContain("site-s7")
		expect(calls[0]).not.toContain("site")
		for (const story of [undefined, { id: 7 }]) {
			calls.length = 0
			expect(await purged_after(story)).toBe(true)
			expect(calls).toEqual([["site"]])
		}
		cache({})
	})

	test("a site that purges a CDN of its own keeps the one tag, unless it asks for more", async () => {
		const calls: Array<Array<string>> = []
		const handle = cache({ purge: { invalidate: (tags) => void calls.push(tags), settle: 0 } })
		const { headers } = await handle({
			event: visit("/"),
			resolve: () => whole(),
		} as unknown as Input)
		expect(headers.get("vercel-cache-tag")).toBe(TAG)
		await handle({
			event: visit(PURGE_PATH, {
				init: {
					method: "POST",
					body: JSON.stringify({
						action: "published",
						story_id: 7,
						story_uuid: "u7",
						full_slug: "a",
					}),
				},
			}),
			resolve: () => html(),
		} as unknown as Input)
		expect(calls).toEqual([[TAG]])
		cache({})
	})

	test("with the link tree remembered, a publish that changes no link leaves the pages that link alone", async () => {
		const calls: Array<Array<string>> = []
		let remembered: unknown
		const did: Array<string> = []
		const link = { id: 7, uuid: "u7", slug: "events/summer", name: "Summer" }
		const asked = globalThis.fetch
		globalThis.fetch = (async (url: URL | string) => {
			if (!String(url).startsWith("https://api.storyblok.com/v2/cdn/links")) throw new Error("no")
			return new Response(JSON.stringify({ links: { u7: link } }), { headers: { total: "1" } })
		}) as unknown as typeof fetch
		try {
			const handle = cache({
				tag: "site",
				stories: true,
				purge: {
					invalidate: (tags) => void calls.push(tags),
					settle: 0,
					token: async () => "token",
					remember: {
						get: async () => remembered,
						set: async (value) => void (did.push("set"), (remembered = value)),
						clear: async () => void (did.push("clear"), (remembered = undefined)),
					},
				},
			})
			const told = (body: Record<string, unknown>) =>
				handle({
					event: visit(PURGE_PATH, { init: { method: "POST", body: JSON.stringify(body) } }),
					resolve: () => html(),
				} as unknown as Input)
			const publish = {
				action: "published",
				story_id: 7,
				story_uuid: "u7",
				full_slug: "events/summer",
			}

			// the first, with nothing remembered: as if the link had changed
			await told(publish)
			expect(calls[0]).toContain("site-n7")
			expect(calls[0]).toContain("site-links")
			expect(did).toEqual(["set"])

			// the next straight after, while the tree settles: still as if it had
			calls.length = 0
			await told(publish)
			expect(calls[0]).toContain("site-n7")
			const settle = () => ((remembered as { at: number }).at -= 60_000)
			settle()

			// one once it has, the link as it was: what shows the story, and not what only links to it
			calls.length = 0
			await told(publish)
			expect(calls[0]).toContain("site-s7")
			expect(calls[0]).toContain("site-lists")
			for (const tag of ["site-n7", "site-links", "site"]) expect(calls[0]).not.toContain(tag)
			expect(calls[0]!.some((tag) => /^site-[vd]/.test(tag))).toBe(false)

			// renamed: everything it reaches again, and what was remembered replaced
			link.name = "Summer fair"
			calls.length = 0
			did.length = 0
			await told(publish)
			expect(calls[0]).toContain("site-n7")
			expect(did).toEqual(["clear", "set"])
			settle()
			calls.length = 0
			await told(publish)
			expect(calls[0]).not.toContain("site-n7")

			// anything that purges the lot forgets the tree, so the next publish starts over
			did.length = 0
			calls.length = 0
			await told({ action: "unpublished", story_id: 7, full_slug: "events/summer" })
			expect(calls).toEqual([["site"]])
			expect(did).toEqual(["clear"])
			calls.length = 0
			await told(publish)
			expect(calls[0]).toContain("site-n7")

			// and never remembered where a site says not to
			cache({
				tag: "site",
				stories: true,
				purge: { invalidate: (tags) => void calls.push(tags), settle: 0, remember: false },
			})
			calls.length = 0
			await told(publish)
			expect(calls[0]).toContain("site-n7")
		} finally {
			globalThis.fetch = asked
			cache({})
		}
	})
})
