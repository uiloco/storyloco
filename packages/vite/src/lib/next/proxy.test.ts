import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test"
import { createHash } from "node:crypto"
import { NextRequest, NextResponse } from "next/server"
import { storyloco } from "./proxy.js"
import { deployment } from "../site.js"
import { kept, origin_of, serialize } from "./shared.js"

const TOKEN = "preview-token"
const SITE = "https://example.com"
const now = () => Math.floor(Date.now() / 1000)

/** A preview URL's query as the visual editor signs it */
function signed(timestamp = now(), token = TOKEN, space = "123") {
	const signature = createHash("sha1").update(`${space}:${token}:${timestamp}`).digest("hex")
	return new URLSearchParams({
		_storyblok: "456",
		"_storyblok_tk[space_id]": space,
		"_storyblok_tk[timestamp]": String(timestamp),
		"_storyblok_tk[token]": signature,
	}).toString()
}

type Asked = { cookies?: Record<string, string>; headers?: Record<string, string>; method?: string }

/** A page asked for, as a browser does */
function page(path: string, { cookies = {}, headers = {}, method = "GET" }: Asked = {}) {
	const cookie = Object.entries(cookies)
		.map(([name, value]) => `${name}=${value}`)
		.join("; ")
	return new NextRequest(new URL(path, SITE), {
		method,
		headers: { accept: "text/html", ...(cookie ? { cookie } : {}), ...headers },
	})
}

const set_cookies = (response: Response) => response.headers.getSetCookie().join("\n")
/** Whether the proxy let the request through to the page */
const passed = (response: Response) => response.headers.get("x-middleware-next") === "1"
/** The cookies the page will see, where the proxy changed them */
const forwarded = (response: Response) => response.headers.get("x-middleware-request-cookie") ?? ""

const env = { ...process.env }
beforeEach(() => {
	process.env.STORYBLOK_ACCESS_TOKEN = TOKEN
	process.env.STORYBLOK_SPACE_ID = "123"
	process.env.STORYLOCO_STAGING = "false"
	process.env.NODE_ENV = "production"
})
afterEach(() => {
	for (const name of Object.keys(process.env)) if (!(name in env)) delete process.env[name]
	Object.assign(process.env, env)
})

const EDITOR = { sl_editor_123: "handle" }
const DRAFT = { __prerender_bypass: "secret", sl_draft: "1" }

describe("deployment", () => {
	const of = (env: Record<string, string>) => deployment((name) => env[name])

	test("a host's word for a deployment that isn't the live one is staging", () => {
		expect(of({ VERCEL_ENV: "preview" })).toBe(true)
		expect(of({ VERCEL_ENV: "production" })).toBe(false)
		expect(of({ NETLIFY: "true", CONTEXT: "deploy-preview" })).toBe(true)
		expect(of({ NETLIFY: "true", CONTEXT: "branch-deploy" })).toBe(true)
		expect(of({ NETLIFY: "true", CONTEXT: "production" })).toBe(false)
		expect(of({ CF_PAGES_BRANCH: "feature/x" })).toBe(true)
		expect(of({ WORKERS_CI_BRANCH: "main" })).toBe(false)
	})

	test("a Cloudflare build of a branch a live site is built from, by any of its names, is live", () => {
		for (const branch of ["main", "master", "production", "prod", "live", "release", "trunk"]) {
			expect(of({ WORKERS_CI_BRANCH: branch })).toBe(false)
			expect(of({ CF_PAGES_BRANCH: branch })).toBe(false)
		}
		for (const branch of ["staging", "feature/main", "main-redesign", "develop"])
			expect(of({ WORKERS_CI_BRANCH: branch })).toBe(true)
	})

	test("a Railway environment is staging only by a name that says so", () => {
		for (const name of ["staging", "Preview", "pr-12", "site-pr-123"])
			expect(of({ RAILWAY_ENVIRONMENT_NAME: name })).toBe(true)
		// whatever a site calls its live environment, its drafts stay its editors'
		for (const name of ["production", "live", "main", "sprint-review", "express"])
			expect(of({ RAILWAY_ENVIRONMENT_NAME: name })).toBe(false)
	})

	test("nothing said is nothing known, which is the live site's answer", () => {
		expect(of({})).toBeUndefined()
		// another tool's CONTEXT is no host's word
		expect(of({ CONTEXT: "deploy-preview" })).toBeUndefined()
	})
})

