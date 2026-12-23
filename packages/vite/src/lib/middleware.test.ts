import { describe, expect, test } from "bun:test"
import answered, {
	EDITORS,
	PREVIEW,
	TRACKING,
	chosen,
	editing,
	middleware,
	own_key,
	untracked,
} from "./middleware.js"

/** Answered at once: nothing in these requests has the middleware ask the CDN for a page */
const at_once =
	(handler: (request: Request) => Response | Promise<Response>) => (request: Request) =>
		handler(request) as Response

const handle = at_once(answered)

const request = (cookie?: string, url = "https://example.com/about") =>
	new Request(url, { headers: cookie ? { cookie } : {} })

describe("own_key", () => {
	test("an editor's or guest's request moves onto its own key; a visitor's doesn't", () => {
		expect(own_key(request("sl_editor=x"))?.search).toBe("?_storyloco=1")
		expect(own_key(request("a=1; sl_editor_123=x"))?.search).toBe("?_storyloco=1")
		expect(own_key(request("sl_guest_123=x"))?.search).toBe("?_storyloco=1")
		expect(own_key(request("theme=dark"))).toBeNull()
		expect(own_key(request())).toBeNull()
	})

	test("one already on its key passes through", () => {
		expect(own_key(request("sl_editor=x", "https://example.com/about?_storyloco=1"))).toBeNull()
	})

	test("only reads move: a form post keeps its action", () => {
		const post = (cookie: string) =>
			new Request("https://example.com/?/prospectus", { method: "POST", headers: { cookie } })
		expect(own_key(post("sl_editor=x"))).toBeNull()
		expect(own_key(post("storyblok_preview=1"), PREVIEW)).toBeNull()
		expect(handle(post("storyblok_preview=1")).headers.get("x-middleware-next")).toBe("1")
		const head = new Request("https://example.com/about", {
			method: "HEAD",
			headers: { cookie: "sl_editor=x" },
		})
		expect(own_key(head)?.search).toBe("?_storyloco=1")
	})

	test("a site's own cookies and parameter", () => {
		const options = { cookies: [/^session$/], param: "_signed_in" }
		expect(own_key(request("session=x"), options)?.search).toBe("?_signed_in=1")
		expect(own_key(request("sl_editor=x"), options)).toBeNull()
	})

	test("editing", () => {
		expect(editing(request("sl_editor_1=x"))).toBe(true)
		expect(editing(request("sl_editorial=x"))).toBe(false)
	})
})

describe("middleware", () => {
	const run = (
		handler: (r: Request) => Response | Promise<Response>,
		cookie?: string,
		url?: string
	) => {
		const response = at_once(handler)(request(cookie, url))
		return response.headers.get("x-middleware-rewrite") ?? response.headers.get("x-middleware-next")
	}

	test("a Storyblok preview onto its own key before an editor's, and ?_storyblok=off through", () => {
		expect(run(handle, "storyblok_preview=1; sl_editor=x")).toBe(
			"https://example.com/about?_storyblok=1"
		)
		expect(run(handle, "storyblok_preview=1", "https://example.com/about?_storyblok=off")).toBe("1")
	})

	test("editors onto their own key, everyone else through", () => {
		expect(run(handle, "sl_editor_1=x")).toBe("https://example.com/about?_storyloco=1")
		expect(run(handle)).toBe("1")
		expect(run(handle, "sl_editor_1=x", "https://example.com/about?_storyloco=1")).toBe("1")
	})

	test("the first key a request has a cookie for wins, even when it's on that key already", () => {
		const preview = { cookies: [/^storyblok_preview$/], param: "_storyblok" }
		const both = middleware([preview, EDITORS])
		expect(run(both, "storyblok_preview=1; sl_editor=x")).toBe(
			"https://example.com/about?_storyblok=1"
		)
		expect(
			run(both, "storyblok_preview=1; sl_editor=x", "https://example.com/about?_storyblok=off")
		).toBe("1")
		expect(run(both, "sl_editor=x")).toBe("https://example.com/about?_storyloco=1")
	})
})

