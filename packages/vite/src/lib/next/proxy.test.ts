import { afterEach, beforeEach, describe, expect, setSystemTime, test } from "bun:test"
import { createHash } from "node:crypto"
import { NextRequest, NextResponse } from "next/server"
import { storyloco } from "./proxy.js"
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

describe("proxy", () => {
	const proxy = storyloco()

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

	test("a server Next runs itself is the site its visitors asked for, not localhost's staging", async () => {
		delete process.env.STORYLOCO_STAGING
		const asked = (host: string) =>
			new NextRequest("http://localhost:3000/about", {
				headers: { accept: "text/html", host, "x-forwarded-proto": "https" },
			})
		expect(passed(await proxy(asked("example.com")))).toBe(true)
		expect((await proxy(asked("staging.example.com"))).status).toBe(307)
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
