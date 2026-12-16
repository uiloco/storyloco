import { NextResponse, type NextRequest } from "next/server"
import {
	EDIT_ON,
	PREFIX,
	SHARE,
	cookie as session_cookie,
	cookie_for,
	guest_cookie_for,
	handle_for,
	own_space,
	share_token,
	trim,
	wiring,
} from "../editor/routes.js"
import { LIVE } from "../editor/version.js"
import { EDITOR_COOKIE } from "../middleware.js"
import { DEV_PUBLISHED, PREVIEW_COOKIE, previewed } from "../preview.js"
import { fetch_redirects } from "../redirects/fetch.js"
import { milliseconds, type Duration } from "../duration.js"
import { MAX_AGE, kept_rules, resolve_in } from "../redirects/rules.js"
import { env, env_token, staging_deployed } from "../site.js"
import {
	BYPASS,
	DRAFT,
	DRAFT_COOKIE,
	HANDLERS,
	LIVE_HEADER,
	MARK,
	PREVIEW_OPTIONS,
	PROBE,
	dev,
	kept,
	origin_of,
	setting,
} from "./shared.js"

/*
 * A Next site's pages are built ahead and shared, and Next only renders one for whoever's asking
 * in draft mode. This is what says whose requests those are, before a page is reached: someone
 * signed in to edit, a guest a draft is shared with, a preview the Visual Editor signed. It sends
 * them through the site's storyloco route once, which turns draft mode on, and turns it off again
 * when nobody's owed it. It's also where everything under `/__storyloco` finds that route
 */

export interface ProxyOptions {
	/** Another moxy; `STORYLOCO_MOXY` does the same without code */
	moxy?: string
	/** The site's Storyblok space; `STORYBLOK_SPACE_ID`, or else the one its token reads from */
	space?: string
	/**
	 * The token a preview is checked against: the site's own, `STORYBLOK_ACCESS_TOKEN`, by
	 * default. A function, for a site serving several spaces
	 */
	token?: string | ((request: NextRequest) => string | undefined | Promise<string | undefined>)
	/** Ways in to edit mode: a path, taken only where the site has no page of its own, or a `?param` on any page */
	entry?: string | Array<string>
	/** Where the site's storyloco route is: `app/api/storyloco/[...path]/route.ts` by default */
	handlers?: string
	/**
	 * Redirects kept in a Storyblok datasource, each entry's name the address to leave and its
	 * value where to: `true` for the datasource called `redirects`, or its name. Read on a
	 * server's first request and again each minute, so an editor's change needs no deploy; or as
	 * often as `refresh_every` says (`"2hr"`, `"1 day"`), for a site whose redirects rarely change,
	 * since each read is a request to Storyblok per hundred redirects
	 */
	redirects?: boolean | string | { datasource?: string; refresh_every?: Duration }
	/**
	 * The site's own proxy, run for every request storyloco has nothing to say about: return a
	 * response to answer with it, or nothing to carry on to the page
	 */
	next?: (
		request: NextRequest
	) => Response | undefined | void | Promise<Response | undefined | void>
}

const NOTICE = `<!doctype html><meta name="viewport" content="width=device-width"><title>Preview blocked</title><body style="font:16px/1.5 system-ui,sans-serif;max-width:32rem;margin:15vh auto;padding:0 1.5rem;color:#1b243f"><h1 style="font-size:1.375rem">This browser is blocking the preview</h1><p>The preview needs a cookie, and the browser won’t keep one for a site shown inside another. Allow cross-site cookies for this site, or open the preview in a tab of its own.</p><p><a href="" target="_blank" rel="noopener" style="color:inherit">Open in a new tab</a></p></body>`

/**
 * The query a preview is asked by: the request's own, or the one on the page it was asked from.
 * What a page asks for next, its data as a link is followed or another page, comes without the
 * signature the Visual Editor gave the first, and inside Storyblok's frame a browser may keep no
 * cookie to say so in its place. Only a page of this site's, and only its signature: nothing a
 * visitor arriving from elsewhere can be handed.
 */
function asked_from(request: NextRequest, seen: URL) {
	const query = request.nextUrl.searchParams
	if (query.has("_storyblok") || query.has(SIGNED)) return query
	try {
		const from = new URL(request.headers.get("referer") ?? "")
		const here = from.origin === seen.origin || from.origin === request.nextUrl.origin
		if (here && from.searchParams.has(SIGNED)) return from.searchParams
	} catch {
		// no page to go by
	}
	return query
}

/** On the request this proxy makes for a page it has handed draft mode, so it makes it once */
const AGAIN = "x-storyloco-again"

/** On a preview's address when the Visual Editor signed it */
const SIGNED = "_storyblok_tk[token]"