describe("a choice kept in a cookie", () => {
	const location = chosen({ cookie: "location", shared: "all" })
	const run = (cookie?: string, url?: string, keys = [PREVIEW, EDITORS, location]) => {
		const response = at_once(middleware(keys))(request(cookie, url))
		return response.headers.get("x-middleware-rewrite") ?? response.headers.get("x-middleware-next")
	}

	test("each value onto a copy of its own; the shared value and no cookie pass through", () => {
		expect(run("a=1; location=woking; b=2")).toBe("https://example.com/about?_location=woking")
		expect(run("location=all")).toBe("1")
		expect(run("relocation=woking")).toBe("1")
		expect(run()).toBe("1")
	})

	test("the cookie decides the copy, whatever the address says, and passes once it's there", () => {
		expect(run("location=woking", "https://example.com/about?_location=guildford")).toBe(
			"https://example.com/about?_location=woking"
		)
		expect(run("location=woking", "https://example.com/about?_location=woking")).toBe("1")
	})

	test("a value that isn't short and plain shares the visitor copy", () => {
		expect(run("location=a%20b")).toBe("1")
		expect(run(`location=${"x".repeat(65)}`)).toBe("1")
		expect(run("location=")).toBe("1")
	})

	test("an editor's key comes first, and one that shares falls through to a later key", () => {
		expect(run("location=woking; sl_editor=x")).toBe("https://example.com/about?_storyloco=1")
		const currency = chosen({ cookie: "currency" })
		expect(run("location=all; currency=eur", undefined, [location, currency])).toBe(
			"https://example.com/about?_currency=eur"
		)
	})

	test("a cookie name is matched as it's written", () => {
		expect(own_key(request("a.b=x"), chosen({ cookie: "a.b", param: "_k" }))?.search).toBe("?_k=x")
		expect(own_key(request("aXb=x"), chosen({ cookie: "a.b", param: "_k" }))).toBeNull()
	})
})

describe("a remote function asked from a preview's page", () => {
	const QUERY = "https://example.com/_app/remote/1x2y/get_shared?payload=abc"
	const run = (search?: string, cookie?: string, method = "GET") => {
		const headers: Record<string, string> = {}
		if (search !== undefined) headers["x-sveltekit-search"] = search
		if (cookie) headers.cookie = cookie
		const response = handle(new Request(QUERY, { method, headers }))
		return response.headers.get("x-middleware-rewrite") ?? response.headers.get("x-middleware-next")
	}

	test("moves off the cache with no cookie at all", () => {
		expect(run("?_storyblok=456&_storyblok_tk%5Bspace_id%5D=1")).toBe(`${QUERY}&_storyloco=1`)
		expect(run("?a=1&_storyblok")).toBe(`${QUERY}&_storyloco=1`)
	})

	test("a visitor's, a preview switched off, and a post pass through", () => {
		expect(run("?page=2")).toBe("1")
		expect(run("")).toBe("1")
		expect(run()).toBe("1")
		expect(run("?not_storyblok=1")).toBe("1")
		expect(run("?_storyblok=off")).toBe("1")
		expect(run("?_storyblok=456", undefined, "POST")).toBe("1")
	})

	test("SvelteKit 3 sends no header for a query, so the page it came from is read instead", () => {
		const from = (referer: string, url = QUERY) => {
			const response = handle(new Request(url, { headers: { referer } }))
			return (
				response.headers.get("x-middleware-rewrite") ?? response.headers.get("x-middleware-next")
			)
		}
		expect(from("https://example.com/about?_storyblok=456&_storyblok_tk%5Btoken%5D=abc")).toBe(
			`${QUERY}&_storyloco=1`
		)
		expect(from("https://example.com/about")).toBe("1")
		expect(from("https://example.com/about?_storyblok=off")).toBe("1")
		// another site's page says nothing about this one's previews
		expect(from("https://elsewhere.test/about?_storyblok=456")).toBe("1")
		// and a page isn't moved for where its visitor came from
		expect(from("https://example.com/a?_storyblok=456", "https://example.com/about")).toBe("1")
	})

	test("a cookie's key still comes first", () => {
		expect(run("?_storyblok=456", "storyblok_preview=1")).toBe(`${QUERY}&_storyblok=1`)
	})
})