describe("proxy", () => {
	const proxy = storyloco()

	// the site's own route, which the proxy asks for draft mode: here it hands none over
	const real_fetch = globalThis.fetch
	let route: (url: URL, headers: Headers) => Response = () => new Response(null, { status: 307 })
	let asked: Array<{ url: URL; headers: Headers }> = []
	beforeEach(() => {
		asked = []
		route = () => new Response(null, { status: 307 })
		globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
			const call = { url: new URL(input), headers: new Headers(init?.headers) }
			asked.push(call)
			return route(call.url, call.headers)
		}) as typeof fetch
	})
	afterEach(() => {
		globalThis.fetch = real_fetch
	})

	test("a visitor's page goes straight through, with nothing set", async () => {
		const response = await proxy(page("/about"))
		expect(passed(response)).toBe(true)
		expect(set_cookies(response)).toBe("")
	})

	test("the editor's routes find the site's route for them", async () => {
		const response = await proxy(page("/__storyloco/signin?return=/about"))
		expect(response.headers.get("x-middleware-rewrite")).toBe(
			`${SITE}/api/storyloco/signin?return=/about`
		)
		const elsewhere = await storyloco({ handlers: "/cms" })(
			page("/__storyloco/api", { method: "POST" })
		)
		expect(elsewhere.headers.get("x-middleware-rewrite")).toBe(`${SITE}/cms/api`)
	})

	test("someone signed in is sent to have draft mode turned on, once", async () => {
		const response = await proxy(page("/about?x=1", { cookies: EDITOR }))
		expect(response.status).toBe(307)
		expect(response.headers.get("location")).toBe(
			`${SITE}/__storyloco/draft?to=${encodeURIComponent("/about?x=1")}`
		)
		// with it on, the page is theirs
		expect(passed(await proxy(page("/about", { cookies: { ...EDITOR, ...DRAFT } })))).toBe(true)
		// asked, and told no: not asked again while that stands
		expect(passed(await proxy(page("/about", { cookies: { ...EDITOR, sl_draft: "0" } })))).toBe(
			true
		)
		// back from asking without the cookie: no second trip
		expect(passed(await proxy(page("/about?_storyloco_draft=1", { cookies: EDITOR })))).toBe(true)
	})

	test("another site's sign-in on the same host isn't this one's", async () => {
		expect(passed(await proxy(page("/", { cookies: { sl_editor_999: "theirs" } })))).toBe(true)
	})

	test("only a page is sent anywhere: not its data, a prefetch or a post", async () => {
		const ways: Array<Asked> = [
			{ headers: { rsc: "1" } },
			{ headers: { "next-router-prefetch": "1" } },
			{ headers: { accept: "*/*" } },
			{ method: "POST" },
		]
		for (const asked of ways)
			expect(passed(await proxy(page("/about", { cookies: EDITOR, ...asked })))).toBe(true)
	})

	test("draft mode storyloco turned on is turned off once nobody's owed it", async () => {
		const response = await proxy(page("/about", { cookies: DRAFT }))
		expect(response.status).toBe(307)
		expect(response.headers.get("location")).toBe(`${SITE}/about`)
		expect(set_cookies(response)).toMatch(/__prerender_bypass=;.*Max-Age=0/)
		expect(set_cookies(response)).toMatch(/sl_draft=;.*Max-Age=0/)
		// a site's own draft mode is left alone
		expect(passed(await proxy(page("/about", { cookies: { __prerender_bypass: "secret" } })))).toBe(
			true
		)
	})

	test("a preview the Visual Editor signed starts a session, and draft mode", async () => {
		const response = await proxy(page(`/?${signed()}`))
		expect(response.status).toBe(307)
		expect(response.headers.get("location")).toContain("/__storyloco/draft?to=")
		expect(set_cookies(response)).toMatch(
			/storyblok_preview=123%3A\d+%3A[0-9a-f]{40};.*SameSite=none/i
		)

		// from then on the cookie is the preview, renewed as it goes, for the page as for the browser
		const cookie = decodeURIComponent(/storyblok_preview=([^;]+)/.exec(set_cookies(response))![1])
		const next = await proxy(page("/about", { cookies: { storyblok_preview: cookie, ...DRAFT } }))
		expect(passed(next)).toBe(true)
		expect(set_cookies(next)).toContain("storyblok_preview=123")
		expect(forwarded(next)).toContain("storyblok_preview=123")
	})

	test("a forged preview, or a bare ?_storyblok off staging, is a visitor's", async () => {
		const forged = await proxy(page(`/?${signed(now(), "another-token")}`))
		expect(passed(forged)).toBe(true)
		expect(passed(await proxy(page("/?_storyblok")))).toBe(true)
		// and a cookie that's no preview's is dropped
		const stale = await proxy(page("/", { cookies: { storyblok_preview: "123:1:nope" } }))
		expect(set_cookies(stale)).toMatch(/storyblok_preview=;.*Max-Age=0/)
	})

	test("staging is anyone's: a bare ?_storyblok shows its drafts", async () => {
		process.env.STORYLOCO_STAGING = "true"
		const response = await proxy(page("/?_storyblok"))
		expect(response.status).toBe(307)
		expect(set_cookies(response)).toContain("storyblok_preview=staging")
	})

	describe("a preview shown by what the request carries", () => {
		const handed = () =>
			new Response(null, {
				status: 307,
				headers: {
					"set-cookie": "__prerender_bypass=the-id; Path=/; HttpOnly; Secure; SameSite=None",
				},
			})
		const data = { rsc: "1", accept: "*/*" }

		test("draft mode is handed to the page, and nothing's asked of the browser", async () => {
			route = handed
			const proxy = storyloco()
			const response = await proxy(page(`/?${signed()}`))
			// no way round by the draft route, and no cookie of Next's for the browser to keep
			expect(passed(response)).toBe(true)
			expect(forwarded(response)).toContain("__prerender_bypass=the-id")
			expect(forwarded(response)).toContain("storyblok_preview=123")
			expect(set_cookies(response)).not.toContain("__prerender_bypass")
			// the session's own cookie is one a frame may keep where cross-site cookies are blocked
			expect(set_cookies(response)).toMatch(/storyblok_preview=123[^\n]*Partitioned/i)
			// asked of the site's route as whoever's asking, once for all of them
			expect(asked).toHaveLength(1)
			expect(asked[0].url.pathname).toBe("/api/storyloco/draft")
			expect(asked[0].headers.get("cookie")).toContain("storyblok_preview=123")
			await proxy(page(`/about?${signed()}`))
			expect(asked).toHaveLength(1)
		})

		test("what a signed page asks for next is the preview's too, by the page it's asked from", async () => {
			route = handed
			const proxy = storyloco()
			const from = { referer: `${SITE}/?${signed()}` }
			const followed = await proxy(page("/about", { headers: { ...data, ...from } }))
			expect(forwarded(followed)).toContain("__prerender_bypass=the-id")
			const loaded = await proxy(page("/about", { headers: from }))
			expect(forwarded(loaded)).toContain("__prerender_bypass=the-id")
		})

		test("only a page of this site's, and only a signature that holds", async () => {
			route = handed
			const proxy = storyloco()
			for (const referer of [
				`https://elsewhere.example/?${signed()}`,
				`${SITE}/?${signed(now(), "another-token")}`,
				`${SITE}/?${signed(now() - 2 * 60 * 60)}`,
				`${SITE}/?_storyblok`,
				"not an address",
			]) {
				const response = await proxy(page("/about", { headers: { ...data, referer } }))
				expect(forwarded(response)).not.toContain("__prerender_bypass")
			}
			// what the request says of itself comes first: asked to end, it ends
			const off = await proxy(
				page("/about?_storyblok=off", { headers: { referer: `${SITE}/?${signed()}` } })
			)
			expect(forwarded(off)).not.toContain("__prerender_bypass")
			expect(asked).toHaveLength(0)
		})

		describe("on Vercel, which answers a prerendered page by what the request arrives with", () => {
			/** The site: its draft route hands Next's cookie over, and anything else is a page */
			const site = (url: URL) =>
				url.pathname === "/api/storyloco/draft"
					? handed()
					: new Response("the draft", {
							status: 200,
							headers: { "content-type": "text/html", "content-encoding": "gzip" },
						})

			test("the page is asked for again, as a request that carries draft mode", async () => {
				process.env.VERCEL = "1"
				route = site
				const response = await storyloco()(page(`/about?${signed()}`))
				// the page's own answer, not one passed on for the host to find in its cache
				expect(passed(response)).toBe(false)
				expect(await response.text()).toBe("the draft")
				// read out of the encoding it came in
				expect(response.headers.has("content-encoding")).toBe(false)
				const [, made] = asked
				expect(asked).toHaveLength(2)
				expect(made.url.pathname).toBe("/about")
				expect(made.url.searchParams.has("_storyblok_tk[token]")).toBe(true)
				expect(made.headers.get("cookie")).toContain("__prerender_bypass=the-id")
				expect(made.headers.get("cookie")).toContain("storyblok_preview=123")
				// the browser keeps the preview's cookie as before, and none of Next's
				expect(set_cookies(response)).toContain("storyblok_preview=123")
				expect(set_cookies(response)).not.toContain("__prerender_bypass")
			})

			test("the request it makes is never made again, and one arriving with draft mode isn't made at all", async () => {
				process.env.VERCEL = "1"
				route = site
				const proxy = storyloco()
				const marked = await proxy(
					page(`/about?${signed()}`, { headers: { "x-storyloco-again": "1" } })
				)
				expect(passed(marked)).toBe(true)
				expect(asked.map(({ url }) => url.pathname)).toEqual(["/api/storyloco/draft"])
				const carrying = await proxy(page(`/about?${signed()}`, { cookies: DRAFT }))
				expect(passed(carrying)).toBe(true)
				expect(asked).toHaveLength(1)
			})

			test("a cookie the page's own answer sets isn't set twice", async () => {
				process.env.VERCEL = "1"
				route = (url) => {
					if (url.pathname === "/api/storyloco/draft") return handed()
					return new Response("the draft", {
						headers: { "set-cookie": "storyblok_preview=123; Path=/; Secure; Partitioned" },
					})
				}
				const response = await storyloco()(page(`/about?${signed()}`))
				expect(response.headers.getSetCookie()).toHaveLength(1)
			})

			test("a site that can't be reached is handed the cookie, as anywhere else", async () => {
				process.env.VERCEL = "1"
				route = (url) => {
					if (url.pathname === "/api/storyloco/draft") return handed()
					throw new Error("unreachable")
				}
				const response = await storyloco()(page(`/about?${signed()}`))
				expect(passed(response)).toBe(true)
				expect(forwarded(response)).toContain("__prerender_bypass=the-id")
			})

			test("a visitor's page isn't asked for twice", async () => {
				process.env.VERCEL = "1"
				route = site
				expect(passed(await storyloco()(page("/about")))).toBe(true)
				expect(asked).toHaveLength(0)
			})
		})

		test("a visitor's request is never handed draft mode, nor asked about", async () => {
			route = handed
			const proxy = storyloco()
			const response = await proxy(page("/about"))
			expect(passed(response)).toBe(true)
			expect(forwarded(response)).toBe("")
			expect(asked).toHaveLength(0)
		})
	})

	test("a signed preview whose browser won't keep the cookie is told so, not shown the live site", async () => {
		const response = await proxy(page(`/?${signed()}&_storyloco_draft=1`))
		expect(response.status).toBe(200)
		expect(await response.text()).toContain("blocking the preview")
	})

	test("the live page beside the draft is a visitor's, and the page is told", async () => {
		const response = await proxy(page("/?_storyloco_live=1", { cookies: { ...EDITOR, ...DRAFT } }))
		expect(passed(response)).toBe(true)
		expect(response.headers.get("x-middleware-request-x-storyloco-live")).toBe("1")
		// and the editor's draft mode is theirs still, for the draft it's shown beside
		expect(set_cookies(response)).toBe("")
	})

	test("a site's own proxy that goes on to the page doesn't keep from it what this one tells it", async () => {
		const mine = storyloco({ next: () => NextResponse.next() })
		const response = await mine(page("/?_storyloco_live=1", { cookies: { ...EDITOR, ...DRAFT } }))
		expect(passed(response)).toBe(true)
		expect(response.headers.get("x-middleware-request-x-storyloco-live")).toBe("1")
	})

	test("a ?param way in signs in to edit that page", async () => {
		const edit = storyloco({ entry: "?edit" })
		const visitor = await edit(page("/about?edit&x=1"))
		expect(visitor.status).toBe(303)
		expect(visitor.headers.get("location")).toBe(
			`${SITE}/__storyloco/signin?return=${encodeURIComponent("/about?x=1")}`
		)
		expect(set_cookies(visitor)).toContain("sl_edit_on=1")
		const editor = await edit(page("/about?edit", { cookies: EDITOR }))
		expect(editor.headers.get("location")).toBe(`${SITE}/about`)
	})

	test("the site's own proxy runs where storyloco has nothing to say", async () => {
		const mine = storyloco({
			next: (request) =>
				request.nextUrl.pathname === "/old" ? Response.redirect(`${SITE}/new`) : undefined,
		})
		expect((await mine(page("/old"))).headers.get("location")).toBe(`${SITE}/new`)
		expect(passed(await mine(page("/about")))).toBe(true)
		// the header this proxy asks itself with is anyone's to send: no way past the site's own
		const probed = await mine(page("/old", { headers: { "x-storyloco-probe": "1" } }))
		expect(probed.headers.get("location")).toBe(`${SITE}/new`)
	})

	test("staging is the deployment's to say, never the request's", async () => {
		delete process.env.STORYLOCO_STAGING
		const asked = (host: string) =>
			new NextRequest("http://localhost:3000/about", {
				headers: { accept: "text/html", host, "x-forwarded-host": host },
			})
		// a hostname is whatever a request claims: neither one's drafts are anyone's
		expect(passed(await proxy(asked("staging.example.com")))).toBe(true)
		expect(passed(await proxy(asked("localhost:3000")))).toBe(true)
		// the host's own word for the deployment is
		process.env.VERCEL_ENV = "preview"
		expect((await proxy(asked("example.com"))).status).toBe(307)
		process.env.VERCEL_ENV = "production"
		expect(passed(await proxy(asked("staging.example.com")))).toBe(true)
		delete process.env.VERCEL_ENV
		process.env.RAILWAY_ENVIRONMENT_NAME = "staging"
		expect((await proxy(asked("example.com"))).status).toBe(307)
		// and what the build found, where a host only says while it builds
		delete process.env.RAILWAY_ENVIRONMENT_NAME
		process.env.STORYLOCO_DEPLOYMENT = "staging"
		expect((await proxy(asked("example.com"))).status).toBe(307)
		// said outright, it's as said
		process.env.STORYLOCO_STAGING = "false"
		expect(passed(await proxy(asked("example.com")))).toBe(true)
	})

	test("development shows drafts without draft mode, and its switch asks for what's live", async () => {
		process.env.NODE_ENV = "development"
		expect(passed(await proxy(page("/")))).toBe(true)
		const off = await proxy(page("/?_storyblok=off"))
		expect(off.status).toBe(307)
		expect(set_cookies(off)).toContain("storyloco_published=1")
		const back = await proxy(
			page("/?_storyblok", { cookies: { storyloco_published: "1", ...DRAFT } })
		)
		expect(set_cookies(back)).toMatch(/storyloco_published=;.*Max-Age=0/)
	})
})