/**
 * storyloco's proxy for a Next site: `proxy.ts` beside `app`, or `middleware.ts` before Next 16.
 *
 * @example
 * ```ts
 * // proxy.ts
 * import { storyloco } from "storyloco/next/proxy"
 *
 * export const proxy = storyloco()
 *
 * export const config = {
 * 	matcher: ["/((?!api|_next/static|_next/image|favicon.ico|sitemap.xml|robots.txt).*)"],
 * }
 * ```
 */
export function storyloco({
	moxy,
	space: configured,
	token: given_token,
	entry = ["/admin", "/a"],
	handlers = HANDLERS,
	redirects = false,
	next: site_proxy,
}: ProxyOptions = {}) {
	const ways = [entry].flat()
	const params = ways.filter((way) => way.startsWith("?")).map((way) => way.slice(1).split("=")[0])
	const paths = ways.filter((way) => !way.startsWith("?")).map(trim)
	// the token given here, as the site's client has it, finds the space where the environment has neither
	const site_token = async () => (typeof given_token === "string" && given_token) || env_token()
	const redirecting = typeof redirects === "object" ? redirects : {}
	const datasource =
		typeof redirects === "string"
			? redirects
			: redirects
				? (redirecting.datasource ?? "redirects")
				: ""
	// read as the proxy's made, so a length of time that can't be read is said when the server starts
	const max_age = milliseconds(redirecting.refresh_every ?? MAX_AGE)
	/** A datasource's rules, per token: a site serving several spaces has each one's own */
	const lists = new Map<string, ReturnType<typeof kept_rules>>()
	const rules_for = (token: string) => {
		let rules = lists.get(token)
		if (!rules && datasource) {
			rules = kept_rules({
				load: () => fetch_redirects(datasource, token),
				max_age: () => max_age,
				warn: (message) => console.warn(`storyloco: ${message}`),
			})
			lists.set(token, rules)
		}
		return rules
	}
	const space_of = () => own_space({ setting, site_token }, configured).catch(() => null)

	/**
	 * What Next's draft mode goes by, the same for every request of a deployment: asked of the
	 * site's own route once, as someone it lets in, and kept for as long as this proxy runs
	 */
	let bypass: Promise<string | null> | undefined
	const bypass_for = (request: NextRequest) =>
		(bypass ??= fetch(new URL(`${handlers}/draft?to=%2F`, request.nextUrl), {
			headers: { cookie: request.headers.get("cookie") ?? "", [PROBE]: "1" },
			redirect: "manual",
		})
			.then((response) => {
				const found = response.headers
					.getSetCookie()
					.find((cookie) => cookie.startsWith(`${BYPASS}=`) && !/max-age=0/i.test(cookie))
				return found ? decodeURIComponent(found.slice(BYPASS.length + 1).split(";")[0]) : null
			})
			.catch(() => null)
			.then((id) => {
				// not had this time: asked again by the next request that needs it
				if (!id) bypass = undefined
				return id
			}))

	/**
	 * The request made again, as one that arrives carrying what this proxy has put on it. Vercel
	 * answers a prerendered page from its cache by the cookies a request arrives with, not the
	 * ones a proxy hands the page: draft mode handed over that way never reaches such a page, and
	 * a preview is answered with what's published. Asked for again with Next's cookie its own,
	 * the page is rendered for whoever's asking. Nothing, when the site can't be reached from
	 * here: the page is then handed the cookie, as it is on any other host
	 */
	const again = async (request: NextRequest) => {
		const headers = new Headers(request.headers)
		// the address says where, and the answer comes in an encoding read here, not the browser's
		for (const name of ["host", "connection", "content-length", "accept-encoding"])
			headers.delete(name)
		headers.set(AGAIN, "1")
		const response = await fetch(request.nextUrl, {
			method: request.method,
			headers,
			redirect: "manual",
		}).catch(() => null)
		if (!response) return null
		const told = new Headers(response.headers)
		// its body is read out of the encoding it came in, so what's said of that no longer holds
		for (const name of ["content-encoding", "content-length", "transfer-encoding"])
			told.delete(name)
		return new Response(response.body, {
			status: response.status,
			statusText: response.statusText,
			headers: told,
		})
	}

	return async function proxy(request: NextRequest): Promise<Response> {
		const url = request.nextUrl
		const path = url.pathname
		const query = url.searchParams
		// the address as the visitor's browser has it: a server Next runs itself gives the request its
		// own host, `localhost`, which is nobody's staging and no redirect's host
		const seen = new URL(path + url.search, origin_of(request.headers, url.href))
		const carry_on = async () => (await site_proxy?.(request)) ?? NextResponse.next()

		// this proxy's own look at whether the site has a page. Anyone can send the header, so the
		// site's own proxy still has its say: it may be what keeps a page to those signed in
		if (request.headers.has(PROBE)) return carry_on()

		// the editor's routes, at the site's route for them
		if (path.startsWith(`${PREFIX}/`)) {
			const to = url.clone()
			to.pathname = handlers + path.slice(PREFIX.length)
			return NextResponse.rewrite(to)
		}

		const token_of = async () =>
			typeof given_token === "function" ? given_token(request) : (given_token ?? env_token())

		// an address that's moved, by the space's datasource: before anything is made of it
		if (datasource && (request.method === "GET" || request.method === "HEAD")) {
			const token = await token_of()
			const rules = token ? await rules_for(token)?.() : undefined
			const target = rules && resolve_in(rules, seen)
			if (target) return NextResponse.redirect(new URL(target, url), 308)
		}

		// a page, asked for as one: not its data as a link is followed, nor a file, nor a form's post
		const page =
			request.method === "GET" &&
			!request.headers.has("rsc") &&
			!request.headers.has("next-router-prefetch") &&
			!!request.headers.get("accept")?.includes("text/html")

		const secure = (options: Parameters<typeof kept>[0]) => kept(options, seen)
		const signin = (back: string) => `${PREFIX}/signin?return=${encodeURIComponent(back)}`
		const leave = (to: string, status = 303) => {
			const response = NextResponse.redirect(new URL(to, url), status)
			response.headers.set("cache-control", "no-store")
			return response
		}

		// --- who's asking, by what they carry: the page, in draft mode, checks it

		const carried = request.cookies.getAll().some((cookie) => EDITOR_COOKIE.test(cookie.name))
		// one cookie per space, so only then is the space worth finding
		const space = carried || query.has(SHARE) ? await space_of() : null
		const editor = carried && !!request.cookies.get(cookie_for(space))?.value
		let guest = carried && !!request.cookies.get(guest_cookie_for(space))?.value
		// the live page beside the draft is a visitor's, whoever's asking: the page is told, and
		// whose draft mode it is stays as it was
		const live = query.has(LIVE)

		// --- ways in

		// a `?param` way in, on any page, signs in to edit that page
		const param = params.find((name) => query.has(name))
		if (param && page) {
			const back = url.clone()
			back.searchParams.delete(param)
			const to = back.pathname + back.search
			const response = leave(editor ? to : signin(to))
			response.cookies.set(
				EDIT_ON,
				"1",
				secure({ ...session_cookie, httpOnly: false, maxAge: 600 })
			)
			return response
		}

		// a path way in, where the site has no page of its own, is the home page in edit mode, signed in first
		if (page && paths.includes(trim(path))) {
			const there = await fetch(url, {
				method: "HEAD",
				headers: { [PROBE]: "1" },
				redirect: "manual",
			}).catch(() => null)
			if (there?.status === 404) {
				const response = leave(editor ? "/" : signin("/"))
				response.cookies.set(
					EDIT_ON,
					"1",
					secure({ ...session_cookie, httpOnly: false, maxAge: 600 })
				)
				return response
			}
		}

		// --- what the request is owed, and the cookies that say so from here on

		/** Cookies to set, on the response and on the request the page sees, so both agree at once */
		const set: Array<
			[name: string, value: string, options: Parameters<typeof kept>[0] & { maxAge?: number }]
		> = []
		const note = (name: string, value: string, options: (typeof set)[number][2]) => {
			set.push([name, value, secure(options)])
			if (value) request.cookies.set(name, value)
			else request.cookies.delete(name)
		}

		// a preview the Visual Editor signed, or one staging started: checked here, where the address is
		const kept_preview = request.cookies.get(PREVIEW_COOKIE)?.value
		const { preview, renewed, dropped, off } = await previewed({
			query: asked_from(request, seen),
			kept: kept_preview,
			token: token_of,
			staging: staging_deployed,
		})
		if (renewed) note(PREVIEW_COOKIE, renewed, PREVIEW_OPTIONS)
		else if (dropped) note(PREVIEW_COOKIE, "", { ...PREVIEW_OPTIONS, maxAge: 0 })

		// development shows drafts, until the edit bar's switch asks for what's live
		let dev_published = false
		if (dev()) {
			if (off) note(DEV_PUBLISHED, "1", { path: "/", httpOnly: true, sameSite: "lax" })
			else if (query.has("_storyblok") && request.cookies.has(DEV_PUBLISHED))
				note(DEV_PUBLISHED, "", { path: "/", maxAge: 0 })
			dev_published = request.cookies.has(DEV_PUBLISHED)
		}

		// a page's address passed on from a shared link: its token lets this person in as the link would
		const passed = page && !live && !editor && !guest ? share_token(query.get(SHARE)) : null
		if (passed && space) {
			const { broker } = wiring({ moxy })
			const reply = await handle_for(broker, "open", passed, seen.origin)
			if (reply) {
				note(guest_cookie_for(space), reply.handle, {
					...session_cookie,
					maxAge: 60 * 60 * 24 * 30,
				})
				guest = true
				// let in just now, whatever was said of this browser before: a no from the last minute,
				// to a share since ended say, isn't one to this
				if (request.cookies.get(DRAFT)?.value === "0")
					note(DRAFT, "", { ...DRAFT_COOKIE, maxAge: 0 })
			}
		}

		// staging is anyone's to switch between drafts and what's live, which its badge does; in
		// development the badge is there without asking, and drafts are what's shown
		const staged = !dev() && staging_deployed()
		const owed = editor || guest || !!preview || staged || dev_published

		/** The response, with the cookies noted above: the site's own proxy's may be any `Response` */
		const answer = (response: Response, but?: Set<string>) => {
			const mine = set.filter(([name]) => !but?.has(name))
			if (!mine.length) return response
			const written = NextResponse.next()
			for (const [name, value, options] of mine) written.cookies.set(name, value, options)
			const cookies = written.headers.getSetCookie()
			try {
				for (const cookie of cookies) response.headers.append("set-cookie", cookie)
				return response
			} catch {
				// its headers are closed, as `Response.redirect()`'s are: the same answer, with them open
				const headers = new Headers(response.headers)
				for (const cookie of cookies) headers.append("set-cookie", cookie)
				return new Response(response.body, {
					status: response.status,
					statusText: response.statusText,
					headers,
				})
			}
		}
		/** On to the page, which sees the cookies as they now are */
		const on = async () => {
			const headers = new Headers(request.headers)
			headers.delete(LIVE_HEADER)
			if (live) headers.set(LIVE_HEADER, "1")
			const through = NextResponse.next({ request: { headers } })
			const mine = await site_proxy?.(request)
			if (!mine) return answer(through)
			// the site's own answer that goes on to a page, a `NextResponse.next()` or a rewrite, and
			// says nothing of the request's headers itself: the page is still told what this one has to
			// tell it, the live page beside the draft and the cookies as they now are
			const onward =
				mine.headers.has("x-middleware-next") || mine.headers.has("x-middleware-rewrite")
			if (onward && !mine.headers.has("x-middleware-override-headers"))
				for (const [name, value] of through.headers)
					if (name === "x-middleware-override-headers" || name.startsWith("x-middleware-request-"))
						mine.headers.set(name, value)
			return answer(mine)
		}

		// --- draft mode, which is what has Next render the page for whoever's asking

		let has_draft = request.cookies.has(BYPASS)
		const noted = request.cookies.get(DRAFT)?.value
		const back_from_asking = query.has(MARK)

		if (live) return on()

		// a signed preview is shown by what the request carries, and so is its draft mode: the page
		// is handed Next's own cookie for it here, and the browser is asked to keep nothing. Inside
		// Storyblok's frame one that blocks cross-site cookies, as Safari does, would keep none
		let handed = false
		if (preview === "signed" && !has_draft && !dev()) {
			const id = await bypass_for(request)
			if (id) {
				request.cookies.set(BYPASS, id)
				has_draft = handed = true
			}
		}

		if (page && owed && !has_draft) {
			if (back_from_asking) {
				// let in, and back without the cookie that says so: this browser won't keep one here,
				// and the site's route didn't hand draft mode over either. Development shows drafts
				// regardless; a preview anywhere else would be the live site's
				if (preview === "signed" && !dev())
					return new Response(NOTICE, {
						status: 200,
						headers: { "content-type": "text/html; charset=utf-8", "cache-control": "no-store" },
					})
			} else if (noted !== "0") {
				return answer(leave(`${PREFIX}/draft?to=${encodeURIComponent(path + url.search)}`, 307))
			}
		}

		// nobody's page any more: signed out elsewhere, or a preview that ran out. Only draft mode
		// storyloco turned on, as a site may have its own
		if (page && !owed && has_draft && noted === "1") {
			note(BYPASS, "", { ...DRAFT_COOKIE, maxAge: 0 })
			note(DRAFT, "", { ...DRAFT_COOKIE, maxAge: 0 })
			return answer(leave(path + url.search, 307))
		}

		if (!set.length && !handed && !live && !request.headers.has(LIVE_HEADER)) return carry_on()
		// handed draft mode on Vercel: the page is asked for as a request that carries it, which
		// is what Vercel's cache of prerendered pages goes by. That request comes back through
		// here with Next's cookie its own, so it's handed nothing; marked, so it's never asked twice
		const asks = request.method === "GET" || request.method === "HEAD"
		if (handed && asks && env("VERCEL") && !request.headers.has(AGAIN)) {
			const shown = await again(request)
			if (shown) {
				// what that request was told to keep, this one needn't say twice
				const told = new Set(shown.headers.getSetCookie().map((cookie) => cookie.split("=")[0]))
				return answer(shown, told)
			}
		}
		return on()
	}
}

export default storyloco