describe("tracking parameters", () => {
	const to = (response: Response) => response.headers.get("x-middleware-rewrite")
	const passed = (response: Response) => response.headers.get("x-middleware-next") === "1"

	/** A CDN in front of the site: every page shared, but `/account`, `/sitemap.xml`, `/old` and `/down` */
	function cdn() {
		const asked: Array<Request> = []
		const fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init)
			asked.push(request)
			const { pathname } = new URL(request.url)
			if (pathname === "/down") throw new Error("no answer")
			if (pathname === "/old")
				return new Response(null, { status: 308, headers: { location: "/new" } })
			const decided =
				pathname === "/account"
					? "private; read cookie session"
					: pathname === "/sitemap.xml"
						? "own policy"
						: pathname === "/nowhere"
							? "shared; not found"
							: "shared"
			return new Response(`<p>${pathname}</p>`, {
				status: pathname === "/nowhere" ? 404 : 200,
				headers: {
					"x-storyloco-cache": decided,
					"content-type": "text/html",
					"content-encoding": "br",
					"content-length": "999",
					"x-vercel-cache": "HIT",
				},
			})
		}) as typeof globalThis.fetch
		return { asked, fetch }
	}

	const get = (url: string, headers: Record<string, string> = {}, method = "GET") =>
		new Request(url, { method, headers })

	test("an ad click or campaign link is answered with the copy everyone shares", async () => {
		const { asked, fetch } = cdn()
		const handle = middleware(undefined, { fetch })
		const response = await handle(get("https://example.com/about?gclid=abc&utm_source=x"))

		expect(asked.map((request) => request.url)).toEqual(["https://example.com/about"])
		expect(response.status).toBe(200)
		expect(await response.text()).toBe("<p>/about</p>")
		expect(response.headers.get("content-type")).toBe("text/html")
		expect(response.headers.get("x-vercel-cache")).toBe("HIT")
		// the body was decoded on the way, so what it came as is gone
		expect(response.headers.has("content-encoding")).toBe(false)
		expect(response.headers.has("content-length")).toBe(false)
		expect(to(response)).toBeNull()
	})

	test("every kind of them, and the address's own parameters stay in their order", async () => {
		const { asked, fetch } = cdn()
		const handle = middleware(undefined, { fetch })
		await handle(get("https://example.com/?__hstc=1&_hsenc=2&gad_source=1&hsa_cam=3&fbclid=4"))
		await handle(get("https://example.com/search?q=cable&gclid=abc&page=2"))
		await handle(get("https://example.com/a/__data.json?x-sveltekit-invalidated=01&gclid=a"))

		expect(asked.map((request) => request.url)).toEqual([
			"https://example.com/",
			"https://example.com/search?q=cable&page=2",
			"https://example.com/a/__data.json?x-sveltekit-invalidated=01",
		])
	})

	test("what the copy is kept under is passed on, and nothing that says who's asking", async () => {
		const { asked, fetch } = cdn()
		const handle = middleware(undefined, { fetch })
		await handle(
			get(
				"https://example.com/about?gclid=abc",
				{
					accept: "text/html",
					"accept-encoding": "br",
					cookie: "theme=dark",
					"user-agent": "a browser",
					"x-forwarded-for": "203.0.113.9",
					"accept-language": "en-GB",
				},
				"HEAD"
			)
		)

		const [inner] = asked
		expect(inner.method).toBe("HEAD")
		expect(inner.headers.get("accept")).toBe("text/html")
		// the runtime's `fetch` decodes the body, so it says what it can decode
		expect(inner.headers.has("accept-encoding")).toBe(false)
		expect(inner.headers.get("cookie")).toBe("theme=dark")
		expect(inner.headers.get("x-storyloco-fetching")).toBe("1")
		expect(inner.headers.has("user-agent")).toBe(false)
		expect(inner.headers.has("x-forwarded-for")).toBe(false)
		expect(inner.headers.has("accept-language")).toBe(false)
	})

	test("a page that isn't there is answered the same way, when it's shared", async () => {
		const { fetch } = cdn()
		const response = await middleware(undefined, { fetch })(
			get("https://example.com/nowhere?gclid=a")
		)
		expect(response.status).toBe(404)
		expect(await response.text()).toBe("<p>/nowhere</p>")
	})

	test("what isn't shared is rendered for the visitor, without the parameters", async () => {
		const { asked, fetch } = cdn()
		const handle = middleware(undefined, { fetch })
		// theirs alone, a policy of the site's own, a redirect, and no answer at all
		for (const path of ["/account", "/sitemap.xml", "/old", "/down"]) {
			const response = await handle(get(`https://example.com${path}?gclid=abc&q=1`))
			expect(to(response)).toBe(`https://example.com${path}?q=1`)
			expect(response.body).toBeNull()
		}
		expect(asked.length).toBe(4)
	})

	test("an address with none of them passes through, unasked", () => {
		const { asked, fetch } = cdn()
		const handle = middleware(undefined, { fetch })
		expect(passed(handle(request()) as Response)).toBe(true)
		expect(
			passed(handle(get("https://example.com/search?q=utm_source&ref=gclid")) as Response)
		).toBe(true)
		// a name that only starts like one
		expect(passed(handle(get("https://example.com/?gclidx=1&utmost=2")) as Response)).toBe(true)
		expect(asked.length).toBe(0)
	})

	test("an editor or a preview keeps a key of their own, without them, and nothing is asked for", () => {
		const { asked, fetch } = cdn()
		const handle = middleware(undefined, { fetch })
		expect(
			to(handle(request("sl_editor=x", "https://example.com/about?gclid=abc")) as Response)
		).toBe("https://example.com/about?_storyloco=1")
		expect(
			to(
				handle(
					request("sl_editor=x", "https://example.com/about?_storyloco=1&gclid=abc")
				) as Response
			)
		).toBe("https://example.com/about?_storyloco=1")
		expect(
			to(handle(request("storyblok_preview=1", "https://example.com/about?gclid=abc")) as Response)
		).toBe("https://example.com/about?_storyblok=1")
		// typed by hand, with no cookie
		expect(to(handle(get("https://example.com/about?_storyloco=1&gclid=abc")) as Response)).toBe(
			"https://example.com/about?_storyloco=1"
		)
		expect(asked.length).toBe(0)
	})

	test("a visitor's choice is asked for by its own copy", async () => {
		const { asked, fetch } = cdn()
		const handle = middleware([PREVIEW, EDITORS, chosen({ cookie: "location", shared: "all" })], {
			fetch,
		})
		const response = await handle(request("location=woking", "https://example.com/about?gclid=abc"))

		expect(asked.map((request) => request.url)).toEqual([
			"https://example.com/about?_location=woking",
		])
		expect(asked[0].headers.get("cookie")).toBe("location=woking")
		expect(await response.text()).toBe("<p>/about</p>")
	})

	test("the middleware's own request is never answered by asking again", () => {
		const { asked, fetch } = cdn()
		const handle = middleware(undefined, { fetch })
		const inner = get("https://example.com/about?gclid=abc", { "x-storyloco-fetching": "1" })
		expect(to(handle(inner) as Response)).toBe("https://example.com/about")
		expect(asked.length).toBe(0)
	})

	test("only reads: a post keeps its address", () => {
		const { asked, fetch } = cdn()
		const post = new Request("https://example.com/?/send&gclid=abc", { method: "POST" })
		expect(passed(middleware(undefined, { fetch })(post) as Response)).toBe(true)
		expect(untracked(post)).toBeNull()
		expect(asked.length).toBe(0)
	})

	test("a site's own list, a rewrite alone, or none", async () => {
		const { asked, fetch } = cdn()
		const own = middleware(undefined, { tracking: [...TRACKING, "campaign"], fetch })
		await own(get("https://example.com/?campaign=x&gclid=y&q=z"))
		expect(asked.map((request) => request.url)).toEqual(["https://example.com/?q=z"])

		const rewrite = middleware(undefined, { answer: "rewrite", fetch })
		expect(to(rewrite(get("https://example.com/about?gclid=y")) as Response)).toBe(
			"https://example.com/about"
		)
		const off = middleware(undefined, { tracking: false, fetch })
		expect(passed(off(get("https://example.com/?gclid=y")) as Response)).toBe(true)
		expect(asked.length).toBe(1)
	})
})