describe("what the server and the proxy share", () => {
	test("a cookie that's dropped says so both ways", () => {
		const cookie = serialize("sl_editor", "", {
			path: "/",
			httpOnly: true,
			secure: true,
			sameSite: "lax",
			maxAge: 0,
		})
		expect(cookie).toBe(
			"sl_editor=; Path=/; Max-Age=0; Expires=Thu, 01 Jan 1970 00:00:00 GMT; HttpOnly; Secure; SameSite=Lax"
		)
	})

	test("a Secure cookie is one a site in development can still keep", () => {
		const options = { path: "/", secure: true, sameSite: "none" } as const
		expect<object>(kept(options, new URL("http://localhost:3000/"))).toEqual({
			path: "/",
			secure: false,
			sameSite: "lax",
		})
		expect(kept(options, new URL("https://example.com/"))).toBe(options)
	})

	test("the origin is the visitor's, behind a host's proxy too", () => {
		expect(origin_of(new Headers({ host: "localhost:3000" }))).toBe("http://localhost:3000")
		expect(origin_of(new Headers({ host: "example.com" }))).toBe("https://example.com")
		expect(
			origin_of(
				new Headers({
					host: "internal:8080",
					"x-forwarded-host": "example.com",
					"x-forwarded-proto": "https",
				})
			)
		).toBe("https://example.com")
	})
})

describe("redirects", () => {
	const real_fetch = globalThis.fetch
	let entries: Array<{ name: string; value: string }> | "down" = []
	let asked: Array<URL> = []
	beforeEach(() => {
		asked = []
		entries = [
			{ name: "/old", value: "/new" },
			{ name: "/blog/*", value: "/articles/*" },
			{ name: "/gone", value: "https://elsewhere.example/here" },
			{ name: "https://old.example/", value: "/welcome" },
		]
		globalThis.fetch = (async (input: string | URL | Request) => {
			asked.push(new URL(input instanceof Request ? input.url : input))
			return entries === "down"
				? new Response("", { status: 500 })
				: Response.json({ datasource_entries: entries })
		}) as typeof fetch
	})
	afterEach(() => {
		globalThis.fetch = real_fetch
	})

	const location = (response: Response) => response.headers.get("location")

	test("an address in the datasource is left for where it says, and the rest carry on", async () => {
		const proxy = storyloco({ redirects: true })
		const moved = await proxy(page("/old/"))
		expect(moved.status).toBe(308)
		expect(location(moved)).toBe(`${SITE}/new`)
		expect(location(await proxy(page("/blog/hello")))).toBe(`${SITE}/articles/hello`)
		expect(location(await proxy(page("/gone")))).toBe("https://elsewhere.example/here")
		// an entry written as a full URL is that host's alone
		const elsewhere = new NextRequest("https://www.old.example/", {
			headers: { accept: "text/html" },
		})
		expect(location(await proxy(elsewhere))).toBe("https://www.old.example/welcome")
		expect(passed(await proxy(page("/")))).toBe(true)
		expect(passed(await proxy(page("/about")))).toBe(true)

		// read once, from the datasource of that name with the site's token, however many ask
		expect(asked).toHaveLength(1)
		expect(asked[0].searchParams.get("datasource")).toBe("redirects")
		expect(asked[0].searchParams.get("token")).toBe(TOKEN)
	})

	test("a link followed in the app is redirected too, and a form's post isn't", async () => {
		const proxy = storyloco({ redirects: "moved" })
		expect(location(await proxy(page("/old", { headers: { rsc: "1" } })))).toBe(`${SITE}/new`)
		expect(asked[0].searchParams.get("datasource")).toBe("moved")
		expect(passed(await proxy(page("/old", { method: "POST" })))).toBe(true)
	})

	test("a site says which datasource, and how long its list is kept", async () => {
		const proxy = storyloco({ redirects: { datasource: "moved", refresh_every: "2hr" } })
		expect(location(await proxy(page("/old")))).toBe(`${SITE}/new`)
		expect(asked[0].searchParams.get("datasource")).toBe("moved")
		setSystemTime(new Date(Date.now() + 60 * 60_000))
		try {
			await proxy(page("/old"))
			expect(asked).toHaveLength(1)
		} finally {
			setSystemTime()
		}
		// @ts-expect-error a length of time that can't be read is said as the proxy's made
		expect(() => storyloco({ redirects: { refresh_every: "soon" } })).toThrow()
	})

	test("the editor's routes are never redirected, and nothing's read unless asked for", async () => {
		entries = [{ name: "/__storyloco/purge", value: "/nowhere" }]
		const response = await storyloco({ redirects: true })(page("/__storyloco/purge"))
		expect(response.headers.get("x-middleware-rewrite")).toBe(`${SITE}/api/storyloco/purge`)

		asked = []
		expect(passed(await storyloco()(page("/old")))).toBe(true)
		expect(asked).toHaveLength(0)
	})

	test("a datasource that can't be read redirects nothing, and the page is still served", async () => {
		entries = "down"
		const warn = console.warn
		console.warn = () => {}
		try {
			expect(passed(await storyloco({ redirects: true })(page("/old")))).toBe(true)
		} finally {
			console.warn = warn
		}
	})
})
